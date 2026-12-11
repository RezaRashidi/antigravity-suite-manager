package accounts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const defaultRouterURL = "http://127.0.0.1:41999"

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
	StatusCode int    `json:"statusCode"`
	Model      string `json:"model"`
	Message    string `json:"message"`
	ResetTime  string `json:"resetTime"`
	At         string `json:"at"`
}

// Account mirrors sanitized account + quota + health status.
type Account struct {
	Email          string          `json:"email"`
	Name           string          `json:"name"`
	Plan           string          `json:"plan"`
	Tier           string          `json:"tier"`
	TierType       string          `json:"tier_type"`
	IsPrimary      bool            `json:"is_primary"`
	IsBypassed     bool            `json:"is_bypassed"`
	LicenseStatus  string          `json:"license_status"`
	LicenseMessage string          `json:"license_message"`
	VerifyURL      string          `json:"verify_url"`
	AppealURL      string          `json:"appeal_url"`
	ActionURL      string          `json:"action_url"`
	ActionLabel    string          `json:"action_label"`
	ErrorBadge     string          `json:"error_badge"`
	ReasonCode     string          `json:"reason_code"`
	RefreshError   string          `json:"refresh_error"`
	ModelCount     int             `json:"model_count"`
	Quotas         []QuotaBucket   `json:"quotas"`
	RateLimitError *RateLimitError `json:"rate_limit_error,omitempty"`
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
}

func AccountsDir() string {
	if custom := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")); custom != "" {
		return custom
	}
	return filepath.Join(paths.ConfigDir(), "accounts")
}

func RouterBaseURL() string {
	if p := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ROUTER_PORT")); p != "" {
		return "http://127.0.0.1:" + p
	}
	return defaultRouterURL
}

func isTestProcess() bool {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" || os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR") != "" {
		return true
	}
	return len(os.Args) > 0 && strings.HasSuffix(strings.ToLower(os.Args[0]), ".test")
}

func sanitizeLiveEmail(email string) string {
	em := strings.TrimSpace(email)
	if em == "" {
		return ""
	}
	low := strings.ToLower(em)
	if !isTestProcess() && (strings.HasSuffix(low, "@example.com") || strings.HasSuffix(low, "@example.org")) {
		return ""
	}
	return em
}

func sanitizeSnapshotEmails(snap *Snapshot) {
	if snap == nil || isTestProcess() {
		return
	}
	clean := make([]Account, 0, len(snap.Accounts))
	for _, a := range snap.Accounts {
		if sanitizeLiveEmail(a.Email) != "" {
			clean = append(clean, a)
		}
	}
	snap.Accounts = clean
	snap.ActiveDefault = sanitizeLiveEmail(snap.ActiveDefault)
	snap.ActiveApp = sanitizeLiveEmail(snap.ActiveApp)
	snap.ActiveIde = sanitizeLiveEmail(snap.ActiveIde)
	if snap.Bindings != nil {
		for _, key := range []string{"__active_account", "__active_app_account", "__active_ide_account"} {
			if raw, ok := snap.Bindings[key].(string); ok && sanitizeLiveEmail(raw) == "" && strings.TrimSpace(raw) != "" {
				delete(snap.Bindings, key)
			}
		}
		if defObj, ok := snap.Bindings["__default__"].(map[string]any); ok {
			if raw, _ := defObj["email"].(string); sanitizeLiveEmail(raw) == "" && strings.TrimSpace(raw) != "" {
				delete(snap.Bindings, "__default__")
			}
		}
	}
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
	if snap.ActiveApp == "" {
		snap.ActiveApp = snap.ActiveDefault
	}
	if snap.ActiveIde == "" {
		snap.ActiveIde = snap.ActiveDefault
	}
}

func httpClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout}
}

func postRouterJSON(path string, body any, timeout time.Duration) ([]byte, bool, error) {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, RouterBaseURL()+path, bytes.NewReader(raw))
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := httpClient(timeout).Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return out, true, fmt.Errorf("router HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(out)))
	}
	return out, true, err
}

func readOrderFile() []string {
	p := filepath.Join(AccountsDir(), "account_order.json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return nil
	}
	var order []string
	_ = json.Unmarshal(raw, &order)
	return order
}

func writeOrderFile(order []string) error {
	dir := AccountsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(order, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "account_order.json"), append(raw, '\n'), 0o600)
}

func readBindingsFile() map[string]any {
	p := filepath.Join(AccountsDir(), "bindings.json")
	out := map[string]any{}
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &out)
	}
	return out
}

func writeBindingsFile(b map[string]any) error {
	dir := AccountsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(b, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, "bindings.json.tmp")
	dst := filepath.Join(dir, "bindings.json")
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

func findAccountFiles() []string {
	dir := AccountsDir()
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range ents {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		if e.Name() == "bindings.json" || e.Name() == "account_order.json" {
			continue
		}
		out = append(out, filepath.Join(dir, e.Name()))
	}
	return out
}

// LoadSnapshot queries live router if online, else falls back cleanly to disk accounts + bindings.
func LoadSnapshot() Snapshot {
	snap := Snapshot{Bindings: map[string]any{}, SharedAppIde: true}
	if imp, err := SyncNativeAccounts(); err == nil && imp > 0 {
		snap.ImportedCount = imp
	}
	if resp, err := httpClient(1800 * time.Millisecond).Get(RouterBaseURL() + "/api/multi-account/state"); err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == 200 {
			if raw, rErr := io.ReadAll(resp.Body); rErr == nil {
				var rawObj map[string]any
				_ = json.Unmarshal(raw, &rawObj)
				if json.Unmarshal(raw, &snap) == nil && snap.Accounts != nil {
					snap.RouterOnline = true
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
					sanitizeSnapshotEmails(&snap)
					return snap
				}
			}
		}
	}

	// Disk fallback (when App/IDE/Router is closed)
	if imp, err := SyncNativeAccounts(); err == nil && imp > 0 {
		snap.ImportedCount = imp
	}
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

	sort.SliceStable(snap.Accounts, func(i, j int) bool {
		oi, okI := orderIdx[strings.ToLower(snap.Accounts[i].Email)]
		oj, okJ := orderIdx[strings.ToLower(snap.Accounts[j].Email)]
		if okI && okJ {
			return oi < oj
		}
		if okI != okJ {
			return okI
		}
		if snap.Accounts[i].IsPrimary != snap.Accounts[j].IsPrimary {
			return snap.Accounts[i].IsPrimary
		}
		return snap.Accounts[i].Email < snap.Accounts[j].Email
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
	imported, _ := SyncNativeAccounts()
	u := RouterBaseURL() + "/api/multi-account/state?refresh=1&wait=1"
	if force {
		u += "&force=1"
	}
	if em := strings.TrimSpace(email); em != "" {
		u += "&email=" + url.QueryEscape(em)
	}
	resp, err := httpClient(9 * time.Second).Get(u)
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
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return LoadSnapshot(), err
	}
	var snap Snapshot
	if err := json.Unmarshal(raw, &snap); err != nil {
		return LoadSnapshot(), err
	}
	snap.RouterOnline = true
	snap.ImportedCount = imported
	snap.Order = readOrderFile()
	diskB := readBindingsFile()
	if _, hasTopShared := snap.Bindings["__shared_app_ide"]; !hasTopShared && snap.SharedAppIde {
		if sh, ok := diskB["__shared_app_ide"].(bool); ok {
			snap.SharedAppIde = sh
		}
	}
	if snap.ActiveApp == "" {
		snap.ActiveApp = snap.ActiveDefault
	}
	if snap.ActiveIde == "" {
		snap.ActiveIde = snap.ActiveDefault
	}
	return snap, nil
}

// SmartSwitch picks the highest-priority healthy account with quota and activates it.
func SmartSwitch() (string, error) {
	if raw, online, err := postRouterJSON("/api/multi-account/smart-switch", map[string]any{}, 4000*time.Millisecond); online {
		if err != nil {
			return "", err
		}
		var res struct {
			OK     bool   `json:"ok"`
			Email  string `json:"email"`
			Error  string `json:"error"`
		}
		if json.Unmarshal(raw, &res) == nil && res.OK && res.Email != "" {
			return res.Email, nil
		}
	}
	snap := LoadSnapshot()
	for _, a := range snap.Accounts {
		if a.RateLimitError != nil {
			continue
		}
		switch a.LicenseStatus {
		case "verify_required", "auth_failed", "no_license", "exhausted":
			continue
		}
		hasQ := len(a.Quotas) == 0
		for _, q := range a.Quotas {
			if q.Percent > 0 || q.Fraction > 0 {
				hasQ = true
				break
			}
		}
		if !hasQ {
			continue
		}
		if err := SetActiveTarget(a.Email, "both"); err != nil {
			return "", err
		}
		return a.Email, nil
	}
	return "", fmt.Errorf("no healthy account with remaining quota found")
}

// SetPrimary promotes email as primary both via live router and in accounts/*.json.
func SetPrimary(email string) error {
	target := strings.TrimSpace(email)
	if target == "" {
		return fmt.Errorf("email required")
	}
	for _, fp := range findAccountFiles() {
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		em, _ := doc["email"].(string)
		if em == "" {
			continue
		}
		isTarget := strings.EqualFold(em, target)
		doc["is_primary"] = isTarget
		out, _ := json.MarshalIndent(doc, "", "  ")
		_ = os.WriteFile(fp, append(out, '\n'), 0o600)
	}
	_, _, _ = postRouterJSON("/api/multi-account/set-primary", map[string]string{"email": target}, 2500*time.Millisecond)
	return nil
}

// SetActive sets __active_account globally (and updates open router + default binding).
func SetActive(email string) error {
	return SetActiveTarget(email, "both")
}

// SetActiveTarget assigns an active account for "both", "app", or "ide" while preserving shared-mode semantics.
func SetActiveTarget(email, scope string) error {
	target := strings.TrimSpace(email)
	if target == "" {
		return fmt.Errorf("email required")
	}
	if scope != "app" && scope != "ide" {
		scope = "both"
	}
	b := readBindingsFile()
	shared := true
	if v, ok := b["__shared_app_ide"].(bool); ok {
		shared = v
	}
	if shared || scope == "both" {
		b["__active_account"] = target
		b["__active_app_account"] = target
		b["__active_ide_account"] = target
	} else if scope == "ide" {
		b["__active_ide_account"] = target
	} else {
		b["__active_app_account"] = target
		b["__active_account"] = target
	}
	b["__default__"] = map[string]any{
		"cascade_id": "__default__",
		"email":      target,
		"model":      "",
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
	if err := writeBindingsFile(b); err != nil {
		return err
	}
	if _, online, err := postRouterJSON("/api/multi-account/set-active", map[string]string{"email": target, "target": scope}, 3000*time.Millisecond); online && err != nil {
		return err
	}
	return nil
}

// SetSharedAppIde toggles whether Antigravity App and Antigravity IDE share the exact same active account.
func SetSharedAppIde(shared bool) error {
	b := readBindingsFile()
	b["__shared_app_ide"] = shared
	if shared {
		cur, _ := b["__active_app_account"].(string)
		if cur == "" {
			cur, _ = b["__active_account"].(string)
		}
		if cur != "" {
			b["__active_account"] = cur
			b["__active_app_account"] = cur
			b["__active_ide_account"] = cur
		}
	} else {
		cur, _ := b["__active_account"].(string)
		if cur != "" {
			if v, _ := b["__active_app_account"].(string); v == "" {
				b["__active_app_account"] = cur
			}
			if v, _ := b["__active_ide_account"].(string); v == "" {
				b["__active_ide_account"] = cur
			}
		}
	}
	if err := writeBindingsFile(b); err != nil {
		return err
	}
	_, _, _ = postRouterJSON("/api/multi-account/set-shared", map[string]any{"shared": shared}, 2500*time.Millisecond)
	return nil
}

// MoveOrder shifts email priority up (delta < 0) or down (delta > 0).
func MoveOrder(email string, delta int) error {
	snap := LoadSnapshot()
	order := make([]string, 0, len(snap.Accounts))
	for _, a := range snap.Accounts {
		order = append(order, a.Email)
	}
	idx := -1
	for i, em := range order {
		if strings.EqualFold(em, email) {
			idx = i
			break
		}
	}
	if idx < 0 {
		return fmt.Errorf("account %q not found", email)
	}
	next := idx + delta
	if next < 0 || next >= len(order) {
		return nil
	}
	order[idx], order[next] = order[next], order[idx]
	if err := writeOrderFile(order); err != nil {
		return err
	}
	_, _, _ = postRouterJSON("/api/multi-account/reorder", map[string]any{"order": order}, 2500*time.Millisecond)
	return nil
}

// Remove deletes an account from disk, order, and live router.
func Remove(email string) error {
	target := strings.TrimSpace(email)
	if target == "" {
		return fmt.Errorf("email required")
	}
	for _, fp := range findAccountFiles() {
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		em, _ := doc["email"].(string)
		if strings.EqualFold(em, target) {
			_ = os.Remove(fp)
		}
	}
	b := readBindingsFile()
	changed := false
	for k, v := range b {
		if k == "__active_account" {
			if s, ok := v.(string); ok && strings.EqualFold(s, target) {
				delete(b, k)
				changed = true
			}
			continue
		}
		if s, ok := v.(string); ok && strings.EqualFold(s, target) {
			delete(b, k)
			changed = true
		} else if m, ok := v.(map[string]any); ok {
			if s, ok := m["email"].(string); ok && strings.EqualFold(s, target) {
				delete(b, k)
				changed = true
			}
		}
	}
	if changed {
		_ = writeBindingsFile(b)
	}
	_, _, _ = postRouterJSON("/api/multi-account/remove", map[string]string{"email": target}, 2500*time.Millisecond)
	return nil
}

// StartOAuthLogin triggers Google OAuth login via live router or bundled oauth.js script.
func StartOAuthLogin() (string, error) {
	if out, online, err := postRouterJSON("/api/multi-account/login", map[string]any{"copyUrl": true}, 5*time.Second); online {
		if err != nil {
			return "", err
		}
		var resp map[string]any
		if json.Unmarshal(out, &resp) == nil {
			if u, _ := resp["authUrl"].(string); u != "" {
				return u, nil
			}
		}
		return "OAuth browser session started", nil
	}

	// Router offline: try invoking suite router/oauth.js via Node without requiring App open
	suiteOauth := filepath.Join(paths.HomeDir(), ".antigravity-suite-manager", "bin", "lib", "patch", "router", "oauth.js")
	if _, err := os.Stat(suiteOauth); err == nil {
		if nodeBin, err := exec.LookPath("node"); err == nil {
			script := fmt.Sprintf("const o=require(%q);(o.addAccountInteractive||o.startRemoteOAuthSession)({openBrowser:true,copyToClipboard:true}).then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1);});", suiteOauth)
			cmd := exec.Command(nodeBin, "-e", script)
			cmd.Env = append(os.Environ(), "REAL_HOME="+paths.HomeDir())
			if err := cmd.Start(); err == nil {
				return "Launched OAuth sign-in in browser", nil
			}
		}
	}
	return "", fmt.Errorf("start Antigravity App or IDE first (or install node) to run OAuth sign-in")
}
