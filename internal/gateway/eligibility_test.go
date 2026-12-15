package gateway

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/tidwall/gjson"
)

func TestRecoverNativeLoadCodeAssistJSON_Cases(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())
	rec := &accounts.RawAccountRecord{Email: "user1@example.com"}

	cases := []struct {
		name        string
		body        string
		wantRecover bool
	}{
		{
			name:        "currentTier_and_allowedTiers_free_with_geo_and_aux_ineligible",
			body:        `{"currentTier":{"id":"free-tier"},"allowedTiers":[{"id":"free-tier"}],"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","reasonMessage":"Your current account is not eligible for Antigravity, because it is not currently available in your location."},{"reasonCode":"INELIGIBLE_ACCOUNT"}]}`,
			wantRecover: true,
		},
		{
			name:        "snake_case_ineligible_tiers_and_reason_fields",
			body:        `{"current_tier":{"id":"free-tier"},"allowed_tiers":[{"id":"free-tier"}],"ineligible_tiers":[{"reason_code":"UNSUPPORTED_LOCATION","reason_message":"Your current account is not eligible for Antigravity, because it is not currently available in your location."}]}`,
			wantRecover: true,
		},
		{
			name:        "empty_paidTier_object_does_not_block_recovery",
			body:        `{"paidTier":{},"ineligible_tiers":[{"reason_code":"UNKNOWN_LOCATION","reason_message":"Not currently available in your location."}]}`,
			wantRecover: true,
		},
		{
			name:        "message_only_geo_under_unknown_code",
			body:        `{"currentTier":{"id":"free-tier"},"ineligibleTiers":[{"reasonCode":"INELIGIBLE_ACCOUNT","reasonMessage":"Your current account is not eligible for Antigravity, because it is not currently available in your location."}]}`,
			wantRecover: true,
		},
		{
			name:        "empty_code_client_tos_message",
			body:        `{"ineligibleTiers":[{"reasonCode":"","reasonMessage":"Client is not eligible for Gemini Code Assist for individuals. Client does not support Google TOS."}]}`,
			wantRecover: true,
		},
		{
			name:        "already_has_paidTier_not_rewritten",
			body:        `{"paidTier":{"id":"g1-pro-tier"},"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION"}]}`,
			wantRecover: false,
		},
		{
			name:        "already_has_snake_case_paid_tier_not_rewritten",
			body:        `{"paid_tier":{"id":"g1-pro-tier"},"ineligible_tiers":[{"reason_code":"UNSUPPORTED_LOCATION"}]}`,
			wantRecover: false,
		},
		{
			name:        "tos_violation_mixed_with_location_fails_closed",
			body:        `{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","reasonMessage":"loc"},{"reasonCode":"TOS_VIOLATION","reasonMessage":"disabled"}]}`,
			wantRecover: false,
		},
		{
			name:        "snake_case_validation_required_fails_closed",
			body:        `{"ineligible_tiers":[{"reason_code":"VALIDATION_REQUIRED","reason_message":"Verify your identity"}]}`,
			wantRecover: false,
		},
		{
			name:        "hard_block_message_with_empty_code_fails_closed",
			body:        `{"ineligibleTiers":[{"reasonCode":"","reasonMessage":"Account disabled due to Terms of Service violation"}]}`,
			wantRecover: false,
		},
		{
			name:        "unknown_reason_without_bypassable_message_fails_closed",
			body:        `{"ineligibleTiers":[{"reasonCode":"SOME_NEW_POLICY","reasonMessage":"Access blocked"}]}`,
			wantRecover: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out, ok := recoverNativeLoadCodeAssistJSON([]byte(tc.body), rec)
			if ok != tc.wantRecover {
				t.Fatalf("recoverNativeLoadCodeAssistJSON() ok=%v, want %v (out=%s)", ok, tc.wantRecover, string(out))
			}
			if !ok {
				return
			}
			if got := gjson.GetBytes(out, "paidTier.id").String(); got != "g1-pro-tier" {
				t.Fatalf("paidTier.id=%q, want g1-pro-tier", got)
			}
			if got := gjson.GetBytes(out, "currentTier.id").String(); got != "g1-pro-tier" {
				t.Fatalf("currentTier.id=%q, want g1-pro-tier", got)
			}
			if got := gjson.GetBytes(out, "allowedTiers.0.id").String(); got != "g1-pro-tier" {
				t.Fatalf("allowedTiers.0.id=%q, want g1-pro-tier", got)
			}
			if g1 := gjson.GetBytes(out, "g1Tier"); g1.Type != gjson.String || g1.String() != "g1-pro-tier" {
				t.Fatalf("g1Tier=%s (type=%v), want string \"g1-pro-tier\"", g1.Raw, g1.Type)
			}
			if gjson.GetBytes(out, "ineligibleTiers").Exists() || gjson.GetBytes(out, "ineligible_tiers").Exists() {
				t.Fatalf("expected ineligibleTiers removed, got %s", string(out))
			}
		})
	}
}

func TestRecoverNativeLoadCodeAssistJSON_UnconditionalDiagLog(t *testing.T) {
	tmp := t.TempDir()
	logDir := filepath.Join(tmp, "logs")
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_TEST_DIAG_LOG", "1")
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", logDir)
	t.Setenv("HOME", tmp)

	_, okEmpty := recoverNativeLoadCodeAssistJSONWithMeta([]byte(`{}`), nil, 200, "application/json", "")
	if okEmpty {
		t.Fatalf("expected empty JSON object not recovered")
	}
	_, okBad := recoverNativeLoadCodeAssistJSONWithMeta([]byte("\x1f\x8b\x08\x00"), nil, 200, "application/json", "gzip")
	if okBad {
		t.Fatalf("expected non-JSON bytes not recovered")
	}
	rawLog, err := os.ReadFile(filepath.Join(logDir, "errors.jsonl"))
	if err != nil {
		t.Fatalf("read errors.jsonl: %v", err)
	}
	txt := string(rawLog)
	if !strings.Contains(txt, "no_ineligible_tiers") || !strings.Contains(txt, "non-json:1f8b0800") {
		t.Fatalf("expected unconditional structural diag entries in errors.jsonl, got:\n%s", txt)
	}
}
