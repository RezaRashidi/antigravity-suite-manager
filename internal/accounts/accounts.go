// Package accounts manages multi-account state, quota refresh, native login sync, and active bindings.
package accounts

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"
)

// QuotaBucket mirrors quota data stored per model family and window.
type QuotaBucket struct {
	Family      string  `json:"family"`
	Window      string  `json:"window"`
	Fraction    float64 `json:"fraction"`
	Percent     int     `json:"percent"`
	Label       string  `json:"label"`
	ResetTime   string  `json:"reset_time"`
	Description string  `json:"description"`
}

// RateLimitError mirrors HTTP 429 error metadata recorded on an account.
type RateLimitError struct {
	StatusCode  int    `json:"statusCode"`
	Model       string `json:"model"`
	Message     string `json:"message"`
	ResetTime   string `json:"resetTime"`
	At          string `json:"at"`
	ExpiresAtMs int64  `json:"expiresAtMs,omitempty"`
}

// BackgroundProviderRule configures an optional per-provider utility routing override.
type BackgroundProviderRule struct {
	Mode      string `json:"mode"`
	ModelID   string `json:"modelId,omitempty"`
	AccountID string `json:"accountId,omitempty"`
}

// BackgroundModelRouting configures where internal utility models (titles, summaries, autocomplete) route.
type BackgroundModelRouting struct {
	Mode       string                            `json:"mode"`
	ModelID    string                            `json:"modelId,omitempty"`
	AccountID  string                            `json:"accountId,omitempty"`
	ByProvider map[string]BackgroundProviderRule `json:"byProvider,omitempty"`
	ByAccount  map[string]BackgroundProviderRule `json:"byAccount,omitempty"`
}

// WorkloadDistribution controls cross-account load spreading for specialized model groups.
type WorkloadDistribution struct {
	ImageMode  string `json:"imageMode"`
	ClaudeMode string `json:"claudeMode"`
}

// RouterPolicy stores failover, background routing, and workload distribution rules from router_policy.json.
type RouterPolicy struct {
	FailoverPolicy         string                 `json:"failoverPolicy"`
	AllowPaidKeyFailover   bool                   `json:"allowPaidKeyFailover"`
	BackgroundModelRouting BackgroundModelRouting `json:"backgroundModelRouting"`
	WorkloadDistribution   WorkloadDistribution   `json:"workloadDistribution"`
}

// DiscoveredModel describes a model fetched from a Custom Endpoint URL and whether it is enabled.
type DiscoveredModel struct {
	ID               string `json:"id"`
	DisplayName      string `json:"displayName,omitempty"`
	ContextWindow    int    `json:"contextWindow,omitempty"`
	MaxOutputTokens  int    `json:"maxOutputTokens,omitempty"`
	SupportsThinking bool   `json:"supportsThinking,omitempty"`
	SupportsVision   bool   `json:"supportsVision,omitempty"`
	Enabled          bool   `json:"enabled"`
	Manual           bool   `json:"manual,omitempty"`
}

// Account mirrors sanitized account + quota + health status.
type Account struct {
	Email                string            `json:"email"`
	DisplayEmail         string            `json:"display_email,omitempty"`
	Provider             string            `json:"provider,omitempty"`
	ProviderPreset       string            `json:"provider_preset,omitempty"`
	APIFormat            string            `json:"api_format,omitempty"`
	APIURL               string            `json:"api_url,omitempty"`
	AllowUnauthorized    bool              `json:"allow_unauthorized,omitempty"`
	Label                string            `json:"label,omitempty"`
	Name                 string            `json:"name"`
	Plan                 string            `json:"plan"`
	Tier                 string            `json:"tier"`
	TierID               string            `json:"tier_id,omitempty"`
	TierType             string            `json:"tier_type"`
	KeySuffix            string            `json:"key_suffix,omitempty"`
	ChatGPTAccountID     string            `json:"chatgpt_account_id,omitempty"`
	BaseURL              string            `json:"base_url,omitempty"`
	PaidMetered          bool              `json:"paid_metered,omitempty"`
	DiscoveredModels     []DiscoveredModel `json:"discovered_models,omitempty"`
	AvailableModels      []string          `json:"available_models,omitempty"`
	IsPrimary            bool              `json:"is_primary"`
	IsBypassed           bool              `json:"is_bypassed"`
	LicenseStatus        string            `json:"license_status"`
	LicenseMessage       string            `json:"license_message"`
	VerifyURL            string            `json:"verify_url"`
	AppealURL            string            `json:"appeal_url"`
	ActionURL            string            `json:"action_url"`
	ActionLabel          string            `json:"action_label"`
	ErrorBadge           string            `json:"error_badge"`
	ReasonCode           string            `json:"reason_code"`
	RefreshError         string            `json:"refresh_error"`
	ModelCount           int               `json:"model_count"`
	ContextWindow        int               `json:"context_window,omitempty"`
	ModelContextWindows  map[string]int    `json:"model_context_windows,omitempty"`
	ReasoningSummary     string            `json:"reasoning_summary,omitempty"`
	CloudAICompanionProj string            `json:"cloudaicompanion_project,omitempty"`
	PlanNotice           string            `json:"plan_notice,omitempty"`
	PlanNoticeURL        string            `json:"plan_notice_url,omitempty"`
	AvailableModelIDs    []string          `json:"available_model_ids,omitempty"`
	QuotasUpdatedAt      string            `json:"quotas_updated_at,omitempty"`
	UnhealthySource      string            `json:"unhealthy_source,omitempty"`
	UnhealthyAt          string            `json:"unhealthy_at,omitempty"`
	UnhealthyUntil       string            `json:"unhealthy_until,omitempty"`
	Quotas               []QuotaBucket     `json:"quotas"`
	RateLimitError       *RateLimitError   `json:"rate_limit_error,omitempty"`
}

// Snapshot represents full multi-account state + bindings + router connectivity.
type Snapshot struct {
	Accounts      []Account      `json:"accounts"`
	Bindings      map[string]any `json:"bindings"`
	SharedAppIde  bool           `json:"shared_app_ide"`
	ActiveDefault string         `json:"active_default"`
	ActiveApp     string         `json:"active_app"`
	ActiveIde     string         `json:"active_ide"`
	RouterOnline  bool           `json:"router_online"`
	ImportedCount int            `json:"imported_count,omitempty"`
	Order         []string       `json:"order"`
	RouterPolicy  RouterPolicy   `json:"router_policy,omitempty"`
}

func decodeSnapshotPolicy(raw []byte, snap *Snapshot) {
	var env struct {
		Policy       *RouterPolicy `json:"policy"`
		RouterPolicy *RouterPolicy `json:"router_policy"`
	}
	if json.Unmarshal(raw, &env) == nil {
		if env.RouterPolicy != nil && env.RouterPolicy.FailoverPolicy != "" {
			snap.RouterPolicy = *env.RouterPolicy
		} else if env.Policy != nil && env.Policy.FailoverPolicy != "" {
			snap.RouterPolicy = *env.Policy
		}
	}
	if snap.RouterPolicy.FailoverPolicy == "" {
		snap.RouterPolicy = ReadRouterPolicy()
	}
}

// LoadSnapshot queries live router if online, else falls back cleanly to disk accounts + bindings.
// Inside an active daemon process it reads directly from disk/cache to prevent recursive HTTP self-loops.
func LoadSnapshot() Snapshot {
	if localDaemonActive.Load() {
		snap := ReadDiskSnapshot()
		snap.RouterOnline = true
		return snap
	}
	snap := Snapshot{Bindings: map[string]any{}, SharedAppIde: true}
	if imp, err := SyncNativeAccounts(); err == nil && imp > 0 {
		snap.ImportedCount = imp
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1800*time.Millisecond)
	defer cancel()
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, RouterBaseURL()+"/api/multi-account/state", nil); err == nil {
		if tok := readRouterSessionToken(); tok != "" {
			req.Header.Set("X-Agy-Session-Token", tok)
		}
		if resp, err := httpClient(1800 * time.Millisecond).Do(req); err == nil {
			defer resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				if raw, err := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024)); err == nil {
					var rawObj map[string]any
					_ = json.Unmarshal(raw, &rawObj)
					if json.Unmarshal(raw, &snap) == nil && snap.Accounts != nil {
						hydrateRouterSnapshot(&snap, raw, rawObj, snap.ImportedCount)
						return snap
					}
				}
			}
		}
	}

	// Disk fallback (when App/IDE/Router is closed)
	return ReadDiskSnapshot()
}

// ReadDiskSnapshot reads accounts, bindings, order, and router policy directly from local disk without RPC.
func ReadDiskSnapshot() Snapshot {
	snap := Snapshot{Bindings: map[string]any{}, SharedAppIde: true}
	snap.RouterPolicy = ReadRouterPolicy()
	snap.Bindings = readBindingsFile()
	if sh, ok := snap.Bindings["__shared_app_ide"].(bool); ok {
		snap.SharedAppIde = sh
	}
	if act, ok := snap.Bindings["__active_account"].(string); ok {
		snap.ActiveDefault = act
	}
	if actApp, ok := snap.Bindings["__active_app_account"].(string); ok && actApp != "" {
		snap.ActiveApp = actApp
	}
	if actIde, ok := snap.Bindings["__active_ide_account"].(string); ok && actIde != "" {
		snap.ActiveIde = actIde
	}
	snap.Order = readOrderFile()
	orderIdx := map[string]int{}
	for i, em := range snap.Order {
		orderIdx[strings.ToLower(em)] = i
	}

	for _, fp := range findAccountFiles() {
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var acc Account
		if json.Unmarshal(raw, &acc) != nil || strings.TrimSpace(acc.Email) == "" {
			continue
		}
		acc.Provider = inferAccountProvider(acc.Provider, acc.Email)
		if acc.RateLimitError != nil && acc.RateLimitError.ExpiresAtMs > 0 && time.Now().UnixMilli() >= acc.RateLimitError.ExpiresAtMs {
			acc.RateLimitError = nil
		}
		if acc.UnhealthyUntil != "" && isUnhealthyExpired(acc.UnhealthyUntil, time.Now()) && !isStickyRestrictionStatus(acc.LicenseStatus) {
			clearSnapshotAccountHealth(&acc)
		}
		if acc.Provider != "" && acc.Provider != "google_oauth" && acc.LicenseStatus == "ok" && strings.HasPrefix(acc.RefreshError, "Refresh failed") {
			acc.RefreshError = ""
		}
		if acc.ModelCount == 0 {
			var m map[string]any
			if json.Unmarshal(raw, &m) == nil {
				if arr, ok := m["available_models"].([]any); ok {
					acc.ModelCount = len(arr)
				}
			}
		}
		snap.Accounts = append(snap.Accounts, acc)
	}

	slices.SortStableFunc(snap.Accounts, func(a, b Account) int {
		oi, okI := orderIdx[strings.ToLower(a.Email)]
		oj, okJ := orderIdx[strings.ToLower(b.Email)]
		if okI && okJ {
			return cmp.Compare(oi, oj)
		}
		if okI != okJ {
			if okI {
				return -1
			}
			return 1
		}
		if a.IsPrimary != b.IsPrimary {
			if a.IsPrimary {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.Email, b.Email)
	})
	if snap.ActiveDefault == "" && len(snap.Accounts) > 0 {
		for _, a := range snap.Accounts {
			if a.IsPrimary {
				snap.ActiveDefault = a.Email
				break
			}
		}
		if snap.ActiveDefault == "" {
			snap.ActiveDefault = snap.Accounts[0].Email
		}
	}
	if snap.SharedAppIde {
		snap.ActiveApp = snap.ActiveDefault
		snap.ActiveIde = snap.ActiveDefault
	} else {
		if snap.ActiveApp == "" {
			snap.ActiveApp = snap.ActiveDefault
		}
		if snap.ActiveIde == "" {
			snap.ActiveIde = snap.ActiveDefault
		}
	}
	sanitizeSnapshotEmails(&snap)
	return snap
}

// RefreshAll triggers live quota refresh on router if online.
func RefreshAll(force bool) (Snapshot, error) {
	return RefreshAccount("", force)
}

// RefreshAccount refreshes quotas & verification/license status for a single account (or all if email=="") matching Account Selector logic.
func RefreshAccount(email string, force bool) (Snapshot, error) {
	if localDaemonActive.Load() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = RefreshLiveAccounts(ctx, email, force)
		InvalidateCache()
		snap := ReadDiskSnapshot()
		snap.RouterOnline = true
		return snap, nil
	}
	imported, _ := SyncNativeAccounts()
	u := RouterBaseURL() + "/api/multi-account/state?refresh=1&wait=1"
	if force {
		u += "&force=1"
	}
	if em := strings.TrimSpace(email); em != "" {
		u += "&email=" + url.QueryEscape(em)
	}
	refCtx, refCancel := context.WithTimeout(context.Background(), 9*time.Second)
	defer refCancel()
	refReq, reqErr := http.NewRequestWithContext(refCtx, http.MethodGet, u, nil)
	if reqErr != nil {
		return LoadSnapshot(), reqErr
	}
	if tok := readRouterSessionToken(); tok != "" {
		refReq.Header.Set("X-Agy-Session-Token", tok)
	}
	resp, err := httpClient(9 * time.Second).Do(refReq)
	if err != nil {
		snap := LoadSnapshot()
		if imported > snap.ImportedCount {
			snap.ImportedCount = imported
		}
		if strings.TrimSpace(email) == "" {
			return snap, nil
		}
		return snap, fmt.Errorf("router offline (start Antigravity App or IDE to live-refresh quotas): %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		snap := LoadSnapshot()
		if imported > snap.ImportedCount {
			snap.ImportedCount = imported
		}
		return snap, fmt.Errorf("router HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8*1024*1024))
	if err != nil {
		return LoadSnapshot(), err
	}
	snap := Snapshot{Bindings: map[string]any{}, SharedAppIde: true}
	var rawObj map[string]any
	_ = json.Unmarshal(raw, &rawObj)
	if err := json.Unmarshal(raw, &snap); err != nil {
		return LoadSnapshot(), err
	}
	if snap.Accounts == nil {
		return LoadSnapshot(), fmt.Errorf("invalid router snapshot")
	}
	hydrateRouterSnapshot(&snap, raw, rawObj, imported)
	return snap, nil
}

func hydrateRouterSnapshot(snap *Snapshot, raw []byte, rawObj map[string]any, imported int) {
	snap.RouterOnline = true
	if imported > snap.ImportedCount {
		snap.ImportedCount = imported
	}
	decodeSnapshotPolicy(raw, snap)
	snap.Order = readOrderFile()
	diskB := readBindingsFile()
	if _, hasTopShared := rawObj["shared_app_ide"]; !hasTopShared {
		if sh, ok := snap.Bindings["__shared_app_ide"].(bool); ok {
			snap.SharedAppIde = sh
		} else if sh, ok := diskB["__shared_app_ide"].(bool); ok {
			snap.SharedAppIde = sh
		} else {
			snap.SharedAppIde = true
		}
	}
	if snap.ActiveApp == "" {
		if v, ok := snap.Bindings["__active_app_account"].(string); ok && v != "" {
			snap.ActiveApp = v
		} else if v, ok := diskB["__active_app_account"].(string); ok && v != "" {
			snap.ActiveApp = v
		} else {
			snap.ActiveApp = snap.ActiveDefault
		}
	}
	if snap.ActiveIde == "" {
		if v, ok := snap.Bindings["__active_ide_account"].(string); ok && v != "" {
			snap.ActiveIde = v
		} else if v, ok := diskB["__active_ide_account"].(string); ok && v != "" {
			snap.ActiveIde = v
		} else {
			snap.ActiveIde = snap.ActiveDefault
		}
	}
	if snap.SharedAppIde && snap.ActiveDefault != "" {
		snap.ActiveApp = snap.ActiveDefault
		snap.ActiveIde = snap.ActiveDefault
	}
	sanitizeSnapshotEmails(snap)
}

func clearSnapshotAccountHealth(acc *Account) {
	if acc.LicenseStatus != "" && acc.LicenseStatus != "ok" {
		acc.LicenseStatus = "ok"
	}
	acc.LicenseMessage = ""
	acc.ErrorBadge = ""
	acc.ReasonCode = ""
	acc.VerifyURL = ""
	acc.AppealURL = ""
	acc.ActionURL = ""
	acc.ActionLabel = ""
	acc.RefreshError = ""
	acc.UnhealthySource = ""
	acc.UnhealthyAt = ""
	acc.UnhealthyUntil = ""
	if isErrorTierLabel(acc.Tier) {
		acc.Tier = acc.TierType
	}
}
