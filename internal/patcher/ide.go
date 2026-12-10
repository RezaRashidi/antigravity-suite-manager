package patcher

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

var (
	reFontSrcData     = regexp.MustCompile(`font-src[^;]*\bdata:`)
	reFontSrcSelf     = regexp.MustCompile(`(?i)(font-src[\s\S]*?'self')`)
	reAgyBuildEnv     = regexp.MustCompile(`return\s+([a-zA-Z_$][\w$]*)\}([a-zA-Z_$][\w$]*\.buildServerEnvironment=[a-zA-Z_$][\w$]*;)`)
	reAgySpawnPort    = regexp.MustCompile(`(async spawnAndWaitForPort\(([a-zA-Z_$][\w$]*)\)\{)`)
	reAgyBuildStrip   = regexp.MustCompile(`/\* AGY_IDE_ROUTER_BUILD_ENV_START \*/[\s\S]*?/\* AGY_IDE_ROUTER_BUILD_ENV_END \*/`)
	reAgySpawnStrip   = regexp.MustCompile(`/\* AGY_IDE_ROUTER_SPAWN_ENV_START \*/[\s\S]*?/\* AGY_IDE_ROUTER_SPAWN_ENV_END \*/`)
)

// PatchIDE applies selected (or all) patches directly to an Antigravity IDE installation in Pure Go and syncs product.json checksums.
func PatchIDE(ideDir string, only []string, _ bool) ([]string, error) {
	appDir := filepath.Join(ideDir, "resources", "app")
	outDir := filepath.Join(appDir, "out")
	if _, err := os.Stat(filepath.Join(outDir, "main.js")); err != nil {
		return nil, fmt.Errorf("IDE out/main.js not found under %s", ideDir)
	}

	selected := map[string]bool{}
	if len(only) == 0 {
		for _, id := range []string{"models", "rtl", "selector", "experiments", "fork", "context_cost", "share", "auto_updater"} {
			selected[id] = true
		}
	} else {
		for _, id := range only {
			selected[id] = true
		}
	}

	_, _ = StageTurboBinary()
	reg, _ := version.LoadPatchRegistry()
	var applied []string

	if selected["models"] {
		if err := patchIdeModels(outDir, reg["models"].Version); err == nil {
			applied = append(applied, "models")
		}
	}
	if selected["rtl"] {
		if err := patchIdeRTL(appDir, outDir, reg["rtl"].Version); err != nil {
			return applied, fmt.Errorf("rtl: %w", err)
		}
		applied = append(applied, "rtl")
	}
	if selected["selector"] {
		if err := patchIdeSelector(ideDir, outDir, reg["selector"].Version); err != nil {
			return applied, fmt.Errorf("selector: %w", err)
		}
		applied = append(applied, "selector")
	}
	if selected["experiments"] {
		if err := patchIdeExperiments(ideDir, outDir, reg["experiments"].Version); err != nil {
			return applied, fmt.Errorf("experiments: %w", err)
		}
		applied = append(applied, "experiments")
	}
	if selected["fork"] {
		if err := patchIdeFork(ideDir, outDir, reg["fork"].Version); err != nil {
			return applied, fmt.Errorf("fork: %w", err)
		}
		applied = append(applied, "fork")
	}
	if selected["context_cost"] {
		if err := patchIdeContextCost(outDir, reg["context_cost"].Version); err != nil {
			return applied, fmt.Errorf("context_cost: %w", err)
		}
		applied = append(applied, "context_cost")
	}
	if selected["share"] {
		if err := patchIdeShare(outDir, reg["share"].Version); err != nil {
			return applied, fmt.Errorf("share: %w", err)
		}
		applied = append(applied, "share")
	}
	if selected["auto_updater"] {
		if err := patchIdeAutoUpdater(outDir, reg["auto_updater"].Version); err != nil {
			return applied, fmt.Errorf("auto_updater: %w", err)
		}
		applied = append(applied, "auto_updater")
	}

	if _, _, err := checksums.Sync(ideDir, false); err != nil && !os.IsNotExist(err) {
		return applied, fmt.Errorf("checksum sync: %w", err)
	}
	return applied, nil
}

// UnpatchIDE reverts suite patches from an Antigravity IDE directory and resyncs checksums.
func UnpatchIDE(ideDir string) error {
	return UnpatchIDEOnly(ideDir, nil)
}

// UnpatchIDEOnly reverts specific (or all if empty) patches from an Antigravity IDE directory and resyncs checksums.
func UnpatchIDEOnly(ideDir string, only []string) error {
	appDir := filepath.Join(ideDir, "resources", "app")
	outDir := filepath.Join(appDir, "out")
	if _, err := os.Stat(outDir); err != nil {
		return fmt.Errorf("IDE out dir not found under %s", ideDir)
	}

	selected := map[string]bool{}
	if len(only) == 0 {
		for _, id := range []string{"models", "rtl", "selector", "experiments", "fork", "context_cost", "share", "auto_updater"} {
			selected[id] = true
		}
	} else {
		for _, id := range only {
			id = strings.TrimSpace(id)
			if id != "" {
				selected[id] = true
			}
		}
	}

	if len(only) == 0 {
		UnpatchIdeConversationForking(ideDir)
	}
	if selected["models"] {
		unpatchIdeModels(outDir)
	}
	if selected["rtl"] {
		unpatchIdeRTL(appDir, outDir)
	}
	if selected["selector"] {
		unpatchIdeSelector(ideDir, outDir)
	}
	if selected["experiments"] {
		unpatchIdeExperiments(outDir)
	}
	if selected["fork"] {
		unpatchIdeFork(ideDir, outDir)
	}
	if selected["context_cost"] {
		unpatchIdeContextCost(outDir)
	}
	if selected["share"] {
		unpatchIdeShare(outDir)
	}
	if selected["auto_updater"] {
		unpatchIdeAutoUpdater(outDir)
	}
	_, _, _ = checksums.Sync(ideDir, false)
	return nil
}

func ideSettingsPath() string {
	if custom := strings.TrimSpace(os.Getenv("ANTIGRAVITY_IDE_SETTINGS_PATH")); custom != "" {
		return custom
	}
	if runtime.GOOS == "windows" {
		if ad := os.Getenv("APPDATA"); ad != "" {
			return filepath.Join(ad, "Antigravity IDE", "User", "settings.json")
		}
		return filepath.Join(paths.HomeDir(), "AppData", "Roaming", "Antigravity IDE", "User", "settings.json")
	}
	return filepath.Join(paths.HomeDir(), ".config", "Antigravity IDE", "User", "settings.json")
}

func patchIdeModels(outDir, ver string) error {
	sp := ideSettingsPath()
	cfg := map[string]any{}
	if raw, err := os.ReadFile(sp); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	cfg["jetski.cloudCodeUrl"] = "http://127.0.0.1:50999"
	if err := os.MkdirAll(filepath.Dir(sp), 0o755); err == nil {
		if out, err := json.MarshalIndent(cfg, "", "  "); err == nil {
			_ = os.WriteFile(sp, append(out, '\n'), 0o644)
		}
	}
	return RecordManifestApplied("ide", outDir, "models", ver)
}

func unpatchIdeModels(outDir string) {
	sp := ideSettingsPath()
	if raw, err := os.ReadFile(sp); err == nil {
		cfg := map[string]any{}
		if json.Unmarshal(raw, &cfg) == nil {
			delete(cfg, "jetski.cloudCodeUrl")
			if out, err := json.MarshalIndent(cfg, "", "  "); err == nil {
				_ = os.WriteFile(sp, append(out, '\n'), 0o644)
			}
		}
	}
	_ = RemoveManifestRecorded("ide", outDir, "models")
}

func prependImportIfMissing(mainJsPath, importLine string) error {
	raw, err := os.ReadFile(mainJsPath)
	if err != nil {
		return err
	}
	code := string(raw)
	if !strings.Contains(code, strings.TrimSpace(importLine)) {
		return os.WriteFile(mainJsPath, []byte(importLine+code), 0o644)
	}
	return nil
}

func removeImportLine(mainJsPath, importSubstr string) {
	raw, err := os.ReadFile(mainJsPath)
	if err != nil {
		return
	}
	code := string(raw)
	code = strings.ReplaceAll(code, "import './"+importSubstr+"';\n\n", "")
	code = strings.ReplaceAll(code, "import './"+importSubstr+"';\n", "")
	code = strings.ReplaceAll(code, "import './"+importSubstr+"';", "")
	_ = os.WriteFile(mainJsPath, []byte(code), 0o644)
}

func patchIdeRTL(appDir, outDir, ver string) error {
	mainJs := filepath.Join(outDir, "main.js")
	if raw, err := os.ReadFile(mainJs); err == nil && !strings.Contains(string(raw), "antigravity-rtl-main.js") {
		_ = os.WriteFile(mainJs+".rtl-bak", raw, 0o644)
	}

	if err := copyEmbeddedFile("bin/lib/patch/rtl/Vazirmatn-Variable.woff2", filepath.Join(outDir, "Vazirmatn-Variable.woff2"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/rtl/rtl_ide_main.js", filepath.Join(outDir, "antigravity-rtl-main.js"), 0o644); err != nil {
		return err
	}

	eng, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/rtl_engine.js")
	sty, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/rtl_styles.js")
	ui, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/rtl_ui_ide.js")
	bundle := fmt.Sprintf("%s\n;\n%s\n;\n%s\n;\n(function(){ if (window.__antigravityMountIdeRtl) window.__antigravityMountIdeRtl('__FONT_BASE64__', __RTL_CONFIG__, __SYSTEM_FONTS__); })();\n", string(eng), string(sty), string(ui))
	if err := os.WriteFile(filepath.Join(outDir, "antigravity-rtl-client.js"), []byte(bundle), 0o644); err != nil {
		return err
	}

	if err := prependImportIfMissing(mainJs, "import './antigravity-rtl-main.js';\n"); err != nil {
		return err
	}

	wbDir := filepath.Join(outDir, "vs", "code", "electron-browser", "workbench")
	for _, htmlName := range []string{"workbench.html", "workbench-jetski-agent.html"} {
		hp := filepath.Join(wbDir, htmlName)
		raw, err := os.ReadFile(hp)
		if err != nil {
			continue
		}
		text := string(raw)
		if strings.Contains(text, "font-src") && !reFontSrcData.MatchString(text) {
			if _, err := os.Stat(hp + ".rtl-bak"); err != nil {
				_ = os.WriteFile(hp+".rtl-bak", raw, 0o644)
			}
			text = replaceFirstSubmatch(reFontSrcSelf, text, "$1\n\t\t\t\t\tdata:")
			_ = os.WriteFile(hp, []byte(text), 0o644)
		}
	}

	_ = os.WriteFile(filepath.Join(outDir, "antigravity_rtl_patch.marker"), []byte("ANTIGRAVITY_SUITE_RTL_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "rtl", ver)
}

func unpatchIdeRTL(_ string, outDir string) {
	mainJs := filepath.Join(outDir, "main.js")
	if bak, err := os.ReadFile(mainJs + ".rtl-bak"); err == nil {
		_ = os.WriteFile(mainJs, bak, 0o644)
		_ = os.Remove(mainJs + ".rtl-bak")
	} else {
		removeImportLine(mainJs, "antigravity-rtl-main.js")
	}

	wbDir := filepath.Join(outDir, "vs", "code", "electron-browser", "workbench")
	for _, htmlName := range []string{"workbench.html", "workbench-jetski-agent.html"} {
		hp := filepath.Join(wbDir, htmlName)
		if bak, err := os.ReadFile(hp + ".rtl-bak"); err == nil {
			_ = os.WriteFile(hp, bak, 0o644)
			_ = os.Remove(hp + ".rtl-bak")
		}
	}
	for _, f := range []string{"antigravity-rtl-main.js", "antigravity-rtl-client.js", "Vazirmatn-Variable.woff2", "antigravity_rtl_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = RemoveManifestRecorded("ide", outDir, "rtl")
}

func patchIdeSelector(ideDir, outDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/multi_account_router.js", filepath.Join(outDir, "multi_account_router.cjs"), 0o644); err != nil {
		return err
	}
	esmFacade := `import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const router = require('./multi_account_router.cjs');
export default router;
export const {
    startMultiAccountRouter, loadAllAccounts, loadAllAccountsWithQuotas, loadAllAccountsWithQuotasSync,
    refreshQuotasAsync, removeAccount, markAccountBypassed, isAccountHealthy, markAccountUnhealthy,
    clearAccountUnhealthy, isEligibilityRpc, normalizeEligibilityResponse, getBindings, setBinding,
    setActiveAccount, setPrimaryAccount, getAccountOrder, setAccountOrder, sortAccountsList,
    isValidEmailIdentifier, sanitizeAccountForClient, setLastCascadeId, getActiveAccountEmail,
    getAuthenticUserAgent, resetProxyAgent
} = router;
`
	_ = os.WriteFile(filepath.Join(outDir, "multi_account_router.js"), []byte(esmFacade), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/multi_account_ui.js", filepath.Join(outDir, "multi_account_ui.js"), 0o644)
	_ = copyEmbeddedDir("bin/lib/patch/router", filepath.Join(outDir, "router"))
	_ = copyEmbeddedDir("bin/lib/patch/ui", filepath.Join(outDir, "ui"))
	_ = copyEmbeddedFile("bin/lib/patch/antigravity-multi-account-ide.js", filepath.Join(outDir, "antigravity-multi-account-ide.js"), 0o644)

	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-multi-account-ide.js';\n"); err != nil {
		return err
	}
	patchIdeCloudCodeEndpoints(outDir)
	patchIdeLanguageServerWrapper(ideDir)
	patchIdeAgyExtension(ideDir)

	_ = os.WriteFile(filepath.Join(outDir, "antigravity_ide_selector_patch.marker"), []byte("ANTIGRAVITY_SUITE_IDE_SELECTOR_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "selector", ver)
}

func unpatchIdeSelector(ideDir, outDir string) {
	removeImportLine(filepath.Join(outDir, "main.js"), "antigravity-multi-account-ide.js")
	unpatchIdeCloudCodeEndpoints(outDir)
	unpatchIdeLanguageServerWrapper(ideDir)
	unpatchIdeAgyExtension(ideDir)
	for _, f := range []string{"multi_account_router.js", "multi_account_router.cjs", "multi_account_ui.js", "antigravity-multi-account-ide.js", "antigravity_ide_selector_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	for _, d := range []string{"router", "ui"} {
		_ = os.RemoveAll(filepath.Join(outDir, d))
	}
	_ = RemoveManifestRecorded("ide", outDir, "selector")
}

func patchIdeCloudCodeEndpoints(outDir string) {
	const (
		modMarker       = `"out-build/vs/base/common/cloudCode.js"`
		dailyTag        = `/* AGY_CLOUDCODE_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`
		prodTag         = `/* AGY_CLOUDCODE_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`
		overrideOrig    = `cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")`
		overridePatched = `cloudCodeUrlOverride:/* AGY_CLOUDCODE_OVERRIDE */(globalThis.__agyResolveCloudCodeUrl?globalThis.__agyResolveCloudCodeUrl(this._configurationService.getValue("jetski.cloudCodeUrl")):this._configurationService.getValue("jetski.cloudCodeUrl"))`
		postOrig        = `const u=this.getBaseUrl(l);try{const f=await DKe(l,`
		postPatched     = `const u=/* AGY_CC_POST_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(l),t):this.getBaseUrl(l));try{const f=await DKe(l,`
		getOrig         = `const o=this.getBaseUrl(s);try{const u=await DKe(s,`
		getPatched      = `const o=/* AGY_CC_GET_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(s),t):this.getBaseUrl(s));try{const u=await DKe(s,`
	)
	for _, rel := range []string{"main.js", filepath.Join("jetskiAgent", "main.js")} {
		fp := filepath.Join(outDir, rel)
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		code := string(raw)
		orig := code
		if at := strings.Index(code, modMarker); at != -1 {
			winEnd := at + 700
			if winEnd > len(code) {
				winEnd = len(code)
			}
			sl := code[at:winEnd]
			sl2 := strings.ReplaceAll(sl, `"https://daily-cloudcode-pa.googleapis.com"`, dailyTag)
			sl2 = strings.ReplaceAll(sl2, `"https://cloudcode-pa.googleapis.com"`, prodTag)
			if sl2 != sl {
				code = code[:at] + sl2 + code[winEnd:]
			}
		}
		if strings.Contains(code, overrideOrig) && !strings.Contains(code, "AGY_CLOUDCODE_OVERRIDE") {
			code = strings.ReplaceAll(code, overrideOrig, overridePatched)
		}
		if strings.Contains(code, postOrig) && !strings.Contains(code, "AGY_CC_POST_URL") {
			code = strings.ReplaceAll(code, postOrig, postPatched)
		}
		if strings.Contains(code, getOrig) && !strings.Contains(code, "AGY_CC_GET_URL") {
			code = strings.ReplaceAll(code, getOrig, getPatched)
		}
		if code != orig {
			_ = os.WriteFile(fp, []byte(code), 0o644)
		}
	}
}

func unpatchIdeCloudCodeEndpoints(outDir string) {
	const (
		dailyTag        = `/* AGY_CLOUDCODE_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`
		prodTag         = `/* AGY_CLOUDCODE_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`
		overrideOrig    = `cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")`
		overridePatched = `cloudCodeUrlOverride:/* AGY_CLOUDCODE_OVERRIDE */(globalThis.__agyResolveCloudCodeUrl?globalThis.__agyResolveCloudCodeUrl(this._configurationService.getValue("jetski.cloudCodeUrl")):this._configurationService.getValue("jetski.cloudCodeUrl"))`
		postOrig        = `const u=this.getBaseUrl(l);try{const f=await DKe(l,`
		postPatched     = `const u=/* AGY_CC_POST_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(l),t):this.getBaseUrl(l));try{const f=await DKe(l,`
		getOrig         = `const o=this.getBaseUrl(s);try{const u=await DKe(s,`
		getPatched      = `const o=/* AGY_CC_GET_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(s),t):this.getBaseUrl(s));try{const u=await DKe(s,`
	)
	for _, rel := range []string{"main.js", filepath.Join("jetskiAgent", "main.js")} {
		fp := filepath.Join(outDir, rel)
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		code := string(raw)
		code = strings.ReplaceAll(code, dailyTag, `"https://daily-cloudcode-pa.googleapis.com"`)
		code = strings.ReplaceAll(code, prodTag, `"https://cloudcode-pa.googleapis.com"`)
		code = strings.ReplaceAll(code, overridePatched, overrideOrig)
		code = strings.ReplaceAll(code, postPatched, postOrig)
		code = strings.ReplaceAll(code, getPatched, getOrig)
		_ = os.WriteFile(fp, []byte(code), 0o644)
	}
}

func isElfBinaryFile(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	buf := make([]byte, 4)
	if n, err := f.Read(buf); err != nil || n < 4 {
		return false
	}
	return buf[0] == 0x7f && buf[1] == 'E' && buf[2] == 'L' && buf[3] == 'F'
}

func patchIdeLanguageServerWrapper(ideDir string) {
	if runtime.GOOS == "windows" {
		// On Windows, patch Antigravity extension JS if endpoint literal exists so LS connects through router.
		extJs := filepath.Join(ideDir, "resources", "app", "extensions", "antigravity", "dist", "extension.js")
		if raw, err := os.ReadFile(extJs); err == nil {
			code := string(raw)
			orig := code
			code = strings.ReplaceAll(code, `"https://daily-cloudcode-pa.googleapis.com"`, `(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`)
			code = strings.ReplaceAll(code, `'https://daily-cloudcode-pa.googleapis.com'`, `(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`)
			if code != orig {
				_ = os.WriteFile(extJs, []byte(code), 0o644)
			}
		}
		return
	}

	binDir := filepath.Join(ideDir, "resources", "app", "extensions", "antigravity", "bin")
	lsScript := filepath.Join(binDir, "language_server_linux_x64")
	lsBin := filepath.Join(binDir, "language_server_linux_x64.bin")
	lsOrig := filepath.Join(binDir, "language_server_linux_x64.bin.orig")
	if _, err := os.Stat(binDir); err != nil {
		return
	}

	if isElfBinaryFile(lsScript) {
		if _, err := os.Stat(lsOrig); err != nil {
			if data, err := os.ReadFile(lsScript); err == nil {
				_ = os.WriteFile(lsOrig, data, 0o755)
			}
		}
		_ = os.Remove(lsBin)
		_ = os.Rename(lsScript, lsBin)
		_ = os.Chmod(lsBin, 0o755)
	} else if isElfBinaryFile(lsBin) {
		if _, err := os.Stat(lsOrig); err != nil {
			if data, err := os.ReadFile(lsBin); err == nil {
				_ = os.WriteFile(lsOrig, data, 0o755)
			}
		}
	} else if isElfBinaryFile(lsOrig) {
		if data, err := os.ReadFile(lsOrig); err == nil {
			_ = os.WriteFile(lsBin, data, 0o755)
		}
	}

	if _, err := os.Stat(lsBin); err == nil {
		wrapper := `#!/usr/bin/env bash
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$DIR/language_server_linux_x64.bin"
[ ! -f "$BIN" ] && exit 1
PROXY_PORT="${ANTIGRAVITY_ROUTER_PORT:-41999}"
PROXY_ENDPOINT="${ANTIGRAVITY_CLOUD_CODE_ENDPOINT:-http://127.0.0.1:${PROXY_PORT}}"
PROXY_ALIVE=0
if (exec 3<>/dev/tcp/127.0.0.1/${PROXY_PORT}) 2>/dev/null; then PROXY_ALIVE=1; fi
ARGS=(); HAS_ENDPOINT=0; SKIP_NEXT=0
for arg in "$@"; do
    if [[ $SKIP_NEXT -eq 1 ]]; then
        if [[ $PROXY_ALIVE -eq 1 ]]; then ARGS+=("${PROXY_ENDPOINT}"); else ARGS+=("$arg"); fi
        SKIP_NEXT=0; continue
    fi
    if [[ "$arg" == --cloud_code_endpoint=* ]] || [[ "$arg" == -cloud_code_endpoint=* ]]; then
        if [[ $PROXY_ALIVE -eq 1 ]]; then ARGS+=("--cloud_code_endpoint=${PROXY_ENDPOINT}"); else ARGS+=("$arg"); fi
        HAS_ENDPOINT=1
    elif [[ "$arg" == "--cloud_code_endpoint" ]] || [[ "$arg" == "-cloud_code_endpoint" ]]; then
        ARGS+=("$arg"); SKIP_NEXT=1; HAS_ENDPOINT=1
    else
        ARGS+=("$arg")
    fi
done
if [[ $HAS_ENDPOINT -eq 0 && $PROXY_ALIVE -eq 1 ]]; then ARGS+=("--cloud_code_endpoint=${PROXY_ENDPOINT}"); fi
if [[ $PROXY_ALIVE -eq 1 && -z "${AICODE_ENDPOINT_URL:-}" ]]; then export AICODE_ENDPOINT_URL="${PROXY_ENDPOINT}"; fi
exec "$BIN" "${ARGS[@]}"
`
		_ = os.WriteFile(lsScript, []byte(wrapper), 0o755)
		_ = os.Chmod(lsScript, 0o755)
	}
}

func unpatchIdeLanguageServerWrapper(ideDir string) {
	if runtime.GOOS == "windows" {
		extJs := filepath.Join(ideDir, "resources", "app", "extensions", "antigravity", "dist", "extension.js")
		if raw, err := os.ReadFile(extJs); err == nil {
			code := string(raw)
			code = strings.ReplaceAll(code, `(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`, `"https://daily-cloudcode-pa.googleapis.com"`)
			code = strings.ReplaceAll(code, `(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`, `'https://daily-cloudcode-pa.googleapis.com'`)
			_ = os.WriteFile(extJs, []byte(code), 0o644)
		}
		return
	}
	binDir := filepath.Join(ideDir, "resources", "app", "extensions", "antigravity", "bin")
	lsScript := filepath.Join(binDir, "language_server_linux_x64")
	lsBin := filepath.Join(binDir, "language_server_linux_x64.bin")
	lsOrig := filepath.Join(binDir, "language_server_linux_x64.bin.orig")
	if isElfBinaryFile(lsBin) {
		_ = os.Remove(lsScript)
		_ = os.Rename(lsBin, lsScript)
		_ = os.Chmod(lsScript, 0o755)
	} else if isElfBinaryFile(lsOrig) {
		if data, err := os.ReadFile(lsOrig); err == nil {
			_ = os.Remove(lsScript)
			_ = os.WriteFile(lsScript, data, 0o755)
		}
		_ = os.Remove(lsBin)
	}
}

func patchIdeAgyExtension(ideDir string) {
	vscodeDir := filepath.Join(ideDir, "resources", "app", "extensions", "agy", "vscode")
	extJs := filepath.Join(vscodeDir, "extension.js")
	if _, err := os.Stat(extJs); err != nil {
		return
	}
	_ = copyEmbeddedFile("bin/lib/patch/agy_router_env.js", filepath.Join(vscodeDir, "agy_router_env.cjs"), 0o644)
	raw, err := os.ReadFile(extJs)
	if err != nil {
		return
	}
	code := reAgyBuildStrip.ReplaceAllString(string(raw), "")
	code = reAgySpawnStrip.ReplaceAllString(code, "")
	if reAgyBuildEnv.MatchString(code) {
		code = replaceFirstSubmatch(reAgyBuildEnv, code, `/* AGY_IDE_ROUTER_BUILD_ENV_START */try{$1=require("./agy_router_env.cjs").applySync($1)}catch(_){}/* AGY_IDE_ROUTER_BUILD_ENV_END */return $1}$2`)
	}
	if reAgySpawnPort.MatchString(code) {
		code = replaceFirstSubmatch(reAgySpawnPort, code, `$1/* AGY_IDE_ROUTER_SPAWN_ENV_START */try{if($2&&$2.serverEnv)$2.serverEnv=await require("./agy_router_env.cjs").prepareServerEnv($2.serverEnv,{extensionDir:__dirname})}catch(_){}/* AGY_IDE_ROUTER_SPAWN_ENV_END */`)
	}
	_ = os.WriteFile(extJs, []byte(code), 0o644)
}

func unpatchIdeAgyExtension(ideDir string) {
	vscodeDir := filepath.Join(ideDir, "resources", "app", "extensions", "agy", "vscode")
	extJs := filepath.Join(vscodeDir, "extension.js")
	if raw, err := os.ReadFile(extJs); err == nil {
		code := reAgyBuildStrip.ReplaceAllString(string(raw), "")
		code = reAgySpawnStrip.ReplaceAllString(code, "")
		_ = os.WriteFile(extJs, []byte(code), 0o644)
	}
	_ = os.Remove(filepath.Join(vscodeDir, "agy_router_env.cjs"))
}

func patchIdeExperiments(_ string, outDir, ver string) error {
	_ = copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(outDir, "experiments_catalog.cjs"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/experiments_ui_ide.js", filepath.Join(outDir, "experiments_ui_ide.js"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/suite_features_ui.js", filepath.Join(outDir, "suite_features_ui.js"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/experiments_ide_main.js", filepath.Join(outDir, "antigravity-experiments-main.js"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/relaunch_helper.js", filepath.Join(outDir, "relaunch_helper.cjs"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/response_exporter.js", filepath.Join(outDir, "response_exporter.cjs"), 0o644)

	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-experiments-main.js';\n"); err != nil {
		return err
	}

	_ = os.WriteFile(filepath.Join(outDir, "antigravity_ide_experiments_patch.marker"), []byte("ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "experiments", ver)
}

func unpatchIdeExperiments(outDir string) {
	removeImportLine(filepath.Join(outDir, "main.js"), "antigravity-experiments-main.js")
	for _, f := range []string{"experiments_ui_ide.js", "suite_features_ui.js", "antigravity-experiments-main.js", "experiments_catalog.cjs", "relaunch_helper.cjs", "response_exporter.cjs", "antigravity_ide_experiments_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = RemoveManifestRecorded("ide", outDir, "experiments")
}

func patchIdeAutoUpdater(outDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/auto_updater_ide_main.js", filepath.Join(outDir, "antigravity-auto-updater-main.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/ui/auto_updater_ui.js", filepath.Join(outDir, "auto_updater_ui.js"), 0o644); err != nil {
		return err
	}
	_ = copyEmbeddedFile("bin/lib/patch/router/updater.js", filepath.Join(outDir, "router", "updater.js"), 0o644)
	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-auto-updater-main.js';\n"); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_auto_updater_patch.marker"), []byte("ANTIGRAVITY_SUITE_AUTO_UPDATER_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "auto_updater", ver)
}

func unpatchIdeAutoUpdater(outDir string) {
	removeImportLine(filepath.Join(outDir, "main.js"), "antigravity-auto-updater-main.js")
	for _, f := range []string{"antigravity-auto-updater-main.js", "auto_updater_ui.js", "antigravity_auto_updater_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = RemoveManifestRecorded("ide", outDir, "auto_updater")
}
