package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"
)

// SmartSwitch picks the highest-priority healthy account with quota and activates it for both targets.
func SmartSwitch() (string, error) {
	return SmartSwitchTarget("both")
}

// SmartSwitchTarget picks the highest-priority healthy account with quota and activates it for target ("app", "ide", or "both").
func SmartSwitchTarget(target string) (string, error) {
	scope := strings.ToLower(strings.TrimSpace(target))
	if scope != "app" && scope != "ide" {
		scope = "both"
	}
	if raw, online, err := postRouterJSON("/api/multi-account/smart-switch", map[string]any{"target": scope}, 4000*time.Millisecond); online {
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
	bestIdx := -1
	bestScore := -1
	for i, a := range snap.Accounts {
		sc := ScoreAccountForSwitch(a)
		if sc > bestScore {
			bestScore = sc
			bestIdx = i
		}
	}
	if bestIdx >= 0 {
		chosen := snap.Accounts[bestIdx].Email
		if err := SetActiveTarget(chosen, scope); err != nil {
			return "", err
		}
		return chosen, nil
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
		unlock := lockAccountPath(fp)
		raw, err := os.ReadFile(fp)
		if err != nil {
			unlock()
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			unlock()
			continue
		}
		em, _ := doc["email"].(string)
		if em == "" {
			unlock()
			continue
		}
		isTarget := strings.EqualFold(em, target)
		doc["is_primary"] = isTarget
		_ = writeJSONFileAtomic(fp, doc)
		unlock()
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
	if err := mutateBindings(func(b map[string]any) bool {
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
		return true
	}); err != nil {
		return err
	}
	if _, online, err := postRouterJSON("/api/multi-account/set-active", map[string]string{"email": target, "target": scope}, 3000*time.Millisecond); online && err != nil {
		return err
	}
	return nil
}

// SetSharedAppIde toggles whether Antigravity App and Antigravity IDE share the exact same active account.
func SetSharedAppIde(shared bool) error {
	if err := mutateBindings(func(b map[string]any) bool {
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
		return true
	}); err != nil {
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
	if _, err := safeAccountFilePath(target); err != nil {
		return err
	}
	var tokenFPs []string
	for _, fp := range findAccountFiles() {
		unlock := lockAccountPath(fp)
		raw, err := os.ReadFile(fp)
		if err != nil {
			unlock()
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			unlock()
			continue
		}
		em, _ := doc["email"].(string)
		if strings.EqualFold(em, target) {
			tokenFPs = append(tokenFPs, collectTokenFPsFromDoc(doc)...)
			_ = os.Remove(fp)
		}
		unlock()
	}
	_ = mutateBindings(func(b map[string]any) bool {
		changed := false
		for k, v := range b {
			if k == "__active_account" || k == "__active_app_account" || k == "__active_ide_account" {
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
		if !changed {
			return false
		}
		// Auto-promote healthy fallback for cleared active targets.
		snapAfter := ReadDiskSnapshot()
		fallback := ""
		bestScore := -1
		for _, a := range snapAfter.Accounts {
			if strings.EqualFold(a.Email, target) {
				continue
			}
			if sc := ScoreAccountForSwitch(a); sc > bestScore {
				bestScore = sc
				fallback = a.Email
			}
		}
		if fallback == "" && len(snapAfter.Accounts) > 0 {
			for _, a := range snapAfter.Accounts {
				if !strings.EqualFold(a.Email, target) {
					fallback = a.Email
					break
				}
			}
		}
		if fallback != "" {
			if _, ok := b["__active_account"]; !ok {
				b["__active_account"] = fallback
			}
			if _, ok := b["__active_app_account"]; !ok {
				b["__active_app_account"] = fallback
			}
			if _, ok := b["__active_ide_account"]; !ok {
				b["__active_ide_account"] = fallback
			}
		}
		return true
	})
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
	tokenFPs = append(tokenFPs, collectCurrentNativeFPsForEmail(target)...)
	RecordRemovedNativeSuppression(target, tokenFPs)
	InvalidateCache()
	_, _, _ = postRouterJSON("/api/multi-account/remove", map[string]string{"email": target}, 2500*time.Millisecond)
	return nil
}

// StartOAuthLogin triggers Google OAuth login via live router or bundled oauth.js script.
func StartOAuthLogin() (string, error) {
	if out, online, err := postRouterJSON("/api/multi-account/login", map[string]any{"openBrowser": true, "copyUrl": true}, 5*time.Second); online {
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

	// Router offline: run native Pure-Go Google OAuth PKCE callback listener
	if sess, err := StartGoogleOAuthSession(context.Background(), true); err == nil && sess != nil {
		return sess.AuthURL, nil
	} else if err != nil {
		return "", err
	}
	return "", fmt.Errorf("failed starting Google OAuth sign-in")
}
