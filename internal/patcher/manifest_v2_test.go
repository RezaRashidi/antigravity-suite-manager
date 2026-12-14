package patcher

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func TestManifestV2SchemaAndReferenceCountedCleanup(t *testing.T) {
	reg, err := version.LoadPatchRegistry()
	if err != nil {
		t.Fatalf("LoadPatchRegistry failed: %v", err)
	}
	for id, meta := range reg {
		if len(meta.OwnedFiles) == 0 {
			t.Fatalf("patch %q missing ownedFiles in schema v2", id)
		}
		if len(meta.Anchors) == 0 {
			t.Fatalf("patch %q missing anchors in schema v2", id)
		}
	}

	root := t.TempDir()
	mustWrite := func(rel string) {
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("ok"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	mustWrite("multi_account_ui.js")
	mustWrite("agy_turbo_client.js")
	mustWrite("ui/auto_updater_ui.js")
	mustWrite("antigravity_auto_updater_patch.marker")
	mustWrite("experiments_catalog.cjs")

	// Removing selector while auto_updater remains MUST preserve sharedFiles (agy_turbo_client.js) and auto_updater owned ui/.
	if err := CleanupManifestFiles(root, reg, []string{"auto_updater"}, []string{"selector"}); err != nil {
		t.Fatalf("CleanupManifestFiles failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "multi_account_ui.js")); !os.IsNotExist(err) {
		t.Fatalf("expected selector-owned multi_account_ui.js to be removed")
	}
	for _, preserved := range []string{"agy_turbo_client.js", "ui/auto_updater_ui.js"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(preserved))); err != nil {
			t.Fatalf("expected %s to be preserved while auto_updater remains active: %v", preserved, err)
		}
	}

	// Removing the final active patch removes unreferenced sharedFiles as well.
	if err := CleanupManifestFiles(root, reg, nil, []string{"auto_updater"}); err != nil {
		t.Fatalf("CleanupManifestFiles final pass failed: %v", err)
	}
	for _, gone := range []string{"agy_turbo_client.js", "ui/auto_updater_ui.js"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(gone))); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed once last dependent patch uninstalled", gone)
		}
	}
}

func TestValidateTargetAnchorsFailsCleanlyOnMissingAnchor(t *testing.T) {
	reg, err := version.LoadPatchRegistry()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	_ = os.WriteFile(filepath.Join(root, "utils.js"), []byte("// renamed Electron API"), 0o644)
	err = ValidateTargetAnchors("app", root, reg, []string{"rtl"})
	if err == nil || !strings.Contains(err.Error(), "anchor preflight failed") {
		t.Fatalf("expected explicit anchor preflight failure, got %v", err)
	}

	badReg := map[string]version.PatchMeta{
		"bad": {Anchors: map[string][]string{"app": {"../outside.js"}}},
	}
	if err := ValidateTargetAnchors("app", root, badReg, []string{"bad"}); err == nil {
		t.Fatalf("expected ValidateTargetAnchors to reject escaping relative anchor path")
	}
}

func TestPatchVersionsManifestAlignmentAndLegacyContextCostUnpatch(t *testing.T) {
	reg, err := version.LoadPatchRegistry()
	if err != nil {
		t.Fatalf("LoadPatchRegistry failed: %v", err)
	}
	hasAll := func(list []string, want ...string) bool {
		set := map[string]bool{}
		for _, item := range list {
			set[item] = true
		}
		for _, w := range want {
			if !set[w] {
				return false
			}
		}
		return true
	}

	if !hasAll(reg["rtl"].OwnedFiles, "antigravity-rtl-client.js", "antigravity-rtl-main.js") {
		t.Fatalf("rtl.ownedFiles missing IDE files: %v", reg["rtl"].OwnedFiles)
	}
	if !hasAll(reg["experiments"].OwnedFiles, "experiments_ui_ide.js", "antigravity-experiments-main.js") {
		t.Fatalf("experiments.ownedFiles missing IDE files: %v", reg["experiments"].OwnedFiles)
	}
	if !hasAll(reg["telemetry"].OwnedFiles, "telemetry", "telemetry_ui.js", "antigravity-telemetry-main.js") {
		t.Fatalf("telemetry.ownedFiles misaligned: %v", reg["telemetry"].OwnedFiles)
	}
	if !hasAll(reg["response_export"].OwnedFiles, "response_export", "response_export_ui.js", "response_exporter.cjs", "antigravity-response-export-main.js") {
		t.Fatalf("response_export.ownedFiles misaligned: %v", reg["response_export"].OwnedFiles)
	}
	if !hasAll(reg["stall_guard"].OwnedFiles, "stall_guard", "stall_guard_ui.js", "antigravity-stall-guard-main.js") {
		t.Fatalf("stall_guard.ownedFiles misaligned: %v", reg["stall_guard"].OwnedFiles)
	}
	if !hasAll(reg["chat_tools"].OwnedFiles, "chat_tools", "chat_tools_ui.js", "antigravity-chat-tools-main.js") {
		t.Fatalf("chat_tools.ownedFiles misaligned: %v", reg["chat_tools"].OwnedFiles)
	}
	if !hasAll(reg["context_cost"].OwnedFiles, "context_cost", "response_cost_ui.js", "antigravity-context-cost-main.js") {
		t.Fatalf("context_cost.ownedFiles misaligned: %v", reg["context_cost"].OwnedFiles)
	}
	if !hasAll(reg["auto_updater"].OwnedFiles, "auto_updater_ui.js", "ui/auto_updater_ui.js") {
		t.Fatalf("auto_updater.ownedFiles misaligned: %v", reg["auto_updater"].OwnedFiles)
	}
	if !hasAll(reg["share"].OwnedFiles, "share_ui.js", "ui/share_ui.js") {
		t.Fatalf("share.ownedFiles misaligned: %v", reg["share"].OwnedFiles)
	}
	for _, id := range []string{"selector", "experiments", "telemetry", "response_export", "stall_guard", "chat_tools", "context_cost", "share"} {
		if !hasAll(reg[id].SharedFiles, "experiments_catalog.js", "experiments_catalog.cjs") {
			t.Fatalf("%s.sharedFiles missing catalog variants: %v", id, reg[id].SharedFiles)
		}
	}
	for _, depID := range []string{"telemetry", "stall_guard", "context_cost"} {
		if !hasAll(reg[depID].Requires, "selector") {
			t.Fatalf("%s must explicitly require selector, got %v", depID, reg[depID].Requires)
		}
		plan, autoAdded, pErr := ResolveApplyPlan(reg, "app", nil, []string{depID})
		if pErr != nil || len(autoAdded) != 1 || autoAdded[0] != "selector" || len(plan) != 2 || plan[0] != "selector" {
			t.Fatalf("ResolveApplyPlan(%s) mismatch: plan=%v autoAdded=%v err=%v", depID, plan, autoAdded, pErr)
		}
	}
	for _, indID := range []string{"experiments", "response_export", "chat_tools"} {
		if len(reg[indID].Requires) != 0 {
			t.Fatalf("%s must remain standalone without selector dependency, got %v", indID, reg[indID].Requires)
		}
		plan, autoAdded, pErr := ResolveApplyPlan(reg, "app", nil, []string{indID})
		if pErr != nil || len(autoAdded) != 0 || len(plan) != 1 || plan[0] != indID {
			t.Fatalf("ResolveApplyPlan(%s) standalone mismatch: plan=%v autoAdded=%v err=%v", indID, plan, autoAdded, pErr)
		}
	}

	// Verify IDE context_cost writes V2 marker and cleans up legacy V1 marker/backup.
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))
	outDir := filepath.Join(tmp, "ide", "resources", "app", "out")
	jetskiDir := filepath.Join(outDir, "jetskiAgent")
	wbDir := filepath.Join(outDir, "vs", "workbench")
	for _, d := range []string{jetskiDir, wbDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(outDir, "main.js"), []byte("// main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(jetskiDir, "main.js"), []byte("// orig\n"), 0o644)
	_ = os.WriteFile(filepath.Join(wbDir, "workbench.desktop.main.js"), []byte("// wb\n"), 0o644)

	if err := patchIdeContextCost(outDir, reg["context_cost"].Version); err != nil {
		t.Fatalf("patchIdeContextCost failed: %v", err)
	}
	markerRaw, err := os.ReadFile(filepath.Join(outDir, "antigravity_context_cost_patch.marker"))
	if err != nil || !strings.Contains(string(markerRaw), "ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V2") {
		t.Fatalf("expected V2 IDE context_cost marker, got %q (%v)", string(markerRaw), err)
	}
	unpatchIdeContextCost(outDir)
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_context_cost_patch.marker")); !os.IsNotExist(err) {
		t.Fatalf("expected context_cost marker removed after unpatch")
	}

	// Simulate legacy V1 marker + .exp-bak and ensure unpatch cleans both.
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_context_cost_patch.marker"), []byte("ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V1|VER=1.0.0\n"), 0o644)
	_ = os.WriteFile(filepath.Join(jetskiDir, "main.js.exp-bak"), []byte("// legacy-orig\n"), 0o644)
	unpatchIdeContextCost(outDir)
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_context_cost_patch.marker")); !os.IsNotExist(err) {
		t.Fatalf("expected legacy V1 context_cost marker removed")
	}
	if _, err := os.Stat(filepath.Join(jetskiDir, "main.js.exp-bak")); !os.IsNotExist(err) {
		t.Fatalf("expected legacy .exp-bak removed")
	}
	if got, _ := os.ReadFile(filepath.Join(jetskiDir, "main.js")); string(got) != "// legacy-orig\n" {
		t.Fatalf("expected legacy .exp-bak restored, got %q", string(got))
	}
}
