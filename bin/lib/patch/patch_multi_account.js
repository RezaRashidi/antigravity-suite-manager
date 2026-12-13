// Antigravity Multi-Account Subsystem Master Patcher
const fs = require('fs');
const path = require('path');
const { patchLanguageServer, unpatchLanguageServer } = require('./patch_multi_account_ls');
const { patchIpcAndPreload, unpatchIpcAndPreload } = require('./patch_multi_account_ipc');
const { patchUiInjection, unpatchUiInjection } = require('./patch_multi_account_ui_inject');
const { recordPatchApplied, removePatchRecorded, getPatchVersion } = require('./patch_manifest');

function patchMultiAccount(dir) {
    console.log('[Patch] Applying Multi-Account subsystem patches in:', dir);
    const distDir = path.join(dir, 'dist');
    if (!fs.existsSync(distDir)) return;

    patchUiInjection(distDir);
    patchLanguageServer(distDir);
    patchIpcAndPreload(distDir);

    try {
        const markerPath = path.join(distDir, 'antigravity_selector_patch.marker');
        fs.writeFileSync(markerPath, `ANTIGRAVITY_SUITE_SELECTOR_PATCH_V1|VER=${getPatchVersion('selector')}\n`, 'utf8');
        recordPatchApplied('app', distDir, 'selector');
    } catch (_) {}
}

function unpatchMultiAccount(dir) {
    console.log('[Patch] Removing Multi-Account subsystem patches in:', dir);
    const distDir = path.join(dir, 'dist');
    if (!fs.existsSync(distDir)) return;

    unpatchLanguageServer(distDir);
    unpatchIpcAndPreload(distDir);
    unpatchUiInjection(distDir);


    try {
        const markerPath = path.join(distDir, 'antigravity_selector_patch.marker');
        if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
        removePatchRecorded('app', distDir, 'selector');
    } catch (_) {}
    console.log('[Patch] Multi-account files and markers removed from dist.');
}

function patchCodexAddon(dir) {
    const distDir = path.join(dir, 'dist');
    if (!fs.existsSync(distDir)) return;
    const mpDistDir = path.resolve(__dirname, '../../../vendor/antigravity-model-proxy/dist');
    const mpDir = path.join(distDir, 'modelPatch');
    for (const rel of ['codexOAuth.js', 'codexAccounts.js', 'proxy/shared.js', 'proxy/translators/utils.js', 'proxy/translators/codex.js']) {
        const src = path.join(mpDistDir, rel);
        const dst = path.join(mpDir, rel);
        if (fs.existsSync(src)) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
        }
    }
    fs.mkdirSync(path.join(distDir, 'router'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'router/codex_router.js'), path.join(distDir, 'router/codex_router.js'));
    try {
        fs.writeFileSync(path.join(distDir, 'antigravity_codex_patch.marker'), `ANTIGRAVITY_SUITE_CODEX_PATCH_V1|VER=${getPatchVersion('codex')}\n`, 'utf8');
        recordPatchApplied('app', distDir, 'codex');
    } catch (_) {}
}

function unpatchCodexAddon(dir) {
    const distDir = path.join(dir, 'dist');
    if (!fs.existsSync(distDir)) return;
    for (const p of [path.join(distDir, 'router/codex_router.js'), path.join(distDir, 'antigravity_codex_patch.marker')]) {
        if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
    }
    if (!fs.existsSync(path.join(distDir, 'antigravity_models_patch.marker'))) {
        const mpDir = path.join(distDir, 'modelPatch');
        for (const rel of ['codexOAuth.js', 'codexAccounts.js', 'proxy/translators/codex.js', 'proxy/translators/utils.js', 'proxy/shared.js']) {
            const fp = path.join(mpDir, rel);
            if (fs.existsSync(fp)) try { fs.unlinkSync(fp); } catch (_) {}
        }
        try {
            const translatorsDir = path.join(mpDir, 'proxy', 'translators');
            if (fs.existsSync(translatorsDir) && fs.readdirSync(translatorsDir).length === 0) fs.rmdirSync(translatorsDir);
            const proxyDir = path.join(mpDir, 'proxy');
            if (fs.existsSync(proxyDir) && fs.readdirSync(proxyDir).length === 0) fs.rmdirSync(proxyDir);
            if (fs.existsSync(mpDir) && fs.readdirSync(mpDir).filter((n) => n !== 'package.json').length === 0) {
                fs.rmSync(mpDir, { recursive: true, force: true });
            }
        } catch (_) {}
    }
    try { removePatchRecorded('app', distDir, 'codex'); } catch (_) {}
}

function patchGeminiKeyAddon(dir) {
    const distDir = path.join(dir, 'dist');
    if (!fs.existsSync(distDir)) return;
    fs.mkdirSync(path.join(distDir, 'router'), { recursive: true });
    for (const f of ['gemini_byok.js', 'gemini_byok_catalog.js', 'gemini_byok_native.js']) {
        const src = path.join(__dirname, 'router', f);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(distDir, 'router', f));
    }
    try {
        fs.writeFileSync(path.join(distDir, 'antigravity_gemini_key_patch.marker'), `ANTIGRAVITY_SUITE_GEMINI_KEY_PATCH_V1|VER=${getPatchVersion('gemini_key')}\n`, 'utf8');
        recordPatchApplied('app', distDir, 'gemini_key');
    } catch (_) {}
}

function unpatchGeminiKeyAddon(dir) {
    const distDir = path.join(dir, 'dist');
    if (!fs.existsSync(distDir)) return;
    for (const p of [
        path.join(distDir, 'router/gemini_byok.js'),
        path.join(distDir, 'router/gemini_byok_catalog.js'),
        path.join(distDir, 'router/gemini_byok_native.js'),
        path.join(distDir, 'antigravity_gemini_key_patch.marker'),
    ]) {
        if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch (_) {}
    }
    try { removePatchRecorded('app', distDir, 'gemini_key'); } catch (_) {}
}

const { patchIdeMultiAccount, unpatchIdeMultiAccount, patchIdeCodexAddon, unpatchIdeCodexAddon, patchIdeGeminiKeyAddon, unpatchIdeGeminiKeyAddon } = require('./patch_multi_account_ide');

module.exports = {
    patchMultiAccount,
    unpatchMultiAccount,
    patchCodexAddon,
    unpatchCodexAddon,
    patchGeminiKeyAddon,
    unpatchGeminiKeyAddon,
    patchIdeMultiAccount,
    unpatchIdeMultiAccount,
    patchIdeCodexAddon,
    unpatchIdeCodexAddon,
    patchIdeGeminiKeyAddon,
    unpatchIdeGeminiKeyAddon,
};
