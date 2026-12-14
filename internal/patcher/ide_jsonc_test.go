package patcher

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPatchIdeModelsPreservesJSONCAndCleansOrphanModelPatch(t *testing.T) {
	tmp := t.TempDir()
	homeDir := filepath.Join(tmp, "home")
	t.Setenv("REAL_HOME", homeDir)
	t.Setenv("HOME", homeDir)

	ideDir := filepath.Join(tmp, "ide")
	outDir := filepath.Join(ideDir, "resources", "app", "out")
	_ = os.MkdirAll(filepath.Join(outDir, "jetskiAgent"), 0o755)
	_ = os.MkdirAll(filepath.Join(outDir, "vs", "workbench"), 0o755)
	_ = os.WriteFile(filepath.Join(outDir, "main.js"), []byte(`conversationForking:!1;`), 0o644)
	_ = os.WriteFile(filepath.Join(outDir, "jetskiAgent", "main.js"), []byte(`const x = cfg.get("conversationForking")?.enabled??!1; const c = "$0.00";`), 0o644)
	_ = os.WriteFile(filepath.Join(outDir, "vs", "workbench", "workbench.desktop.main.js"), []byte(`conversationForking:!1;`), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"version":"2.10.0","checksums":{}}`), 0o644)

	sp := ideSettingsPath()
	_ = os.MkdirAll(filepath.Dir(sp), 0o755)
	jsonc := `{
  // User comment here
  "editor.fontSize": 15, /* block comment */
  "files.autoSave": "afterDelay",
}` + "\n"
	if err := os.WriteFile(sp, []byte(jsonc), 0o644); err != nil {
		t.Fatal(err)
	}

	_ = os.MkdirAll(filepath.Join(outDir, "modelPatch"), 0o755)
	if err := patchIdeModels(outDir, "1.0.0"); err != nil {
		t.Fatalf("patchIdeModels JSONC failed: %v", err)
	}
	rawAfter, _ := os.ReadFile(sp)
	if !strings.Contains(string(rawAfter), `"editor.fontSize"`) || !strings.Contains(string(rawAfter), `"jetski.cloudCodeUrl"`) || !strings.Contains(string(rawAfter), `41999`) {
		t.Fatalf("expected existing settings + jetski.cloudCodeUrl (:41999) preserved, got:\n%s", string(rawAfter))
	}
	if _, err := os.Stat(filepath.Join(outDir, "modelPatch")); !os.IsNotExist(err) {
		t.Fatalf("expected legacy outDir/modelPatch cleaned up cleanly")
	}

	// Corrupt JSON must return error and refuse to overwrite user settings.json
	_ = os.WriteFile(sp, []byte(`{ broken: json`), 0o644)
	if err := patchIdeModels(outDir, "1.0.0"); err == nil {
		t.Fatalf("expected error refusing to overwrite invalid settings.json")
	}
	corr, _ := os.ReadFile(sp)
	if string(corr) != `{ broken: json` {
		t.Fatalf("corrupted settings.json should remain untouched")
	}

	// Unpatching models without codex must clean orphaned outDir/modelPatch
	_ = os.WriteFile(sp, rawAfter, 0o644)
	unpatchIdeModels(outDir)
	if _, err := os.Stat(filepath.Join(outDir, "modelPatch")); err == nil {
		t.Fatalf("expected orphaned outDir/modelPatch removed when codex is absent")
	}

	// Selective unpatchIdeContextCost must preserve fork patch in jetskiAgent/main.js
	if err := patchIdeFork(ideDir, outDir, "1.0.0"); err != nil {
		t.Fatalf("patchIdeFork failed: %v", err)
	}
	if err := patchIdeContextCost(outDir, "1.0.0"); err != nil {
		t.Fatalf("patchIdeContextCost failed: %v", err)
	}
	unpatchIdeContextCost(outDir)
	jmAfter, _ := os.ReadFile(filepath.Join(outDir, "jetskiAgent", "main.js"))
	if !strings.Contains(string(jmAfter), "/*FORK_EXP*/!0") {
		t.Fatalf("expected fork patch preserved after selective unpatchIdeContextCost, got: %s", string(jmAfter))
	}
}
