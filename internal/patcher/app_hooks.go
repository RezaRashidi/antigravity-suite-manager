package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	reWinLoadURL            = regexp.MustCompile(`([ \t]*(?:await|void)\s+win\.loadURL\(url\);)`)
	reRtlLegacy             = regexp.MustCompile(`/\* ANTIGRAVITY RTL PATCH \*/[\s\S]*?/\* END ANTIGRAVITY RTL PATCH \*/`)
	reRtlSuite              = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_RTL_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_RTL_END \*/\r?\n?`)
	reMultiAccountUI        = regexp.MustCompile(`/\* MULTI_ACCOUNT_UI_START \*/[\s\S]*?/\* MULTI_ACCOUNT_UI_END \*/`)
	reExpAppUtils           = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_EXPERIMENTS_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_EXPERIMENTS_END \*/\r?\n?`)
	reDevUIStartEnd         = regexp.MustCompile(`[ \t]*/\* SUITE_DEV_UI_START \*/[\s\S]*?/\* SUITE_DEV_UI_END \*/\r?\n?`)
	reDevUIEnvStartEnd      = regexp.MustCompile(`[ \t]*/\* SUITE_DEV_UI_ENV_START \*/[\s\S]*?/\* SUITE_DEV_UI_ENV_END \*/\r?\n?`)
	reAutoUpdaterApp        = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_AUTO_UPDATER_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_AUTO_UPDATER_END \*/\r?\n?`)
	reRouterBootBlock       = regexp.MustCompile(`/\* AGY_ROUTER_BOOT_START \*/[\s\S]*?/\* AGY_ROUTER_BOOT_END \*/\r?\n?`)
	reRouterWaitBlock       = regexp.MustCompile(`[ \t]*/\* AGY_ROUTER_WAIT_START \*/[\s\S]*?/\* AGY_ROUTER_WAIT_END \*/\r?\n?`)
	reAiCodeEnvBlock        = regexp.MustCompile(`[ \t]*/\* AGY_AICODE_ENDPOINT_START \*/[\s\S]*?/\* AGY_AICODE_ENDPOINT_END \*/\r?\n?`)
	reLsByokBlock           = regexp.MustCompile(`[ \t]*/\* AGY_LS_BYOK_START \*/[\s\S]*?/\* AGY_LS_BYOK_END \*/\r?\n?`)
	reMultiAccountIpcBlock  = regexp.MustCompile(`[ \t]*/\* AGY_MULTI_ACCOUNT_IPC_START \*/[\s\S]*?/\* AGY_MULTI_ACCOUNT_IPC_END \*/\r?\n?`)
	reMultiAccountPreBlock  = regexp.MustCompile(`\r?\n?/\* AGY_MULTI_ACCOUNT_PRELOAD_START \*/[\s\S]*?/\* AGY_MULTI_ACCOUNT_PRELOAD_END \*/\r?\n?`)
	reLegacyPreloadMaLine   = regexp.MustCompile(`\r?\n?const multiAccountAPI = \{[^\n]+\n[^\n]*exposeInMainWorld\('antigravityMultiAccount',\s*multiAccountAPI\);\r?\n?`)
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

func patchAppModels(distDir, ver string) error {
	mpDir := filepath.Join(distDir, "modelPatch")
	if err := copyEmbeddedDir("vendor/antigravity-model-proxy/dist", mpDir); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/router/custom_endpoint_router.js", filepath.Join(distDir, "router", "custom_endpoint_router.js"), 0o644); err != nil {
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
				if err := os.WriteFile(mainPath, []byte(code), 0o644); err != nil {
					return err
				}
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
			// Scope args rewrite strictly to startLanguageServer so out-of-scope functions never hit ReferenceError.
			code = replaceInStartLanguageServer(code, func(fnBody string) string {
				return reLsArgsSpreadEnd.ReplaceAllString(fnBody, `$1
        if (__antigravityModelPatchUrl) {
            for (let i = 0; i < args.length; i++) {
                if (args[i] === '--api_server_url' || args[i] === '--cloud_code_endpoint') {
                    args[i + 1] = __antigravityModelPatchUrl;
                }
            }
            args.push('--inference_api_server_url', __antigravityModelPatchUrl);
        }`)
			})
			if err := os.WriteFile(lsPath, []byte(code), 0o644); err != nil {
				return err
			}
		}
	}

	preloadPath := filepath.Join(distDir, "preload.js")
	if raw, err := os.ReadFile(preloadPath); err == nil {
		code := string(raw)
		const marker = "/* antigravity-model-patch: vendor-runtime-v1 */"
		if !strings.Contains(code, marker) {
			if cp, err := readJoinedEmbeddedBundle("customPreload"); err == nil {
				appendCode := fmt.Sprintf("\n;%s\n(() => {\nconst exports = {};\n%s\n})();\n", marker, string(cp))
				if err := os.WriteFile(preloadPath, []byte(code+appendCode), 0o644); err != nil {
					return err
				}
			}
		}
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_models_patch.marker"), []byte("ANTIGRAVITY_SUITE_MODELS_PATCH_V2|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "models", ver)
}

func stripRtlFromUtils(code string) string {
	preservedMa := ""
	out := reRtlLegacy.ReplaceAllStringFunc(code, func(block string) string {
		if m := reMultiAccountUI.FindString(block); m != "" {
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
	for _, f := range []string{"rtl_engine.js", "rtl_styles.js", "rtl_ui_app.js", "rtl_app_hook.js", "rtl_host_shared.cjs", "Vazirmatn-Variable.woff2"} {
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

var reNextTopLevelFn = regexp.MustCompile(`\n(?:async\s+)?function\s+`)

func replaceInStartLanguageServer(code string, apply func(string) string) string {
	loc := reLsFnAnchor.FindStringIndex(code)
	if loc == nil {
		return code
	}
	rest := code[loc[1]:]
	endIdx := len(code)
	if nextFn := reNextTopLevelFn.FindStringIndex(rest); nextFn != nil {
		endIdx = loc[1] + nextFn[0]
	}
	return code[:loc[0]] + apply(code[loc[0]:endIdx]) + code[endIdx:]
}

func copyEmbeddedCodexRuntime(targetDir string) {
	mpDir := filepath.Join(targetDir, "modelPatch")
	for _, rel := range []string{"codexOAuth.js", "codexAccounts.js", "proxy/shared.js", "proxy/translators/utils.js", "proxy/translators/codex.js"} {
		dst := filepath.Join(mpDir, filepath.FromSlash(rel))
		if _, err := os.Stat(dst); err == nil {
			continue
		}
		if err := copyEmbeddedFile("vendor/antigravity-model-proxy/dist/"+rel, dst, 0o644); err != nil {
			continue
		}
	}
}

func patchAppSelector(distDir, ver string) error {
	for _, f := range []string{"multi_account_router.js", "experiments_catalog.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/"+f, filepath.Join(distDir, f), 0o644); err != nil {
			return err
		}
	}
	if err := writeJoinedEmbeddedBundle("multi_account_ui", filepath.Join(distDir, "multi_account_ui.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedDir("bin/lib/patch/router", filepath.Join(distDir, "router")); err != nil {
		return err
	}
	// Modular isolation: Codex, Gemini Key, and Custom Endpoint routers are installed by their dedicated patches.
	// Never delete an already-installed add-on router when selector is re-applied during multi-patch runs.
	addonRouters := []struct {
		files      []string
		markerFile string
	}{
		{[]string{"codex_router.js"}, "antigravity_codex_patch.marker"},
		{[]string{"gemini_byok.js", "gemini_byok_catalog.js", "gemini_byok_native.js"}, "antigravity_gemini_key_patch.marker"},
		{[]string{"custom_endpoint_router.js"}, "antigravity_models_patch.marker"},
	}
	for _, addon := range addonRouters {
		if _, err := os.Stat(filepath.Join(distDir, addon.markerFile)); err == nil {
			continue
		}
		for _, rf := range addon.files {
			_ = os.Remove(filepath.Join(distDir, "router", rf))
		}
	}
	for _, uiFile := range []string{"styles.css", "flyout.js", "mount.js", "vpn_banner.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/ui/"+uiFile, filepath.Join(distDir, "ui", uiFile), 0o644); err != nil {
			return err
		}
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
		if err := os.WriteFile(utilsPath, []byte(code), 0o644); err != nil {
			return err
		}
	}

	// lsDefaults.js + languageServer.js
	defaultsPath := filepath.Join(distDir, "lsDefaults.js")
	if raw, err := os.ReadFile(defaultsPath); err == nil {
		code := reCloudCodeLiteral.ReplaceAllString(string(raw), `$1(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || 'http://127.0.0.1:41999')`)
		if err := os.WriteFile(defaultsPath, []byte(code), 0o644); err != nil {
			return err
		}
	}

	lsPath := filepath.Join(distDir, "languageServer.js")
	if raw, err := os.ReadFile(lsPath); err == nil {
		code := string(raw)
		code = reRouterBootBlock.ReplaceAllString(code, "")
		code = reRouterWaitBlock.ReplaceAllString(code, "")
		code = reAiCodeEnvBlock.ReplaceAllString(code, "")
		code = reLsByokBlock.ReplaceAllString(code, "")
		const bootSnippet = "/* AGY_ROUTER_BOOT_START */ try { globalThis.__agyRouterStartPromise = new Promise((r) => { try { const mod = require('./multi_account_router.js'); try { mod.ensureHealthyPrimaryTokenFile?.(); } catch (_) {} const rp = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999; let s = mod.startMultiAccountRouter(rp); const finish = () => r(); if (!s || s.listening || typeof s.once !== 'function') finish(); else { s.once('listening', finish); s.once('error', finish); const t = setTimeout(finish, 1500); if (t && typeof t.unref === 'function') t.unref(); } if (!globalThis.__agyRouterTakeoverTimer) { globalThis.__agyRouterTakeoverTimer = setInterval(() => { try { if (s && s.listening) return; const sock = require('net').createConnection({ host: '127.0.0.1', port: rp }); sock.setTimeout(150); sock.once('connect', () => { try { sock.destroy(); } catch (_) {} }); const retry = () => { try { sock.destroy(); } catch (_) {} try { s = mod.startMultiAccountRouter(rp); } catch (_) {} }; sock.once('timeout', retry); sock.once('error', retry); } catch (_) {} }, 5000); if (globalThis.__agyRouterTakeoverTimer.unref) globalThis.__agyRouterTakeoverTimer.unref(); } } catch (_) { r(); } }); } catch (_) {} /* AGY_ROUTER_BOOT_END */\n"
		code = bootSnippet + code
		if reLsFnAnchor.MatchString(code) {
			waitSnippet := "$1\n    /* AGY_ROUTER_WAIT_START */\n    try { globalThis.__agyLsLastArgs = { port, csrf, options }; globalThis.__agyLsLastCsrf = csrf || ''; if (port) globalThis.__agyLsLastPort = port; if (globalThis.__agyRouterStartPromise) await globalThis.__agyRouterStartPromise; } catch (_) {}\n    /* AGY_ROUTER_WAIT_END */"
			code = replaceFirstSubmatch(reLsFnAnchor, code, waitSnippet)
		}
		code = reCloudCodeEndpointFlag.ReplaceAllString(code, `'--cloud_code_endpoint',\n            (process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || 'http://127.0.0.1:41999')`)
		if reLsEnvAnchor.MatchString(code) {
			code = replaceFirstSubmatch(reLsEnvAnchor, code, "$1\n        /* AGY_AICODE_ENDPOINT_START */\n        const __agyEp = (process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || ('http://127.0.0.1:' + (Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999)));\n        if (!env['AICODE_ENDPOINT_URL']) env['AICODE_ENDPOINT_URL'] = __agyEp;\n        if (!env['GOOGLE_GEMINI_BASE_URL']) env['GOOGLE_GEMINI_BASE_URL'] = __agyEp.replace(/\\/+$/, '') + '/gemini-native';\n        try { let __t = 0; const __iv = setInterval(() => { __t++; const p = (typeof getLsPort === 'function' ? getLsPort() : 0) || globalThis.__agyLsLastPort || port || 0; if (p > 0) { globalThis.__agyLsLastPort = p; try { require('./router/ls_rpc.js').recordLsRuntimeInfo({ port: p, csrf }); } catch (_) {} clearInterval(__iv); } else if (__t >= 30) { clearInterval(__iv); } }, 300); if (__iv && __iv.unref) __iv.unref(); } catch (_) {}\n        /* AGY_AICODE_ENDPOINT_END */")
		}
		code += "\n/* AGY_LS_BYOK_START */\ntry {\n    exports.getLsCsrf = () => globalThis.__agyLsLastCsrf || '';\n    exports.getLsRuntimeInfo = () => ({ port: (typeof getLsPort === 'function' ? getLsPort() : 0) || globalThis.__agyLsLastPort || 0, csrf: globalThis.__agyLsLastCsrf || '' });\n    exports.restartLanguageServer = async function restartLanguageServer() {\n        if (globalThis.__agyLsRestarting) return { ok: false, busy: true };\n        const now = Date.now();\n        if (globalThis.__agyLsLastRestartAt && (now - globalThis.__agyLsLastRestartAt) < 30000) {\n            return { ok: false, cooldown: true, error: 'Language server restart in cooldown (30s)' };\n        }\n        const st = globalThis.__agyLsLastArgs;\n        if (!st || typeof startAndMonitorLanguageServer !== 'function') return { ok: false, error: 'Language server not started yet' };\n        globalThis.__agyLsRestarting = true;\n        globalThis.__agyLsLastRestartAt = now;\n        try {\n            if (typeof setIntentionalTermination === 'function') setIntentionalTermination(true);\n            if (typeof killLanguageServer === 'function') await killLanguageServer();\n            if (typeof setIntentionalTermination === 'function') setIntentionalTermination(false);\n            const h = await startAndMonitorLanguageServer(0, st.csrf, st.options || {});\n            const np = (h && h.port) || (typeof getLsPort === 'function' ? getLsPort() : 0);\n            if (np) globalThis.__agyLsLastPort = np;\n            try { require('./router/ls_rpc.js').recordLsRuntimeInfo({ port: np, csrf: st.csrf, pid: h?.process?.pid || 0 }); } catch (_) {}\n            return { ok: true, port: np };\n        } catch (e) {\n            return { ok: false, error: e && e.message ? e.message : String(e) };\n        } finally {\n            globalThis.__agyLsRestarting = false;\n        }\n    };\n} catch (_) {}\n/* AGY_LS_BYOK_END */\n"
		if err := os.WriteFile(lsPath, []byte(code), 0o644); err != nil {
			return err
		}
	}

	// ipcHandlers.js + preload.js
	ipcPath := filepath.Join(distDir, "ipcHandlers.js")
	if raw, err := os.ReadFile(ipcPath); err == nil {
		code := reMultiAccountIpcBlock.ReplaceAllString(string(raw), "")
		if !strings.Contains(code, "electron_1.ipcMain.handle('multi-account:get-state'") && reRegisterIpc.MatchString(code) {
			ipcSnip := buildAppIpcHandlersSnippet()
			loc := reRegisterIpc.FindStringIndex(code)
			code = code[:loc[1]] + ipcSnip + code[loc[1]:]
		}
		if err := os.WriteFile(ipcPath, []byte(code), 0o644); err != nil {
			return err
		}
	}

	preloadPath := filepath.Join(distDir, "preload.js")
	if raw, err := os.ReadFile(preloadPath); err == nil {
		code := reMultiAccountPreBlock.ReplaceAllString(string(raw), "")
		code = reLegacyPreloadMaLine.ReplaceAllString(code, "")
		if !strings.Contains(code, "'antigravityMultiAccount'") {
			code += "\n/* AGY_MULTI_ACCOUNT_PRELOAD_START */\nconst multiAccountAPI = { getState: () => electron_1.ipcRenderer.invoke('multi-account:get-state'), bindCascade: (c, e, m) => electron_1.ipcRenderer.invoke('multi-account:bind-cascade', c, e, m), setActiveAccount: (e) => electron_1.ipcRenderer.invoke('multi-account:set-active-account', e), setPrimary: (e) => electron_1.ipcRenderer.invoke('multi-account:set-primary', e), reorder: (o) => electron_1.ipcRenderer.invoke('multi-account:reorder', o), removeAccount: (e) => electron_1.ipcRenderer.invoke('multi-account:remove-account', e), startLogin: () => electron_1.ipcRenderer.invoke('multi-account:start-login'), log: (m) => electron_1.ipcRenderer.invoke('multi-account:log', m), relaunchApp: () => electron_1.ipcRenderer.invoke('suite:relaunch-app'), restartLanguageServer: (opts) => electron_1.ipcRenderer.invoke('multi-account:restart-language-server', opts), nativeGeminiKey: (payload) => electron_1.ipcRenderer.invoke('multi-account:native-gemini-key', payload) };\nelectron_1.contextBridge.exposeInMainWorld('antigravityMultiAccount', multiAccountAPI);\n/* AGY_MULTI_ACCOUNT_PRELOAD_END */\n"
		}
		if err := os.WriteFile(preloadPath, []byte(code), 0o644); err != nil {
			return err
		}
	}

	_ = os.WriteFile(filepath.Join(distDir, "antigravity_selector_patch.marker"), []byte("ANTIGRAVITY_SUITE_SELECTOR_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "selector", ver)
}

func patchAppCodex(distDir, ver string) error {
	copyEmbeddedCodexRuntime(distDir)
	if err := copyEmbeddedFile("bin/lib/patch/router/codex_router.js", filepath.Join(distDir, "router", "codex_router.js"), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_codex_patch.marker"), []byte("ANTIGRAVITY_SUITE_CODEX_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "codex", ver)
}

func patchAppGeminiKey(distDir, ver string) error {
	for _, f := range []string{"gemini_byok.js", "gemini_byok_catalog.js", "gemini_byok_native.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/router/"+f, filepath.Join(distDir, "router", f), 0o644); err != nil {
			return err
		}
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_gemini_key_patch.marker"), []byte("ANTIGRAVITY_SUITE_GEMINI_KEY_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "gemini_key", ver)
}

func patchAppExperiments(distDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(distDir, "experiments_catalog.js"), 0o644); err != nil {
		return err
	}
	for _, f := range []string{"experiments_app_hook.js", "experiments_ide_main.js", "experiments_ui_app.js", "experiments_ui_ide.js", "relaunch_helper.js", "response_exporter.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/experiments/"+f, filepath.Join(distDir, "experiments", f), 0o644); err != nil {
			return err
		}
	}
	if err := writeJoinedEmbeddedBundle("suite_features_ui", filepath.Join(distDir, "experiments", "suite_features_ui.js"), 0o644); err != nil {
		return err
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
	if err := os.WriteFile(utilsPath, []byte(code), 0o644); err != nil {
		return err
	}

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
	if err := writeJoinedEmbeddedBundle("auto_updater_ui", filepath.Join(distDir, "ui", "auto_updater_ui.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/auto_updater_app_hook.js", filepath.Join(distDir, "auto_updater_app_hook.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/router/updater.js", filepath.Join(distDir, "router", "updater.js"), 0o644); err != nil {
		return err
	}
	for _, sf := range []string{"proxy_agent.js", "package.json", "pricing.js", "api_session.js"} {
		dst := filepath.Join(distDir, "router", sf)
		if _, statErr := os.Stat(dst); statErr != nil {
			if cErr := copyEmbeddedFile("bin/lib/patch/router/"+sf, dst, 0o644); cErr != nil {
				return cErr
			}
		}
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
