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
	mustWrite("router/server.js")
	mustWrite("router/proxy_agent.js")
	mustWrite("router/package.json")
	mustWrite("router/pricing.js")
	mustWrite("ui/auto_updater_ui.js")
	mustWrite("antigravity_auto_updater_patch.marker")
	mustWrite("experiments_catalog.cjs")

	// Removing selector while auto_updater remains MUST preserve sharedFiles (proxy_agent.js, package.json, pricing.js) and auto_updater owned ui/.
	if err := CleanupManifestFiles(root, reg, []string{"auto_updater"}, []string{"selector"}); err != nil {
		t.Fatalf("CleanupManifestFiles failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "router", "server.js")); !os.IsNotExist(err) {
		t.Fatalf("expected selector-owned router/server.js to be removed")
	}
	for _, preserved := range []string{"router/proxy_agent.js", "router/package.json", "router/pricing.js", "ui/auto_updater_ui.js"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(preserved))); err != nil {
			t.Fatalf("expected %s to be preserved while auto_updater remains active: %v", preserved, err)
		}
	}

	// Removing the final active patch removes unreferenced sharedFiles as well.
	if err := CleanupManifestFiles(root, reg, nil, []string{"auto_updater"}); err != nil {
		t.Fatalf("CleanupManifestFiles final pass failed: %v", err)
	}
	for _, gone := range []string{"router/proxy_agent.js", "router/package.json", "router/pricing.js", "ui/auto_updater_ui.js"} {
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
}
