package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

var (
	reAgyBuildEnv   = regexp.MustCompile(`return\s+([a-zA-Z_$][\w$]*)\}([a-zA-Z_$][\w$]*\.buildServerEnvironment=[a-zA-Z_$][\w$]*;)`)
	reAgySpawnPort  = regexp.MustCompile(`(async spawnAndWaitForPort\(([a-zA-Z_$][\w$]*)\)\{)`)
	reAgyBuildStrip = regexp.MustCompile(`/\* AGY_IDE_ROUTER_BUILD_ENV_START \*/[\s\S]*?/\* AGY_IDE_ROUTER_BUILD_ENV_END \*/`)
	reAgySpawnStrip = regexp.MustCompile(`/\* AGY_IDE_ROUTER_SPAWN_ENV_START \*/[\s\S]*?/\* AGY_IDE_ROUTER_SPAWN_ENV_END \*/`)
)

func patchIdeSelector(ideDir, outDir, ver string) error {
	_ = os.RemoveAll(filepath.Join(outDir, "router"))
	_ = os.Remove(filepath.Join(outDir, "multi_account_router.cjs"))
	_ = os.Remove(filepath.Join(outDir, "multi_account_router.js"))
	if err := copyEmbeddedFile("bin/lib/patch/agy_turbo_client.js", filepath.Join(outDir, "agy_turbo_client.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(outDir, "experiments_catalog.cjs"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/relaunch_helper.js", filepath.Join(outDir, "relaunch_helper.cjs"), 0o644); err != nil {
		return err
	}
	if err := writeJoinedEmbeddedBundle("multi_account_ui", filepath.Join(outDir, "multi_account_ui.js"), 0o644); err != nil {
		return err
	}
	for _, uiFile := range []string{"styles.css", "flyout.js", "mount.js", "vpn_banner.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/ui/"+uiFile, filepath.Join(outDir, "ui", uiFile), 0o644); err != nil {
			return err
		}
	}
	if err := copyEmbeddedFile("bin/lib/patch/antigravity-multi-account-ide.js", filepath.Join(outDir, "antigravity-multi-account-ide.js"), 0o644); err != nil {
		return err
	}

	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-multi-account-ide.js';\n"); err != nil {
		return err
	}
	if err := patchIdeCloudCodeEndpoints(outDir); err != nil {
		return err
	}
	if err := patchIdeLanguageServerWrapper(ideDir); err != nil {
		return err
	}
	if err := patchIdeAgyExtension(ideDir); err != nil {
		return err
	}

	if err := os.WriteFile(filepath.Join(outDir, "antigravity_ide_selector_patch.marker"), []byte("ANTIGRAVITY_SUITE_IDE_SELECTOR_PATCH_V1|VER="+ver+"\n"), 0o644); err != nil {
		return err
	}
	return RecordManifestApplied("ide", outDir, "selector", ver)
}

func unpatchIdeSelector(ideDir, outDir string) {
	removeImportLine(filepath.Join(outDir, "main.js"), "antigravity-multi-account-ide.js")
	unpatchIdeCloudCodeEndpoints(outDir)
	unpatchIdeLanguageServerWrapper(ideDir)
	unpatchIdeAgyExtension(ideDir)
	_ = CleanupIdeManifest(outDir, "selector")
}

func patchIdeCloudCodeEndpoints(outDir string) error {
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
			if err := os.WriteFile(fp, []byte(code), 0o644); err != nil {
				return err
			}
		}
	}
	return nil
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

func patchIdeLanguageServerWrapper(ideDir string) error {
	appDir := paths.ResolveIDEAppDir(ideDir)
	if runtime.GOOS == "windows" {
		// On Windows, patch Antigravity extension JS if endpoint literal exists so LS connects through router.
		extJs := filepath.Join(appDir, "extensions", "antigravity", "dist", "extension.js")
		if raw, err := os.ReadFile(extJs); err == nil {
			code := string(raw)
			orig := code
			code = strings.ReplaceAll(code, `"https://daily-cloudcode-pa.googleapis.com"`, `/* AGY_EXT_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`)
			code = strings.ReplaceAll(code, `'https://daily-cloudcode-pa.googleapis.com'`, `/* AGY_EXT_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`)
			code = strings.ReplaceAll(code, `"https://cloudcode-pa.googleapis.com"`, `/* AGY_EXT_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`)
			code = strings.ReplaceAll(code, `'https://cloudcode-pa.googleapis.com'`, `/* AGY_EXT_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`)
			if code != orig {
				if err := os.WriteFile(extJs, []byte(code), 0o644); err != nil {
					return err
				}
			}
		}
		return nil
	}

	binDir := filepath.Join(appDir, "extensions", "antigravity", "bin")
	if _, err := os.Stat(binDir); err != nil {
		return nil
	}
	for _, binName := range []string{"language_server_linux_x64", "language_server_linux_arm64", "language_server_linux_arm"} {
		lsScript := filepath.Join(binDir, binName)
		lsBin := filepath.Join(binDir, binName+".bin")
		lsOrig := filepath.Join(binDir, binName+".bin.orig")
		if _, err := os.Stat(lsScript); err != nil {
			if _, bErr := os.Stat(lsBin); bErr != nil {
				if _, oErr := os.Stat(lsOrig); oErr != nil {
					continue
				}
			}
		}

		if isElfBinaryFile(lsScript) {
			if _, err := os.Stat(lsOrig); err != nil {
				data, err := os.ReadFile(lsScript)
				if err != nil {
					return err
				}
				if err := os.WriteFile(lsOrig, data, 0o755); err != nil {
					return err
				}
			}
			_ = os.Remove(lsBin)
			if err := os.Rename(lsScript, lsBin); err != nil {
				return err
			}
			if err := os.Chmod(lsBin, 0o755); err != nil {
				return err
			}
		} else if isElfBinaryFile(lsBin) {
			if _, err := os.Stat(lsOrig); err != nil {
				data, err := os.ReadFile(lsBin)
				if err != nil {
					return err
				}
				if err := os.WriteFile(lsOrig, data, 0o755); err != nil {
					return err
				}
			}
		} else if isElfBinaryFile(lsOrig) {
			data, err := os.ReadFile(lsOrig)
			if err != nil {
				return err
			}
			if err := os.WriteFile(lsBin, data, 0o755); err != nil {
				return err
			}
		}

		if _, err := os.Stat(lsBin); err == nil {
			wrapper := fmt.Sprintf(`#!/usr/bin/env bash
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$DIR/%s.bin"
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
if [[ $PROXY_ALIVE -eq 1 && -z "${AICODE_ENDPOINT_URL:-}" ]]; then export AICODE_ENDPOINT_URL="${PROXY_ENDPOINT/http:\/\/127.0.0.1:/https:\/\/localhost:}"; fi
CA_BUNDLE="${ANTIGRAVITY_CONFIG_DIR:-${HOME}/.config/antigravity}/local_ca_bundle.pem"
if [[ $PROXY_ALIVE -eq 1 && -z "${SSL_CERT_FILE:-}" && -f "$CA_BUNDLE" ]]; then export SSL_CERT_FILE="$CA_BUNDLE"; fi
exec "$BIN" "${ARGS[@]}"
`, binName)
			if err := os.WriteFile(lsScript, []byte(wrapper), 0o755); err != nil {
				_ = os.Rename(lsBin, lsScript)
				return err
			}
			if err := os.Chmod(lsScript, 0o755); err != nil {
				return err
			}
		}
	}
	return nil
}

func unpatchIdeLanguageServerWrapper(ideDir string) {
	appDir := paths.ResolveIDEAppDir(ideDir)
	if runtime.GOOS == "windows" {
		extJs := filepath.Join(appDir, "extensions", "antigravity", "dist", "extension.js")
		if raw, err := os.ReadFile(extJs); err == nil {
			code := string(raw)
			code = strings.ReplaceAll(code, `/* AGY_EXT_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`, `"https://daily-cloudcode-pa.googleapis.com"`)
			code = strings.ReplaceAll(code, `/* AGY_EXT_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`, `'https://daily-cloudcode-pa.googleapis.com'`)
			code = strings.ReplaceAll(code, `/* AGY_EXT_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`, `"https://cloudcode-pa.googleapis.com"`)
			code = strings.ReplaceAll(code, `/* AGY_EXT_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`, `'https://cloudcode-pa.googleapis.com'`)
			code = strings.ReplaceAll(code, `(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")`, `"https://daily-cloudcode-pa.googleapis.com"`)
			code = strings.ReplaceAll(code, `(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||'http://127.0.0.1:41999')`, `'https://daily-cloudcode-pa.googleapis.com'`)
			_ = os.WriteFile(extJs, []byte(code), 0o644)
		}
		return
	}
	binDir := filepath.Join(appDir, "extensions", "antigravity", "bin")
	for _, binName := range []string{"language_server_linux_x64", "language_server_linux_arm64", "language_server_linux_arm"} {
		lsScript := filepath.Join(binDir, binName)
		lsBin := filepath.Join(binDir, binName+".bin")
		lsOrig := filepath.Join(binDir, binName+".bin.orig")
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
}

func patchIdeAgyExtension(ideDir string) error {
	appDir := paths.ResolveIDEAppDir(ideDir)
	vscodeDir := filepath.Join(appDir, "extensions", "agy", "vscode")
	extJs := filepath.Join(vscodeDir, "extension.js")
	if _, err := os.Stat(extJs); err != nil {
		return nil
	}
	if err := copyEmbeddedFile("bin/lib/patch/agy_router_env.js", filepath.Join(vscodeDir, "agy_router_env.cjs"), 0o644); err != nil {
		return err
	}
	raw, err := os.ReadFile(extJs)
	if err != nil {
		return err
	}
	code := reAgyBuildStrip.ReplaceAllString(string(raw), "")
	code = reAgySpawnStrip.ReplaceAllString(code, "")
	if reAgyBuildEnv.MatchString(code) {
		code = replaceFirstSubmatch(reAgyBuildEnv, code, `/* AGY_IDE_ROUTER_BUILD_ENV_START */try{$1=require("./agy_router_env.cjs").applySync($1)}catch(_){}/* AGY_IDE_ROUTER_BUILD_ENV_END */return $1}$2`)
	}
	if reAgySpawnPort.MatchString(code) {
		code = replaceFirstSubmatch(reAgySpawnPort, code, `$1/* AGY_IDE_ROUTER_SPAWN_ENV_START */try{if($2&&$2.serverEnv)$2.serverEnv=await require("./agy_router_env.cjs").prepareServerEnv($2.serverEnv,{extensionDir:__dirname})}catch(_){}/* AGY_IDE_ROUTER_SPAWN_ENV_END */`)
	}
	return os.WriteFile(extJs, []byte(code), 0o644)
}

func unpatchIdeAgyExtension(ideDir string) {
	appDir := paths.ResolveIDEAppDir(ideDir)
	vscodeDir := filepath.Join(appDir, "extensions", "agy", "vscode")
	extJs := filepath.Join(vscodeDir, "extension.js")
	if raw, err := os.ReadFile(extJs); err == nil {
		code := reAgyBuildStrip.ReplaceAllString(string(raw), "")
		code = reAgySpawnStrip.ReplaceAllString(code, "")
		_ = os.WriteFile(extJs, []byte(code), 0o644)
	}
	_ = os.Remove(filepath.Join(vscodeDir, "agy_router_env.cjs"))
}
