package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"runtime"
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

func cloudCodeClientMetadataPlatform() string {
	switch runtime.GOOS {
	case "linux":
		if runtime.GOARCH == "arm64" {
			return "LINUX_ARM64"
		}
		return "LINUX_AMD64"
	case "windows":
		if runtime.GOARCH == "arm64" {
			return "WINDOWS_ARM64"
		}
		return "WINDOWS_AMD64"
	case "darwin":
		if runtime.GOARCH == "arm64" {
			return "DARWIN_ARM64"
		}
		return "DARWIN_AMD64"
	default:
		return "PLATFORM_UNSPECIFIED"
	}
}

func loadCodeAssistRequestBody() []byte {
	raw, _ := json.Marshal(map[string]any{
		"metadata": map[string]string{
			"ideType":  "ANTIGRAVITY",
			"platform": cloudCodeClientMetadataPlatform(),
		},
	})
	return raw
}

// RefreshGoogleQuota fetches CloudCode loadCodeAssist, fetchAvailableModels, and retrieveUserQuotaSummary
// matching v2.40.0 telemetry semantics and persists quotas + tier + health atomically.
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
			if NeedsConsumerAccountTrack(rec) {
				req.Header.Set("X-Aicode-Account-Track", "consumer")
			}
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
		var lcaInfo loadCodeAssistInfo
		var verifyMsg, verifyURL, verifyLabel, tosMsg, tosURL, tosLabel, noLicMsg string
		var geoBlocked, requiresVerify, hasTOS, noLicense, lcaOK bool
		var lcaRestriction HealthDecision
		if code, lcaRaw, lErr := doCC("/v1internal:loadCodeAssist", loadCodeAssistRequestBody()); lErr == nil {
			if code == http.StatusOK {
				lcaOK = true
				lcaInfo = parseLoadCodeAssistInfo(lcaRaw)
				if lcaInfo.Project != "" {
					proj = lcaInfo.Project
				}
				for _, item := range lcaInfo.IneligibleTiers {
					rMsg := nonEmptyOr(item.ReasonMessage, item.ValidationErrorMessage)
					rURL := nonEmptyOr(item.ValidationURL, nonEmptyOr(item.AppealURL, item.ValidationLearnMoreURL))
					switch {
					case item.ReasonCode == "VALIDATION_REQUIRED":
						requiresVerify = true
						verifyMsg = rMsg
						verifyURL = rURL
						verifyLabel = item.ValidationURLLinkText
					case strings.Contains(item.ReasonCode, "TOS_VIOLATION") || strings.Contains(item.ReasonCode, "TERMS_OF_SERVICE") || strings.Contains(item.ReasonCode, "ACCOUNT_DISABLED") || strings.Contains(item.ReasonCode, "SUSPENDED"):
						hasTOS = true
						tosMsg = rMsg
						tosURL = rURL
						tosLabel = item.ValidationURLLinkText
					case isGeoIneligibleReasonCode(item.ReasonCode):
						geoBlocked = true
					case strings.Contains(item.ReasonCode, "SUBSCRIPTION_REQUIRED") || strings.Contains(item.ReasonCode, "NO_LICENSE"):
						noLicense = true
						noLicMsg = rMsg
					}
				}
				switch {
				case hasTOS:
					appeal := nonEmptyOr(tosURL, "https://antigravity.google.com/appeal")
					lcaRestriction = HealthDecision{
						Reason:      "tos_violation",
						ReasonCode:  "TOS_VIOLATION",
						ErrorBadge:  "TOS DISABLED",
						Message:     nonEmptyOr(tosMsg, "This service has been disabled in this account for violation of Terms of Service."),
						AppealURL:   appeal,
						ActionURL:   appeal,
						ActionLabel: nonEmptyOr(tosLabel, "Submit Appeal"),
						Cooldown:    6 * time.Hour,
						Retryable:   true,
					}
				case requiresVerify && !lcaInfo.HasTier:
					vURL := nonEmptyOr(verifyURL, "https://accounts.google.com/ServiceLogin")
					lcaRestriction = HealthDecision{
						Reason:      "verify_required",
						ReasonCode:  "VALIDATION_REQUIRED",
						ErrorBadge:  "VERIFY",
						Message:     nonEmptyOr(verifyMsg, "Verify your account to continue."),
						VerifyURL:   vURL,
						ActionURL:   vURL,
						ActionLabel: nonEmptyOr(verifyLabel, "Verify Account"),
						Cooldown:    30 * time.Minute,
						Retryable:   true,
					}
				case noLicense && !lcaInfo.HasTier:
					lcaRestriction = HealthDecision{
						Reason:     "no_license",
						ReasonCode: "NO_LICENSE",
						ErrorBadge: "NO_PLAN",
						Message:    nonEmptyOr(noLicMsg, "No active plan/license"),
						Cooldown:   30 * time.Minute,
						Retryable:  true,
					}
				}
			} else if code >= 400 && !IsUpstreamProxyOrEdgeBlock(code, lcaRaw) {
				decLCA := ClassifyGoogleHTTPStatus(code, lcaRaw)
				switch decLCA.Reason {
				case "google_blocked":
					geoBlocked = true
				case "tos_violation", "verify_required", "auth_failed", "no_license":
					lcaRestriction = decLCA
				}
			}
		}

		if proj == "" {
			proj = "aicode-consumers"
		}
		projPayload, _ := json.Marshal(map[string]string{"project": proj})
		mCode, mRaw, mErr := doCC("/v1internal:fetchAvailableModels", projPayload)
		tierType := lcaInfo.TierType
		planName := lcaInfo.PlanName
		var modelNames, modelIDs []string
		var modelBuckets []QuotaBucket
		var mRestriction HealthDecision
		if mErr == nil && mCode == http.StatusOK {
			var mTier string
			mTier, modelNames, modelIDs, modelBuckets = classifyCloudCodeModels(mRaw)
			if tierType == "" {
				tierType = mTier
			}
			if planName == "" && mTier != "" {
				if mTier == "Paid Pro" {
					planName = "Google AI Pro"
				} else {
					planName = mTier
				}
			}
		} else if mErr == nil && (mCode == http.StatusUnauthorized || mCode == http.StatusForbidden || mCode == http.StatusPreconditionFailed) && !IsUpstreamProxyOrEdgeBlock(mCode, mRaw) {
			mDec := ClassifyGoogleHTTPStatus(mCode, mRaw)
			if mDec.Reason == "google_blocked" {
				geoBlocked = true
			} else if mDec.Reason == "tos_violation" || mDec.Reason == "verify_required" || mDec.Reason == "auth_failed" {
				mRestriction = mDec
			}
		}

		qBody := []byte("{}")
		if proj != "" && proj != "aicode-consumers" {
			qBody = projPayload
		}
		qCode, qRaw, qErr := doCC("/v1internal:retrieveUserQuotaSummary", qBody)

		var buckets []QuotaBucket
		var bankedResets any
		var modelAvailabilities map[string]any
		qOK := false
		status := ""
		var dec HealthDecision
		activeRestriction := lcaRestriction
		if activeRestriction.Reason == "" {
			activeRestriction = mRestriction
		}
		preserveExistingTOS := false
		if activeRestriction.Reason == "" {
			if curTOS, _, curUntil := readAccountTOSState(rec.Email); curTOS {
				if !force && !isUnhealthyExpired(curUntil, time.Now()) {
					preserveExistingTOS = true
				} else {
					pCode, pRaw, pErr := doCC("/v1internal:generateContent", buildTOSProbeBody(proj, pickTOSProbeModel(modelIDs)))
					if pErr != nil {
						preserveExistingTOS = true
					} else if pCode == http.StatusForbidden {
						if pDec := ClassifyGoogleHTTPStatus(pCode, pRaw); pDec.Reason == "tos_violation" {
							pDec.ErrorBadge = "TOS DISABLED"
							pDec.AppealURL = nonEmptyOr(pDec.AppealURL, "https://antigravity.google.com/appeal")
							pDec.ActionURL = pDec.AppealURL
							pDec.ActionLabel = nonEmptyOr(pDec.ActionLabel, "Submit Appeal")
							activeRestriction = pDec
						} else {
							preserveExistingTOS = true
						}
					} else if pCode != http.StatusOK {
						preserveExistingTOS = true
					}
				}
			}
		}
		if qErr == nil && qCode == http.StatusOK {
			qOK = true
			buckets = ParseQuotaSummaryBuckets(qRaw)
			bankedResets, modelAvailabilities = parseQuotaSummaryExtras(qRaw)
			if len(buckets) == 0 && len(modelBuckets) > 0 {
				buckets = modelBuckets
			}
			if activeRestriction.Reason != "" {
				status = activeRestriction.Reason
				dec = activeRestriction
				MarkAccountUnhealthyDisk(rec.Email, dec, "quota")
			} else if preserveExistingTOS {
				status = "tos_violation"
			} else {
				clearAccountUnhealthySources(rec.Email)
				status = "ok"
			}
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
		} else if qErr == nil && (qCode == http.StatusForbidden || qCode == http.StatusUnauthorized || qCode == http.StatusPreconditionFailed) && !IsUpstreamProxyOrEdgeBlock(qCode, qRaw) {
			qDec := ClassifyGoogleHTTPStatus(qCode, qRaw)
			if qDec.Reason == "google_blocked" {
				geoBlocked = true
			}
			if qDec.Reason == "tos_violation" || qDec.Reason == "auth_failed" {
				dec = qDec
				status = dec.Reason
				MarkAccountUnhealthyDisk(rec.Email, dec, "quota")
			} else if requiresVerify && !lcaInfo.HasTier {
				status = "verify_required"
				MarkAccountUnhealthyDisk(rec.Email, activeRestriction, "quota")
			} else if len(modelIDs) > 0 && len(modelBuckets) > 0 && activeRestriction.Reason == "" && !preserveExistingTOS {
				buckets = modelBuckets
				clearAccountUnhealthySources(rec.Email)
				status = "ok"
			} else if geoBlocked && qDec.Reason == "google_blocked" && activeRestriction.Reason == "" && !preserveExistingTOS {
				clearAccountUnhealthySources(rec.Email)
				status = "ok"
			} else if preserveExistingTOS {
				status = "tos_violation"
			} else {
				dec = qDec
				status = dec.Reason
				MarkAccountUnhealthyDisk(rec.Email, dec, "quota")
			}
		} else {
			if len(modelBuckets) > 0 {
				buckets = modelBuckets
			}
			if activeRestriction.Reason != "" {
				dec = activeRestriction
				status = dec.Reason
				MarkAccountUnhealthyDisk(rec.Email, dec, "quota")
			}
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
		if status == "ok" && len(buckets) > 0 && !HasRemainingQuota(Account{Quotas: buckets}) {
			status = "exhausted"
		}

		nowISO := time.Now().UTC().Format(time.RFC3339)
		mutateAccountDoc(rec.Email, func(doc map[string]any) bool {
			if len(buckets) > 0 {
				doc["quotas"] = buckets
				doc["quotas_updated_at"] = nowISO
			}
			if lcaInfo.TierID != "" {
				doc["tier_id"] = lcaInfo.TierID
			}
			if planName != "" {
				doc["plan"] = planName
			}
			if tierType != "" {
				doc["tier_type"] = tierType
				curTier, _ := doc["tier"].(string)
				if status == "ok" && (curTier == "" || isErrorTierLabel(curTier) || strings.EqualFold(curTier, "Paid Pro") || strings.EqualFold(curTier, "Free") || strings.EqualFold(curTier, "Ultra") || strings.EqualFold(curTier, "Ultra Lite") || strings.EqualFold(curTier, "Plus")) {
					doc["tier"] = tierType
				}
			}
			if len(modelNames) > 0 {
				doc["available_models"] = modelNames
				doc["available_model_ids"] = modelIDs
				doc["model_count"] = len(modelIDs)
			}
			if lcaInfo.Project != "" {
				doc["cloudaicompanion_project"] = lcaInfo.Project
			}
			// A geo block may also be reported by fetchAvailableModels/retrieveUserQuotaSummary
			// while loadCodeAssist still answers 200, so never clear the bypass unless every
			// probe (loadCodeAssist, models, quota) came back healthy.
			switch {
			case geoBlocked:
				applyGeoBypassInDoc(doc)
			case lcaOK && qOK && status == "ok":
				if bp, _ := doc["is_bypassed"].(bool); bp {
					doc["is_bypassed"] = false
				}
			}
			if lcaOK {
				doc["gcp_managed"] = lcaInfo.GCPManaged
				doc["is_workspace_user"] = lcaInfo.IsWorkspaceUser
				if lcaInfo.ProjectValidationError != "" {
					doc["project_validation_error"] = lcaInfo.ProjectValidationError
				} else {
					delete(doc, "project_validation_error")
				}
				if lcaInfo.AvailableCredits != nil {
					doc["available_credits"] = lcaInfo.AvailableCredits
				} else {
					delete(doc, "available_credits")
				}
			}
			if qOK {
				if bankedResets != nil {
					doc["banked_resets"] = bankedResets
				} else {
					delete(doc, "banked_resets")
				}
				if len(modelAvailabilities) > 0 {
					doc["model_availabilities"] = modelAvailabilities
				} else {
					delete(doc, "model_availabilities")
				}
			}
			if lcaInfo.PlanNotice != "" {
				doc["plan_notice"] = lcaInfo.PlanNotice
				doc["plan_notice_url"] = lcaInfo.PlanNoticeURL
			} else if lcaOK {
				delete(doc, "plan_notice")
				delete(doc, "plan_notice_url")
			}
			switch status {
			case "ok":
				clearHealthFieldsInDoc(doc)
				doc["license_status"] = "ok"
			case "exhausted":
				doc["license_status"] = "exhausted"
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
