package patcher

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestPurgePatchDataSelectiveAndDefaultKeep(t *testing.T) {
	tmpHome := t.TempDir()
	t.Setenv("REAL_HOME", tmpHome)
	t.Setenv("HOME", tmpHome)

	cfgDir := filepath.Join(tmpHome, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	cacheDir := filepath.Join(tmpHome, ".cache", "antigravity-suite")
	gemDir := filepath.Join(tmpHome, ".gemini", "antigravity")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", cacheDir)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(tmpHome, ".cache"))
	for _, d := range []string{accDir, cacheDir, gemDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeDummy := func(p, content string) {
		if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	googleFile := filepath.Join(accDir, "user1@example.com.json")
	codexFile := filepath.Join(accDir, "codex-user1@example.com.json")
	gemKeyFile := filepath.Join(accDir, "gemini-key-work.json")
	customFile := filepath.Join(accDir, "custom-gw.json")
	bindingsFile := filepath.Join(accDir, "bindings.json")
	expFile := filepath.Join(cfgDir, "experiments.json")
	rtlFile := filepath.Join(cfgDir, "rtl_config.json")
	shareFile := filepath.Join(cfgDir, "shares.json")
	updaterFile := filepath.Join(cacheDir, "updater_state.json")

	writeDummy(googleFile, `{"email":"user1@example.com"}`)
	writeDummy(codexFile, `{"email":"codex-user1@example.com","provider":"codex_oauth"}`)
	writeDummy(gemKeyFile, `{"email":"gemini-key-work","provider":"gemini_api_key"}`)
	writeDummy(customFile, `{"email":"custom-gw","provider":"custom_endpoint"}`)
	writeDummy(bindingsFile, `{"__active_account":"codex-user1@example.com","c1":"codex-user1@example.com","c2":"user1@example.com"}`)
	writeDummy(expFile, `{"flags":{"a":true}}`)
	writeDummy(rtlFile, `{"rtl":true}`)
	writeDummy(shareFile, `{"shares":[]}`)
	writeDummy(updaterFile, `{"checkedAt":1}`)

	// Purging codex deletes codex account & prunes codex bindings without touching google, gemini-key, custom, or other configs.
	removed, err := PurgePatchData([]string{"codex"})
	if err != nil {
		t.Fatalf("PurgePatchData(codex) error: %v", err)
	}
	if removed < 1 {
		t.Fatalf("expected codex files purged, got %d", removed)
	}
	if _, err := os.Stat(codexFile); !os.IsNotExist(err) {
		t.Fatalf("expected codexFile deleted")
	}
	for _, keep := range []string{googleFile, gemKeyFile, customFile, expFile, rtlFile, shareFile, updaterFile} {
		if _, err := os.Stat(keep); err != nil {
			t.Fatalf("expected unrelated file %s preserved, err=%v", keep, err)
		}
	}
	rawB, _ := os.ReadFile(bindingsFile)
	var bMap map[string]any
	if json.Unmarshal(rawB, &bMap) != nil {
		t.Fatalf("bindings.json corrupted after prune: %s", string(rawB))
	}
	if _, exists := bMap["c1"]; exists {
		t.Fatalf("expected codex binding c1 pruned")
	}
	if bMap["c2"] != "user1@example.com" {
		t.Fatalf("expected google binding c2 preserved, got %+v", bMap)
	}

	// Verify InspectTarget exposes HasData=true for data-bearing patches and HasData=false for fork/open_ide/window_bounds.
	statuses := InspectTarget("app", "")
	byID := map[string]TargetPatchStatus{}
	for _, st := range statuses {
		byID[st.ID] = st
	}
	if !byID["codex"].HasData || byID["codex"].DataLabel == "" {
		t.Fatalf("expected codex HasData=true & DataLabel set, got %+v", byID["codex"])
	}
	if byID["fork"].HasData || byID["open_ide"].HasData || byID["window_bounds"].HasData {
		t.Fatalf("expected fork/open_ide/window_bounds HasData=false")
	}

	// ResolveUnpatchPurgeIDs with only==nil must inspect only installed IDs on target, never return all canonical patches.
	appDir := filepath.Join(tmpHome, "app-dir")
	ideDir := filepath.Join(tmpHome, "ide-dir")
	_ = os.MkdirAll(filepath.Join(appDir, "resources"), 0o755)
	_ = os.MkdirAll(filepath.Join(ideDir, "resources", "app", "out"), 0o755)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "antigravity_rtl_patch.marker"), []byte("RTL"), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "antigravity_codex_patch.marker"), []byte("CODEX"), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "suite_patches.json"), []byte(`{"patches":{"rtl":{"version":"2.1.6"},"codex":{"version":"1.0.12"}}}`), 0o644)
	gotEmptyApp := ResolveUnpatchPurgeIDs("app", appDir, nil)
	if len(gotEmptyApp) != 0 {
		t.Fatalf("expected empty ResolveUnpatchPurgeIDs for unpatched app, got %v", gotEmptyApp)
	}
	// Sibling IDE still has rtl & codex installed: FilterPurgeIDsForRemainingTargets must preserve them.
	filtered := FilterPurgeIDsForRemainingTargets([]string{"rtl", "codex", "share"}, "", ideDir)
	if len(filtered) != 1 || filtered[0] != "share" {
		t.Fatalf("expected only [share] remaining after filtering sibling IDE patches, got %v", filtered)
	}

	// replaceInStartLanguageServer must not inject __antigravityModelPatchUrl into unrelated functions.
	lsSample := "async function startLanguageServer() {\n    const args = [...base];\n    return args;\n}\nasync function otherHelper() {\n    const args = [...other];\n    return args;\n}\n"
	outLs := replaceInStartLanguageServer(lsSample, func(body string) string {
		return reLsArgsSpreadEnd.ReplaceAllString(body, "$1 /* PATCHED */")
	})
	if got := outLs; !containsExactlyOnce(got, "/* PATCHED */") {
		t.Fatalf("expected patch scoped strictly to startLanguageServer, got:\n%s", got)
	}
}

func containsExactlyOnce(hay, needle string) bool {
	i := 0
	count := 0
	for {
		idx := len(hay)
		if pos := func() int {
			for k := i; k <= len(hay)-len(needle); k++ {
				if hay[k:k+len(needle)] == needle {
					return k
				}
			}
			return -1
		}(); pos >= 0 {
			idx = pos
			count++
			i = idx + len(needle)
		} else {
			break
		}
	}
	return count == 1
}
