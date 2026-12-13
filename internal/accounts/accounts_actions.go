package accounts

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// SmartSwitch picks the highest-priority healthy account with quota and activates it.
func SmartSwitch() (string, error) {
	if raw, online, err := postRouterJSON("/api/multi-account/smart-switch", map[string]any{}, 4000*time.Millisecond); online {
		if err != nil {
			return "", err
		}
		var res struct {
			OK    bool   `json:"ok"`
			Email string `json:"email"`
			Error string `json:"error"`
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
		case "verify_required", "auth_failed", "no_license", "exhausted", "tos_violation", "google_blocked":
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
		_ = writeJSONFileAtomic(fp, doc)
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
	if shared || scope != "ide" {
		b["__default__"] = map[string]any{
			"cascade_id": "__default__",
			"email":      target,
			"model":      "",
			"updated_at": time.Now().UTC().Format(time.RFC3339),
		}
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
	if order := readOrderFile(); len(order) > 0 {
		filtered := make([]string, 0, len(order))
		orderChanged := false
		for _, em := range order {
			if strings.EqualFold(em, target) {
				orderChanged = true
				continue
			}
			filtered = append(filtered, em)
		}
		if orderChanged {
			_ = writeOrderFile(filtered)
		}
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
				go func() { _ = cmd.Wait() }()
				return "Launched OAuth sign-in in browser", nil
			}
		}
	}
	return "", fmt.Errorf("start Antigravity App or IDE first (or install node) to run OAuth sign-in")
}
