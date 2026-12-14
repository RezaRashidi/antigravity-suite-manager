package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/tidwall/gjson"
	"golang.org/x/sync/errgroup"
	"golang.org/x/sync/singleflight"
)

const (
	cloudCodeDailyBase = "https://daily-cloudcode-pa.googleapis.com"
	quotaCacheTTL      = 28 * time.Second
)

var (
	quotaFlight      singleflight.Group
	quotaMemMu       sync.Mutex
	quotaMemCache    = map[string]time.Time{}
	onQuotaUpdatedMu sync.RWMutex
	onQuotaUpdated   func(email string)
)

// SetQuotaUpdatedHook registers an optional callback notified when an account's quotas change.
func SetQuotaUpdatedHook(fn func(email string)) {
	onQuotaUpdatedMu.Lock()
	onQuotaUpdated = fn
	onQuotaUpdatedMu.Unlock()
}

// RefreshLiveAccounts refreshes Google OAuth and Codex/provider accounts concurrently (respecting TTL unless force=true).
func RefreshLiveAccounts(ctx context.Context, targetEmail string, force bool) error {
	if isTestProcess() && os.Getenv("ANTIGRAVITY_LIVE_QUOTA_TEST") != "1" {
		return nil
	}
	store := GetCachedStore()
	if store == nil {
		return nil
	}
	targetLow := strings.ToLower(strings.TrimSpace(targetEmail))
	g, gCtx := errgroup.WithContext(ctx)
	g.SetLimit(8)
	for _, rec := range store.Ordered {
		r := rec
		if targetLow != "" && strings.ToLower(r.Email) != targetLow {
			continue
		}
		if r.Provider == "google_oauth" || r.Provider == "" {
			g.Go(func() error {
				_ = RefreshGoogleQuota(gCtx, nil, r, force)
				return nil
			})
		} else if r.Provider == "codex_oauth" || r.Provider == "codex" {
			g.Go(func() error {
				_ = FetchCodexQuotasAndModels(gCtx, nil, r)
				return nil
			})
		}
	}
	return g.Wait()
}

// RefreshGoogleQuota fetches CloudCode loadCodeAssist, fetchAvailableModels, and retrieveUserQuotaSummary
// matching v3.0.2 telemetry.js semantics and persists quotas + tier + health atomically.
func RefreshGoogleQuota(ctx context.Context, client *http.Client, rec *RawAccountRecord, force bool) error {
	if rec == nil || (rec.Provider != "" && rec.Provider != "google_oauth") {
		return nil
	}
	emKey := strings.ToLower(strings.TrimSpace(rec.Email))
	if !force {
		quotaMemMu.Lock()
		last := quotaMemCache[emKey]
		quotaMemMu.Unlock()
		if !last.IsZero() && time.Since(last) < quotaCacheTTL && rec.LicenseStatus == "ok" {
			return nil
		}
	}

	_, err, _ := quotaFlight.Do(emKey, func() (any, error) {
		if client == nil {
			client = codexHTTPClientFromConfig(8 * time.Second)
		}
		tok, tErr := RefreshGoogleTokenSingleflight(ctx, client, rec, false)
		if tErr != nil || tok == "" {
			return nil, tErr
		}
		doOnce := func(path string, body []byte, accessTok string) (int, []byte, error) {
			req, rErr := http.NewRequestWithContext(ctx, http.MethodPost, cloudCodeDailyBase+path, bytes.NewReader(body))
			if rErr != nil {
				return 0, nil, rErr
			}
			req.Header.Set("Authorization", "Bearer "+accessTok)
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("User-Agent", AuthenticUserAgent())
			resp, dErr := client.Do(req)
			if dErr != nil {
				return 0, nil, dErr
			}
			defer resp.Body.Close()
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
			return resp.StatusCode, raw, nil
		}
		refreshed := false
		doCC := func(path string, body []byte) (int, []byte, error) {
			code, raw, dErr := doOnce(path, body, tok)
			if dErr == nil && code == http.StatusUnauthorized && !refreshed {
				refreshed = true
				if freshTok, fErr := RefreshGoogleTokenSingleflight(ctx, client, rec, true); fErr == nil && freshTok != "" && freshTok != tok {
					tok = freshTok
					return doOnce(path, body, tok)
				}
			}
			return code, raw, dErr
		}

		proj := strings.TrimSpace(rec.CloudAICompanionProj)
		var lcaProj, lcaTierType, verifyMsg, verifyURL, planNotice, planURL string
		var geoBlocked, requiresVerify, hasTier bool
		if code, lcaRaw, lErr := doCC("/v1internal:loadCodeAssist", []byte(`{"metadata":{"ideType":"ANTIGRAVITY"}}`)); lErr == nil && code == http.StatusOK {
			lcaProj = strings.TrimSpace(gjson.GetBytes(lcaRaw, "cloudaicompanionProject").String())
			if lcaProj != "" {
				proj = lcaProj
			}
			lcaTierType = classifyLoadCodeAssistTier(lcaRaw)
			hasTier = gjson.GetBytes(lcaRaw, "currentTier").Exists() || gjson.GetBytes(lcaRaw, "paidTier").Exists()
			planNotice = strings.TrimSpace(gjson.GetBytes(lcaRaw, "planNotice.message").String())
			planURL = strings.TrimSpace(gjson.GetBytes(lcaRaw, "planNotice.url").String())
			gjson.GetBytes(lcaRaw, "ineligibleTiers").ForEach(func(_, item gjson.Result) bool {
				rc := strings.ToUpper(item.Get("reasonCode").String())
				if rc == "VALIDATION_REQUIRED" {
					requiresVerify = true
					verifyMsg = item.Get("reasonMessage").String()
					verifyURL = item.Get("validationUrl").String()
				}
				if strings.Contains(rc, "UNSUPPORTED") || strings.Contains(rc, "COUNTRY") || strings.Contains(rc, "REGION") {
					geoBlocked = true
				}
				return true
			})
		}

		if proj == "" {
			proj = "aicode-consumers"
		}
		projPayload, _ := json.Marshal(map[string]string{"project": proj})
		mCode, mRaw, _ := doCC("/v1internal:fetchAvailableModels", projPayload)
		tierType := lcaTierType
		var modelNames, modelIDs []string
		var modelBuckets []QuotaBucket
		if mCode == http.StatusOK {
			var mTier string
			mTier, modelNames, modelIDs, modelBuckets = classifyCloudCodeModels(mRaw)
			if tierType == "" {
				tierType = mTier
			}
		}

		qBody := []byte("{}")
		if proj != "" && proj != "aicode-consumers" {
			qBody = projPayload
		}
		qCode, qRaw, qErr := doCC("/v1internal:retrieveUserQuotaSummary", qBody)

		var buckets []QuotaBucket
		status := "ok"
		var dec HealthDecision
		if qErr == nil && qCode == http.StatusOK {
			groups := gjson.GetBytes(qRaw, "groups").Array()
			if len(groups) == 0 {
				groups = gjson.GetBytes(qRaw, "quotaGroups").Array()
			}
			buckets = ParseGroupsToBuckets(groups)
			if len(buckets) == 0 && len(modelBuckets) > 0 {
				buckets = modelBuckets
			}
			clearAccountUnhealthySources(rec.Email, "quota", "runtime_proxy")
		} else if qErr == nil && qCode == http.StatusTooManyRequests {
			dec = ClassifyGoogleHTTPStatus(qCode, qRaw)
			resetTS := gjson.GetBytes(qRaw, "error.details.0.metadata.quotaResetTimeStamp").String()
			RecordAccountRateLimitDisk(rec.Email, "", dec.Message, resetTS, "quota_refresh", dec.Cooldown)
			if len(modelBuckets) > 0 {
				buckets = modelBuckets
				if HasRemainingQuota(Account{Quotas: buckets}) {
					status = "ok"
				} else {
					status = "exhausted"
				}
			} else {
				status = "rate_limited_429"
			}
		} else if qErr == nil && (qCode == http.StatusForbidden || qCode == http.StatusUnauthorized) {
			if requiresVerify && !hasTier {
				status = "verify_required"
				MarkAccountUnhealthyDisk(rec.Email, HealthDecision{Reason: "verify_required", ReasonCode: "VALIDATION_REQUIRED", ErrorBadge: "VERIFY", Message: nonEmptyOr(verifyMsg, "Verify your account to continue."), VerifyURL: nonEmptyOr(verifyURL, "https://accounts.google.com/ServiceLogin"), Cooldown: 30 * time.Minute}, "quota")
			} else if len(modelIDs) > 0 && len(modelBuckets) > 0 {
				buckets = modelBuckets
				clearAccountUnhealthySources(rec.Email, "quota", "runtime_proxy")
			} else {
				dec = ClassifyGoogleHTTPStatus(qCode, qRaw)
				status = dec.Reason
				MarkAccountUnhealthyDisk(rec.Email, dec, "quota")
			}
		} else if len(modelBuckets) > 0 {
			buckets = modelBuckets
		}

		if len(buckets) > 0 && len(modelBuckets) > 0 {
			present := map[string]bool{}
			for _, b := range buckets {
				present[b.Family] = true
			}
			for _, mb := range modelBuckets {
				if !present[mb.Family] {
					buckets = append(buckets, mb)
					present[mb.Family] = true
				}
			}
		}

		nowISO := time.Now().UTC().Format(time.RFC3339)
		mutateAccountDoc(rec.Email, func(doc map[string]any) bool {
			if len(buckets) > 0 {
				doc["quotas"] = buckets
				doc["quotas_updated_at"] = nowISO
			}
			if tierType != "" {
				doc["tier_type"] = tierType
			}
			if len(modelNames) > 0 {
				doc["available_models"] = modelNames
				doc["available_model_ids"] = modelIDs
				doc["model_count"] = len(modelIDs)
			}
			if lcaProj != "" {
				doc["cloudaicompanion_project"] = lcaProj
			}
			if geoBlocked {
				doc["is_bypassed"] = true
			} else if hasTier || status == "ok" {
				doc["is_bypassed"] = false
			}
			if planNotice != "" {
				doc["plan_notice"] = planNotice
				doc["plan_notice_url"] = planURL
			}
			if status == "ok" {
				src, _ := doc["unhealthy_source"].(string)
				if cur, _ := doc["license_status"].(string); cur == "" || src == "quota" || src == "runtime_proxy" {
					doc["license_status"] = "ok"
				}
			}
			return true
		})

		quotaMemMu.Lock()
		quotaMemCache[emKey] = time.Now()
		quotaMemMu.Unlock()
		onQuotaUpdatedMu.RLock()
		hook := onQuotaUpdated
		onQuotaUpdatedMu.RUnlock()
		if hook != nil {
			hook(rec.Email)
		}
		return nil, nil
	})
	return err
}
