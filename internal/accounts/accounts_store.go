package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

const defaultRouterURL = "http://127.0.0.1:41999"

var (
	localDaemonActive atomic.Bool
	accountFileLocks  [64]sync.Mutex
)

// SetLocalDaemonActive prevents internal/accounts mutation helpers from issuing recursive loopback RPCs
// when invoked from inside the Go daemon itself.
func SetLocalDaemonActive(active bool) {
	localDaemonActive.Store(active)
}

// AccountsDir returns the directory storing per-account JSON records and bindings.
func AccountsDir() string {
	if custom := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")); custom != "" {
		return custom
	}
	return filepath.Join(paths.ConfigDir(), "accounts")
}

// RouterBaseURL returns the base loopback HTTP URL for the active multi-account router.
func RouterBaseURL() string {
	if p := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ROUTER_PORT")); p != "" {
		return "http://127.0.0.1:" + p
	}
	return defaultRouterURL
}

func isTestProcess() bool {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" || flag.Lookup("test.v") != nil {
		return true
	}
	if len(os.Args) == 0 {
		return false
	}
	low := strings.ToLower(os.Args[0])
	return strings.HasSuffix(low, ".test") || strings.HasSuffix(low, ".test.exe")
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

// ReadRouterSessionToken reads the local capability token used to authenticate loopback router calls.
func ReadRouterSessionToken() string {
	return readRouterSessionToken()
}

func readRouterSessionToken() string {
	if envTok := strings.TrimSpace(os.Getenv("AGY_SESSION_TOKEN")); envTok != "" {
		return envTok
	}
	fp := filepath.Join(paths.ConfigDir(), "router_session.json")
	raw, err := os.ReadFile(fp)
	if err != nil {
		return ""
	}
	var doc struct {
		Token string `json:"token"`
	}
	if json.Unmarshal(raw, &doc) == nil {
		return strings.TrimSpace(doc.Token)
	}
	return ""
}

func postRouterJSON(path string, body any, timeout time.Duration) ([]byte, bool, error) {
	if localDaemonActive.Load() {
		return nil, false, nil
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, false, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, RouterBaseURL()+path, bytes.NewReader(raw))
	if err != nil {
		return nil, false, err
	}
	req.Header.Set("Content-Type", "application/json")
	if tok := readRouterSessionToken(); tok != "" {
		req.Header.Set("X-Agy-Session-Token", tok)
	}
	resp, err := httpClient(timeout).Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if resp.StatusCode >= 400 {
		return out, true, fmt.Errorf("router HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(out)))
	}
	return out, true, err
}

func lockAccountPath(fp string) func() {
	h := fnv.New32a()
	_, _ = h.Write([]byte(filepath.Clean(fp)))
	mu := &accountFileLocks[h.Sum32()%uint32(len(accountFileLocks))]
	mu.Lock()
	return mu.Unlock
}

func safeAccountFilePath(id string) (string, error) {
	rawID := strings.TrimSpace(id)
	if rawID == "" || strings.ContainsAny(rawID, "/\\") || strings.Contains(rawID, "..") {
		return "", fmt.Errorf("invalid account id %q", id)
	}
	accDir := filepath.Clean(AccountsDir())
	clean := sanitizeAccountFilename(rawID)
	if clean == "" || clean == "." || clean == ".." {
		return "", fmt.Errorf("invalid account id %q", id)
	}
	fp := filepath.Join(accDir, clean+".json")
	if !strings.HasPrefix(fp, accDir+string(os.PathSeparator)) {
		return "", fmt.Errorf("invalid account path for %q", id)
	}
	return fp, nil
}

// UpdateAccountFieldOnDisk atomically mutates an existing account JSON file under per-file locking.
func UpdateAccountFieldOnDisk(email string, mutator func(map[string]any) bool) error {
	if mutator == nil {
		return nil
	}
	fp, err := safeAccountFilePath(email)
	if err != nil {
		return err
	}
	unlock := lockAccountPath(fp)
	defer unlock()
	raw, err := os.ReadFile(fp)
	if err != nil {
		return err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}
	if doc == nil {
		doc = map[string]any{}
	}
	if !mutator(doc) {
		return nil
	}
	return writeJSONFileAtomic(fp, doc)
}

func mergeAccountDoc(fp string, fn func(doc map[string]any) bool) error {
	unlock := lockAccountPath(fp)
	defer unlock()
	doc := map[string]any{}
	if raw, err := os.ReadFile(fp); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	if doc == nil {
		doc = map[string]any{}
	}
	if !fn(doc) {
		return nil
	}
	return writeJSONFileAtomic(fp, doc)
}

func writeJSONFileAtomic(dst string, v any) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := safefs.WriteFileAtomic(dst, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	InvalidateCache()
	return nil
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
	return writeJSONFileAtomic(filepath.Join(AccountsDir(), "account_order.json"), order)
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
	return writeJSONFileAtomic(filepath.Join(AccountsDir(), "bindings.json"), b)
}

func mutateBindings(fn func(b map[string]any) bool) error {
	bindingsMu.Lock()
	defer bindingsMu.Unlock()
	b := readBindingsFile()
	if b == nil {
		b = map[string]any{}
	}
	if !fn(b) {
		return nil
	}
	return writeBindingsFile(b)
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
		if e.Name() == "bindings.json" || e.Name() == "account_order.json" || e.Name() == "router_policy.json" || e.Name() == "subagent_policy.json" || e.Name() == "oauth_credentials.json" || e.Name() == removedNativeFileName {
			continue
		}
		out = append(out, filepath.Join(dir, e.Name()))
	}
	return out
}

func sanitizeAccountFilename(em string) string {
	em = strings.TrimSpace(em)
	em = strings.ReplaceAll(em, "/", "_")
	em = strings.ReplaceAll(em, "\\", "_")
	em = strings.ReplaceAll(em, ":", "_")
	em = strings.ReplaceAll(em, "..", "_")
	return em
}

func sanitizeBackgroundRuleMap(src map[string]BackgroundProviderRule) map[string]BackgroundProviderRule {
	if len(src) == 0 {
		return nil
	}
	out := map[string]BackgroundProviderRule{}
	for k, rule := range src {
		normKey := strings.ToLower(strings.TrimSpace(k))
		if normKey == "" {
			continue
		}
		m := strings.ToLower(strings.TrimSpace(rule.Mode))
		if m != "google" && m != "active" && m != "custom" && m != "inherit" {
			m = "inherit"
		}
		cleanRule := BackgroundProviderRule{
			Mode:      m,
			ModelID:   strings.TrimSpace(rule.ModelID),
			AccountID: strings.TrimSpace(rule.AccountID),
		}
		if cleanRule.Mode != "inherit" || cleanRule.ModelID != "" || cleanRule.AccountID != "" {
			out[normKey] = cleanRule
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// ReadRouterPolicy returns failover & background routing settings from router_policy.json.
func ReadRouterPolicy() RouterPolicy {
	pol := RouterPolicy{
		FailoverPolicy: "smart",
		BackgroundModelRouting: BackgroundModelRouting{
			Mode: "google",
		},
		WorkloadDistribution: WorkloadDistribution{
			ImageMode:  "off",
			ClaudeMode: "off",
		},
	}
	p := filepath.Join(AccountsDir(), "router_policy.json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return pol
	}
	var parsed RouterPolicy
	if json.Unmarshal(raw, &parsed) == nil {
		if parsed.FailoverPolicy == "manual" || parsed.FailoverPolicy == "smart" {
			pol.FailoverPolicy = parsed.FailoverPolicy
		}
		pol.AllowPaidKeyFailover = parsed.AllowPaidKeyFailover
		if parsed.BackgroundModelRouting.Mode == "active" || parsed.BackgroundModelRouting.Mode == "custom" {
			pol.BackgroundModelRouting.Mode = parsed.BackgroundModelRouting.Mode
		}
		pol.BackgroundModelRouting.ModelID = strings.TrimSpace(parsed.BackgroundModelRouting.ModelID)
		pol.BackgroundModelRouting.AccountID = strings.TrimSpace(parsed.BackgroundModelRouting.AccountID)
		pol.BackgroundModelRouting.ByProvider = sanitizeBackgroundRuleMap(parsed.BackgroundModelRouting.ByProvider)
		pol.BackgroundModelRouting.ByAccount = sanitizeBackgroundRuleMap(parsed.BackgroundModelRouting.ByAccount)
		if parsed.WorkloadDistribution.ImageMode == "round_robin" {
			pol.WorkloadDistribution.ImageMode = "round_robin"
		}
		if parsed.WorkloadDistribution.ClaudeMode == "per_chat" || parsed.WorkloadDistribution.ClaudeMode == "per_request" {
			pol.WorkloadDistribution.ClaudeMode = parsed.WorkloadDistribution.ClaudeMode
		}
	}
	return pol
}

// WriteRouterPolicy persists router failover, background routing & workload distribution settings and syncs live router.
func WriteRouterPolicy(pol RouterPolicy) error {
	if pol.FailoverPolicy != "manual" {
		pol.FailoverPolicy = "smart"
	}
	if pol.BackgroundModelRouting.Mode != "active" && pol.BackgroundModelRouting.Mode != "custom" {
		pol.BackgroundModelRouting.Mode = "google"
	}
	pol.BackgroundModelRouting.ModelID = strings.TrimSpace(pol.BackgroundModelRouting.ModelID)
	pol.BackgroundModelRouting.AccountID = strings.TrimSpace(pol.BackgroundModelRouting.AccountID)
	pol.BackgroundModelRouting.ByProvider = sanitizeBackgroundRuleMap(pol.BackgroundModelRouting.ByProvider)
	pol.BackgroundModelRouting.ByAccount = sanitizeBackgroundRuleMap(pol.BackgroundModelRouting.ByAccount)
	if pol.WorkloadDistribution.ImageMode != "round_robin" {
		pol.WorkloadDistribution.ImageMode = "off"
	}
	if pol.WorkloadDistribution.ClaudeMode != "per_chat" && pol.WorkloadDistribution.ClaudeMode != "per_request" {
		pol.WorkloadDistribution.ClaudeMode = "off"
	}
	if err := writeJSONFileAtomic(filepath.Join(AccountsDir(), "router_policy.json"), pol); err != nil {
		return err
	}
	_, _, _ = postRouterJSON("/api/multi-account/failover-policy", map[string]any{
		"failoverPolicy":         pol.FailoverPolicy,
		"allowPaidKeyFailover":   pol.AllowPaidKeyFailover,
		"backgroundModelRouting": pol.BackgroundModelRouting,
		"workloadDistribution":   pol.WorkloadDistribution,
	}, 2500*time.Millisecond)
	return nil
}
