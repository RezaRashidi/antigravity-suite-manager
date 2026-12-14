package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
)

const (
	codexModelsEndpoint = "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0"
	codexUsageEndpoint  = "https://chatgpt.com/backend-api/wham/usage"
)

var (
	codexRefreshFlight singleflight.Group
	codexHeaderMu      sync.Mutex
	codexHeaderCache   = map[string]codexHeaderSnapshot{}
)

type codexHeaderSnapshot struct {
	key       string
	updatedAt time.Time
}

// RefreshCodexToken refreshes a Codex OAuth access token via OpenAI's token endpoint and persists it atomically.
func RefreshCodexToken(ctx context.Context, client *http.Client, rec *RawAccountRecord) (string, error) {
	if rec == nil || rec.RefreshToken.Raw() == "" {
		return "", fmt.Errorf("missing Codex refresh_token")
	}
	emKey := strings.ToLower(strings.TrimSpace(rec.Email))
	if emKey == "" {
		emKey = rec.RefreshToken.Raw()
	}
	val, err, _ := codexRefreshFlight.Do(emKey, func() (any, error) {
		fp, fpErr := safeAccountFilePath(rec.Email)
		refreshTok := rec.RefreshToken.Raw()
		if fpErr == nil {
			unlock := lockAccountPath(fp)
			if raw, rErr := os.ReadFile(fp); rErr == nil {
				var doc map[string]any
				if json.Unmarshal(raw, &doc) == nil && doc != nil {
					diskRec := rawDocToRecord(rec.Email, doc)
					if diskAcc := diskRec.AccessToken.Raw(); diskAcc != "" && !diskRec.Expiry.IsZero() && time.Until(diskRec.Expiry) > 2*time.Minute &&
						(diskAcc != rec.AccessToken.Raw() || diskRec.RefreshToken.Raw() != refreshTok) {
						unlock()
						return diskAcc, nil
					}
					if dr := diskRec.RefreshToken.Raw(); dr != "" {
						refreshTok = dr
					}
				}
			}
			unlock()
		}

		c := client
		if c == nil {
			c = codexHTTPClientFromConfig(15 * time.Second)
		}
		form := url.Values{
			"grant_type":    {"refresh_token"},
			"client_id":     {CodexOAuthClientID},
			"refresh_token": {refreshTok},
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, codexTokenURL, strings.NewReader(form.Encode()))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Accept", "application/json")
		resp, err := c.Do(req)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
		if resp.StatusCode >= 400 {
			var errOut codexTokenResponse
			if json.Unmarshal(body, &errOut) == nil {
				msg := strings.TrimSpace(errOut.ErrorDescription)
				if msg == "" && errOut.Error != nil {
					msg = fmt.Sprintf("%v", errOut.Error)
				}
				if msg != "" {
					return "", fmt.Errorf("codex token refresh failed (HTTP %d): %s", resp.StatusCode, msg)
				}
			}
			return "", fmt.Errorf("codex token refresh failed (HTTP %d)", resp.StatusCode)
		}
		var out codexTokenResponse
		if err := json.Unmarshal(body, &out); err != nil {
			return "", err
		}
		if out.Error != nil || out.AccessToken == "" {
			return "", fmt.Errorf("codex token refresh failed (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(out.ErrorDescription))
		}
		if fpErr != nil {
			return "", fpErr
		}
		expIn := out.ExpiresIn
		if expIn <= 0 {
			expIn = 3600
		}
		expAt := time.Now().Add(time.Duration(expIn) * time.Second)
		if err := mergeAccountDoc(fp, func(doc map[string]any) bool {
			tokMap, _ := doc["token"].(map[string]any)
			if tokMap == nil {
				tokMap = map[string]any{}
			}
			tokMap["access_token"] = out.AccessToken
			doc["access_token"] = out.AccessToken
			if out.RefreshToken != "" {
				tokMap["refresh_token"] = out.RefreshToken
				doc["refresh_token"] = out.RefreshToken
			}
			if out.IDToken != "" {
				tokMap["id_token"] = out.IDToken
			}
			tokMap["expires_at"] = expAt.UnixMilli()
			tokMap["expiry"] = expAt.UTC().Format(time.RFC3339)
			doc["expiry_timestamp"] = expAt.Unix()
			doc["token"] = tokMap
			doc["license_status"] = "ok"
			for _, k := range []string{"refresh_error", "license_message", "error_badge", "reason_code", "verify_url", "appeal_url", "action_url", "unhealthy_source", "unhealthy_at", "unhealthy_until", "rate_limit_error"} {
				delete(doc, k)
			}
			if aid := extractCodexAccountIDFromJWT(out.IDToken); aid != "" {
				doc["chatgpt_account_id"] = aid
			} else if aid := extractCodexAccountIDFromJWT(out.AccessToken); aid != "" {
				doc["chatgpt_account_id"] = aid
			}
			doc["updated_at"] = time.Now().UTC().Format(time.RFC3339)
			return true
		}); err != nil {
			return "", err
		}
		return out.AccessToken, nil
	})
	if err != nil {
		return "", err
	}
	tok, _ := val.(string)
	return tok, nil
}

// FetchCodexQuotasAndModels queries ChatGPT Codex /wham/usage and /codex/models endpoints and updates disk JSON.
func FetchCodexQuotasAndModels(ctx context.Context, client *http.Client, rec *RawAccountRecord) error {
	if rec == nil || (rec.Provider != "codex_oauth" && rec.Provider != "codex") {
		return nil
	}
	if client == nil {
		client = codexHTTPClientFromConfig(10 * time.Second)
	}
	tok := rec.AccessToken.Raw()
	if tok == "" || (!rec.Expiry.IsZero() && time.Until(rec.Expiry) < 2*time.Minute) {
		if fresh, err := RefreshCodexToken(ctx, client, rec); err == nil && fresh != "" {
			tok = fresh
		}
	}
	if tok == "" {
		return nil
	}
	acctID := strings.TrimSpace(rec.ChatGPTAccountID)
	if acctID == "" {
		acctID = extractCodexAccountIDFromJWT(tok)
	}

	doCodexGet := func(target string) (int, []byte, error) {
		run := func(accessTok string) (int, []byte, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
			if err != nil {
				return 0, nil, err
			}
			req.Header.Set("Authorization", "Bearer "+accessTok)
			req.Header.Set("Accept", "application/json")
			req.Header.Set("originator", "codex_cli_rs")
			if acctID != "" {
				req.Header.Set("ChatGPT-Account-Id", acctID)
			}
			resp, err := client.Do(req)
			if err != nil {
				return 0, nil, err
			}
			defer resp.Body.Close()
			b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			return resp.StatusCode, b, nil
		}
		code, b, err := run(tok)
		if err == nil && code == http.StatusUnauthorized && rec.RefreshToken.Raw() != "" {
			if fresh, rErr := RefreshCodexToken(ctx, client, rec); rErr == nil && fresh != "" {
				tok = fresh
				return run(tok)
			}
		}
		return code, b, err
	}

	var quotas []QuotaBucket
	var planType string
	var exhausted bool
	var usageOK bool
	if code, raw, err := doCodexGet(codexUsageEndpoint); err == nil && code >= 200 && code < 300 {
		usageOK = true
		var uDoc struct {
			PlanType  string `json:"plan_type"`
			RateLimit struct {
				Allowed       *bool `json:"allowed"`
				LimitReached  bool  `json:"limit_reached"`
				PrimaryWindow *struct {
					UsedPercent        float64 `json:"used_percent"`
					ResetAt            int64   `json:"reset_at"`
					ResetAfterSeconds  int64   `json:"reset_after_seconds"`
					LimitWindowSeconds int64   `json:"limit_window_seconds"`
				} `json:"primary_window"`
				SecondaryWindow *struct {
					UsedPercent        float64 `json:"used_percent"`
					ResetAt            int64   `json:"reset_at"`
					ResetAfterSeconds  int64   `json:"reset_after_seconds"`
					LimitWindowSeconds int64   `json:"limit_window_seconds"`
				} `json:"secondary_window"`
			} `json:"rate_limit"`
		}
		if json.Unmarshal(raw, &uDoc) == nil {
			planType = strings.TrimSpace(uDoc.PlanType)
			if uDoc.RateLimit.LimitReached || (uDoc.RateLimit.Allowed != nil && !*uDoc.RateLimit.Allowed) {
				exhausted = true
			}
			if pw := uDoc.RateLimit.PrimaryWindow; pw != nil {
				pct := maxInt(0, minInt(100, int(100-pw.UsedPercent+0.5)))
				rt := formatCodexResetTime(pw.ResetAt, pw.ResetAfterSeconds)
				lbl := "5-Hour Window"
				if pw.LimitWindowSeconds >= 72000 || (pw.LimitWindowSeconds == 0 && pw.ResetAfterSeconds >= 72000) {
					lbl = "24-Hour Window"
				}
				quotas = append(quotas, QuotaBucket{Family: "codex_5h", Window: "5h", Fraction: float64(pct) / 100.0, Percent: pct, Label: lbl, ResetTime: rt})
			}
			if sw := uDoc.RateLimit.SecondaryWindow; sw != nil {
				pct := maxInt(0, minInt(100, int(100-sw.UsedPercent+0.5)))
				rt := formatCodexResetTime(sw.ResetAt, sw.ResetAfterSeconds)
				quotas = append(quotas, QuotaBucket{Family: "codex_7d", Window: "weekly", Fraction: float64(pct) / 100.0, Percent: pct, Label: "Weekly Window", ResetTime: rt})
			}
		}
	} else if err == nil && code == http.StatusTooManyRequests {
		dec := ClassifyGoogleHTTPStatus(code, raw)
		RecordAccountRateLimitDisk(rec.Email, "", dec.Message, "", "codex_quota", dec.Cooldown)
	} else if err == nil && (code == http.StatusUnauthorized || code == http.StatusForbidden) {
		MarkAccountUnhealthyDisk(rec.Email, ClassifyGoogleHTTPStatus(code, raw), "codex_quota")
	}

	var modelsList []string
	if code, raw, err := doCodexGet(codexModelsEndpoint); err == nil && code >= 200 && code < 300 {
		var mDoc struct {
			Models []struct {
				ID             string `json:"id"`
				Slug           string `json:"slug"`
				Visibility     string `json:"visibility"`
				SupportedInAPI *bool  `json:"supported_in_api"`
			} `json:"models"`
		}
		if json.Unmarshal(raw, &mDoc) == nil {
			seen := map[string]bool{}
			for _, m := range mDoc.Models {
				if strings.EqualFold(m.Visibility, "hide") || (m.SupportedInAPI != nil && !*m.SupportedInAPI) {
					continue
				}
				id := strings.TrimSpace(m.Slug)
				if id == "" {
					id = strings.TrimSpace(m.ID)
				}
				if id != "" && !seen[id] {
					seen[id] = true
					modelsList = append(modelsList, id)
				}
			}
		}
	}

	if len(quotas) > 0 || len(modelsList) > 0 || planType != "" || exhausted || usageOK {
		nowISO := time.Now().UTC().Format(time.RFC3339)
		mutateAccountDoc(rec.Email, func(doc map[string]any) bool {
			if len(quotas) > 0 {
				doc["quotas"] = quotas
				doc["quotas_updated_at"] = nowISO
			}
			if planType != "" {
				doc["plan"] = "ChatGPT (" + planType + ")"
			}
			if usageOK {
				if exhausted {
					doc["license_status"] = "exhausted"
				} else {
					doc["license_status"] = "ok"
					for _, k := range []string{"refresh_error", "license_message", "error_badge", "reason_code", "verify_url", "appeal_url", "action_url", "unhealthy_source", "unhealthy_at", "unhealthy_until", "rate_limit_error"} {
						delete(doc, k)
					}
				}
			}
			if len(modelsList) > 0 {
				doc["available_models"] = modelsList
				doc["model_count"] = len(modelsList)
			}
			return true
		})
	}
	return nil
}

func formatCodexResetTime(resetAt, resetAfterSec int64) string {
	if resetAt > 1e12 {
		return time.UnixMilli(resetAt).UTC().Format(time.RFC3339)
	}
	if resetAt > 1e9 {
		return time.Unix(resetAt, 0).UTC().Format(time.RFC3339)
	}
	if resetAfterSec > 0 {
		return time.Now().Add(time.Duration(resetAfterSec) * time.Second).UTC().Format(time.RFC3339)
	}
	return ""
}

// UpdateCodexQuotasFromHeaders updates disk Codex 5h/7d quotas live from ChatGPT response headers.
func UpdateCodexQuotasFromHeaders(email string, hdr http.Header) {
	if email == "" || len(hdr) == 0 {
		return
	}
	parseF := func(k string) (float64, bool) {
		v := strings.TrimSpace(hdr.Get(k))
		if v == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(v, 64)
		if err == nil {
			return f, true
		}
		return 0, false
	}
	parseI := func(k string) int64 {
		n, _ := strconv.ParseInt(strings.TrimSpace(hdr.Get(k)), 10, 64)
		return n
	}
	var buckets []QuotaBucket
	if u, ok := parseF("x-codex-primary-used-percent"); ok {
		pct := maxInt(0, minInt(100, int(100-u+0.5)))
		resetAt := parseI("x-codex-primary-reset-at")
		resetAfter := parseI("x-codex-primary-reset-after-seconds")
		rt := formatCodexResetTime(resetAt, resetAfter)
		lbl := "5-Hour Window"
		winMin := parseI("x-codex-primary-window-minutes")
		winSec := parseI("x-codex-primary-limit-window-seconds")
		if winMin >= 1200 || winSec >= 72000 || (winMin == 0 && winSec == 0 && resetAfter >= 72000) {
			lbl = "24-Hour Window"
		} else if winMin == 0 && winSec == 0 && resetAfter == 0 && rt != "" {
			if t, err := time.Parse(time.RFC3339, rt); err == nil && time.Until(t) >= 20*time.Hour {
				lbl = "24-Hour Window"
			}
		}
		buckets = append(buckets, QuotaBucket{Family: "codex_5h", Window: "5h", Fraction: float64(pct) / 100.0, Percent: pct, Label: lbl, ResetTime: rt})
	}
	if u, ok := parseF("x-codex-secondary-used-percent"); ok {
		pct := maxInt(0, minInt(100, int(100-u+0.5)))
		rt := formatCodexResetTime(parseI("x-codex-secondary-reset-at"), parseI("x-codex-secondary-reset-after-seconds"))
		buckets = append(buckets, QuotaBucket{Family: "codex_7d", Window: "weekly", Fraction: float64(pct) / 100.0, Percent: pct, Label: "Weekly Window", ResetTime: rt})
	}
	if len(buckets) == 0 {
		return
	}

	exhausted := strings.EqualFold(strings.TrimSpace(hdr.Get("x-codex-limit-reached")), "true") ||
		strings.EqualFold(strings.TrimSpace(hdr.Get("x-codex-allowed")), "false")
	if !exhausted {
		allZero := true
		for _, b := range buckets {
			if b.Percent > 0 {
				allZero = false
				break
			}
		}
		if allZero {
			exhausted = true
		}
	}

	var sigParts []string
	for _, b := range buckets {
		sigParts = append(sigParts, fmt.Sprintf("%s:%d:%s", b.Family, b.Percent, b.Label))
	}
	sig := strings.Join(sigParts, "|") + "|" + boolKey(exhausted)
	emKey := strings.ToLower(strings.TrimSpace(email))
	codexHeaderMu.Lock()
	prev, hasPrev := codexHeaderCache[emKey]
	if hasPrev && prev.key == sig && time.Since(prev.updatedAt) < 15*time.Second {
		codexHeaderMu.Unlock()
		return
	}
	codexHeaderCache[emKey] = codexHeaderSnapshot{key: sig, updatedAt: time.Now()}
	codexHeaderMu.Unlock()

	mutateAccountDoc(email, func(doc map[string]any) bool {
		wantStatus := "ok"
		if exhausted {
			wantStatus = "exhausted"
		}
		curStatus, _ := doc["license_status"].(string)
		statusChanged := false
		if exhausted {
			statusChanged = curStatus != "exhausted"
		} else if curStatus == "" || curStatus == "exhausted" {
			statusChanged = curStatus != "ok"
		} else {
			wantStatus = curStatus
		}
		if !statusChanged && codexBucketsEquivalent(doc["quotas"], buckets) {
			return false
		}
		doc["quotas"] = buckets
		doc["quotas_updated_at"] = time.Now().UTC().Format(time.RFC3339)
		doc["license_status"] = wantStatus
		return true
	})
}

func codexBucketsEquivalent(raw any, next []QuotaBucket) bool {
	b, err := json.Marshal(raw)
	if err != nil {
		return false
	}
	var cur []QuotaBucket
	if json.Unmarshal(b, &cur) != nil || len(cur) != len(next) {
		return false
	}
	for i := range cur {
		if cur[i].Family != next[i].Family || cur[i].Window != next[i].Window ||
			cur[i].Percent != next[i].Percent || cur[i].Label != next[i].Label {
			return false
		}
	}
	return true
}
