// Antigravity IDE Multi-Account Subsystem Patcher
const fs = require('fs');
const path = require('path');
const { patchUiInjection, unpatchUiInjection } = require('./patch_multi_account_ui_inject');
const { patchIdeAgyExtension, unpatchIdeAgyExtension } = require('./patch_ide_agy');

function copyFileSafe(src, dst) {
    if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
    }
}

function isElfBinary(filePath) {
    try {
        if (!fs.existsSync(filePath)) return false;
        const stat = fs.statSync(filePath);
        if (stat.size < 4096) return false;
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(4);
        fs.readSync(fd, buf, 0, 4, 0);
        fs.closeSync(fd);
        if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) return false;
        const { spawnSync } = require('child_process');
        const res = spawnSync(filePath, ['--help'], { timeout: 1000, stdio: 'ignore' });
        return res.status !== 126 && !res.error;
    } catch (_) {
        return false;
    }
}

function getIdeLsWrapperScript() {
    return `#!/usr/bin/env bash
# ==============================================================================
# Antigravity IDE Multi-Account Language Server Wrapper
# ==============================================================================
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
BIN="$DIR/language_server_linux_x64.bin"

if [ ! -f "$BIN" ]; then
    echo "[ERROR] Antigravity Language Server binary not found: $BIN" >&2
    exit 1
fi

PROXY_PORT="\${ANTIGRAVITY_ROUTER_PORT:-41999}"
PROXY_ENDPOINT="\${ANTIGRAVITY_CLOUD_CODE_ENDPOINT:-http://127.0.0.1:\${PROXY_PORT}}"

# Auto-spawn router fallback if target port is not listening
if [[ "$PROXY_ENDPOINT" == *"127.0.0.1:\${PROXY_PORT}"* ]] || [[ "$PROXY_ENDPOINT" == *"localhost:\${PROXY_PORT}"* ]]; then
    if ! (exec 3<>/dev/tcp/127.0.0.1/\${PROXY_PORT}) 2>/dev/null; then
        ROUTER_SCRIPT="$DIR/../../out/multi_account_router.cjs"
        if [ -f "$ROUTER_SCRIPT" ]; then
            (node -e "require(process.argv[1]).startMultiAccountRouter(Number(process.argv[2]) || 41999)" -- "$ROUTER_SCRIPT" "\${PROXY_PORT}" >/dev/null 2>&1 &)
            for i in {1..20}; do
                (exec 3<>/dev/tcp/127.0.0.1/\${PROXY_PORT}) 2>/dev/null && break
                sleep 0.1
            done
        fi
    fi
fi

PROXY_ALIVE=0
if (exec 3<>/dev/tcp/127.0.0.1/\${PROXY_PORT}) 2>/dev/null; then
    PROXY_ALIVE=1
fi

ARGS=()
HAS_ENDPOINT=0
SKIP_NEXT=0

for arg in "$@"; do
    if [[ $SKIP_NEXT -eq 1 ]]; then
        if [[ $PROXY_ALIVE -eq 1 ]]; then
            ARGS+=("\${PROXY_ENDPOINT}")
        else
            ARGS+=("$arg")
        fi
        SKIP_NEXT=0
        continue
    fi
    if [[ "$arg" == --cloud_code_endpoint=* ]] || [[ "$arg" == "-cloud_code_endpoint="* ]]; then
        if [[ $PROXY_ALIVE -eq 1 ]]; then
            ARGS+=("--cloud_code_endpoint=\${PROXY_ENDPOINT}")
        else
            ARGS+=("$arg")
        fi
        HAS_ENDPOINT=1
    elif [[ "$arg" == "--cloud_code_endpoint" ]] || [[ "$arg" == "-cloud_code_endpoint" ]]; then
        ARGS+=("$arg")
        SKIP_NEXT=1
        HAS_ENDPOINT=1
    else
        ARGS+=("$arg")
    fi
done

if [[ $HAS_ENDPOINT -eq 0 && $PROXY_ALIVE -eq 1 ]]; then
    ARGS+=("--cloud_code_endpoint=\${PROXY_ENDPOINT}")
fi

if [[ $PROXY_ALIVE -eq 1 && -z "\${AICODE_ENDPOINT_URL:-}" ]]; then
    export AICODE_ENDPOINT_URL="\${PROXY_ENDPOINT}"
fi

exec "$BIN" "\${ARGS[@]}"
`;
}

function patchIdeLanguageServer(ideDir) {
    const binDir = path.join(ideDir, 'resources/app/extensions/antigravity/bin');
    const lsScript = path.join(binDir, 'language_server_linux_x64');
    const lsBin = path.join(binDir, 'language_server_linux_x64.bin');
    const lsOrig = path.join(binDir, 'language_server_linux_x64.bin.orig');

    if (!fs.existsSync(binDir)) return;

    if (!isElfBinary(lsScript) && !isElfBinary(lsBin) && !isElfBinary(lsOrig)) {
        const hubCands = ['/opt/Antigravity-x64/resources/bin/language_server', '/opt/antigravity2/resources/bin/language_server', '/opt/antigravity/resources/bin/language_server'];
        const validHub = hubCands.find(p => isElfBinary(p));
        if (validHub) {
            copyFileSafe(validHub, lsBin);
            copyFileSafe(validHub, lsOrig);
            try { fs.chmodSync(lsBin, 0o755); fs.chmodSync(lsOrig, 0o755); } catch (_) {}
        }
    }

    if (isElfBinary(lsScript)) {
        if (!fs.existsSync(lsOrig)) {
            copyFileSafe(lsScript, lsOrig);
            try { fs.chmodSync(lsOrig, 0o755); } catch (_) {}
        }
        try { fs.unlinkSync(lsBin); } catch (_) {}
        fs.renameSync(lsScript, lsBin);
        try { fs.chmodSync(lsBin, 0o755); } catch (_) {}
    } else if (isElfBinary(lsBin)) {
        if (!fs.existsSync(lsOrig)) {
            copyFileSafe(lsBin, lsOrig);
            try { fs.chmodSync(lsOrig, 0o755); } catch (_) {}
        }
    } else if (isElfBinary(lsOrig)) {
        copyFileSafe(lsOrig, lsBin);
        try { fs.chmodSync(lsBin, 0o755); } catch (_) {}
    }

    if (fs.existsSync(lsBin)) {
        fs.writeFileSync(lsScript, getIdeLsWrapperScript(), { encoding: 'utf8', mode: 0o755 });
        try { fs.chmodSync(lsScript, 0o755); } catch (_) {}
        try { fs.chmodSync(lsBin, 0o755); } catch (_) {}
    }
}

function unpatchIdeLanguageServer(ideDir) {
    const binDir = path.join(ideDir, 'resources/app/extensions/antigravity/bin');
    const lsScript = path.join(binDir, 'language_server_linux_x64');
    const lsBin = path.join(binDir, 'language_server_linux_x64.bin');
    const lsOrig = path.join(binDir, 'language_server_linux_x64.bin.orig');

    if (!fs.existsSync(binDir)) return;

    if (isElfBinary(lsBin)) {
        try { fs.unlinkSync(lsScript); } catch (_) {}
        fs.renameSync(lsBin, lsScript);
        try { fs.chmodSync(lsScript, 0o755); } catch (_) {}
    } else if (isElfBinary(lsOrig)) {
        try { fs.unlinkSync(lsScript); } catch (_) {}
        copyFileSafe(lsOrig, lsScript);
        try { fs.chmodSync(lsScript, 0o755); } catch (_) {}
        try { fs.unlinkSync(lsBin); } catch (_) {}
    }
}

function patchIdeCloudCodeEndpoints(outDir) {
    const modMarker = '"out-build/vs/base/common/cloudCode.js"';
    const dailyTag = '/* AGY_CLOUDCODE_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")';
    const prodTag = '/* AGY_CLOUDCODE_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")';
    const overrideOrig = 'cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")';
    const overridePatched = 'cloudCodeUrlOverride:/* AGY_CLOUDCODE_OVERRIDE */(globalThis.__agyResolveCloudCodeUrl?globalThis.__agyResolveCloudCodeUrl(this._configurationService.getValue("jetski.cloudCodeUrl")):this._configurationService.getValue("jetski.cloudCodeUrl"))';
    const postOrig = 'const u=this.getBaseUrl(l);try{const f=await DKe(l,';
    const postPatched = 'const u=/* AGY_CC_POST_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(l),t):this.getBaseUrl(l));try{const f=await DKe(l,';
    const getOrig = 'const o=this.getBaseUrl(s);try{const u=await DKe(s,';
    const getPatched = 'const o=/* AGY_CC_GET_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(s),t):this.getBaseUrl(s));try{const u=await DKe(s,';
    for (const rel of ['main.js', path.join('jetskiAgent', 'main.js')]) {
        const filePath = path.join(outDir, rel);
        if (!fs.existsSync(filePath)) continue;
        let code = fs.readFileSync(filePath, 'utf8');
        let changed = false;
        const at = code.indexOf(modMarker);
        if (at !== -1) {
            const winEnd = Math.min(code.length, at + 700);
            const slice = code.slice(at, winEnd);
            const nextSlice = slice
                .replace('"https://daily-cloudcode-pa.googleapis.com"', dailyTag)
                .replace('"https://cloudcode-pa.googleapis.com"', prodTag);
            if (nextSlice !== slice) {
                code = code.slice(0, at) + nextSlice + code.slice(winEnd);
                changed = true;
            }
        }
        if (code.includes(overrideOrig) && !code.includes('/* AGY_CLOUDCODE_OVERRIDE */')) {
            code = code.replace(overrideOrig, overridePatched);
            changed = true;
        }
        if (code.includes(postOrig) && !code.includes('/* AGY_CC_POST_URL */')) {
            code = code.replace(postOrig, postPatched);
            changed = true;
        }
        if (code.includes(getOrig) && !code.includes('/* AGY_CC_GET_URL */')) {
            code = code.replace(getOrig, getPatched);
            changed = true;
        }
        if (changed) {
            fs.writeFileSync(filePath, code, 'utf8');
        }
    }
}

function unpatchIdeCloudCodeEndpoints(outDir) {
    const dailyTag = '/* AGY_CLOUDCODE_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")';
    const prodTag = '/* AGY_CLOUDCODE_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")';
    const overrideOrig = 'cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")';
    const overridePatched = 'cloudCodeUrlOverride:/* AGY_CLOUDCODE_OVERRIDE */(globalThis.__agyResolveCloudCodeUrl?globalThis.__agyResolveCloudCodeUrl(this._configurationService.getValue("jetski.cloudCodeUrl")):this._configurationService.getValue("jetski.cloudCodeUrl"))';
    const postOrig = 'const u=this.getBaseUrl(l);try{const f=await DKe(l,';
    const postPatched = 'const u=/* AGY_CC_POST_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(l),t):this.getBaseUrl(l));try{const f=await DKe(l,';
    const getOrig = 'const o=this.getBaseUrl(s);try{const u=await DKe(s,';
    const getPatched = 'const o=/* AGY_CC_GET_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(s),t):this.getBaseUrl(s));try{const u=await DKe(s,';
    for (const rel of ['main.js', path.join('jetskiAgent', 'main.js')]) {
        const filePath = path.join(outDir, rel);
        if (!fs.existsSync(filePath)) continue;
        let code = fs.readFileSync(filePath, 'utf8');
        if (!code.includes('/* AGY_CLOUDCODE_') && !code.includes('/* AGY_CC_')) continue;
        code = code
            .replace(dailyTag, '"https://daily-cloudcode-pa.googleapis.com"')
            .replace(prodTag, '"https://cloudcode-pa.googleapis.com"')
            .replace(overridePatched, overrideOrig)
            .replace(postPatched, postOrig)
            .replace(getPatched, getOrig);
        fs.writeFileSync(filePath, code, 'utf8');
    }
}

function patchIdeMultiAccount(ideDir) {
    console.log('[Patch] Applying Multi-Account selector to Antigravity IDE in:', ideDir);
    const outDir = path.join(ideDir, 'resources/app/out');
    if (!fs.existsSync(outDir)) return;

    patchUiInjection(outDir);
    const hookSrc = path.join(__dirname, 'antigravity-multi-account-ide.js');
    copyFileSafe(hookSrc, path.join(outDir, 'antigravity-multi-account-ide.js'));

    const mainJs = path.join(outDir, 'main.js');
    if (fs.existsSync(mainJs)) {
        let code = fs.readFileSync(mainJs, 'utf8');
        const imp = "import './antigravity-multi-account-ide.js';\n";
        if (!code.includes(imp)) {
            code = imp + code;
            fs.writeFileSync(mainJs, code, 'utf8');
        }
    }
    patchIdeCloudCodeEndpoints(outDir);
    patchIdeLanguageServer(ideDir);
    patchIdeAgyExtension(ideDir);
    const marker = path.join(outDir, 'antigravity_ide_selector_patch.marker');
    try {
        const { recordPatchApplied, getPatchVersion } = require('./patch_manifest');
        fs.writeFileSync(marker, `ANTIGRAVITY_SUITE_IDE_SELECTOR_PATCH_V1|VER=${getPatchVersion('selector')}\n`, 'utf8');
        recordPatchApplied('ide', outDir, 'selector');
    } catch (_) {}
}

function unpatchIdeMultiAccount(ideDir) {
    console.log('[Patch] Removing Multi-Account selector from Antigravity IDE in:', ideDir);
    const outDir = path.join(ideDir, 'resources/app/out');
    if (!fs.existsSync(outDir)) return;

    const mainJs = path.join(outDir, 'main.js');
    if (fs.existsSync(mainJs)) {
        let code = fs.readFileSync(mainJs, 'utf8');
        code = code.replace("import './antigravity-multi-account-ide.js';\n", '');
        fs.writeFileSync(mainJs, code, 'utf8');
    }
    unpatchIdeCloudCodeEndpoints(outDir);
    unpatchUiInjection(outDir);
    const hookDst = path.join(outDir, 'antigravity-multi-account-ide.js');
    if (fs.existsSync(hookDst)) fs.unlinkSync(hookDst);
    unpatchIdeLanguageServer(ideDir);
    unpatchIdeAgyExtension(ideDir);

    const marker = path.join(outDir, 'antigravity_ide_selector_patch.marker');
    if (fs.existsSync(marker)) fs.unlinkSync(marker);
    try { require('./patch_manifest').removePatchRecorded('ide', outDir, 'selector'); } catch (_) {}
}

function patchIdeCodexAddon(ideDir) {
    const outDir = path.join(ideDir, 'resources/app/out');
    if (!fs.existsSync(outDir)) return;
    const mpDistDir = path.resolve(__dirname, '../../../vendor/antigravity-model-proxy/dist');
    const ideMpDir = path.join(outDir, 'modelPatch');
    for (const rel of ['codexOAuth.js', 'codexAccounts.js', 'proxy/shared.js', 'proxy/translators/utils.js', 'proxy/translators/codex.js']) {
        copyFileSafe(path.join(mpDistDir, rel), path.join(ideMpDir, rel));
    }
    try {
        fs.mkdirSync(ideMpDir, { recursive: true });
        fs.writeFileSync(path.join(ideMpDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    } catch (_) {}
    copyFileSafe(path.join(__dirname, 'router/codex_router.js'), path.join(outDir, 'router/codex_router.js'));
    try {
        const { recordPatchApplied, getPatchVersion } = require('./patch_manifest');
        fs.writeFileSync(path.join(outDir, 'antigravity_codex_patch.marker'), `ANTIGRAVITY_SUITE_CODEX_PATCH_V1|VER=${getPatchVersion('codex')}\n`, 'utf8');
        recordPatchApplied('ide', outDir, 'codex');
    } catch (_) {}
}

function unpatchIdeCodexAddon(ideDir) {
    const outDir = path.join(ideDir, 'resources/app/out');
    if (!fs.existsSync(outDir)) return;
    for (const p of [path.join(outDir, 'router/codex_router.js'), path.join(outDir, 'antigravity_codex_patch.marker')]) {
        if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
    }
    if (!fs.existsSync(path.join(outDir, 'antigravity_models_patch.marker'))) {
        const ideMpDir = path.join(outDir, 'modelPatch');
        for (const rel of ['codexOAuth.js', 'codexAccounts.js', 'proxy/translators/codex.js', 'proxy/translators/utils.js', 'proxy/shared.js']) {
            const fp = path.join(ideMpDir, rel);
            if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch (_) {}
        }
        try {
            const translatorsDir = path.join(ideMpDir, 'proxy', 'translators');
            if (fs.existsSync(translatorsDir) && fs.readdirSync(translatorsDir).length === 0) fs.rmdirSync(translatorsDir);
            const proxyDir = path.join(ideMpDir, 'proxy');
            if (fs.existsSync(proxyDir) && fs.readdirSync(proxyDir).length === 0) fs.rmdirSync(proxyDir);
            if (fs.existsSync(ideMpDir) && fs.readdirSync(ideMpDir).filter((n) => n !== 'package.json').length === 0) {
                fs.rmSync(ideMpDir, { recursive: true, force: true });
            }
        } catch (_) {}
    }
    try { require('./patch_manifest').removePatchRecorded('ide', outDir, 'codex'); } catch (_) {}
}

function patchIdeGeminiKeyAddon(ideDir) {
    const outDir = path.join(ideDir, 'resources/app/out');
    if (!fs.existsSync(outDir)) return;
    for (const f of ['gemini_byok.js', 'gemini_byok_catalog.js', 'gemini_byok_native.js']) {
        copyFileSafe(path.join(__dirname, 'router', f), path.join(outDir, 'router', f));
    }
    try {
        const { recordPatchApplied, getPatchVersion } = require('./patch_manifest');
        fs.writeFileSync(path.join(outDir, 'antigravity_gemini_key_patch.marker'), `ANTIGRAVITY_SUITE_GEMINI_KEY_PATCH_V1|VER=${getPatchVersion('gemini_key')}\n`, 'utf8');
        recordPatchApplied('ide', outDir, 'gemini_key');
    } catch (_) {}
}

function unpatchIdeGeminiKeyAddon(ideDir) {
    const outDir = path.join(ideDir, 'resources/app/out');
    if (!fs.existsSync(outDir)) return;
    for (const p of [
        path.join(outDir, 'router/gemini_byok.js'),
        path.join(outDir, 'router/gemini_byok_catalog.js'),
        path.join(outDir, 'router/gemini_byok_native.js'),
        path.join(outDir, 'antigravity_gemini_key_patch.marker'),
    ]) {
        if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
    }
    try { require('./patch_manifest').removePatchRecorded('ide', outDir, 'gemini_key'); } catch (_) {}
}

module.exports = {
    patchIdeMultiAccount,
    unpatchIdeMultiAccount,
    patchIdeCodexAddon,
    unpatchIdeCodexAddon,
    patchIdeGeminiKeyAddon,
    unpatchIdeGeminiKeyAddon,
    patchIdeCloudCodeEndpoints,
    unpatchIdeCloudCodeEndpoints,
};
