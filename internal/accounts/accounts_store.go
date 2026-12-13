package accounts

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const defaultRouterURL = "http://127.0.0.1:41999"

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

func writeJSONFileAtomic(dst string, v any) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.%d.tmp", dst, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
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
		if e.Name() == "bindings.json" || e.Name() == "account_order.json" || e.Name() == "router_policy.json" || e.Name() == "subagent_policy.json" || e.Name() == "oauth_credentials.json" {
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
	}
	return pol
}

// WriteRouterPolicy persists router failover & background routing settings and syncs live router if online.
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
	if err := writeJSONFileAtomic(filepath.Join(AccountsDir(), "router_policy.json"), pol); err != nil {
		return err
	}
	_, _, _ = postRouterJSON("/api/multi-account/failover-policy", map[string]any{
		"failoverPolicy":         pol.FailoverPolicy,
		"allowPaidKeyFailover":   pol.AllowPaidKeyFailover,
		"backgroundModelRouting": pol.BackgroundModelRouting,
	}, 2500*time.Millisecond)
	return nil
}
