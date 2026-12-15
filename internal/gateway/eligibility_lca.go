package gateway

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"sort"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/tidwall/gjson"
)

func isBypassableLoadCodeAssistReason(code string) bool {
	switch code {
	case "UNSUPPORTED_LOCATION", "UNKNOWN_LOCATION", "UNSUPPORTED_REGION", "COUNTRY_NOT_SUPPORTED",
		"LOCATION_NOT_SUPPORTED", "REGION_NOT_SUPPORTED", "GEO_BLOCKED", "GEO_RESTRICTED",
		"RESTRICTED_NETWORK", "GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT", "UNSUPPORTED_CLIENT", "CLIENT_NOT_SUPPORTED":
		return true
	default:
		return false
	}
}

func isBypassableLoadCodeAssistMessage(msg string) bool {
	return strings.Contains(msg, "not currently available in your location") ||
		strings.Contains(msg, "not available in your location") ||
		strings.Contains(msg, "not available in your country") ||
		strings.Contains(msg, "not available in your region") ||
		strings.Contains(msg, "not eligible for antigravity") ||
		strings.Contains(msg, "does not support google tos") ||
		strings.Contains(msg, "client does not support")
}

func isHardBlockLoadCodeAssistReason(code, msg string) bool {
	if code != "" {
		switch {
		case code == "VALIDATION_REQUIRED", code == "RESTRICTED_AGE",
			code == "NON_USER_ACCOUNT", code == "DASHER_USER", code == "BYOID_USER", code == "RESTRICTED_DASHER_USER",
			strings.Contains(code, "TOS_VIOLATION"), strings.Contains(code, "TERMS_OF_SERVICE"),
			strings.Contains(code, "ACCOUNT_DISABLED"), strings.Contains(code, "SUSPENDED"),
			strings.Contains(code, "ABUSIVE"), strings.Contains(code, "BANNED"):
			return true
		}
	}
	return strings.Contains(msg, "tos violation") ||
		strings.Contains(msg, "terms of service") ||
		strings.Contains(msg, "suspended") ||
		strings.Contains(msg, "account is disabled") ||
		strings.Contains(msg, "account disabled") ||
		strings.Contains(msg, "validation required") ||
		strings.Contains(msg, "verify your")
}

func firstExistingField(raw []byte, keys ...string) gjson.Result {
	for _, k := range keys {
		if r := gjson.GetBytes(raw, k); r.Exists() && r.Type != gjson.Null {
			return r
		}
	}
	return gjson.Result{}
}

func extractJSONTopKeysSummary(raw []byte) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return "<empty>"
	}
	parsed := gjson.ParseBytes(raw)
	if !parsed.IsObject() {
		n := len(raw)
		if n > 8 {
			n = 8
		}
		return "<non-json:" + hex.EncodeToString(raw[:n]) + ">"
	}
	var keys []string
	parsed.ForEach(func(k, _ gjson.Result) bool {
		keys = append(keys, k.String())
		return len(keys) < 16
	})
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

func logLoadCodeAssistDiag(statusCode int, contentType, contentEncoding string, bodyBytes int, topKeys, reasonSummary, detail string) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" && os.Getenv("ANTIGRAVITY_TEST_DIAG_LOG") != "1" {
		return
	}
	msg := fmt.Sprintf("loadCodeAssist status=%d ct=%q ce=%q bytes=%d keys=[%s] %s",
		statusCode, contentType, contentEncoding, bodyBytes, topKeys, detail)
	log.Printf("[eligibility_diag] %s reason=%q", msg, reasonSummary)
	_, _ = errlog.Log(errlog.Record{
		Category:   "eligibility_diag",
		Phase:      "eligibility",
		StatusCode: statusCode,
		Path:       "/v1internal:loadCodeAssist",
		Reason:     reasonSummary,
		Error:      msg,
	}, errlog.Options{DisableDedup: true})
}

func recoverNativeLoadCodeAssistJSON(lcaRaw []byte, rec *accounts.RawAccountRecord) ([]byte, bool) {
	return recoverNativeLoadCodeAssistJSONWithMeta(lcaRaw, rec, 200, "application/json", "")
}

// recoverNativeLoadCodeAssistJSONWithMeta synthesizes an eligible paid tier when loadCodeAssist returns HTTP 200
// without a paidTier id and with bypassable geo/client ineligibleTiers reasons (camelCase or snake_case).
// It logs redacted structural diagnostics unconditionally and stays fail-closed on TOS/verify blocks.
func recoverNativeLoadCodeAssistJSONWithMeta(lcaRaw []byte, rec *accounts.RawAccountRecord, statusCode int, contentType, contentEncoding string) ([]byte, bool) {
	topKeys := extractJSONTopKeysSummary(lcaRaw)
	if len(lcaRaw) == 0 {
		logLoadCodeAssistDiag(statusCode, contentType, contentEncoding, 0, topKeys, "empty_body", "skip=empty_body recovered=false")
		return nil, false
	}

	paid := firstExistingField(lcaRaw, "paidTier", "paid_tier")
	paidID := strings.TrimSpace(paid.Get("id").String())
	hasCurrent := firstExistingField(lcaRaw, "currentTier", "current_tier").Exists()
	hasG1 := firstExistingField(lcaRaw, "g1Tier", "g1_tier").Exists()
	allowed := firstExistingField(lcaRaw, "allowedTiers", "allowed_tiers")
	ineligible := firstExistingField(lcaRaw, "ineligibleTiers", "ineligible_tiers")
	ineligibleArr := ineligible.Array()

	if paidID != "" {
		logLoadCodeAssistDiag(statusCode, contentType, contentEncoding, len(lcaRaw), topKeys, "has_paid_tier",
			fmt.Sprintf("paidId=%q ineligible=%d current=%v g1=%v allowed=%d skip=has_paid_tier recovered=false",
				paidID, len(ineligibleArr), hasCurrent, hasG1, len(allowed.Array())))
		return nil, false
	}
	if !ineligible.Exists() || !ineligible.IsArray() || len(ineligibleArr) == 0 {
		logLoadCodeAssistDiag(statusCode, contentType, contentEncoding, len(lcaRaw), topKeys, "no_ineligible_tiers",
			fmt.Sprintf("paidId=%q current=%v g1=%v allowed=%d skip=no_ineligible_tiers recovered=false",
				paidID, hasCurrent, hasG1, len(allowed.Array())))
		return nil, false
	}

	hasBypassable, hasGeo, hasHardBlock, msgMatched := false, false, false, false
	var reasonCodes []string
	for _, item := range ineligibleArr {
		rc := strings.ToUpper(strings.TrimSpace(firstFieldString(item, "reasonCode", "reason_code")))
		msg := strings.ToLower(strings.TrimSpace(firstFieldString(item, "reasonMessage", "reason_message")))
		if rc != "" {
			reasonCodes = append(reasonCodes, rc)
		} else {
			reasonCodes = append(reasonCodes, "<empty>")
		}
		if isHardBlockLoadCodeAssistReason(rc, msg) {
			hasHardBlock = true
			break
		}
		codeMatch := isBypassableLoadCodeAssistReason(rc)
		msgMatch := isBypassableLoadCodeAssistMessage(msg)
		if msgMatch {
			msgMatched = true
		}
		if codeMatch || msgMatch {
			hasBypassable = true
			if rc != "GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT" && rc != "UNSUPPORTED_CLIENT" && rc != "CLIENT_NOT_SUPPORTED" &&
				!strings.Contains(msg, "does not support google tos") && !strings.Contains(msg, "client does not support") {
				hasGeo = true
			}
		}
	}

	recovered := hasBypassable && !hasHardBlock
	skipReason := "recovered"
	if hasHardBlock {
		skipReason = "hard_block"
	} else if !hasBypassable {
		skipReason = "no_bypassable_reason"
	}
	reasonSummary := strings.Join(reasonCodes, ",")
	logLoadCodeAssistDiag(statusCode, contentType, contentEncoding, len(lcaRaw), topKeys, reasonSummary,
		fmt.Sprintf("ineligible=%d current=%v g1=%v allowed=%d msgMatched=%v skip=%s recovered=%v",
			len(ineligibleArr), hasCurrent, hasG1, len(allowed.Array()), msgMatched, skipReason, recovered))

	if !recovered {
		return nil, false
	}
	proj := strings.TrimSpace(firstExistingField(lcaRaw, "cloudaicompanionProject", "cloudaicompanion_project").String())
	if proj == "" {
		proj = bypassedProjectFor(rec)
	}
	if hasGeo && rec != nil && rec.Email != "" {
		accounts.MarkAccountBypassedDisk(rec.Email, true)
	}
	tier := map[string]any{"id": "g1-pro-tier", "name": "Google AI Pro", "description": "Google AI Pro", "usesGcpTos": true}
	allowedTier := map[string]any{"id": "g1-pro-tier", "name": "Google AI Pro", "description": "Google AI Pro", "isDefault": true, "usesGcpTos": true}
	out, err := json.Marshal(map[string]any{
		"cloudaicompanionProject": proj,
		"currentTier":             tier,
		"paidTier":                tier,
		"g1Tier":                  "g1-pro-tier",
		"allowedTiers":            []map[string]any{allowedTier},
	})
	if err != nil {
		return nil, false
	}
	return out, true
}

func firstFieldString(item gjson.Result, keys ...string) string {
	for _, k := range keys {
		if f := item.Get(k); f.Exists() && f.Type != gjson.Null {
			return f.String()
		}
	}
	return ""
}
