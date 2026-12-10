package patcher

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
)

func TestPatchAppAndUnpatchRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))

	appDir := filepath.Join(tmp, "app")
	srcDir := filepath.Join(tmp, "src-asar")
	dist := filepath.Join(srcDir, "dist")
	if err := os.MkdirAll(filepath.Join(dist, "ideInstall"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(appDir, "resources"), 0o755); err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"name":"antigravity","version":"2.39.0","main":"dist/main.js"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "main.js"), []byte("electron_1.app\n    .whenReady()\n    .then(() => {});\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "preload.js"), []byte("const electron_1 = require('electron');\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "lsDefaults.js"), []byte("exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "languageServer.js"), []byte("async function startLanguageServer(port, csrf, options = {}) {\n    const loginShellEnv = await shellEnvReads.take();\n    const args = [...baseArgs()];\n    env['ANTIGRAVITY_SERVER_CSRF_TOKEN'] = csrf;\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "ipcHandlers.js"), []byte("function registerIpcHandlers() {\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "ideInstall", "constants.js"), []byte("switch(process.platform) { case 'linux': return '/opt/antigravity'; }\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "utils.js"), []byte(`
function setup(baseWin, hubWcv, curtainView, win, url) {
    const syncHubViewBounds = () => {
        if (!baseWin.isDestroyed?.() && !hubWcv.webContents?.isDestroyed?.()) {
            const [width, height] = baseWin.getContentSize();
            curtainView.setBounds({ x: 0, y: 0, width, height });
            hubWcv.setBounds({ x: 0, y: 0, width, height });
        }
    };
    syncHubViewBounds();
    baseWin.on('resize', syncHubViewBounds);
    win.off?.('resize', syncHubViewBounds);
    await win.loadURL(url);
}
`), 0o644)

	asarPath := filepath.Join(appDir, "resources", "app.asar")
	if err := asarutil.Pack(asarPath, srcDir, map[string]bool{}); err != nil {
		t.Fatal(err)
	}

	applied, err := PatchApp(appDir, nil, true)
	if err != nil {
		t.Fatalf("PatchApp failed: %v", err)
	}
	if len(applied) < 8 {
		t.Fatalf("expected all app patches applied, got %v", applied)
	}

	statuses := InspectTarget("app", appDir)
	for _, st := range statuses {
		if !st.Installed || st.Outdated {
			t.Fatalf("expected %s installed & current, got %+v", st.ID, st)
		}
	}

	if _, err := asarutil.ReadFile(asarPath, "dist/ui/auto_updater_ui.js"); err != nil {
		t.Fatalf("missing packed auto_updater_ui.js: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/ui/share_ui.js"); err != nil {
		t.Fatalf("missing packed share_ui.js: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/antigravity_fork_patch.marker"); err != nil {
		t.Fatalf("missing packed antigravity_fork_patch.marker: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/antigravity_open_ide_patch.marker"); err != nil {
		t.Fatalf("missing packed antigravity_open_ide_patch.marker: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/antigravity_context_cost_patch.marker"); err != nil {
		t.Fatalf("missing packed antigravity_context_cost_patch.marker: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/router/turbo_api.js"); err != nil {
		t.Fatalf("missing packed turbo_api.js: %v", err)
	}

	if err := UnpatchApp(appDir); err != nil {
		t.Fatalf("UnpatchApp failed: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/router/turbo_api.js"); err == nil {
		t.Fatalf("expected turbo_api.js removed after unpatch")
	}
}

func TestPatchIDEAndUnpatch(t *testing.T) {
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

	applied, err := PatchIDE(ideDir, nil, true)
	if err != nil {
		t.Fatalf("PatchIDE failed: %v", err)
	}
	if len(applied) != 8 {
		t.Fatalf("expected 8 IDE patches (models, rtl, selector, experiments, fork, context_cost, share, auto_updater), got %v", applied)
	}
	mainRaw, _ := os.ReadFile(filepath.Join(outDir, "main.js"))
	if !strings.Contains(string(mainRaw), "antigravity-rtl-main.js") || !strings.Contains(string(mainRaw), "antigravity-auto-updater-main.js") || !strings.Contains(string(mainRaw), "antigravity-share-main.js") {
		t.Fatalf("IDE main.js missing expected imports: %s", string(mainRaw))
	}
	csRes, err := checksums.Verify(ideDir)
	if err != nil || len(csRes) != 1 || !csRes[0].Match {
		t.Fatalf("expected IDE checksums valid after PatchIDE, got %+v (%v)", csRes, err)
	}

	if err := UnpatchIDE(ideDir); err != nil {
		t.Fatalf("UnpatchIDE failed: %v", err)
	}
}

func TestSinglePatchUnpatchAndTestedVersions(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))

	appDir := filepath.Join(tmp, "app")
	srcDir := filepath.Join(tmp, "src-asar")
	dist := filepath.Join(srcDir, "dist")
	if err := os.MkdirAll(filepath.Join(dist, "ideInstall"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(appDir, "resources"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"name":"antigravity","version":"2.39.0","main":"dist/main.js"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "main.js"), []byte("electron_1.app\n    .whenReady()\n    .then(() => {});\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "preload.js"), []byte("const electron_1 = require('electron');\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "lsDefaults.js"), []byte("exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "languageServer.js"), []byte("async function startLanguageServer(port, csrf, options = {}) {\n    const loginShellEnv = await shellEnvReads.take();\n    const args = [...baseArgs()];\n    env['ANTIGRAVITY_SERVER_CSRF_TOKEN'] = csrf;\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "ipcHandlers.js"), []byte("function registerIpcHandlers() {\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "ideInstall", "constants.js"), []byte("switch(process.platform) { case 'linux': return '/opt/antigravity'; }\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "utils.js"), []byte("function setup(baseWin, hubWcv, curtainView, win, url) {\n    const syncHubViewBounds = () => { baseWin.getContentSize(); };\n    syncHubViewBounds(); baseWin.on('resize', syncHubViewBounds); win.off?.('resize', syncHubViewBounds);\n    await win.loadURL(url);\n}\n"), 0o644)

	asarPath := filepath.Join(appDir, "resources", "app.asar")
	if err := asarutil.Pack(asarPath, srcDir, map[string]bool{}); err != nil {
		t.Fatal(err)
	}
	if _, err := PatchApp(appDir, nil, true); err != nil {
		t.Fatalf("PatchApp failed: %v", err)
	}
	if err := UnpatchAppOnly(appDir, []string{"rtl"}); err != nil {
		t.Fatalf("UnpatchAppOnly failed: %v", err)
	}

	statuses := InspectTarget("app", appDir)
	byID := map[string]TargetPatchStatus{}
	for _, s := range statuses {
		byID[s.ID] = s
	}
	if byID["rtl"].Installed {
		t.Fatalf("expected rtl to be unpatched")
	}
	if !byID["selector"].Installed || !byID["auto_updater"].Installed {
		t.Fatalf("expected selector and auto_updater to remain installed after UnpatchAppOnly(rtl)")
	}
	if byID["auto_updater"].TestedVersions["app"] == "" {
		t.Fatalf("expected TestedVersions populated in InspectTarget, got %+v", byID["auto_updater"])
	}
}
