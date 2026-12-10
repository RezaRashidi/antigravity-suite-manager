package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

var (
	reWinLoadURL            = regexp.MustCompile(`([ \t]*(?:await|void)\s+win\.loadURL\(url\);)`)
	reRtlLegacy             = regexp.MustCompile(`/\* ANTIGRAVITY RTL PATCH \*/[\s\S]*?/\* END ANTIGRAVITY RTL PATCH \*/`)
	reRtlSuite              = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_RTL_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_RTL_END \*/\r?\n?`)
	reMultiAccountNested    = regexp.MustCompile(`/\* MULTI_ACCOUNT_UI_START \*/[\s\S]*?/\* MULTI_ACCOUNT_UI_END \*/`)
	reMultiAccountUI        = regexp.MustCompile(`/\* MULTI_ACCOUNT_UI_START \*/[\s\S]*?/\* MULTI_ACCOUNT_UI_END \*/`)
	reExpAppUtils           = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_EXPERIMENTS_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_EXPERIMENTS_END \*/\r?\n?`)
	reDevUIStartEnd         = regexp.MustCompile(`[ \t]*/\* SUITE_DEV_UI_START \*/[\s\S]*?/\* SUITE_DEV_UI_END \*/\r?\n?`)
	reDevUIEnvStartEnd      = regexp.MustCompile(`[ \t]*/\* SUITE_DEV_UI_ENV_START \*/[\s\S]*?/\* SUITE_DEV_UI_ENV_END \*/\r?\n?`)
	reAutoUpdaterApp        = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_AUTO_UPDATER_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_AUTO_UPDATER_END \*/\r?\n?`)
	reRouterBootBlock       = regexp.MustCompile(`/\* AGY_ROUTER_BOOT_START \*/[\s\S]*?/\* AGY_ROUTER_BOOT_END \*/\r?\n?`)
	reRouterWaitBlock       = regexp.MustCompile(`[ \t]*/\* AGY_ROUTER_WAIT_START \*/[\s\S]*?/\* AGY_ROUTER_WAIT_END \*/\r?\n?`)
	reAiCodeEnvBlock        = regexp.MustCompile(`[ \t]*/\* AGY_AICODE_ENDPOINT_START \*/[\s\S]*?/\* AGY_AICODE_ENDPOINT_END \*/\r?\n?`)
	reCloudCodeLiteral      = regexp.MustCompile(`(exports\.LS_CLOUD_CODE_ENDPOINT\s*=\s*)['"]https://(?:daily-)?cloudcode-pa\.googleapis\.com['"]`)
	reCloudCodeEndpointFlag = regexp.MustCompile(`['"]--cloud_code_endpoint['"]\s*,\s*['"]https://(?:daily-)?cloudcode-pa\.googleapis\.com['"]`)
	reLsFnAnchor            = regexp.MustCompile(`([ \t]*async function startLanguageServer\s*\([^)]*\)\s*\{)`)
	reLsEnvAnchor           = regexp.MustCompile(`(env\['ANTIGRAVITY_SERVER_CSRF_TOKEN'\]\s*=\s*csrf;)`)
	reRegisterIpc           = regexp.MustCompile(`function registerIpcHandlers\s*\([^)]*\)\s*\{`)
	reWbSyncFlex            = regexp.MustCompile(`([ \t]*)(?:const\s+)?syncHubViewBounds\s*=\s*\(\)\s*=>\s*\{[\s\S]*?baseWin\.on\(['"]resize['"],\s*syncHubViewBounds\);`)
	reWbCleanLine           = regexp.MustCompile(`([ \t]*)win\.off\?\.\(['"]resize['"],\s*syncHubViewBounds\);`)
	reWbUnpatch             = regexp.MustCompile(`[ \t]*/\* WINDOW_BOUNDS_PATCH_START \*/[\s\S]*?/\* WINDOW_BOUNDS_ORIG_START \*/\r?\n[ \t]*/\*\r?\n([\s\S]*?)\r?\n[ \t]*\*/\r?\n[ \t]*/\* WINDOW_BOUNDS_ORIG_END \*/\r?\n[ \t]*/\* WINDOW_BOUNDS_PATCH_END \*/`)
	reWbPatchBlock          = regexp.MustCompile(`[ \t]*/\* WINDOW_BOUNDS_PATCH_START \*/[\s\S]*?/\* WINDOW_BOUNDS_PATCH_END \*/`)
	reWbCleanBlock          = regexp.MustCompile(`[ \t]*/\* WINDOW_BOUNDS_CLEANUP_START \*/[\s\S]*?/\* WINDOW_BOUNDS_CLEANUP_END \*/\r?\n?`)
	reOpenIdePreload        = regexp.MustCompile(`/\* OPEN_IDE_PRELOAD_START \*/[\s\S]*?/\* OPEN_IDE_PRELOAD_END \*/\n?`)
	reForkPreload           = regexp.MustCompile(`/\* FORK_EXP_PRELOAD_START \*/[\s\S]*?/\* FORK_EXP_PRELOAD_END \*/\n?`)
	reAppWhenReady          = regexp.MustCompile(`(?m)^([ \t]*)(?:electron_1\.)?app\s*\.\s*whenReady\(`)
	reLsArgsSpreadEnd       = regexp.MustCompile(`(const args\s*=\s*\[\s*\.\.\.[\s\S]*?\];)`)
)

// StageTurboBinary copies the running antigravity-turbo binary into ~/.config/antigravity/bin/ so Electron ASAR can execute it cleanly.
func StageTurboBinary() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	binDir := paths.BinDir()
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		return "", err
	}
	name := "antigravity-turbo"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dst := filepath.Join(binDir, name)
	if filepath.Clean(exe) == filepath.Clean(dst) {
		return dst, nil
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		return "", err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", dst, os.Getpid())
	mode := os.FileMode(0o755)
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return dst, nil
}

// PatchApp unpacks appDir/resources/app.asar (creating/reusing app.asar.orig backup), applies selected patches cleanly in Pure Go, and repacks.
func PatchApp(appDir string, only []string, force bool) ([]string, error) {
	resDir := filepath.Join(appDir, "resources")
	asarPath := filepath.Join(resDir, "app.asar")
	if _, err := os.Stat(asarPath); err != nil {
		return nil, fmt.Errorf("app.asar not found at %s", asarPath)
	}
	origPath := asarPath + ".orig"
	if _, err := os.Stat(origPath); err != nil {
		if raw, err := os.ReadFile(asarPath); err == nil {
			_ = os.WriteFile(origPath, raw, 0o644)
		}
	}

	selected := map[string]bool{}
	if len(only) == 0 {
		for _, id := range []string{"models", "rtl", "selector", "experiments", "fork", "open_ide", "context_cost", "share", "auto_updater"} {
			selected[id] = true
		}
		if runtime.GOOS == "linux" {
			selected["window_bounds"] = true
		}
	} else {
		for _, id := range only {
			if id == "window_bounds" && runtime.GOOS != "linux" {
				return nil, fmt.Errorf("window_bounds patch is Linux X11 only (current OS: %s)", runtime.GOOS)
			}
			selected[id] = true
		}
	}

	tmpDir, err := os.MkdirTemp("", "agy-turbo-app-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	unpackedDir := filepath.Join(tmpDir, "unpacked")
	extractSrc := origPath
	if _, err := os.Stat(extractSrc); err != nil || !force && len(only) > 0 {
		extractSrc = asarPath
	}
	// Preserve .unpacked siblings from live app.asar.unpacked when extracting from .orig
	if extractSrc == origPath {
		if st, err := os.Stat(asarPath + ".unpacked"); err == nil && st.IsDir() {
			_ = copyHostDir(asarPath+".unpacked", origPath+".unpacked")
			defer os.RemoveAll(origPath + ".unpacked")
		}
	}
	unpackedSet, err := asarutil.Extract(extractSrc, unpackedDir)
	if err != nil {
		return nil, fmt.Errorf("extract asar: %w", err)
	}

	distDir := filepath.Join(unpackedDir, "dist")
	if _, err := os.Stat(filepath.Join(distDir, "utils.js")); err != nil {
		return nil, fmt.Errorf("invalid app.asar layout: dist/utils.js missing")
	}

	_, _ = StageTurboBinary()
	reg, _ := version.LoadPatchRegistry()
	var applied []string

	if selected["models"] {
		if err := patchAppModels(distDir); err == nil {
			_ = RecordManifestApplied("app", distDir, "models", reg["models"].Version)
			applied = append(applied, "models")
		}
	}
	if selected["rtl"] {
		if err := patchAppRTL(distDir, reg["rtl"].Version); err != nil {
			return applied, fmt.Errorf("rtl: %w", err)
		}
		applied = append(applied, "rtl")
	}
	if selected["selector"] {
		if err := patchAppSelector(distDir, reg["selector"].Version); err != nil {
			return applied, fmt.Errorf("selector: %w", err)
		}
		applied = append(applied, "selector")
	}
	if selected["experiments"] {
		if err := patchAppExperiments(distDir, reg["experiments"].Version); err != nil {
			return applied, fmt.Errorf("experiments: %w", err)
		}
		applied = append(applied, "experiments")
	}
	if selected["fork"] {
		if err := patchAppFork(distDir, reg["fork"].Version); err != nil {
			return applied, fmt.Errorf("fork: %w", err)
		}
		applied = append(applied, "fork")
	}
	if selected["open_ide"] {
		if err := patchAppOpenIde(distDir, reg["open_ide"].Version); err != nil {
			return applied, fmt.Errorf("open_ide: %w", err)
		}
		applied = append(applied, "open_ide")
	}
	if selected["context_cost"] {
		if err := patchAppContextCost(distDir, reg["context_cost"].Version); err != nil {
			return applied, fmt.Errorf("context_cost: %w", err)
		}
		applied = append(applied, "context_cost")
	}
	if selected["share"] {
		if err := patchAppShare(distDir, reg["share"].Version); err != nil {
			return applied, fmt.Errorf("share: %w", err)
		}
		applied = append(applied, "share")
	}
	if selected["window_bounds"] {
		if err := patchAppWindowBounds(distDir, reg["window_bounds"].Version); err == nil {
			applied = append(applied, "window_bounds")
		}
	}
	if selected["auto_updater"] {
		if err := patchAppAutoUpdater(distDir, reg["auto_updater"].Version); err != nil {
			return applied, fmt.Errorf("auto_updater: %w", err)
		}
		applied = append(applied, "auto_updater")
	}

	outAsar := filepath.Join(tmpDir, "app.asar.patched")
	if err := asarutil.Pack(outAsar, unpackedDir, unpackedSet); err != nil {
		return applied, fmt.Errorf("pack asar: %w", err)
	}
	patchedBytes, err := os.ReadFile(outAsar)
	if err != nil {
		return applied, err
	}
	if err := os.WriteFile(asarPath, patchedBytes, 0o644); err != nil {
		return applied, fmt.Errorf("write %s: %w", asarPath, err)
	}
	return applied, nil
}

// UnpatchApp restores appDir/resources/app.asar from app.asar.orig if present.
func UnpatchApp(appDir string) error {
	asarPath := filepath.Join(appDir, "resources", "app.asar")
	origPath := asarPath + ".orig"
	raw, err := os.ReadFile(origPath)
	if err != nil {
		return fmt.Errorf("backup %s not found: %w", origPath, err)
	}
	return os.WriteFile(asarPath, raw, 0o644)
}

// UnpatchAppOnly removes only the specified patch IDs from App by rebuilding cleanly from app.asar.orig.
func UnpatchAppOnly(appDir string, only []string) error {
	if len(only) == 0 {
		return UnpatchApp(appDir)
	}
	removeSet := map[string]bool{}
	for _, id := range only {
		id = strings.TrimSpace(id)
		if id != "" {
			removeSet[id] = true
		}
	}
	statuses := InspectTarget("app", appDir)
	var keep []string
	for _, st := range statuses {
		if st.Installed && !removeSet[st.ID] {
			keep = append(keep, st.ID)
		}
	}
	if len(keep) == 0 {
		return UnpatchApp(appDir)
	}
	_, err := PatchApp(appDir, keep, true)
	return err
}

func patchAppModels(distDir string) error {
	mpDir := filepath.Join(distDir, "modelPatch")
	if err := copyEmbeddedDir("vendor/antigravity-model-proxy/dist", mpDir); err != nil {
		return err
	}

	mainPath := filepath.Join(distDir, "main.js")
	if raw, err := os.ReadFile(mainPath); err == nil {
		code := string(raw)
		const marker = "/* antigravity-model-patch: vendor-runtime-v1 */"
		if !strings.Contains(code, marker) {
			loc := reAppWhenReady.FindStringIndex(code)
			if loc != nil {
				inject := marker + "\nrequire('./modelPatch/desktop').install(() => require('./languageServer').getLsPort());\n"
				code = code[:loc[0]] + inject + code[loc[0]:]
				_ = os.WriteFile(mainPath, []byte(code), 0o644)
			}
		}
	}

	lsPath := filepath.Join(distDir, "languageServer.js")
	if raw, err := os.ReadFile(lsPath); err == nil {
		code := string(raw)
		const marker = "/* antigravity-model-patch: vendor-runtime-v1 */"
		if !strings.Contains(code, marker) {
			if m := reLsFnAnchor.FindStringIndex(code); m != nil {
				inject := "\n    " + marker + "\n    const __antigravityModelPatchUrl = options.wsl ? undefined : 'http://localhost:' + await require('./modelPatch/proxy').startProxy();\n    if (__antigravityModelPatchUrl && typeof lsDefaults_1 !== 'undefined') {\n        lsDefaults_1.LS_API_SERVER_URL = __antigravityModelPatchUrl;\n        lsDefaults_1.LS_CLOUD_CODE_ENDPOINT = __antigravityModelPatchUrl;\n    }\n"
				code = code[:m[1]] + inject + code[m[1]:]
			}
			code = reLsArgsSpreadEnd.ReplaceAllString(code, `$1
        if (__antigravityModelPatchUrl) {
            for (let i = 0; i < args.length; i++) {
                if (args[i] === '--api_server_url' || args[i] === '--cloud_code_endpoint') {
                    args[i + 1] = __antigravityModelPatchUrl;
                }
            }
            args.push('--inference_api_server_url', __antigravityModelPatchUrl);
        }`)
			_ = os.WriteFile(lsPath, []byte(code), 0o644)
		}
	}

	preloadPath := filepath.Join(distDir, "preload.js")
	if raw, err := os.ReadFile(preloadPath); err == nil {
		code := string(raw)
		const marker = "/* antigravity-model-patch: vendor-runtime-v1 */"
		if !strings.Contains(code, marker) {
			if cp, err := suiteassets.PatchFS.ReadFile("vendor/antigravity-model-proxy/dist/customPreload.js"); err == nil {
				appendCode := fmt.Sprintf("\n;%s\n(() => {\nconst exports = {};\n%s\n})();\n", marker, string(cp))
				_ = os.WriteFile(preloadPath, []byte(code+appendCode), 0o644)
			}
		}
	}
	return nil
}

func stripRtlFromUtils(code string) string {
	preservedMa := ""
	out := reRtlLegacy.ReplaceAllStringFunc(code, func(block string) string {
		if m := reMultiAccountNested.FindString(block); m != "" {
			preservedMa = m
		}
		hasLoad := regexp.MustCompile(`(?:await|void)\s+win\.loadURL\(url\);`).MatchString(block)
		var parts []string
		if preservedMa != "" {
			parts = append(parts, preservedMa)
		}
		if hasLoad {
			parts = append(parts, "await win.loadURL(url);")
		}
		return strings.Join(parts, "\n    ")
	})
	return reRtlSuite.ReplaceAllString(out, "")
}

func patchAppRTL(distDir, ver string) error {
	rtlDir := filepath.Join(distDir, "rtl")
	for _, f := range []string{"rtl_engine.js", "rtl_styles.js", "rtl_ui_app.js", "rtl_app_hook.js", "Vazirmatn-Variable.woff2"} {
		if err := copyEmbeddedFile("bin/lib/patch/rtl/"+f, filepath.Join(rtlDir, f), 0o644); err != nil {
			return err
		}
	}
	utilsPath := filepath.Join(distDir, "utils.js")
	raw, err := os.ReadFile(utilsPath)
	if err != nil {
		return err
	}
	code := stripRtlFromUtils(string(raw))
	if !reWinLoadURL.MatchString(code) {
		return fmt.Errorf("win.loadURL(url) anchor not found in dist/utils.js")
	}
	hook := "    /* ANTIGRAVITY_SUITE_RTL_START */\n    try { require('./rtl/rtl_app_hook.js')(win); } catch (e) { console.error('[Antigravity RTL] Hook error:', e.message); }\n    /* ANTIGRAVITY_SUITE_RTL_END */"
	code = replaceFirstSubmatch(reWinLoadURL, code, hook+"\n$1")
	if err := os.WriteFile(utilsPath, []byte(code), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_rtl_patch.marker"), []byte("ANTIGRAVITY_SUITE_RTL_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "rtl", ver)
}

func patchAppSelector(distDir, ver string) error {
	for _, f := range []string{"multi_account_router.js", "multi_account_ui.js", "experiments_catalog.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/"+f, filepath.Join(distDir, f), 0o644); err != nil {
			return err
		}
	}
	if err := copyEmbeddedDir("bin/lib/patch/router", filepath.Join(distDir, "router")); err != nil {
		return err
	}
	if err := copyEmbeddedDir("bin/lib/patch/ui", filepath.Join(distDir, "ui")); err != nil {
		return err
	}

	// utils.js UI injection
	utilsPath := filepath.Join(distDir, "utils.js")
	if raw, err := os.ReadFile(utilsPath); err == nil {
		code := reMultiAccountUI.ReplaceAllString(string(raw), "")
		snippet := buildAppMultiAccountUiSnippet()
		if strings.Contains(code, "/* ANTIGRAVITY_SUITE_RTL_START */") {
			code = strings.Replace(code, "    /* ANTIGRAVITY_SUITE_RTL_START */", snippet+"\n    /* ANTIGRAVITY_SUITE_RTL_START */", 1)
		} else if strings.Contains(code, "win.webContents.on('dom-ready', () => {") {
			code = strings.Replace(code, "win.webContents.on('dom-ready', () => {", snippet+"\n    win.webContents.on('dom-ready', () => {", 1)
		} else if reWinLoadURL.MatchString(code) {
			code = replaceFirstSubmatch(reWinLoadURL, code, snippet+"\n$1")
		}
		_ = os.WriteFile(utilsPath, []byte(code), 0o644)
	}

	// lsDefaults.js + languageServer.js
	defaultsPath := filepath.Join(distDir, "lsDefaults.js")
	if raw, err := os.ReadFile(defaultsPath); err == nil {
		code := reCloudCodeLiteral.ReplaceAllString(string(raw), `$1(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || 'http://127.0.0.1:41999')`)
		_ = os.WriteFile(defaultsPath, []byte(code), 0o644)
	}

	lsPath := filepath.Join(distDir, "languageServer.js")
	if raw, err := os.ReadFile(lsPath); err == nil {
		code := string(raw)
		code = reRouterBootBlock.ReplaceAllString(code, "")
		code = reRouterWaitBlock.ReplaceAllString(code, "")
		code = reAiCodeEnvBlock.ReplaceAllString(code, "")
		const bootSnippet = "/* AGY_ROUTER_BOOT_START */ try { globalThis.__agyRouterStartPromise = new Promise((r) => { try { const mod = require('./multi_account_router.js'); try { mod.ensureHealthyPrimaryTokenFile?.(); } catch (_) {} const rp = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999; let s = mod.startMultiAccountRouter(rp); const finish = () => r(); if (!s || s.listening || typeof s.once !== 'function') finish(); else { s.once('listening', finish); s.once('error', finish); const t = setTimeout(finish, 1500); if (t && typeof t.unref === 'function') t.unref(); } if (!globalThis.__agyRouterTakeoverTimer) { globalThis.__agyRouterTakeoverTimer = setInterval(() => { try { if (s && s.listening) return; const sock = require('net').createConnection({ host: '127.0.0.1', port: rp }); sock.setTimeout(150); sock.once('connect', () => { try { sock.destroy(); } catch (_) {} }); const retry = () => { try { sock.destroy(); } catch (_) {} try { s = mod.startMultiAccountRouter(rp); } catch (_) {} }; sock.once('timeout', retry); sock.once('error', retry); } catch (_) {} }, 5000); if (globalThis.__agyRouterTakeoverTimer.unref) globalThis.__agyRouterTakeoverTimer.unref(); } } catch (_) { r(); } }); } catch (_) {} /* AGY_ROUTER_BOOT_END */\n"
		code = bootSnippet + code
		if reLsFnAnchor.MatchString(code) {
			waitSnippet := "$1\n    /* AGY_ROUTER_WAIT_START */\n    try { if (globalThis.__agyRouterStartPromise) await globalThis.__agyRouterStartPromise; } catch (_) {}\n    /* AGY_ROUTER_WAIT_END */"
			code = replaceFirstSubmatch(reLsFnAnchor, code, waitSnippet)
		}
		code = reCloudCodeEndpointFlag.ReplaceAllString(code, `'--cloud_code_endpoint',\n            (process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || 'http://127.0.0.1:41999')`)
		if reLsEnvAnchor.MatchString(code) {
			code = replaceFirstSubmatch(reLsEnvAnchor, code, "$1\n        /* AGY_AICODE_ENDPOINT_START */\n        if (!env['AICODE_ENDPOINT_URL']) env['AICODE_ENDPOINT_URL'] = (process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || 'http://127.0.0.1:41999');\n        /* AGY_AICODE_ENDPOINT_END */")
		}
		_ = os.WriteFile(lsPath, []byte(code), 0o644)
	}

	// ipcHandlers.js + preload.js
	ipcPath := filepath.Join(distDir, "ipcHandlers.js")
	if raw, err := os.ReadFile(ipcPath); err == nil {
		code := string(raw)
		if !strings.Contains(code, "electron_1.ipcMain.handle('multi-account:get-state'") && reRegisterIpc.MatchString(code) {
			ipcSnip := buildAppIpcHandlersSnippet()
			loc := reRegisterIpc.FindStringIndex(code)
			code = code[:loc[1]] + ipcSnip + code[loc[1]:]
			_ = os.WriteFile(ipcPath, []byte(code), 0o644)
		}
	}

	preloadPath := filepath.Join(distDir, "preload.js")
	if raw, err := os.ReadFile(preloadPath); err == nil {
		code := string(raw)
		if !strings.Contains(code, "'antigravityMultiAccount'") {
			code += "\nconst multiAccountAPI = { getState: () => electron_1.ipcRenderer.invoke('multi-account:get-state'), bindCascade: (c, e, m) => electron_1.ipcRenderer.invoke('multi-account:bind-cascade', c, e, m), setActiveAccount: (e) => electron_1.ipcRenderer.invoke('multi-account:set-active-account', e), setPrimary: (e) => electron_1.ipcRenderer.invoke('multi-account:set-primary', e), reorder: (o) => electron_1.ipcRenderer.invoke('multi-account:reorder', o), removeAccount: (e) => electron_1.ipcRenderer.invoke('multi-account:remove-account', e), startLogin: () => electron_1.ipcRenderer.invoke('multi-account:start-login'), log: (m) => electron_1.ipcRenderer.invoke('multi-account:log', m), relaunchApp: () => electron_1.ipcRenderer.invoke('suite:relaunch-app') };\nelectron_1.contextBridge.exposeInMainWorld('antigravityMultiAccount', multiAccountAPI);\n"
			_ = os.WriteFile(preloadPath, []byte(code), 0o644)
		}
	}

	_ = os.WriteFile(filepath.Join(distDir, "antigravity_selector_patch.marker"), []byte("ANTIGRAVITY_SUITE_SELECTOR_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "selector", ver)
}

func patchAppExperiments(distDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(distDir, "experiments_catalog.js"), 0o644); err != nil {
		return err
	}
	for _, f := range []string{"experiments_app_hook.js", "experiments_ide_main.js", "experiments_ui_app.js", "experiments_ui_ide.js", "relaunch_helper.js", "response_exporter.js", "suite_features_ui.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/experiments/"+f, filepath.Join(distDir, "experiments", f), 0o644); err != nil {
			return err
		}
	}

	utilsPath := filepath.Join(distDir, "utils.js")
	raw, err := os.ReadFile(utilsPath)
	if err != nil {
		return err
	}
	code := reExpAppUtils.ReplaceAllString(string(raw), "")
	if !reWinLoadURL.MatchString(code) {
		return fmt.Errorf("win.loadURL(url) anchor not found in dist/utils.js")
	}
	hook := "    /* ANTIGRAVITY_SUITE_EXPERIMENTS_START */\n    try { require('./experiments/experiments_app_hook.js')(win); } catch (e) { console.error('[Suite Experiments] Hook error:', e.message); }\n    /* ANTIGRAVITY_SUITE_EXPERIMENTS_END */"
	code = replaceFirstSubmatch(reWinLoadURL, code, hook+"\n$1")
	_ = os.WriteFile(utilsPath, []byte(code), 0o644)

	_ = os.WriteFile(filepath.Join(distDir, "antigravity_experiments_patch.marker"), []byte("ANTIGRAVITY_SUITE_EXPERIMENTS_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "experiments", ver)
}

func patchAppWindowBounds(distDir, ver string) error {
	utilsPath := filepath.Join(distDir, "utils.js")
	raw, err := os.ReadFile(utilsPath)
	if err != nil {
		return err
	}
	code := string(raw)
	code = reWbUnpatch.ReplaceAllString(code, "$1")
	code = reWbPatchBlock.ReplaceAllString(code, "")
	code = reWbCleanBlock.ReplaceAllString(code, "")

	m := reWbSyncFlex.FindStringSubmatch(code)
	if len(m) == 0 {
		return fmt.Errorf("syncHubViewBounds not found in dist/utils.js")
	}
	origText := m[0]
	indent := m[1]
	if indent == "" {
		indent = "    "
	}
	decl := "syncHubViewBounds ="
	if regexp.MustCompile(`^\s*const\s+`).MatchString(origText) {
		decl = "const syncHubViewBounds ="
	}
	patchedSync := fmt.Sprintf("%s/* WINDOW_BOUNDS_PATCH_START */\n%sconst _wbTimers = [];\n%sconst _wbClearTimers = () => { while (_wbTimers.length) clearTimeout(_wbTimers.pop()); };\n%stry { if (typeof baseWin !== 'undefined' && baseWin) baseWin._wbClearTimers = _wbClearTimers; } catch (_) {}\n%sconst _wbApplyBounds = () => {\n%s    if (!baseWin.isDestroyed?.() && !hubWcv.webContents?.isDestroyed?.()) {\n%s        const [width, height] = baseWin.getContentSize();\n%s        if (width <= 0 || height <= 0) return;\n%s        const cur = typeof hubWcv.getBounds === 'function' ? hubWcv.getBounds() : null;\n%s        if (cur && cur.x === 0 && cur.y === 0 && cur.width === width && cur.height === height) return;\n%s        const bounds = { x: 0, y: 0, width, height };\n%s        curtainView?.setBounds?.(bounds);\n%s        hubWcv?.setBounds?.(bounds);\n%s    }\n%s};\n%s%s () => {\n%s    _wbApplyBounds();\n%s    _wbClearTimers();\n%s    for (const ms of [16, 80, 200, 450]) _wbTimers.push(setTimeout(_wbApplyBounds, ms));\n%s};\n%ssyncHubViewBounds();\n%sbaseWin.on('resize', syncHubViewBounds);\n%sfor (const _ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'show']) {\n%s    baseWin.on(_ev, syncHubViewBounds);\n%s}\n%s/* WINDOW_BOUNDS_ORIG_START */\n%s/*\n%s\n%s*/\n%s/* WINDOW_BOUNDS_ORIG_END */\n%s/* WINDOW_BOUNDS_PATCH_END */",
		indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, decl, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, indent, origText, indent, indent, indent)

	code = strings.Replace(code, origText, patchedSync, 1)
	if cm := reWbCleanLine.FindStringSubmatch(code); len(cm) >= 2 && !strings.Contains(code, "WINDOW_BOUNDS_CLEANUP_START") {
		cIndent := cm[1]
		if cIndent == "" {
			cIndent = "        "
		}
		cleanBlock := fmt.Sprintf("%s/* WINDOW_BOUNDS_CLEANUP_START */\n%stry { if (typeof _wbClearTimers === 'function') _wbClearTimers(); } catch (_) {}\n%stry { if (typeof win !== 'undefined' && win && typeof win._wbClearTimers === 'function') win._wbClearTimers(); } catch (_) {}\n%sfor (const _ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'show']) {\n%s    win.off?.(_ev, syncHubViewBounds);\n%s}\n%s/* WINDOW_BOUNDS_CLEANUP_END */\n%s",
			cIndent, cIndent, cIndent, cIndent, cIndent, cIndent, cIndent, cm[0])
		code = strings.Replace(code, cm[0], cleanBlock, 1)
	}
	if err := os.WriteFile(utilsPath, []byte(code), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_window_bounds_patch.marker"), []byte("ANTIGRAVITY_SUITE_WINDOW_BOUNDS_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "window_bounds", ver)
}

func patchAppAutoUpdater(distDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/ui/auto_updater_ui.js", filepath.Join(distDir, "ui", "auto_updater_ui.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/auto_updater_app_hook.js", filepath.Join(distDir, "auto_updater_app_hook.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/router/updater.js", filepath.Join(distDir, "router", "updater.js"), 0o644); err != nil {
		return err
	}

	utilsPath := filepath.Join(distDir, "utils.js")
	raw, err := os.ReadFile(utilsPath)
	if err != nil {
		return err
	}
	code := reAutoUpdaterApp.ReplaceAllString(string(raw), "")
	if !reWinLoadURL.MatchString(code) {
		return fmt.Errorf("win.loadURL(url) anchor not found in dist/utils.js")
	}
	snippet := "    /* ANTIGRAVITY_SUITE_AUTO_UPDATER_START */\n    try { require('./auto_updater_app_hook.js')(win); } catch (e) { console.error('[Suite AutoUpdater] Hook error:', e.message); }\n    /* ANTIGRAVITY_SUITE_AUTO_UPDATER_END */"
	code = replaceFirstSubmatch(reWinLoadURL, code, snippet+"\n$1")
	if err := os.WriteFile(utilsPath, []byte(code), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_auto_updater_patch.marker"), []byte("ANTIGRAVITY_SUITE_AUTO_UPDATER_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "auto_updater", ver)
}

func replaceFirstSubmatch(re *regexp.Regexp, src, repl string) string {
	loc := re.FindStringSubmatchIndex(src)
	if loc == nil {
		return src
	}
	expanded := re.ExpandString(nil, repl, src, loc)
	return src[:loc[0]] + string(expanded) + src[loc[1]:]
}

func copyHostDir(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o644)
	})
}

func buildAppMultiAccountUiSnippet() string {
	return `/* MULTI_ACCOUNT_UI_START */
    let __agyLastCssUrl = null;
    let __agyLastJsUrl = null;
    let __agyCachedCss = null;
    let __agyCachedBundle = null;
    const __getAgyBundle = () => {
        if (__agyCachedBundle !== null) return __agyCachedBundle;
        const pMod = require('path');
        const fsMod = require('fs');
        const __agyRouterPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
        const parts = ['window.__AGY_ROUTER_HOST__ = "http://127.0.0.1:' + __agyRouterPort + '";'];
        for (const s of ['ui/flyout.js', 'ui/mount.js', 'ui/vpn_banner.js', 'multi_account_ui.js']) {
            const sp = pMod.join(__dirname, s);
            if (fsMod.existsSync(sp)) parts.push(fsMod.readFileSync(sp, 'utf8'));
        }
        __agyCachedBundle = parts.join('\n;\n');
        return __agyCachedBundle;
    };
    const __injectMultiAccountUI = () => {
        try {
            if (!win || !win.webContents || win.webContents.isDestroyed?.()) return;
            const curUrl = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
            const fsMod = require('fs');
            const cssPath = require('path').join(__dirname, 'ui', 'styles.css');
            if (__agyLastCssUrl !== curUrl && fsMod.existsSync(cssPath)) {
                __agyLastCssUrl = curUrl;
                if (__agyCachedCss === null) __agyCachedCss = fsMod.readFileSync(cssPath, 'utf8');
                void win.webContents.insertCSS(__agyCachedCss);
            }
            if (__agyLastJsUrl !== curUrl || !curUrl) {
                __agyLastJsUrl = curUrl || '__loaded__';
                void win.webContents.executeJavaScript(__getAgyBundle()).catch(e => console.error('[MultiAccount] UI bundle error:', e.message));
            }
        } catch (e) { console.error('[MultiAccount] UI injection error:', e.message); }
    };
    win.webContents.on('did-start-loading', () => { __agyLastJsUrl = null; });
    win.webContents.on('did-finish-load', __injectMultiAccountUI);
    /* MULTI_ACCOUNT_UI_END */`
}

func buildAppIpcHandlersSnippet() string {
	return `
    /* AGY_MULTI_ACCOUNT_IPC_START */
    electron_1.ipcMain.handle('multi-account:get-state', async () => {
        try {
            const router = require('./multi_account_router.js');
            let accounts = router.loadAllAccountsWithQuotasSync ? router.loadAllAccountsWithQuotasSync() : Object.values(router.loadAllAccounts());
            if (!accounts || !accounts.length) accounts = Object.values(router.loadAllAccounts());
            const safeAccounts = router.sanitizeAccountForClient ? accounts.map(router.sanitizeAccountForClient) : accounts;
            const bindings = router.getBindings();
            return { accounts: safeAccounts, bindings, active_default: router.getActiveAccountEmail ? router.getActiveAccountEmail() : bindings.__active_account, proxy_running: true };
        } catch (_) {
            try {
                const router = require('./multi_account_router.js');
                const raw = Object.values(router.loadAllAccounts());
                const safeAccounts = router.sanitizeAccountForClient ? raw.map(router.sanitizeAccountForClient) : raw;
                return { accounts: safeAccounts, bindings: router.getBindings() };
            } catch (e) { return { accounts: [], bindings: {} }; }
        }
    });
    electron_1.ipcMain.handle('multi-account:bind-cascade', async (_event, cascadeId, email, model) => {
        try {
            const router = require('./multi_account_router.js');
            router.setBinding(cascadeId, email, model || '');
            if (router.setActiveAccount && (cascadeId === 'default' || cascadeId === '__default__' || cascadeId.startsWith('draft_') || cascadeId.startsWith('chat_'))) router.setActiveAccount(email);
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:set-active-account', async (_event, email) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.setActiveAccount) router.setActiveAccount(email);
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:set-primary', async (_event, email) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.setPrimaryAccount) return router.setPrimaryAccount(email);
            return false;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:reorder', async (_event, order) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.setAccountOrder && Array.isArray(order)) return router.setAccountOrder(order);
            return false;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:start-login', async () => {
        try {
            const oauth = require('./router/oauth.js');
            await oauth.startRemoteOAuthSession({ openBrowser: true, copyToClipboard: true });
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:remove-account', async (_event, email) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.removeAccount) router.removeAccount(email);
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:log', async (_event, msg) => {
        try {
            const p = electron_1.app?.getPath ? electron_1.app.getPath('userData') : require('path').join(require('os').homedir(), '.config', 'antigravity');
            require('fs').mkdirSync(p, { recursive: true });
            require('fs').appendFileSync(require('path').join(p, 'ui_debug.log'), '[' + new Date().toISOString() + '] ' + msg + '\\n');
        } catch (_) {}
        return true;
    });
    electron_1.ipcMain.handle('suite:relaunch-app', async () => {
        try {
            return require('./experiments/relaunch_helper.js').scheduleCleanRelaunch(electron_1.app);
        } catch (_) {
            setTimeout(() => {
                try { electron_1.app.releaseSingleInstanceLock?.(); } catch (_) {}
                try { electron_1.app.relaunch(); } catch (_) {}
                try { electron_1.app.quit(); } catch (_) {}
            }, 80);
            return true;
        }
    });
    /* AGY_MULTI_ACCOUNT_IPC_END */
`
}

func buildForkPreloadSnippet() string {
	return `/* FORK_EXP_PRELOAD_START */
try {
    const { webFrame } = require('electron');
    const __fs = require('fs');
    const __os = require('os');
    const __path = require('path');
    let __expFlags = {};
    try {
        const expPath = __path.join(process.env.REAL_HOME || __os.homedir(), '.config', 'antigravity', 'experiments.json');
        if (__fs.existsSync(expPath)) {
            const raw = JSON.parse(__fs.readFileSync(expPath, 'utf8'));
            if (raw && raw.flags && typeof raw.flags === 'object') __expFlags = raw.flags;
        }
    } catch (_) {}
    const __expJson = JSON.stringify(__expFlags);
    if (webFrame && typeof webFrame.executeJavaScriptInIsolatedWorld === 'function') {
        webFrame.executeJavaScriptInIsolatedWorld(0, [{
            code: ` + "`" + `(function() {
                try {
                    const enableDevMode = (cfg) => {
                        if (cfg && typeof cfg === 'object') cfg.devMode = true;
                        return cfg;
                    };
                    if (window.__APP_CONFIG__) {
                        enableDevMode(window.__APP_CONFIG__);
                    } else {
                        let _cfg;
                        Object.defineProperty(window, '__APP_CONFIG__', {
                            configurable: true,
                            enumerable: true,
                            get() { return _cfg; },
                            set(v) { _cfg = enableDevMode(v); }
                        });
                    }
                    const savedFlags = ${__expJson};
                    const k = 'jetski.developer.customFlagOverrides';
                    let f = {};
                    try { f = JSON.parse(window.localStorage.getItem(k) || '{}'); } catch (_) {}
                    const forkDefaults = ['enable-conversation-forking', 'enable-fork-in-new-worktree', 'enable-fork-at-historical-step'];
                    for (const fk of forkDefaults) {
                        if (typeof savedFlags[fk] === 'boolean') f[fk] = savedFlags[fk];
                        else if (!(fk in f)) f[fk] = true;
                    }
                    for (const [eid, evalBool] of Object.entries(savedFlags)) {
                        if (typeof evalBool === 'boolean') f[eid] = evalBool;
                    }
                    for (const [lk, lv] of Object.entries({ 'enable-developer-mode': false, 'enable-git-vcs-ui': false, 'enable-jj-vcs-ui': false, 'enable-abfs-workspace-ui': false, 'google-workspace-mentions': false })) {
                        if (!(lk in f)) f[lk] = lv;
                    }
                    window.localStorage.setItem(k, JSON.stringify(f));
                    if (typeof savedFlags['enable-context-usage-indicator'] === 'boolean') {
                        window.localStorage.setItem('contextUsageIndicatorEnabled', savedFlags['enable-context-usage-indicator'] ? 'true' : 'false');
                    } else if (window.localStorage.getItem('contextUsageIndicatorEnabled') === null) {
                        window.localStorage.setItem('contextUsageIndicatorEnabled', 'true');
                    }
                    window.localStorage.removeItem('jetski.developer.featureEnvironmentOverride');
                } catch (_) {}
            })();` + "`" + `
        }]);
    }
} catch (_) {}
/* FORK_EXP_PRELOAD_END */
`
}

func buildOpenIdePreloadSnippet() string {
	return `/* OPEN_IDE_PRELOAD_START */
try {
    const { webFrame } = require('electron');
    let __showOpenIde = true;
    try {
        const __fs = require('fs'), __os = require('os'), __path = require('path');
        const expPath = __path.join(process.env.REAL_HOME || __os.homedir(), '.config', 'antigravity', 'experiments.json');
        if (__fs.existsSync(expPath)) {
            const raw = JSON.parse(__fs.readFileSync(expPath, 'utf8'));
            if (raw && raw.flags && raw.flags['enable-open-in-ide-button'] === false) __showOpenIde = false;
        }
    } catch (_) {}
    if (webFrame && typeof webFrame.executeJavaScriptInIsolatedWorld === 'function') {
        webFrame.executeJavaScriptInIsolatedWorld(0, [{
            code: ` + "`" + `(function() {
                try {
                    const applyOpenIde = ${__showOpenIde ? 'true' : 'false'};
                    const os = Map.prototype.set, og = Map.prototype.get;
                    Map.prototype.set = function(k, v) {
                        if (k === 'titlebarComponent' && v && typeof v === 'object') {
                            v.showOpenIde = applyOpenIde;
                        }
                        return os.call(this, k, v);
                    };
                    Map.prototype.get = function(k) {
                        const v = og.call(this, k);
                        if (k === 'titlebarComponent' && v && typeof v === 'object') {
                            v.showOpenIde = applyOpenIde;
                            return v;
                        }
                        return v;
                    };
                } catch (_) {}
            })();` + "`" + `
        }]);
    }
} catch (_) {}
/* OPEN_IDE_PRELOAD_END */
`
}
