package patcher

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func removeFilesByPrefix(dir string, prefixes ...string) int {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	removed := 0
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		low := strings.ToLower(name)
		for _, pfx := range prefixes {
			if strings.HasPrefix(low, strings.ToLower(pfx)) && strings.HasSuffix(low, ".json") {
				if os.Remove(filepath.Join(dir, name)) == nil {
					removed++
				}
				break
			}
		}
	}
	return removed
}

func removeGoogleAccounts(accDir string) int {
	entries, err := os.ReadDir(accDir)
	if err != nil {
		return 0
	}
	metaFiles := map[string]bool{
		"bindings.json": true, "account_order.json": true,
		"router_policy.json": true, "subagent_policy.json": true,
		"oauth_credentials.json": true,
	}
	removed := 0
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".json") {
			continue
		}
		n := strings.ToLower(ent.Name())
		if metaFiles[n] || strings.HasPrefix(n, "codex-") || strings.HasPrefix(n, "openai-key-") ||
			strings.HasPrefix(n, "gemini-key-") || strings.HasPrefix(n, "custom-") {
			continue
		}
		if os.Remove(filepath.Join(accDir, ent.Name())) == nil {
			removed++
		}
	}
	return removed
}

func pruneBindingsByPrefix(accDir string, prefixes ...string) {
	bp := filepath.Join(accDir, "bindings.json")
	raw, err := os.ReadFile(bp)
	if err != nil {
		return
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return
	}
	changed := false
	hasPfx := func(email string) bool {
		low := strings.ToLower(strings.TrimSpace(email))
		for _, p := range prefixes {
			if strings.HasPrefix(low, p) {
				return true
			}
		}
		return false
	}
	for k, v := range m {
		if k == "__active_account" || k == "__active_app_account" || k == "__active_ide_account" {
			if em, ok := v.(string); ok && hasPfx(em) {
				delete(m, k)
				changed = true
			}
			continue
		}
		if obj, ok := v.(map[string]any); ok {
			if em, _ := obj["email"].(string); hasPfx(em) {
				delete(m, k)
				changed = true
			}
		} else if em, ok := v.(string); ok && hasPfx(em) {
			delete(m, k)
			changed = true
		}
	}
	if !changed {
		return
	}
	if out, err := json.MarshalIndent(m, "", "  "); err == nil {
		_ = safefs.WriteFileAtomic(bp, append(out, '\n'), 0o600)
	}
}

func patchDataAccountsDir(cfgDir string) string {
	if v := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")); v != "" {
		return v
	}
	return filepath.Join(cfgDir, "accounts")
}

// PurgePatchData permanently deletes persisted user accounts, keys, or config files owned by each patch ID.
// Call this ONLY when the user explicitly chooses to delete data during unpatch.
func PurgePatchData(patchIDs []string) (int, error) {
	if len(patchIDs) > 0 {
		_, _ = backups.Create("suite", "pre-purge")
	}
	cfgDir := paths.ConfigDir()
	accDir := patchDataAccountsDir(cfgDir)
	cacheDir := paths.CacheDir()
	homeDir := paths.HomeDir()
	selectorPurged := false
	for _, id := range patchIDs {
		if id == "selector" {
			selectorPurged = true
			break
		}
	}
	removed := 0
	for _, rawID := range patchIDs {
		switch strings.TrimSpace(rawID) {
		case "selector":
			removed += removeGoogleAccounts(accDir)
			for _, f := range []string{
				filepath.Join(accDir, "bindings.json"),
				filepath.Join(accDir, "account_order.json"),
				filepath.Join(accDir, "router_policy.json"),
				filepath.Join(accDir, "oauth_credentials.json"),
				paths.ProxyConfigPath(),
				paths.LegacyProxyConfigPath(),
				filepath.Join(cfgDir, "multi_account_bindings.json"),
			} {
				if os.Remove(f) == nil {
					removed++
				}
			}
		case "codex":
			removed += removeFilesByPrefix(accDir, "codex-", "openai-key-")
			if !selectorPurged {
				pruneBindingsByPrefix(accDir, "codex-", "openai-key-")
			}
		case "gemini_key":
			removed += removeFilesByPrefix(accDir, "gemini-key-")
			if !selectorPurged {
				pruneBindingsByPrefix(accDir, "gemini-key-")
			}
		case "models":
			removed += removeFilesByPrefix(accDir, "custom-")
			if os.Remove(filepath.Join(homeDir, ".gemini", "antigravity", "custom_models.json")) == nil {
				removed++
			}
			if !selectorPurged {
				pruneBindingsByPrefix(accDir, "custom-")
			}
		case "experiments":
			for _, f := range []string{filepath.Join(cfgDir, "experiments.json"), filepath.Join(cfgDir, "model_prices.json")} {
				if os.Remove(f) == nil {
					removed++
				}
			}
		case "rtl":
			if os.Remove(filepath.Join(cfgDir, "rtl_config.json")) == nil {
				removed++
			}
		case "share":
			if os.Remove(filepath.Join(cfgDir, "shares.json")) == nil {
				removed++
			}
		case "auto_updater":
			removed += removeFilesByPrefix(cacheDir, "updater_state")
		}
	}
	return removed, nil
}

// ResolveUnpatchPurgeIDs determines the full list of patch IDs (including cascade dependents) whose data should be purged.
func ResolveUnpatchPurgeIDs(targetKind, installDir string, only []string) []string {
	reg, _ := version.LoadPatchRegistry()
	var installed []string
	for _, st := range InspectTarget(targetKind, installDir) {
		if st.Installed {
			installed = append(installed, st.ID)
		}
	}
	if len(only) == 0 {
		return installed
	}
	plan, _ := ResolveUnpatchPlan(reg, installed, only)
	if len(plan) > 0 {
		return plan
	}
	return only
}

// FilterPurgeIDsForRemainingTargets drops any patch ID still installed on any remaining target so shared user data survives.
func FilterPurgeIDsForRemainingTargets(candidateIDs []string, siblingAppDir, siblingIDEDir string) []string {
	inUse := map[string]bool{}
	if strings.TrimSpace(siblingAppDir) != "" {
		for _, st := range InspectTarget("app", siblingAppDir) {
			if st.Installed {
				inUse[st.ID] = true
			}
		}
	}
	if strings.TrimSpace(siblingIDEDir) != "" {
		for _, st := range InspectTarget("ide", siblingIDEDir) {
			if st.Installed {
				inUse[st.ID] = true
			}
		}
	}
	out := make([]string, 0, len(candidateIDs))
	for _, id := range candidateIDs {
		if !inUse[strings.TrimSpace(id)] {
			out = append(out, id)
		}
	}
	return out
}
