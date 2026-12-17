package patcher

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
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
		if !st.SupportedOnCurrentOS {
			if st.Installed {
				t.Fatalf("expected unsupported patch %s not installed, got %+v", st.ID, st)
			}
			continue
		}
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
	lsJS, err := asarutil.ReadFile(asarPath, "dist/languageServer.js")
	if err != nil {
		t.Fatalf("missing packed languageServer.js: %v", err)
	}
	if !strings.Contains(string(lsJS), "__suiteDevUiUrl") || strings.Contains(string(lsJS), "+ '/devui'") {
		t.Fatalf("expected AGY_DEV_UI_URL in languageServer.js to have scheme+host+port only without /devui path, got: %s", string(lsJS))
	}
	utilsJS, err := asarutil.ReadFile(asarPath, "dist/utils.js")
	if err != nil {
		t.Fatalf("missing packed utils.js: %v", err)
	}
	if !strings.Contains(string(utilsJS), "_agyMultiAccountUiAttached") {
		t.Fatalf("expected per-window _agyMultiAccountUiAttached guard in dist/utils.js")
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/agy_turbo_client.js"); err != nil {
		t.Fatalf("missing packed agy_turbo_client.js: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/multi_account_ui.js"); err != nil {
		t.Fatalf("missing packed multi_account_ui.js: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/modelPatch/proxy.js"); err == nil {
		t.Fatalf("legacy modelPatch proxy MUST NOT be packed")
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/router/api.js"); err == nil {
		t.Fatalf("legacy Node router MUST NOT be packed")
	}

	mainJS, err := asarutil.ReadFile(asarPath, "dist/main.js")
	if err != nil {
		t.Fatalf("missing packed main.js: %v", err)
	}
	if !strings.Contains(string(mainJS), "AGY_STDIO_EPIPE_GUARD_START") || !strings.Contains(string(mainJS), "'EPIPE'") {
		t.Fatalf("expected EPIPE guard in dist/main.js")
	}

	if err := UnpatchApp(appDir); err != nil {
		t.Fatalf("UnpatchApp failed: %v", err)
	}
	if _, err := asarutil.ReadFile(asarPath, "dist/agy_turbo_client.js"); err == nil {
		t.Fatalf("expected agy_turbo_client.js removed after unpatch")
	}
	origMainJS, err := asarutil.ReadFile(asarPath, "dist/main.js")
	if err != nil || strings.Contains(string(origMainJS), "AGY_STDIO_EPIPE_GUARD_START") {
		t.Fatalf("expected EPIPE guard removed from dist/main.js after unpatch")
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
	if len(applied) != 14 {
		t.Fatalf("expected 14 IDE patches (models, rtl, selector, codex, gemini_key, experiments, telemetry, response_export, stall_guard, chat_tools, fork, context_cost, share, auto_updater), got %v", applied)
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

func TestModularPatchDependencyPlanAndCascadeUnpatch(t *testing.T) {
	reg := map[string]version.PatchMeta{
		"selector":   {Label: "Multi-Account & Router", Role: "base", Targets: []string{"app", "ide"}},
		"codex":      {Label: "OpenAI Codex", Role: "addon", Requires: []string{"selector"}, Targets: []string{"app", "ide"}},
		"gemini_key": {Label: "Gemini Key", Role: "addon", Requires: []string{"selector"}, Targets: []string{"app", "ide"}},
		"models":     {Label: "Custom Models", Role: "addon", Requires: []string{"selector"}, Targets: []string{"app", "ide"}},
		"rtl":        {Label: "RTL", Role: "standalone", Targets: []string{"app", "ide"}},
	}

	ordered, autoAdded, err := ResolveApplyPlan(reg, "app", nil, []string{"codex"})
	if err != nil {
		t.Fatalf("ResolveApplyPlan failed: %v", err)
	}
	if len(autoAdded) != 1 || autoAdded[0] != "selector" {
		t.Fatalf("expected selector autoAdded, got %v", autoAdded)
	}
	if len(ordered) != 2 || ordered[0] != "selector" || ordered[1] != "codex" {
		t.Fatalf("expected [selector codex] order, got %v", ordered)
	}

	unpOrder, cascadeAdded := ResolveUnpatchPlan(reg, []string{"selector", "codex", "models"}, []string{"selector"})
	if len(cascadeAdded) != 2 {
		t.Fatalf("expected 2 cascade dependents (codex, models), got %v", cascadeAdded)
	}
	if unpOrder[len(unpOrder)-1] != "selector" {
		t.Fatalf("expected dependents unpatched before base selector, got %v", unpOrder)
	}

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

	// Patching codex alone must auto-install selector prerequisite.
	appliedCodex, err := PatchApp(appDir, []string{"codex"}, false)
	if err != nil {
		t.Fatalf("PatchApp([codex]) failed: %v", err)
	}
	if len(appliedCodex) != 2 || appliedCodex[0] != "selector" || appliedCodex[1] != "codex" {
		t.Fatalf("expected [selector codex] applied, got %v", appliedCodex)
	}

	// Unpatching codex must keep selector active.
	if err := UnpatchAppOnly(appDir, []string{"codex"}); err != nil {
		t.Fatalf("UnpatchAppOnly([codex]) failed: %v", err)
	}
	byID := map[string]TargetPatchStatus{}
	for _, st := range InspectTarget("app", appDir) {
		byID[st.ID] = st
	}
	if byID["codex"].Installed || !byID["selector"].Installed {
		t.Fatalf("expected codex removed and selector kept installed, got codex=%v selector=%v", byID["codex"].Installed, byID["selector"].Installed)
	}

	// Re-install gemini_key then unpatch base selector -> must cascade remove gemini_key too.
	if _, err := PatchApp(appDir, []string{"gemini_key"}, false); err != nil {
		t.Fatalf("PatchApp([gemini_key]) failed: %v", err)
	}
	if err := UnpatchAppOnly(appDir, []string{"selector"}); err != nil {
		t.Fatalf("UnpatchAppOnly([selector]) cascade failed: %v", err)
	}
	byID = map[string]TargetPatchStatus{}
	for _, st := range InspectTarget("app", appDir) {
		byID[st.ID] = st
	}
	if byID["selector"].Installed || byID["gemini_key"].Installed {
		t.Fatalf("expected selector and gemini_key cascade unpatched, got selector=%v gemini_key=%v", byID["selector"].Installed, byID["gemini_key"].Installed)
	}
}

func TestForceSinglePatchPreservesSiblingsAndIDEUnpatchSelective(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))

	// 1. App: force=true on single patch [rtl] must preserve installed selector sibling.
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
	if err := asarutil.Pack(filepath.Join(appDir, "resources", "app.asar"), srcDir, map[string]bool{}); err != nil {
		t.Fatal(err)
	}
	if _, err := PatchApp(appDir, []string{"selector", "rtl"}, false); err != nil {
		t.Fatalf("PatchApp initial failed: %v", err)
	}
	if _, err := PatchApp(appDir, []string{"rtl"}, true); err != nil {
		t.Fatalf("PatchApp force [rtl] failed: %v", err)
	}
	appByID := map[string]TargetPatchStatus{}
	for _, s := range InspectTarget("app", appDir) {
		appByID[s.ID] = s
	}
	if !appByID["selector"].Installed || !appByID["rtl"].Installed {
		t.Fatalf("expected both selector and rtl kept installed after force single-patch, got selector=%v rtl=%v", appByID["selector"].Installed, appByID["rtl"].Installed)
	}

	// 2. IDE: UnpatchIDEOnly([rtl]) keeps selector; UnpatchIDEOnly([selector]) keeps router/updater.js if auto_updater active.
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

	if _, err := PatchIDE(ideDir, []string{"selector", "auto_updater", "rtl"}, true); err != nil {
		t.Fatalf("PatchIDE failed: %v", err)
	}
	if err := UnpatchIDEOnly(ideDir, []string{"rtl"}); err != nil {
		t.Fatalf("UnpatchIDEOnly([rtl]) failed: %v", err)
	}
	mainAfterRTL, _ := os.ReadFile(filepath.Join(outDir, "main.js"))
	if strings.Contains(string(mainAfterRTL), "antigravity-rtl-main.js") || !strings.Contains(string(mainAfterRTL), "antigravity-multi-account-ide.js") {
		t.Fatalf("expected rtl removed and selector preserved in IDE main.js, got: %s", string(mainAfterRTL))
	}
	if err := UnpatchIDEOnly(ideDir, []string{"selector"}); err != nil {
		t.Fatalf("UnpatchIDEOnly([selector]) failed: %v", err)
	}
	for _, keep := range []string{"auto_updater_ui.js", "agy_turbo_client.js"} {
		if _, statErr := os.Stat(filepath.Join(outDir, keep)); statErr != nil {
			t.Fatalf("expected %s preserved when auto_updater stays active: %v", keep, statErr)
		}
	}
}

func TestPatchIDESelectorCopiesOnlyRequiredUIFilesAndRollsBackOnError(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))

	ideDir := filepath.Join(tmp, "ide-mac")
	outDir := filepath.Join(ideDir, "Contents", "Resources", "app", "out")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	origMain := `"out-build/vs/base/common/cloudCode.js"; const a="https://daily-cloudcode-pa.googleapis.com";` + "\n"
	if err := os.WriteFile(filepath.Join(outDir, "main.js"), []byte(origMain), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ideDir, "Contents", "Resources", "app", "product.json"), []byte(`{"ideVersion":"2.10.0","checksums":{"main.js":"stale"}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := PatchIDE(ideDir, []string{"selector"}, false); err != nil {
		t.Fatalf("PatchIDE macOS layout failed: %v", err)
	}
	for _, reqUI := range []string{"styles.css", "flyout.js", "mount.js", "vpn_banner.js"} {
		if _, err := os.Stat(filepath.Join(outDir, "ui", reqUI)); err != nil {
			t.Fatalf("expected selector UI file %s: %v", reqUI, err)
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "ui", "share_parts")); !os.IsNotExist(err) {
		t.Fatalf("patchIdeSelector must not copy unrelated ui/share_parts directory")
	}

	// Verify rollback when checksums.Sync fails after patches mutate outDir.
	ideFail := filepath.Join(tmp, "ide-rollback")
	outFail := filepath.Join(ideFail, "resources", "app", "out")
	if err := os.MkdirAll(outFail, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outFail, "main.js"), []byte(origMain), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ideFail, "resources", "app", "product.json"), []byte(`{"ideVersion":"2.10.0","checksums":{"../escape.js":"bad"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := PatchIDE(ideFail, []string{"selector"}, false); err == nil {
		t.Fatalf("expected PatchIDE to fail on escaping checksum path")
	}
	gotMain, _ := os.ReadFile(filepath.Join(outFail, "main.js"))
	if string(gotMain) != origMain {
		t.Fatalf("expected PatchIDE rollback to restore main.js, got %q", string(gotMain))
	}
	if _, err := os.Stat(filepath.Join(outFail, "antigravity-multi-account-ide.js")); !os.IsNotExist(err) {
		t.Fatalf("expected PatchIDE rollback to remove newly created patch files")
	}
}

func TestPatchAppV240LanguageServerPromiseAllAndLsDefaults(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", filepath.Join(tmp, "home"))

	appDir := filepath.Join(tmp, "app-240")
	srcDir := filepath.Join(tmp, "src-asar")
	dist := filepath.Join(srcDir, "dist")
	if err := os.MkdirAll(filepath.Join(dist, "ideInstall"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(appDir, "resources"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"name":"antigravity","version":"2.40.0","main":"dist/main.js"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "main.js"), []byte("electron_1.app\n    .whenReady()\n    .then(() => {});\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "preload.js"), []byte("const electron_1 = require('electron');\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "lsDefaults.js"), []byte("exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\nexports.baseLsArgs = () => ['--cloud_code_endpoint', 'https://daily-cloudcode-pa.googleapis.com'];\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "languageServer.js"), []byte(`async function startLanguageServer(port, csrf, options = {}) {
    const [loginShellEnv, wslEnvExports] = await Promise.all([
        shellEnvReads.take(),
        Promise.resolve({}),
    ]);
    const args = [...baseArgs()];
    env['ANTIGRAVITY_SERVER_CSRF_TOKEN'] = csrf;
}
`), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "ipcHandlers.js"), []byte("function registerIpcHandlers() {\n}\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "ideInstall", "constants.js"), []byte("switch(process.platform) { case 'linux': return '/opt/antigravity'; }\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dist, "utils.js"), []byte("function setup(win, url) {\n    await win.loadURL(url);\n}\n"), 0o644)

	asarPath := filepath.Join(appDir, "resources", "app.asar")
	if err := asarutil.Pack(asarPath, srcDir, map[string]bool{}); err != nil {
		t.Fatal(err)
	}

	if _, err := PatchApp(appDir, []string{"selector", "context_cost", "fork"}, false); err != nil {
		t.Fatalf("PatchApp v2.40.0 failed: %v", err)
	}
	lsJS, err := asarutil.ReadFile(asarPath, "dist/languageServer.js")
	if err != nil {
		t.Fatal(err)
	}
	lsText := string(lsJS)
	idxPromiseEnd := strings.Index(lsText, "]);")
	idxDevUI := strings.Index(lsText, "const __suiteDevUiUrl =")
	if idxPromiseEnd < 0 || idxDevUI < idxPromiseEnd {
		t.Fatalf("expected __suiteDevUiUrl inserted AFTER Promise.all([...]); in languageServer.js, got:\n%s", lsText)
	}
	defJS, err := asarutil.ReadFile(asarPath, "dist/lsDefaults.js")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(defJS), "daily-cloudcode-pa.googleapis.com") {
		t.Fatalf("expected all daily-cloudcode-pa endpoints rewritten in dist/lsDefaults.js, got:\n%s", string(defJS))
	}
}
