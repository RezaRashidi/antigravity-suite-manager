package accounts

import (
	"encoding/json"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/tidwall/gjson"
)

// HealthDecision classifies an upstream HTTP error for persistent health & failover tracking.
type HealthDecision struct {
	Reason      string
	ReasonCode  string
	ErrorBadge  string
	Message     string
	VerifyURL   string
	AppealURL   string
	ActionURL   string
	ActionLabel string
	Cooldown    time.Duration
	Retryable   bool
	AuthFailed  bool
}

var (
	reVerifyURL = regexp.MustCompile(`https://accounts\.google\.com/[^\s"'<>]+`)
	reAnyURL    = regexp.MustCompile(`https://[^\s"'<>]+`)
)

// ClassifyGoogleHTTPStatus inspects status codes & CloudCode error JSON for health/verify/429 tracking.
func ClassifyGoogleHTTPStatus(status int, body []byte) HealthDecision {
	txt := string(body)
	low := strings.ToLower(txt)
	msg := strings.TrimSpace(gjson.GetBytes(body, "error.message").String())
	if msg == "" {
		msg = strings.TrimSpace(gjson.GetBytes(body, "message").String())
	}
	reasonStr := strings.TrimSpace(gjson.GetBytes(body, "error.details.0.reason").String())
	if reasonStr == "" {
		reasonStr = strings.TrimSpace(gjson.GetBytes(body, "error.status").String())
	}
	vURL := ""
	gjson.GetBytes(body, "error.details").ForEach(func(_, item gjson.Result) bool {
		for _, k := range []string{"metadata.validation_url", "metadata.validationUrl", "metadata.verify_url", "metadata.appeal_url"} {
			if u := strings.TrimSpace(item.Get(k).String()); u != "" && vURL == "" {
				vURL = u
			}
		}
		return true
	})
	if vURL == "" {
		if m := reVerifyURL.FindString(txt); m != "" {
			vURL = m
		}
	}

	switch {
	case status == http.StatusUnauthorized:
		return HealthDecision{Reason: "auth_failed", ReasonCode: "HTTP_401", ErrorBadge: "401", Message: "OAuth unauthorized or expired", Cooldown: 5 * time.Minute, Retryable: true, AuthFailed: true}
	case status == http.StatusTooManyRequests:
		return HealthDecision{Reason: "rate_limited", ReasonCode: "HTTP_429", ErrorBadge: "429", Message: nonEmptyOr(msg, "Resource exhausted (HTTP 429)"), Cooldown: 60 * time.Second, Retryable: true}
	case strings.Contains(low, "tos_violation") || strings.Contains(low, "terms of service"):
		return HealthDecision{Reason: "tos_violation", ReasonCode: "TOS_VIOLATION", ErrorBadge: "TOS", Message: nonEmptyOr(msg, "Account flagged for ToS violation"), AppealURL: vURL, ActionURL: vURL, Cooldown: 6 * time.Hour, Retryable: true}
	case strings.Contains(low, "validation_required") || strings.Contains(low, "verify") && strings.Contains(low, "accounts.google.com"):
		return HealthDecision{Reason: "verify_required", ReasonCode: nonEmptyOr(reasonStr, "VALIDATION_REQUIRED"), ErrorBadge: "VERIFY", Message: nonEmptyOr(msg, "Verification required"), VerifyURL: nonEmptyOr(vURL, "https://accounts.google.com/ServiceLogin"), Cooldown: 30 * time.Minute, Retryable: true}
	case strings.Contains(low, "subscription_required") || strings.Contains(low, "no_license") || (status == http.StatusForbidden && strings.Contains(low, "license")):
		return HealthDecision{Reason: "no_license", ReasonCode: nonEmptyOr(reasonStr, "NO_LICENSE"), ErrorBadge: "NO_PLAN", Message: nonEmptyOr(msg, "No active plan/license"), ActionURL: vURL, Cooldown: 30 * time.Minute, Retryable: true}
	case isGeoBlockedBody(low):
		return HealthDecision{Reason: "google_blocked", ReasonCode: nonEmptyOr(reasonStr, "REGION_BLOCKED"), ErrorBadge: "REGION", Message: nonEmptyOr(msg, "Region or precondition blocked"), Cooldown: 30 * time.Minute, Retryable: true}
	case status >= 500:
		return HealthDecision{Reason: "server_error", ReasonCode: "UPSTREAM_5XX", Message: nonEmptyOr(msg, "Upstream error"), Cooldown: 20 * time.Second, Retryable: true}
	}
	return HealthDecision{Reason: "http_error", ReasonCode: reasonStr, Message: msg}
}

// geoBlockedMarkers are the CloudCode/language_server region-block reason codes.
// They arrive as 403/412 on loadCodeAssist, fetchAvailableModels and retrieveUserQuotaSummary,
// so they must classify as google_blocked for bypass/eligibility recovery to trigger.
var geoBlockedMarkers = []string{
	"failed_precondition",
	"unsupported_region",
	"country_not_supported",
	"unsupported_location",
	"unknown_location",
	"location_not_supported",
	"region_not_supported",
	"restricted_network",
	"geo_blocked",
	"geo_restricted",
}

func isGeoBlockedBody(low string) bool {
	for _, m := range geoBlockedMarkers {
		if strings.Contains(low, m) {
			return true
		}
	}
	return false
}

func nonEmptyOr(v, fb string) string {
	if strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return fb
}

func mutateAccountDoc(email string, fn func(doc map[string]any) bool) bool {
	fp, err := safeAccountFilePath(email)
	if err != nil {
		return false
	}
	return mutateAccountPath(fp, fn)
}

func mutateAccountPath(fp string, fn func(doc map[string]any) bool) bool {
	unlock := lockAccountPath(fp)
	defer unlock()
	raw, err := os.ReadFile(fp)
	if err != nil {
		return false
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		return false
	}
	if !fn(doc) {
		return false
	}
	doc["updated_at"] = time.Now().UTC().Format(time.RFC3339)
	if err := writeJSONFileAtomic(fp, doc); err != nil {
		return false
	}
	return true
}

var unhealthyDocKeys = []string{
	"license_message",
	"error_badge",
	"reason_code",
	"verify_url",
	"appeal_url",
	"action_url",
	"action_label",
	"unhealthy_source",
	"unhealthy_at",
	"unhealthy_until",
	"unhealthy_token_fp",
	"rate_limit_error",
	"refresh_error",
}

func isErrorTierLabel(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "tos disabled", "verify required", "auth required", "no license", "google blocked", "resource exhausted":
		return true
	default:
		return false
	}
}

func clearHealthFieldsInDoc(doc map[string]any) bool {
	if doc == nil {
		return false
	}
	changed := false
	if ls, _ := doc["license_status"].(string); ls != "" && ls != "ok" {
		doc["license_status"] = "ok"
		changed = true
	}
	for _, k := range unhealthyDocKeys {
		if _, ok := doc[k]; ok {
			delete(doc, k)
			changed = true
		}
	}
	if curTier, _ := doc["tier"].(string); isErrorTierLabel(curTier) {
		if tt, _ := doc["tier_type"].(string); strings.TrimSpace(tt) != "" {
			doc["tier"] = strings.TrimSpace(tt)
		} else {
			delete(doc, "tier")
		}
		changed = true
	}
	return changed
}

// applyGeoBypassInDoc marks a region-blocked account as bypassed and clears a stale
// google_blocked health state so IsAccountEligible keeps it. It never clears a
// TOS/verification/auth/license restriction (those keep precedence) and it must run
// inside a mutateAccountDoc callback because lockAccountPath is not reentrant.
func applyGeoBypassInDoc(doc map[string]any) bool {
	if doc == nil {
		return false
	}
	changed := false
	if bp, _ := doc["is_bypassed"].(bool); !bp {
		doc["is_bypassed"] = true
		changed = true
	}
	ls, _ := doc["license_status"].(string)
	switch strings.ToLower(strings.TrimSpace(ls)) {
	case "", "ok", "google_blocked":
		if clearHealthFieldsInDoc(doc) {
			changed = true
		}
		if cur, _ := doc["license_status"].(string); cur != "ok" {
			doc["license_status"] = "ok"
			changed = true
		}
	}
	return changed
}

// MarkAccountUnhealthyDisk persists health/verification status to the account JSON atomically.
func MarkAccountUnhealthyDisk(email string, d HealthDecision, source string) {
	mutateAccountDoc(email, func(doc map[string]any) bool {
		doc["license_status"] = d.Reason
		doc["license_message"] = d.Message
		doc["error_badge"] = d.ErrorBadge
		doc["reason_code"] = d.ReasonCode
		if d.VerifyURL != "" {
			doc["verify_url"] = d.VerifyURL
		} else {
			delete(doc, "verify_url")
		}
		if d.AppealURL != "" {
			doc["appeal_url"] = d.AppealURL
		} else {
			delete(doc, "appeal_url")
		}
		if d.ActionURL != "" {
			doc["action_url"] = d.ActionURL
		} else {
			delete(doc, "action_url")
		}
		if d.ActionLabel != "" {
			doc["action_label"] = d.ActionLabel
		} else {
			delete(doc, "action_label")
		}
		doc["unhealthy_source"] = source
		now := time.Now().UTC()
		doc["unhealthy_at"] = now.Format(time.RFC3339)
		if d.Cooldown > 0 {
			doc["unhealthy_until"] = now.Add(d.Cooldown).Format(time.RFC3339)
		} else {
			delete(doc, "unhealthy_until")
		}
		return true
	})
}

// RecordAccountRateLimitDisk persists a 429 cooldown window on the account JSON.
func RecordAccountRateLimitDisk(email, model, msg, resetTS, source string, cooldown time.Duration) {
	if cooldown <= 0 {
		cooldown = 60 * time.Second
	}
	now := time.Now()
	expMs := now.Add(cooldown).UnixMilli()
	if resetTS != "" {
		if t, err := time.Parse(time.RFC3339, resetTS); err == nil && t.After(now) {
			// Reset timestamp may shorten cooldown, but never stretch beyond the caller's cap.
			if tMs := t.UnixMilli(); tMs < expMs {
				expMs = tMs
			}
		}
	}
	mutateAccountDoc(email, func(doc map[string]any) bool {
		doc["rate_limit_error"] = map[string]any{
			"statusCode":  429,
			"model":       model,
			"message":     nonEmptyOr(msg, "Rate limited (HTTP 429)"),
			"resetTime":   resetTS,
			"source":      source,
			"at":          time.Now().UTC().Format(time.RFC3339),
			"expiresAtMs": expMs,
		}
		return true
	})
}

// ClearAccountUnhealthyDisk clears unhealthy/rate_limit flags when recovery succeeds.
func ClearAccountUnhealthyDisk(email, onlySource string) bool {
	if onlySource == "" {
		return clearAccountUnhealthySources(email)
	}
	return clearAccountUnhealthySources(email, onlySource)
}

func clearAccountUnhealthySources(email string, sources ...string) bool {
	return mutateAccountDoc(email, func(doc map[string]any) bool {
		src, _ := doc["unhealthy_source"].(string)
		if len(sources) > 0 && src != "" {
			matched := false
			for _, s := range sources {
				if src == s {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		}
		changed := clearHealthFieldsInDoc(doc)
		return changed
	})
}

// ClearAccountAuthErrorDisk clears only transient auth_failed state without wiping TOS/verify/license locks.
func ClearAccountAuthErrorDisk(email string) bool {
	return mutateAccountDoc(email, func(doc map[string]any) bool {
		ls, _ := doc["license_status"].(string)
		if ls != "auth_failed" {
			return false
		}
		changed := clearHealthFieldsInDoc(doc)
		doc["license_status"] = "ok"
		return changed
	})
}

func readAccountTOSState(email string) (bool, string, string) {
	fp, err := safeAccountFilePath(email)
	if err != nil {
		return false, "", ""
	}
	raw, err := os.ReadFile(fp)
	if err != nil {
		return false, "", ""
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return false, "", ""
	}
	ls, _ := doc["license_status"].(string)
	src, _ := doc["unhealthy_source"].(string)
	until, _ := doc["unhealthy_until"].(string)
	return ls == "tos_violation", src, until
}

func pickTOSProbeModel(modelIDs []string) string {
	for _, id := range modelIDs {
		low := strings.ToLower(id)
		if strings.Contains(low, "flash") && !strings.Contains(low, "image") {
			return id
		}
	}
	if len(modelIDs) > 0 && strings.TrimSpace(modelIDs[0]) != "" {
		return modelIDs[0]
	}
	return "gemini-2.5-flash"
}

func buildTOSProbeBody(project, modelID string) []byte {
	raw, _ := json.Marshal(map[string]any{
		"project": project,
		"model":   modelID,
		"request": map[string]any{
			"contents":         []map[string]any{{"role": "user", "parts": []map[string]any{{"text": "."}}}},
			"generationConfig": map[string]any{"maxOutputTokens": 1},
		},
	})
	return raw
}

func isStickyRestrictionStatus(status string) bool {
	return strings.EqualFold(strings.TrimSpace(status), "tos_violation")
}

func isUnhealthyExpired(until string, now time.Time) bool {
	u := strings.TrimSpace(until)
	if u == "" {
		return false
	}
	if t, err := time.Parse(time.RFC3339, u); err == nil {
		return !now.Before(t)
	}
	if t, err := time.Parse(time.RFC3339Nano, u); err == nil {
		return !now.Before(t)
	}
	return false
}

// IsUpstreamProxyOrEdgeBlock reports whether an HTTP response is a Google Edge / IP-level
// HTML 403 block (e.g. VPN off or blocked egress IP) rather than an account-specific error.
func IsUpstreamProxyOrEdgeBlock(status int, body []byte) bool {
	if status != http.StatusForbidden {
		return false
	}
	low := strings.ToLower(strings.TrimSpace(string(body)))
	if low == "" {
		return true
	}
	if strings.Contains(low, "tos_violation") || strings.Contains(low, "terms of service") ||
		strings.Contains(low, "validation_required") || strings.Contains(low, "subscription_required") ||
		strings.Contains(low, "no_license") || strings.Contains(low, "insufficient_scope") ||
		strings.Contains(low, "access_token_scope_insufficient") {
		return false
	}
	return strings.HasPrefix(low, "<!doctype") || strings.HasPrefix(low, "<html") ||
		strings.Contains(low, "<title>error 403") ||
		strings.Contains(low, "your client does not have permission to get url")
}

// ClearTransientHTTPErrors clears stale generic http_error flags (such as VPN-off HTML 403
// responses persisted by older builds) without clearing TOS/verify/auth/license restrictions.
func ClearTransientHTTPErrors() int {
	cleared := 0
	for _, fp := range findAccountFiles() {
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil || doc == nil {
			continue
		}
		ls, _ := doc["license_status"].(string)
		rc, _ := doc["reason_code"].(string)
		if ls == "http_error" && strings.TrimSpace(rc) == "" {
			if mutateAccountPath(fp, func(d map[string]any) bool {
				dls, _ := d["license_status"].(string)
				drc, _ := d["reason_code"].(string)
				if dls != "http_error" || strings.TrimSpace(drc) != "" {
					return false
				}
				return clearHealthFieldsInDoc(d)
			}) {
				cleared++
			}
		}
	}
	if cleared > 0 {
		InvalidateCache()
	}
	return cleared
}

// MarkAccountBypassedDisk updates the region-bypass flag atomically on disk.
func MarkAccountBypassedDisk(email string, bypassed bool) {
	mutateAccountDoc(email, func(doc map[string]any) bool {
		cur, _ := doc["is_bypassed"].(bool)
		if cur == bypassed {
			return false
		}
		doc["is_bypassed"] = bypassed
		return true
	})
}
