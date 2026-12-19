package accounts

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tidwall/gjson"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func findSnapAccount(accounts []Account, id string) *Account {
	for i := range accounts {
		if accounts[i].Email == id {
			return &accounts[i]
		}
	}
	return nil
}

func setupTempAccountsDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", dir)
	SetLocalDaemonActive(true)
	t.Cleanup(func() { SetLocalDaemonActive(false) })
	InvalidateCache()
	return dir
}

func TestClassifyGoogleHTTPStatusAndHealthPersist(t *testing.T) {
	dir := setupTempAccountsDir(t)
	accPath := filepath.Join(dir, sanitizeAccountFilename("user1@example.com")+".json")
	if err := os.WriteFile(accPath, []byte(`{"email":"user1@example.com","provider":"google_oauth","license_status":"ok"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	d429 := ClassifyGoogleHTTPStatus(http.StatusTooManyRequests, []byte(`{"error":{"message":"Quota limit exceeded"}}`))
	if d429.Reason != "rate_limited" || !d429.Retryable || d429.Cooldown <= 0 {
		t.Fatalf("unexpected 429 classification: %+v", d429)
	}

	dVerify := ClassifyGoogleHTTPStatus(http.StatusForbidden, []byte(`{
		"error":{"message":"Verification needed","details":[{"reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://accounts.google.com/verify/123"}}]}
	}`))
	if dVerify.Reason != "verify_required" || !strings.Contains(dVerify.VerifyURL, "accounts.google.com/verify/123") {
		t.Fatalf("unexpected verify classification: %+v", dVerify)
	}

	MarkAccountUnhealthyDisk("user1@example.com", dVerify, "test_quota")
	cs := GetCachedStore()
	rec := findSnapAccount(cs.Snapshot.Accounts, "user1@example.com")
	if rec == nil || rec.LicenseStatus != "verify_required" || rec.VerifyURL == "" {
		t.Fatalf("expected persisted verify_required health, got %+v", rec)
	}

	ClearAccountUnhealthyDisk("user1@example.com", "")
	cs2 := GetCachedStore()
	rec2 := findSnapAccount(cs2.Snapshot.Accounts, "user1@example.com")
	if rec2 == nil || rec2.LicenseStatus != "ok" || rec2.VerifyURL != "" {
		t.Fatalf("expected cleared health, got %+v", rec2)
	}
}

func TestParseGroupsAndRefreshGoogleQuota(t *testing.T) {
	dir := setupTempAccountsDir(t)
	doc := map[string]any{
		"email":    "paid@example.com",
		"provider": "google_oauth",
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	b, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename("paid@example.com")+".json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-123","currentTier":{"id":"g1-pro-tier"}}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-5-5-pro":{"displayName":"Gemini 5.5 Pro","quotaInfo":{"remainingFraction":0.8,"resetTime":"2026-12-15T00:00:00Z"}},"claude-sonnet-4-6":{"displayName":"Claude Sonnet 4.6","quotaInfo":{"remainingFraction":0.5,"resetTime":"2026-12-15T00:00:00Z"}}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{"quotaGroups":[{"displayName":"Gemini","buckets":[{"window":"5h","remainingFraction":0.75,"resetTime":"2026-12-15T01:00:00Z","displayName":"5-Hour Limit"}]},{"displayName":"Claude","buckets":[{"window":"weekly","remainingFraction":0.42,"resetTime":"2026-12-20T00:00:00Z"}]}]}`
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			}
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(payload)),
			}, nil
		}),
	}

	cs := GetCachedStore()
	rec := cs.ByID["paid@example.com"]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota error: %v", err)
	}

	csAfter := GetCachedStore()
	afterRec := csAfter.ByID["paid@example.com"]
	afterSnap := findSnapAccount(csAfter.Snapshot.Accounts, "paid@example.com")
	if afterRec == nil || afterSnap == nil || afterSnap.TierType != "Paid Pro" || afterRec.CloudAICompanionProj != "proj-123" {
		t.Fatalf("expected Paid Pro & proj-123, got rec=%+v snap=%+v", afterRec, afterSnap)
	}
	if len(afterSnap.Quotas) != 2 || afterSnap.QuotasUpdatedAt == "" {
		t.Fatalf("expected 2 quota buckets and quotas_updated_at, got %+v", afterSnap.Quotas)
	}

	// Verify Paid Pro real-world CloudCode behavior: retrieveUserQuotaSummary returns only Claude (5h/weekly)
	// while fetchAvailableModels carries non-zero Gemini quotaInfo — both families MUST be retained.
	claudeOnlyClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-123","paidTier":{"id":"g1-pro-tier"}}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-4-hydrogen-high":{"displayName":"Gemini 4 Hydrogen High","quotaInfo":{"remainingFraction":0.85,"resetTime":"2026-12-15T00:00:00Z"}},"claude-sonnet-5-5-high":{"displayName":"Claude Sonnet 5.5 (High)","quotaInfo":{"remainingFraction":0.99,"resetTime":"2026-12-15T00:00:00Z"}}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{"groups":[{"displayName":"Claude and GPT models","buckets":[{"window":"weekly","remainingFraction":0.95,"resetTime":"2026-12-20T00:00:00Z","displayName":"Weekly Limit Remaining"},{"window":"5h","remainingFraction":1,"displayName":"Five Hour Limit Remaining"}]}]}`
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			}
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(payload)),
			}, nil
		}),
	}
	if err := RefreshGoogleQuota(context.Background(), claudeOnlyClient, afterRec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota Claude-only Paid Pro error: %v", err)
	}
	mergedSnap := findSnapAccount(GetCachedStore().Snapshot.Accounts, "paid@example.com")
	if mergedSnap == nil || len(mergedSnap.Quotas) < 3 {
		t.Fatalf("expected Claude (5h+weekly) + Gemini quota buckets merged on Paid Pro, got %+v", mergedSnap)
	}
	hasGem, hasCl := false, false
	for _, b := range mergedSnap.Quotas {
		if b.Family == "gemini" && b.Percent == 85 {
			hasGem = true
		}
		if b.Family == "claude" && b.Window == "weekly" && b.Percent == 95 {
			hasCl = true
		}
	}
	if !hasGem || !hasCl {
		t.Fatalf("expected merged gemini=85%% and claude=95%% buckets, got %+v", mergedSnap.Quotas)
	}
}

func TestUpdateCodexQuotasFromHeadersAndDiscover(t *testing.T) {
	dir := setupTempAccountsDir(t)
	id := "codex-user1-example.com"
	doc := `{"email":"` + id + `","provider":"codex_oauth","label":"user1@example.com","display_email":"user1@example.com","license_status":"ok"}`
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(id)+".json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}

	hdr := http.Header{}
	hdr.Set("x-codex-primary-used-percent", "25")
	hdr.Set("x-codex-primary-reset-after-seconds", "3600")
	hdr.Set("x-codex-secondary-used-percent", "40")
	UpdateCodexQuotasFromHeaders(id, hdr)

	cs := GetCachedStore()
	rec := findSnapAccount(cs.Snapshot.Accounts, id)
	if rec == nil || len(rec.Quotas) != 2 || rec.Quotas[0].Percent != 75 || rec.Quotas[1].Percent != 60 {
		t.Fatalf("expected codex quotas 75%% / 60%%, got %+v", rec)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "/v1beta/models") {
			_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-pro","supportedGenerationMethods":["generateContent"]},{"name":"models/gemini-2.5-pro-tts","supportedGenerationMethods":["generateContent"]}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"gpt-5.4"},{"id":"gpt-5.3-codex"}]}`))
	}))
	defer srv.Close()

	gModels, err := DiscoverProviderModels(context.Background(), srv.Client(), "gemini_api_key", srv.URL, "key-123")
	if err != nil || len(gModels) != 1 || gModels[0] != "gemini-2.5-pro" {
		t.Fatalf("unexpected gemini discover: %v %+v", err, gModels)
	}
	oModels, err := DiscoverProviderModels(context.Background(), srv.Client(), "openai_api_key", srv.URL, "sk-123")
	if err != nil || len(oModels) != 2 {
		t.Fatalf("unexpected openai discover: %v %+v", err, oModels)
	}
}

func TestSmartSwitchScoring(t *testing.T) {
	dir := setupTempAccountsDir(t)
	_ = os.WriteFile(filepath.Join(dir, "a_low_example.com.json"), []byte(`{"email":"a@example.com","provider":"google_oauth","license_status":"ok","quotas":[{"family":"claude","window":"5h","fraction":0.10,"percent":10}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "b_high_example.com.json"), []byte(`{"email":"b@example.com","provider":"google_oauth","license_status":"ok","tier_type":"Paid Pro","quotas":[{"family":"claude","window":"5h","fraction":0.95,"percent":95}]}`), 0o600)
	_ = writeBindingsFile(map[string]any{"__active_account": "a@example.com"})
	InvalidateCache()

	chosen, err := SmartSwitch()
	if err != nil || chosen != "b@example.com" {
		t.Fatalf("expected smart switch to b@example.com, got chosen=%q err=%v", chosen, err)
	}
}

func TestRefreshGoogleQuotaClearsLegacyGenerationTOSBypassAndPlanNotice(t *testing.T) {
	dir := setupTempAccountsDir(t)
	accPath := filepath.Join(dir, sanitizeAccountFilename("recovered@example.com")+".json")
	stale := map[string]any{
		"email":            "recovered@example.com",
		"provider":         "google_oauth",
		"license_status":   "tos_violation",
		"license_message":  "This service has been disabled in this account for violation of Terms of Service.",
		"tier":             "TOS Disabled",
		"tier_type":        "Paid Pro",
		"error_badge":      "TOS DISABLED",
		"reason_code":      "TOS_VIOLATION",
		"appeal_url":       "https://antigravity.google.com/appeal",
		"action_url":       "https://antigravity.google.com/appeal",
		"action_label":     "Submit Appeal",
		"verify_url":       "https://antigravity.google.com/appeal",
		"unhealthy_source": "generation",
		"unhealthy_at":     "2026-12-11T10:48:01Z",
		"is_bypassed":      true,
		"plan_notice":      "Old ineligible notice",
		"plan_notice_url":  "https://example.org/notice",
		"rate_limit_error": map[string]any{"statusCode": 429, "message": "old limit", "expiresAtMs": time.Now().Add(time.Hour).UnixMilli()},
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	raw, _ := json.Marshal(stale)
	if err := os.WriteFile(accPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Server still returns TOS_VIOLATION in loadCodeAssist -> MUST stay tos_violation even if quota returns 200.
	tosClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-1","ineligibleTiers":[{"reasonCode":"TOS_VIOLATION","reasonMessage":"Disabled for ToS","appealUrl":"https://antigravity.google.com/appeal"}]}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-4-hydrogen-high":{"displayName":"Gemini 4 Hydrogen High"}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{"groups":[{"displayName":"Gemini","buckets":[{"window":"weekly","remainingFraction":0.8}]}]}`
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(payload))}, nil
		}),
	}
	rec := GetCachedStore().ByID["recovered@example.com"]
	if err := RefreshGoogleQuota(context.Background(), tosClient, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota TOS check error: %v", err)
	}
	stillTOS := findSnapAccount(GetCachedStore().Snapshot.Accounts, "recovered@example.com")
	if stillTOS == nil || stillTOS.LicenseStatus != "tos_violation" || stillTOS.AppealURL == "" {
		t.Fatalf("expected account to remain tos_violation when loadCodeAssist reports TOS_VIOLATION, got %+v", stillTOS)
	}

	// 2. Account is reactivated on Google side -> manual refresh clears TOS, generation source, error tier, bypass, plan_notice, and 429.
	healthyClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-1","paidTier":{"id":"g1-pro-tier"}}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-4-hydrogen-high":{"displayName":"Gemini 4 Hydrogen High","quotaInfo":{"remainingFraction":0.5,"resetTime":"2026-12-16T00:00:00Z"}}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{"groups":[{"displayName":"Gemini","buckets":[{"window":"weekly","remainingFraction":0.5}]}]}`
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(payload))}, nil
		}),
	}
	rec = GetCachedStore().ByID["recovered@example.com"]
	if err := RefreshGoogleQuota(context.Background(), healthyClient, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota recovery error: %v", err)
	}
	recovered := findSnapAccount(GetCachedStore().Snapshot.Accounts, "recovered@example.com")
	if recovered == nil || recovered.LicenseStatus != "ok" || recovered.Tier != "Paid Pro" || recovered.TierType != "Paid Pro" {
		t.Fatalf("expected healthy Paid Pro account, got %+v", recovered)
	}
	if recovered.ErrorBadge != "" || recovered.AppealURL != "" || recovered.ActionLabel != "" || recovered.UnhealthySource != "" || recovered.IsBypassed || recovered.PlanNotice != "" || recovered.RateLimitError != nil {
		t.Fatalf("expected all stale TOS/bypass/planNotice/429 fields cleared, got %+v", recovered)
	}

	// 3. Geo-blocked loadCodeAssist sets is_bypassed=true, and exhausted buckets set license_status=exhausted.
	geoExhaustedClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				return &http.Response{StatusCode: 403, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"status":"FAILED_PRECONDITION","message":"UNSUPPORTED_REGION"}}`))}, nil
			case "/v1internal:fetchAvailableModels":
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"models":{"gemini-3-flash":{"displayName":"Gemini 3 Flash","quotaInfo":{"remainingFraction":0,"resetTime":"2026-12-16T00:00:00Z"}}}}`))}, nil
			default:
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"groups":[{"displayName":"Gemini","buckets":[{"window":"5h","remainingFraction":0}]}]}`))}, nil
			}
		}),
	}
	rec = GetCachedStore().ByID["recovered@example.com"]
	if err := RefreshGoogleQuota(context.Background(), geoExhaustedClient, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota geo+exhausted error: %v", err)
	}
	afterGeo := findSnapAccount(GetCachedStore().Snapshot.Accounts, "recovered@example.com")
	if afterGeo == nil || !afterGeo.IsBypassed || afterGeo.LicenseStatus != "exhausted" {
		t.Fatalf("expected is_bypassed=true and license_status=exhausted, got %+v", afterGeo)
	}
}

func TestParseLoadCodeAssistPlansAndPlanUpgradeSync(t *testing.T) {
	dir := setupTempAccountsDir(t)
	accPath := filepath.Join(dir, sanitizeAccountFilename("planuser@example.com")+".json")
	doc := map[string]any{
		"email":     "planuser@example.com",
		"provider":  "google_oauth",
		"plan":      "Free",
		"tier":      "Free",
		"tier_type": "Free",
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	raw, _ := json.Marshal(doc)
	if err := os.WriteFile(accPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	// Verify tier mapping across Ultra, Ultra Lite, Pro, Plus, Free
	for _, tc := range []struct {
		json     string
		wantID   string
		wantPlan string
		wantType string
	}{
		{`{"paidTier":{"id":"g1-ultra-tier","description":"Google AI Ultra"}}`, "g1-ultra-tier", "Google AI Ultra", "Ultra"},
		{`{"paidTier":{"id":"g1-ultra-lite-tier","name":"Google AI Ultra Lite"}}`, "g1-ultra-lite-tier", "Google AI Ultra Lite", "Ultra Lite"},
		{`{"paidTier":{"id":"g1-pro-tier","description":"Google AI Pro"}}`, "g1-pro-tier", "Google AI Pro", "Paid Pro"},
		{`{"currentTier":{"id":"g1-plus-tier","name":"Google AI Plus"}}`, "g1-plus-tier", "Google AI Plus", "Plus"},
		{`{"currentTier":{"id":"free-tier","name":"Antigravity Starter Quota"}}`, "free-tier", "Antigravity Starter Quota", "Free"},
	} {
		tid, pn, tt := parseLoadCodeAssistPlan([]byte(tc.json))
		if tid != tc.wantID || pn != tc.wantPlan || tt != tc.wantType {
			t.Fatalf("parseLoadCodeAssistPlan(%s) = (%q,%q,%q), want (%q,%q,%q)", tc.json, tid, pn, tt, tc.wantID, tc.wantPlan, tc.wantType)
		}
	}

	// Simulate Free -> Google AI Pro upgrade even with a -disabled experimental model present in catalog.
	proClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-pro","paidTier":{"id":"g1-pro-tier","description":"Google AI Pro"}}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-4-hydrogen-high":{"displayName":"Gemini 4 Hydrogen High","quotaInfo":{"remainingFraction":0.9}},"exp-disabled":{"tagTitle":"Paid Pro","disabled":true}}}`
			default:
				payload = `{"groups":[{"displayName":"Gemini","buckets":[{"window":"weekly","remainingFraction":0.9}]}]}`
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(payload))}, nil
		}),
	}
	rec := GetCachedStore().ByID["planuser@example.com"]
	if err := RefreshGoogleQuota(context.Background(), proClient, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota upgrade error: %v", err)
	}
	upgraded := findSnapAccount(GetCachedStore().Snapshot.Accounts, "planuser@example.com")
	if upgraded == nil || upgraded.Plan != "Google AI Pro" || upgraded.TierID != "g1-pro-tier" || upgraded.TierType != "Paid Pro" || upgraded.Tier != "Paid Pro" {
		t.Fatalf("expected full upgrade sync to Google AI Pro, got %+v", upgraded)
	}
}

func TestG1TierTopLevelBucketsExtrasAndIneligibleFields(t *testing.T) {
	dir := setupTempAccountsDir(t)
	// Verify g1Tier parsing (object & string) and classifyCloudCodeModels paid model IDs.
	for _, tc := range []struct {
		json     string
		wantID   string
		wantType string
	}{
		{`{"g1Tier":{"id":"g1-pro-tier","name":"Google AI Pro"},"currentTier":{"id":"free-tier"}}`, "g1-pro-tier", "Paid Pro"},
		{`{"g1Tier":"G1_ULTRA_LITE_TIER"}`, "G1_ULTRA_LITE_TIER", "Ultra Lite"},
	} {
		tid, _, tt := parseLoadCodeAssistPlan([]byte(tc.json))
		if tid != tc.wantID || tt != tc.wantType {
			t.Fatalf("parseLoadCodeAssistPlan(%s) = (%q,%q), want (%q,%q)", tc.json, tid, tt, tc.wantID, tc.wantType)
		}
	}

	mTier, _, _, _ := classifyCloudCodeModels([]byte(`{"models":{"gemini-4-hydrogen-high":{"displayName":"Hydrogen High"}}}`))
	if mTier != "Paid Pro" {
		t.Fatalf("expected hydrogen high model to classify Paid Pro, got %q", mTier)
	}
	mTierOpus, _, _, _ := classifyCloudCodeModels([]byte(`{"models":{"claude-opus-5-5":{"displayName":"Claude Opus 5.5"}}}`))
	if mTierOpus != "Paid Pro" {
		t.Fatalf("expected claude-opus-5-5 to classify Paid Pro, got %q", mTierOpus)
	}

	// Verify RefreshGoogleQuota sends metadata.platform, parses g1Tier + LoadCodeAssist extras + top-level buckets + bankedResets/modelAvailabilities.
	em := "v240@example.com"
	accPath := filepath.Join(dir, sanitizeAccountFilename(em)+".json")
	doc := map[string]any{
		"email":    em,
		"provider": "google_oauth",
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	b, _ := json.Marshal(doc)
	if err := os.WriteFile(accPath, b, 0o600); err != nil {
		t.Fatal(err)
	}

	var seenPlatform string
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				rawReq, _ := io.ReadAll(r.Body)
				var body struct {
					Metadata struct {
						IDEType  string `json:"ideType"`
						Platform string `json:"platform"`
					} `json:"metadata"`
				}
				_ = json.Unmarshal(rawReq, &body)
				seenPlatform = body.Metadata.Platform
				payload = `{
					"cloudaicompanionProject":"proj-v240",
					"g1Tier":{"id":"g1-pro-tier","description":"Google AI Pro"},
					"gcpManaged":true,
					"isWorkspaceUser":true,
					"projectValidationError":{"message":"Project warning"},
					"availableCredits":[{"creditType":"AI_CREDITS","creditAmount":"100"}]
				}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"claude-opus-5-5":{"displayName":"Claude Opus 5.5"}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{
					"buckets":[
						{"family":"gemini","window":"5h","remainingFraction":0.65,"displayName":"Five Hour Limit"},
						{"modelOrAlias":{"model":"claude-opus-5-5"},"window":"weekly","remainingFraction":0.80}
					],
					"bankedResets":[{"family":"claude","remaining":2}],
					"modelAvailabilities":{"claude-opus-5-5":{"available":true}}
				}`
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(payload))}, nil
		}),
	}
	rec := GetCachedStore().ByID[em]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota v2.40.0 error: %v", err)
	}
	if seenPlatform == "" || seenPlatform == "PLATFORM_UNSPECIFIED" {
		t.Fatalf("expected concrete CloudCode platform metadata, got %q", seenPlatform)
	}
	rawSaved, err := os.ReadFile(accPath)
	if err != nil {
		t.Fatal(err)
	}
	var saved map[string]any
	if err := json.Unmarshal(rawSaved, &saved); err != nil {
		t.Fatal(err)
	}
	if saved["tier_type"] != "Paid Pro" || saved["gcp_managed"] != true || saved["is_workspace_user"] != true || saved["project_validation_error"] != "Project warning" {
		t.Fatalf("unexpected saved v2.40.0 loadCodeAssist fields: %+v", saved)
	}
	if saved["available_credits"] == nil || saved["banked_resets"] == nil || saved["model_availabilities"] == nil {
		t.Fatalf("expected available_credits, banked_resets, model_availabilities persisted: %+v", saved)
	}
	snap := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if snap == nil || len(snap.Quotas) != 2 {
		t.Fatalf("expected 2 top-level buckets parsed, got %+v", snap)
	}

	// Verify IneligibleTier validationErrorMessage + validationUrlLinkText + validationLearnMoreUrl.
	verifyEm := "verifyv240@example.com"
	verifyPath := filepath.Join(dir, sanitizeAccountFilename(verifyEm)+".json")
	doc["email"] = verifyEm
	vb, _ := json.Marshal(doc)
	if err := os.WriteFile(verifyPath, vb, 0o600); err != nil {
		t.Fatal(err)
	}
	InvalidateCache()
	verifyClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","validationErrorMessage":"Phone verification needed","validationUrlLinkText":"Verify Now","validationLearnMoreUrl":"https://accounts.google.com/learnmore"}]}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{}}`
			default:
				payload = `{}`
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(payload))}, nil
		}),
	}
	if err := RefreshGoogleQuota(context.Background(), verifyClient, GetCachedStore().ByID[verifyEm], true); err != nil {
		t.Fatalf("RefreshGoogleQuota verify error: %v", err)
	}
	InvalidateCache()
	vSnap := findSnapAccount(GetCachedStore().Snapshot.Accounts, verifyEm)
	if vSnap == nil || vSnap.LicenseStatus != "verify_required" || vSnap.ActionLabel != "Verify Now" || vSnap.VerifyURL != "https://accounts.google.com/learnmore" || vSnap.LicenseMessage != "Phone verification needed" {
		t.Fatalf("unexpected v2.40.0 IneligibleTier result: %+v", vSnap)
	}
}

func TestTOSViolationDoesNotFlickerOnMetadata200AndProbesOnManualRefresh(t *testing.T) {
	dir := setupTempAccountsDir(t)
	em := "tosflicker@example.com"
	accPath := filepath.Join(dir, sanitizeAccountFilename(em)+".json")
	futureUntil := time.Now().Add(4 * time.Hour).UTC().Format(time.RFC3339)
	doc := map[string]any{
		"email":            em,
		"provider":         "google_oauth",
		"license_status":   "tos_violation",
		"license_message":  "This service has been disabled in this account for violation of Terms of Service.",
		"error_badge":      "TOS DISABLED",
		"reason_code":      "TOS_VIOLATION",
		"appeal_url":       "https://antigravity.google.com/appeal",
		"action_url":       "https://antigravity.google.com/appeal",
		"action_label":     "Submit Appeal",
		"unhealthy_source": "runtime_proxy",
		"unhealthy_at":     time.Now().Add(-2 * time.Minute).UTC().Format(time.RFC3339),
		"unhealthy_until":  futureUntil,
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	b, _ := json.Marshal(doc)
	if err := os.WriteFile(accPath, b, 0o600); err != nil {
		t.Fatal(err)
	}

	var probeCalls int
	probeTOS := true
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"cloudaicompanionProject":"aicode-consumers","paidTier":{"id":"g1-pro-tier"}}`))}, nil
			case "/v1internal:fetchAvailableModels":
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"models":{"gemini-2.5-flash":{"displayName":"Gemini 2.5 Flash"}}}`))}, nil
			case "/v1internal:retrieveUserQuotaSummary":
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"groups":[{"displayName":"Gemini","buckets":[{"window":"weekly","remainingFraction":1}]}]}`))}, nil
			case "/v1internal:generateContent":
				probeCalls++
				if probeTOS {
					return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader(`{"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service."}}`))}, nil
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"response":{}}`))}, nil
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{}`))}, nil
		}),
	}

	// 1. Background refresh (force=false) must NOT clear unexpired tos_violation and should NOT invoke generateContent probe.
	rec := GetCachedStore().ByID[em]
	if err := RefreshGoogleQuota(context.Background(), client, rec, false); err != nil {
		t.Fatalf("background refresh failed: %v", err)
	}
	if probeCalls != 0 {
		t.Fatalf("expected 0 generation probes on background refresh, got %d", probeCalls)
	}
	snap1 := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if snap1 == nil || snap1.LicenseStatus != "tos_violation" {
		t.Fatalf("expected tos_violation preserved on background refresh, got %+v", snap1)
	}

	// 2. Manual refresh (force=true) probes generateContent; while 403 TOS persists, tos_violation stays locked.
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("manual refresh failed: %v", err)
	}
	if probeCalls != 1 {
		t.Fatalf("expected 1 generation probe on manual refresh, got %d", probeCalls)
	}
	snap2 := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if snap2 == nil || snap2.LicenseStatus != "tos_violation" {
		t.Fatalf("expected tos_violation preserved when probe returns 403 TOS, got %+v", snap2)
	}

	// 3. When Google unbans account and manual probe returns 200, tos_violation clears cleanly.
	probeTOS = false
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("manual unban refresh failed: %v", err)
	}
	snap3 := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if snap3 == nil || snap3.LicenseStatus != "ok" {
		t.Fatalf("expected tos_violation cleared when probe succeeds, got %+v", snap3)
	}
}

func TestArgonModelsShareGeminiQuotaFamily(t *testing.T) {
	raw := []byte(`{
		"models": {
			"gemini-4-hydrogen-high": {"displayName": "Gemini 4 Hydrogen (High)", "quotaInfo": {"remainingFraction": 0.90, "resetTime": "2026-12-20T00:00:00Z"}},
			"gemini-pro-orchestrator-argon": {"displayName": "Orchestrator (Argon)", "quotaInfo": {"remainingFraction": 0.40, "resetTime": "2026-12-20T00:00:00Z"}},
			"claude-sonnet-5-5-high": {"displayName": "Claude Sonnet 5.5 (High)", "quotaInfo": {"remainingFraction": 0.80, "resetTime": "2026-12-20T00:00:00Z"}}
		}
	}`)
	_, _, _, buckets := classifyCloudCodeModels(raw)
	if len(buckets) != 2 {
		t.Fatalf("expected only gemini and claude buckets (no synthetic argon bucket), got %+v", buckets)
	}
	for _, b := range buckets {
		if b.Family == "argon" {
			t.Fatalf("unexpected synthetic argon quota bucket: %+v", buckets)
		}
	}
	if fam := inferBucketFamilyFromText("Gemini 4 Argon"); fam != "gemini" {
		t.Fatalf("expected Argon mapped to gemini quota family, got %q", fam)
	}
}

func TestGeoBlockedAccountRemainsEligibleAndWarmsUp(t *testing.T) {
	dir := setupTempAccountsDir(t)
	em := "geotest@example.com"
	accPath := filepath.Join(dir, sanitizeAccountFilename(em)+".json")
	geoDoc, _ := json.Marshal(map[string]any{
		"email":          em,
		"provider":       "google_oauth",
		"license_status": "ok",
		"token": map[string]any{
			"access_token":  "tok-geo",
			"refresh_token": "rt-geo",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	})
	_ = os.WriteFile(accPath, geoDoc, 0o600)
	InvalidateCache()

	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","reasonMessage":"not available in your location"}]}`))}, nil
			case "/v1internal:fetchAvailableModels", "/v1internal:retrieveUserQuotaSummary":
				return &http.Response{StatusCode: 403, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"status":"FAILED_PRECONDITION","message":"UNSUPPORTED_REGION"}}`))}, nil
			default:
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{}`))}, nil
			}
		}),
	}

	// 1. warmUpGoogleCodeAssist sets is_bypassed=true on UNSUPPORTED_LOCATION.
	warmUpGoogleCodeAssist(context.Background(), client, em, "tok-geo")
	InvalidateCache()
	afterWarm := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if afterWarm == nil || !afterWarm.IsBypassed {
		t.Fatalf("expected is_bypassed=true after warmUpGoogleCodeAssist, got %+v", afterWarm)
	}

	// 2. RefreshGoogleQuota keeps IsBypassed=true, LicenseStatus=ok, and IsAccountEligible=true when quota returns 403 google_blocked.
	rec := GetCachedStore().ByID[em]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota failed: %v", err)
	}
	afterRefresh := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if afterRefresh == nil || !afterRefresh.IsBypassed || afterRefresh.LicenseStatus != "ok" || !IsAccountEligible(*afterRefresh) {
		t.Fatalf("expected geo-blocked account to stay eligible and bypassed, got %+v", afterRefresh)
	}
}

func TestGeoBlockClassificationAndWarmUpHTTPBypass(t *testing.T) {
	// Every geo reason code language_server emits must classify as google_blocked,
	// while TOS/verification keep precedence over region markers.
	for _, body := range []string{
		`{"error":{"status":"FAILED_PRECONDITION","message":"UNSUPPORTED_LOCATION"}}`,
		`{"error":{"status":"UNKNOWN_LOCATION"}}`,
		`{"error":{"status":"UNKNOWN_LOCATION"}}`,
		`{"error":{"message":"RESTRICTED_NETWORK"}}`,
		`{"error":{"message":"country_not_supported"}}`,
		`{"error":{"message":"location_not_supported"}}`,
	} {
		if dec := ClassifyGoogleHTTPStatus(http.StatusForbidden, []byte(body)); dec.Reason != "google_blocked" {
			t.Fatalf("expected google_blocked for %s, got %+v", body, dec)
		}
	}
	if dec := ClassifyGoogleHTTPStatus(http.StatusForbidden, []byte(`{"error":{"message":"UNSUPPORTED_LOCATION tos_violation"}}`)); dec.Reason != "tos_violation" {
		t.Fatalf("expected tos_violation precedence over geo markers, got %+v", dec)
	}

	dir := setupTempAccountsDir(t)
	em := "geologin@example.com"
	doc, _ := json.Marshal(map[string]any{
		"email":    em,
		"provider": "google_oauth",
		"token": map[string]any{
			"access_token":  "tok-geo",
			"refresh_token": "rt-geo",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	})
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(em)+".json"), doc, 0o600); err != nil {
		t.Fatal(err)
	}
	InvalidateCache()

	// A 403 UNSUPPORTED_LOCATION at login must persist the bypass, not return early.
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 403, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"error":{"status":"FAILED_PRECONDITION","message":"UNSUPPORTED_LOCATION"}}`))}, nil
	})}
	warmUpGoogleCodeAssist(context.Background(), client, em, "tok-geo")
	InvalidateCache()
	afterWarm := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if afterWarm == nil || !afterWarm.IsBypassed || afterWarm.LicenseStatus != "ok" {
		t.Fatalf("expected 403 geo warm-up to set bypass + ok license, got %+v", afterWarm)
	}

	// A TOS restriction stored earlier must survive a later geo bypass.
	mutateAccountDoc(em, func(d map[string]any) bool {
		d["license_status"] = "tos_violation"
		d["reason_code"] = "TOS_VIOLATION"
		return true
	})
	mutateAccountDoc(em, applyGeoBypassInDoc)
	InvalidateCache()
	afterTOS := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if afterTOS == nil || afterTOS.LicenseStatus != "tos_violation" || !afterTOS.IsBypassed {
		t.Fatalf("expected tos_violation preserved alongside bypass, got %+v", afterTOS)
	}
}

func TestConsumerAuthMethodSendsAccountTrackHeaderForPaidTier(t *testing.T) {
	dir := setupTempAccountsDir(t)
	em := "consumerpro@example.com"
	doc, _ := json.Marshal(map[string]any{
		"email":       em,
		"provider":    "google_oauth",
		"auth_method": "consumer",
		"token": map[string]any{
			"access_token":  "tok-consumer",
			"refresh_token": "rt-consumer",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	})
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(em)+".json"), doc, 0o600); err != nil {
		t.Fatal(err)
	}
	InvalidateCache()

	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		hasTrack := strings.EqualFold(r.Header.Get("X-Aicode-Account-Track"), "consumer")
		switch r.URL.Path {
		case "/v1internal:loadCodeAssist":
			if !hasTrack {
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"ineligibleTiers":[{"reasonCode":"GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT","tierId":"free-tier"}]}`))}, nil
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"currentTier":{"id":"free-tier"},"paidTier":{"id":"g1-pro-tier","name":"Google AI Pro"},"cloudaicompanionProject":"proj-pro"}`))}, nil
		case "/v1internal:fetchAvailableModels":
			if !hasTrack {
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"models":{"gemini-2.5-flash":{"displayName":"Gemini 2.5 Flash"}}}`))}, nil
			}
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"models":{"claude-opus-5-5-high":{"displayName":"Claude Opus 5.5 (High)"}}}`))}, nil
		default:
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"buckets":[]}`))}, nil
		}
	})}

	rec := GetCachedStore().ByID[em]
	if !NeedsConsumerAccountTrack(rec) {
		t.Fatalf("expected NeedsConsumerAccountTrack=true for auth_method=consumer")
	}
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota failed: %v", err)
	}
	got := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if got == nil || got.Tier != "Paid Pro" || got.ModelCount != 1 {
		t.Fatalf("expected Paid Pro with 1 paid model when X-Aicode-Account-Track=consumer is sent, got %+v", got)
	}
}

func TestEdgeHTML403DoesNotPoisonAccountAndClearsTransientHTTPError(t *testing.T) {
	dir := setupTempAccountsDir(t)
	em := "edge403@example.com"
	doc, _ := json.Marshal(map[string]any{
		"email":          em,
		"provider":       "google_oauth",
		"tier":           "Paid Pro",
		"tier_type":      "Paid Pro",
		"license_status": "ok",
		"token":          map[string]any{"access_token": "ya29.edge", "refresh_token": "1//r", "expiry_timestamp": time.Now().Add(time.Hour).Unix()},
	})
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(em)+".json"), doc, 0o600); err != nil {
		t.Fatal(err)
	}
	// Also write one previously poisoned account + one real TOS account to verify ClearTransientHTTPErrors precision.
	staleDoc, _ := json.Marshal(map[string]any{
		"email": "stalehttp@example.com", "provider": "google_oauth", "license_status": "http_error", "unhealthy_source": "quota",
	})
	_ = os.WriteFile(filepath.Join(dir, "stalehttp_example_com.json"), staleDoc, 0o600)
	tosDoc, _ := json.Marshal(map[string]any{
		"email": "tos@example.com", "provider": "google_oauth", "license_status": "tos_violation", "reason_code": "TOS_VIOLATION",
	})
	_ = os.WriteFile(filepath.Join(dir, "tos_example_com.json"), tosDoc, 0o600)
	InvalidateCache()

	html403 := `<!DOCTYPE html><html lang=en><title>Error 403 (Forbidden)!!1</title><p>Your client does not have permission to get URL /v1internal from this server.`
	if !IsUpstreamProxyOrEdgeBlock(http.StatusForbidden, []byte(html403)) {
		t.Fatal("expected IsUpstreamProxyOrEdgeBlock=true for Google Edge HTML 403")
	}
	if IsUpstreamProxyOrEdgeBlock(http.StatusForbidden, []byte(`{"error":{"status":"PERMISSION_DENIED","message":"Terms of Service violation"}}`)) {
		t.Fatal("expected IsUpstreamProxyOrEdgeBlock=false for JSON TOS_VIOLATION")
	}

	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusForbidden,
			Header:     http.Header{"Content-Type": []string{"text/html; charset=UTF-8"}},
			Body:       io.NopCloser(strings.NewReader(html403)),
		}, nil
	})}
	rec := GetCachedStore().ByID[em]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota failed: %v", err)
	}
	got := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if got == nil || (got.LicenseStatus != "" && got.LicenseStatus != "ok") {
		t.Fatalf("expected HTML 403 edge block NOT to mark account unhealthy, got %+v", got)
	}

	if cleared := ClearTransientHTTPErrors(); cleared != 1 {
		t.Fatalf("expected ClearTransientHTTPErrors to clear 1 account, got %d", cleared)
	}
	staleAfter := findSnapAccount(GetCachedStore().Snapshot.Accounts, "stalehttp@example.com")
	tosAfter := findSnapAccount(GetCachedStore().Snapshot.Accounts, "tos@example.com")
	if staleAfter == nil || staleAfter.LicenseStatus != "ok" {
		t.Fatalf("expected stalehttp to recover to ok, got %+v", staleAfter)
	}
	if tosAfter == nil || tosAfter.LicenseStatus != "tos_violation" {
		t.Fatalf("expected tos account to preserve tos_violation, got %+v", tosAfter)
	}
}

func TestImageQuotaFamilyParsedAndPreserved(t *testing.T) {
	dir := setupTempAccountsDir(t)
	em := "imagequota@example.com"
	rawDoc, _ := json.Marshal(map[string]any{
		"email":          em,
		"provider":       "google_oauth",
		"license_status": "ok",
		"token": map[string]any{
			"access_token":     "ya29.img",
			"refresh_token":    "1//img",
			"expiry_timestamp": time.Now().Add(time.Hour).Unix(),
		},
	})
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(em)+".json"), rawDoc, 0o600); err != nil {
		t.Fatal(err)
	}
	InvalidateCache()

	if fam := quotaFamilyForModel("gemini-nano-banana-3"); fam != "image" {
		t.Fatalf("quotaFamilyForModel(nano-banana) = %q, want image", fam)
	}
	if fam := quotaFamilyForModel("gemini-3.1-flash-image"); fam != "image" {
		t.Fatalf("quotaFamilyForModel(3.1-flash-image) = %q, want image", fam)
	}
	if fam := quotaFamilyForModel("gemini-2.5-flash"); fam != "gemini" {
		t.Fatalf("quotaFamilyForModel(2.5-flash) = %q, want gemini", fam)
	}

	modelsJSON := `{
		"models": {
			"gemini-2.5-flash": {"quotaInfo": {"remainingFraction": 0.9, "resetTime": "2099-01-01T00:00:00Z"}},
			"claude-sonnet-4-6": {"quotaInfo": {"remainingFraction": 0.8, "resetTime": "2099-01-01T00:00:00Z"}},
			"gemini-nano-banana-3": {"quotaInfo": {"remainingFraction": 0.25, "resetTime": "2099-01-02T00:00:00Z"}},
			"gemini-3.1-flash-image": {"quotaInfo": {"remainingFraction": 0.25, "resetTime": "2099-01-02T00:00:00Z"}}
		}
	}`
	buckets := ParseModelsToQuotaBuckets(gjson.Parse(modelsJSON).Get("models"))
	byFam := map[string]QuotaBucket{}
	for _, b := range buckets {
		byFam[b.Family] = b
	}
	if byFam["image"].Percent != 25 || byFam["gemini"].Percent != 90 || byFam["claude"].Percent != 80 {
		t.Fatalf("expected independent image=25 gemini=90 claude=80 buckets, got %+v", byFam)
	}

	accZeroImg := Account{
		Email: em,
		Quotas: []QuotaBucket{
			{Family: "gemini", Fraction: 0.9, Percent: 90},
			{Family: "image", Fraction: 0, Percent: 0},
		},
	}
	if !IsModelFamilyExhausted(accZeroImg, "gemini-nano-banana-3") || IsModelFamilyExhausted(accZeroImg, "gemini-2.5-flash") {
		t.Fatalf("expected 0%% image exhausted independently from 90%% gemini")
	}

	// Verify RefreshGoogleQuota retains image quota when retrieveUserQuotaSummary omits image group.
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.URL.Path {
		case "/v1internal:loadCodeAssist":
			body = `{"cloudaicompanionProject":"proj-img","currentTier":{"id":"free-tier","name":"Free"}}`
		case "/v1internal:fetchAvailableModels":
			body = modelsJSON
		default:
			body = `{"groups":[{"displayName":"Gemini","buckets":[{"window":"5h","remainingFraction":0.9}]},{"displayName":"Claude","buckets":[{"window":"5h","remainingFraction":0.8}]}]}`
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	rec := GetCachedStore().ByID[em]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota: %v", err)
	}
	got := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if got == nil {
		t.Fatalf("account missing after refresh")
	}
	foundImage := false
	for _, q := range got.Quotas {
		if q.Family == "image" && q.Percent == 25 {
			foundImage = true
		}
	}
	if !foundImage {
		t.Fatalf("expected image=25%% preserved after RefreshGoogleQuota, got %+v", got.Quotas)
	}
}

func TestTOSViolationStickyAfterUnhealthyUntilExpiry(t *testing.T) {
	dir := setupTempAccountsDir(t)
	em := "tos-sticky@example.com"
	expiredUntil := time.Now().Add(-2 * time.Hour).UTC().Format(time.RFC3339)
	doc := map[string]any{
		"email":            em,
		"provider":         "google_oauth",
		"license_status":   "tos_violation",
		"license_message":  "This service has been disabled in this account for violation of Terms of Service.",
		"error_badge":      "TOS DISABLED",
		"reason_code":      "TOS_VIOLATION",
		"appeal_url":       "https://antigravity.google.com/appeal",
		"action_url":       "https://antigravity.google.com/appeal",
		"action_label":     "Submit Appeal",
		"tier":             "Paid Pro",
		"tier_type":        "Paid Pro",
		"unhealthy_source": "quota",
		"unhealthy_at":     time.Now().Add(-8 * time.Hour).UTC().Format(time.RFC3339),
		"unhealthy_until":  expiredUntil,
		"quotas":           []map[string]any{{"family": "gemini", "window": "5h", "fraction": 0.9, "percent": 90}},
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	raw, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(em)+".json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	diskAcc := findSnapAccount(ReadDiskSnapshot().Accounts, em)
	if diskAcc == nil || diskAcc.LicenseStatus != "tos_violation" || diskAcc.ErrorBadge != "TOS DISABLED" || diskAcc.AppealURL == "" {
		t.Fatalf("expected ReadDiskSnapshot to keep sticky tos_violation after UnhealthyUntil expiry, got %+v", diskAcc)
	}
	cachedAcc := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if cachedAcc == nil || cachedAcc.LicenseStatus != "tos_violation" || cachedAcc.ErrorBadge != "TOS DISABLED" {
		t.Fatalf("expected GetCachedStore to keep sticky tos_violation after UnhealthyUntil expiry, got %+v", cachedAcc)
	}
	if IsAccountEligible(*diskAcc) {
		t.Fatalf("expected IsAccountEligible=false for expired-cooldown tos_violation account")
	}

	// Non-200 probe (e.g. HTTP 503 or non-TOS edge 403) must NOT clear tos_violation.
	for _, probeStatus := range []int{http.StatusServiceUnavailable, http.StatusForbidden} {
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			status := http.StatusOK
			body := `{}`
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				body = `{"cloudaicompanionProject":"proj-1","paidTier":{"id":"g1-pro-tier"}}`
			case "/v1internal:fetchAvailableModels":
				body = `{"models":{"gemini-2.5-flash":{"displayName":"Gemini 2.5 Flash"}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				body = `{"groups":[{"displayName":"Gemini","buckets":[{"window":"5h","remainingFraction":0.9}]}]}`
			case "/v1internal:generateContent":
				status = probeStatus
				body = `<html>Error</html>`
			}
			return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
		})}
		rec := GetCachedStore().ByID[em]
		if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
			t.Fatalf("RefreshGoogleQuota probe=%d: %v", probeStatus, err)
		}
		after := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
		if after == nil || after.LicenseStatus != "tos_violation" || after.ErrorBadge != "TOS DISABLED" {
			t.Fatalf("expected probe=%d to preserve tos_violation, got %+v", probeStatus, after)
		}
	}
}
