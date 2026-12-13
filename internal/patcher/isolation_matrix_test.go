package patcher

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func TestAddonIsolationMatrixPreservesNeighbors(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))

	ideDir := filepath.Join(tmp, "ide")
	outDir := filepath.Join(ideDir, "resources", "app", "out")
	wbDir := filepath.Join(outDir, "vs", "code", "electron-browser", "workbench")
	wbJsDir := filepath.Join(outDir, "vs", "workbench")
	jetskiDir := filepath.Join(outDir, "jetskiAgent")
	for _, d := range []string{wbDir, wbJsDir, jetskiDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(outDir, "main.js"), []byte(`"out-build/vs/base/common/cloudCode.js"; const a="https://daily-cloudcode-pa.googleapis.com";`+"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(jetskiDir, "main.js"), []byte(`x.get("conversationForking")?.enabled??!1;`+"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(wbJsDir, "workbench.desktop.main.js"), []byte(`x.get("conversationForking")?.enabled??!1;`+"\n"), 0o644)
	_ = os.WriteFile(filepath.Join(wbDir, "workbench.html"), []byte(`<meta content="font-src 'self';">`), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"ideVersion":"2.10.0","checksums":{"main.js":"stale"}}`), 0o644)

	// Install base + all add-ons together
	if _, err := PatchIDE(ideDir, nil, true); err != nil {
		t.Fatalf("PatchIDE matrix install failed: %v", err)
	}

	// Removing gemini_key add-on individually must leave codex, models, share, auto_updater, and selector healthy.
	if err := UnpatchIDEOnly(ideDir, []string{"gemini_key"}); err != nil {
		t.Fatalf("UnpatchIDEOnly(gemini_key) failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outDir, "router", "gemini_byok.js")); !os.IsNotExist(err) {
		t.Fatalf("expected gemini_byok.js removed after gemini_key unpatch")
	}
	for _, mustStay := range []string{"router/codex_router.js", "router/custom_endpoint_router.js", "router/share_gateway.js", "router/updater.js", "router/proxy_agent.js"} {
		if _, err := os.Stat(filepath.Join(outDir, filepath.FromSlash(mustStay))); err != nil {
			t.Fatalf("expected neighbor/shared file %s preserved: %v", mustStay, err)
		}
	}

	// Removing auto_updater must preserve share UI & router because share + selector still remain.
	if err := UnpatchIDEOnly(ideDir, []string{"auto_updater"}); err != nil {
		t.Fatalf("UnpatchIDEOnly(auto_updater) failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outDir, "ui", "share_ui.js")); err != nil {
		t.Fatalf("expected ui/share_ui.js preserved after auto_updater unpatch: %v", err)
	}

	// Verify standalone non-selector patches work on clean App fixture without selector installed.
	appDir := filepath.Join(tmp, "app")
	srcDir := filepath.Join(tmp, "src-asar")
	dist := filepath.Join(srcDir, "dist")
	_ = os.MkdirAll(filepath.Join(dist, "ideInstall"), 0o755)
	_ = os.MkdirAll(filepath.Join(appDir, "resources"), 0o755)
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"name":"antigravity","version":"2.39.0","main":"dist/main.js"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "main.js"), []byte("electron_1.app\n    .whenReady()\n    .then(() => {});\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "preload.js"), []byte("const electron_1 = require('electron');\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "utils.js"), []byte("async function s(win, url) {\n    await win.loadURL(url);\n}\n"), 0o644)
	asarPath := filepath.Join(appDir, "resources", "app.asar")
	if err := asarutil.Pack(asarPath, srcDir, map[string]bool{}); err != nil {
		t.Fatal(err)
	}

	reg, _ := version.LoadPatchRegistry()
	for _, standaloneID := range []string{"rtl", "experiments", "auto_updater"} {
		if _, ok := reg[standaloneID]; !ok {
			continue
		}
		if _, err := PatchApp(appDir, []string{standaloneID}, true); err != nil {
			t.Fatalf("standalone PatchApp(%s) failed without selector: %v", standaloneID, err)
		}
		if err := UnpatchAppOnly(appDir, []string{standaloneID}); err != nil {
			t.Fatalf("standalone UnpatchAppOnly(%s) failed: %v", standaloneID, err)
		}
	}
}
