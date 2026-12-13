#!/usr/bin/env node
/**
 * Antigravity Suite Context, Cost, Sidebar Limit, No-Project & Google Auth Bypass Patcher (App & IDE).
 * Supports --app <unpackedDir> and --ide <ideDir>, with --unpatch.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { patchMainJs, replaceCostDollarIcon, restoreCostDollarIcon } = require('./experiments/main_js_patcher.js');
const { recordPatchApplied, removePatchRecorded, getPatchVersion } = require('./patch_manifest.js');

const DEV_UI_START = '/* SUITE_DEV_UI_START */';
const DEV_UI_END = '/* SUITE_DEV_UI_END */';
const DEV_UI_ENV_START = '/* SUITE_DEV_UI_ENV_START */';
const DEV_UI_ENV_END = '/* SUITE_DEV_UI_ENV_END */';
const MARKER_FILE = 'antigravity_context_cost_patch.marker';
const MARKER_ID = 'ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V1';

function stripAppContextCostHooks(distDir) {
    const lsPath = path.join(distDir, 'languageServer.js');
    if (fs.existsSync(lsPath)) {
        let code = fs.readFileSync(lsPath, 'utf8');
        code = code.replace(/[ \t]*\/\* SUITE_DEV_UI_START \*\/[\s\S]*?\/\* SUITE_DEV_UI_END \*\/\r?\n?/g, '');
        code = code.replace(/[ \t]*\/\* SUITE_DEV_UI_ENV_START \*\/[\s\S]*?\/\* SUITE_DEV_UI_ENV_END \*\/\r?\n?/g, '');
        fs.writeFileSync(lsPath, code, 'utf8');
    }
}

function patchAppContextCost(unpackedDir) {
    const distDir = fs.existsSync(path.join(unpackedDir, 'dist')) ? path.join(unpackedDir, 'dist') : unpackedDir;
    const lsPath = path.join(distDir, 'languageServer.js');
    if (!fs.existsSync(lsPath)) {
        throw new Error(`dist/languageServer.js not found in ${unpackedDir}`);
    }

    stripAppContextCostHooks(distDir);

    const expDest = path.join(distDir, 'experiments');
    const routerDest = path.join(distDir, 'router');
    fs.mkdirSync(expDest, { recursive: true });
    fs.mkdirSync(routerDest, { recursive: true });

    for (const f of ['dev_ui_server.js', 'ls_zip_bundle.js', 'main_js_patcher.js']) {
        fs.copyFileSync(path.join(__dirname, 'experiments', f), path.join(expDest, f));
    }
    if (!fs.existsSync(path.join(distDir, 'experiments_catalog.js'))) {
        fs.copyFileSync(path.join(__dirname, 'experiments_catalog.js'), path.join(distDir, 'experiments_catalog.js'));
    }
    const pricingSrc = path.join(__dirname, 'router', 'pricing.js');
    if (fs.existsSync(pricingSrc)) {
        fs.copyFileSync(pricingSrc, path.join(routerDest, 'pricing.js'));
    }
    const routerPkg = path.join(routerDest, 'package.json');
    if (!fs.existsSync(routerPkg)) {
        fs.writeFileSync(routerPkg, JSON.stringify({ type: 'commonjs' }, null, 2), 'utf8');
    }

    let lsCode = fs.readFileSync(lsPath, 'utf8');
    const lsWaitAnchor = /([ \t]*const loginShellEnv = await shellEnvReads\.take\(\);)/;
    const lsFnAnchor = /([ \t]*async function startLanguageServer\([^\n]*\)\s*\{)/;
    const matchedLsAnchor = lsWaitAnchor.test(lsCode) ? lsWaitAnchor : (lsFnAnchor.test(lsCode) ? lsFnAnchor : null);
    if (matchedLsAnchor) {
        const initSnippet =
            `    ${DEV_UI_START}\n` +
            `    const __suiteDevUiUrl = (!options?.wsl && !process.env.AGY_DEV_UI_URL) ? await require('./experiments/dev_ui_server.js').ensureDevUiServer(exports.LS_BINARY) : null;\n` +
            `    ${DEV_UI_END}`;
        lsCode = lsCode.replace(matchedLsAnchor, `$1\n${initSnippet}`);
    }
    const envAnchor = /(env\['ANTIGRAVITY_SERVER_CSRF_TOKEN'\]\s*=\s*csrf;)/;
    if (envAnchor.test(lsCode)) {
        const envSnippet =
            `        ${DEV_UI_ENV_START}\n` +
            `        if (typeof __suiteDevUiUrl === 'string' && __suiteDevUiUrl) env['AGY_DEV_UI_URL'] = __suiteDevUiUrl;\n` +
            `        ${DEV_UI_ENV_END}`;
        lsCode = lsCode.replace(envAnchor, `$1\n${envSnippet}`);
    }
    fs.writeFileSync(lsPath, lsCode, 'utf8');

    const ver = getPatchVersion('context_cost');
    fs.writeFileSync(path.join(distDir, MARKER_FILE), `${MARKER_ID}|VER=${ver}\n`, 'utf8');
    recordPatchApplied('app', distDir, 'context_cost');
}

function unpatchAppContextCost(unpackedDir) {
    const distDir = fs.existsSync(path.join(unpackedDir, 'dist')) ? path.join(unpackedDir, 'dist') : unpackedDir;
    stripAppContextCostHooks(distDir);
    for (const f of ['dev_ui_server.js', 'ls_zip_bundle.js', 'main_js_patcher.js']) {
        fs.rmSync(path.join(distDir, 'experiments', f), { force: true });
    }
    fs.rmSync(path.join(distDir, MARKER_FILE), { force: true });
    removePatchRecorded('app', distDir, 'context_cost');
}

function resolveIdeAppDir(inputPath) {
    if (!inputPath || !fs.existsSync(inputPath)) return null;
    if (fs.existsSync(path.join(inputPath, 'out', 'main.js'))) return inputPath;
    const std = path.join(inputPath, 'resources', 'app');
    if (fs.existsSync(path.join(std, 'out', 'main.js'))) return std;
    return null;
}

function stripJetskiSiblingPatches(source) {
    let out = String(source || '');
    const dailyTag = '/* AGY_CLOUDCODE_DAILY */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")';
    const prodTag = '/* AGY_CLOUDCODE_PROD */(process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT||"http://127.0.0.1:41999")';
    const overrideOrig = 'cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")';
    const overridePatched = 'cloudCodeUrlOverride:/* AGY_CLOUDCODE_OVERRIDE */(globalThis.__agyResolveCloudCodeUrl?globalThis.__agyResolveCloudCodeUrl(this._configurationService.getValue("jetski.cloudCodeUrl")):this._configurationService.getValue("jetski.cloudCodeUrl"))';
    const postOrig = 'const u=this.getBaseUrl(l);try{const f=await DKe(l,';
    const postPatched = 'const u=/* AGY_CC_POST_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(l),t):this.getBaseUrl(l));try{const f=await DKe(l,';
    const getOrig = 'const o=this.getBaseUrl(s);try{const u=await DKe(s,';
    const getPatched = 'const o=/* AGY_CC_GET_URL */(globalThis.__agySelectCloudCodeUrl?globalThis.__agySelectCloudCodeUrl(this.getBaseUrl(s),t):this.getBaseUrl(s));try{const u=await DKe(s,';
    out = out
        .replace(dailyTag, () => '"https://daily-cloudcode-pa.googleapis.com"')
        .replace(prodTag, () => '"https://cloudcode-pa.googleapis.com"')
        .replace(overridePatched, () => overrideOrig)
        .replace(postPatched, () => postOrig)
        .replace(getPatched, () => getOrig);
    try {
        const { FORK_TARGET, FORK_REPLACEMENT } = require('./patch_conversation_forking.js');
        out = out
            .replaceAll(FORK_REPLACEMENT, FORK_TARGET)
            .replaceAll('(/*FORK_EXP*/!0)', FORK_TARGET);
    } catch (_) {}
    return out;
}

function patchIdeContextCost(ideDir) {
    const ideAppDir = resolveIdeAppDir(ideDir);
    if (!ideAppDir) throw new Error(`IDE out/main.js not found under ${ideDir}`);
    const outDir = path.join(ideAppDir, 'out');

    const jetskiMain = path.join(outDir, 'jetskiAgent', 'main.js');
    const jetskiBak = `${jetskiMain}.costctx-bak`;
    const legacyBak = `${jetskiMain}.exp-bak`;
    if (fs.existsSync(jetskiMain)) {
        const cur = fs.readFileSync(jetskiMain, 'utf8');
        let baseSource = cur;
        if (fs.existsSync(jetskiBak)) baseSource = fs.readFileSync(jetskiBak, 'utf8');
        else if (fs.existsSync(legacyBak)) baseSource = fs.readFileSync(legacyBak, 'utf8');
        else baseSource = stripJetskiSiblingPatches(cur);
        if (!fs.existsSync(jetskiBak)) fs.writeFileSync(jetskiBak, baseSource, 'utf8');

        let pricingMod = null;
        try { pricingMod = require('./router/pricing.js'); } catch (_) {}
        const table = pricingMod ? pricingMod.buildCompactTable(pricingMod.readCachedPrices()) : {};
        const patched = patchMainJs(baseSource, {
            enableIndicator: false,
            priceTable: table,
            replaceCostIcon: true,
            enableSidebarLimit: true,
            enableContextTarget: true,
            enableDefaultNoProject: true,
            enableNoGoogleSignIn: true,
        });
        if (
            patched.report.costs.ok ||
            patched.report.costIcon.count > 0 ||
            patched.report.sidebarLimit.count > 0 ||
            patched.report.contextTarget.count > 0 ||
            patched.report.defaultNoProject?.count > 0 ||
            patched.report.noGoogleSignIn?.count > 0
        ) {
            fs.writeFileSync(jetskiMain, patched.source, 'utf8');
        }
    }
    if (fs.existsSync(path.join(outDir, 'antigravity_ide_selector_patch.marker'))) {
        try { require('./patch_multi_account_ide.js').patchIdeCloudCodeEndpoints?.(outDir); } catch (_) {}
    }
    if (fs.existsSync(path.join(outDir, 'antigravity_fork_patch.marker'))) {
        try { require('./patch_conversation_forking.js').patchIdeConversationForking?.(ideDir); } catch (_) {}
    }

    const wbMain = path.join(outDir, 'vs', 'workbench', 'workbench.desktop.main.js');
    if (fs.existsSync(wbMain)) {
        const iconRes = replaceCostDollarIcon(fs.readFileSync(wbMain, 'utf8'));
        if (iconRes.count > 0) fs.writeFileSync(wbMain, iconRes.source, 'utf8');
    }

    const ver = getPatchVersion('context_cost');
    fs.writeFileSync(path.join(outDir, MARKER_FILE), `${MARKER_ID}|VER=${ver}\n`, 'utf8');
    recordPatchApplied('ide', outDir, 'context_cost');
}

function unpatchIdeContextCost(ideDir) {
    const ideAppDir = resolveIdeAppDir(ideDir);
    if (!ideAppDir) return;
    const outDir = path.join(ideAppDir, 'out');

    const jetskiMain = path.join(outDir, 'jetskiAgent', 'main.js');
    for (const bak of [`${jetskiMain}.costctx-bak`, `${jetskiMain}.exp-bak`]) {
        if (fs.existsSync(bak)) {
            fs.copyFileSync(bak, jetskiMain);
            fs.unlinkSync(bak);
            break;
        }
    }

    const wbMain = path.join(outDir, 'vs', 'workbench', 'workbench.desktop.main.js');
    if (fs.existsSync(wbMain)) {
        const res = restoreCostDollarIcon(fs.readFileSync(wbMain, 'utf8'));
        if (res.count > 0) fs.writeFileSync(wbMain, res.source, 'utf8');
    }

    fs.rmSync(path.join(outDir, MARKER_FILE), { force: true });
    if (fs.existsSync(path.join(outDir, 'antigravity_fork_patch.marker'))) {
        try { require('./patch_conversation_forking.js').patchIdeConversationForking(ideDir); } catch (_) {}
    }
    if (fs.existsSync(path.join(outDir, 'antigravity_ide_selector_patch.marker'))) {
        try { require('./patch_multi_account_ide.js').patchIdeCloudCodeEndpoints?.(outDir); } catch (_) {}
    }
    removePatchRecorded('ide', outDir, 'context_cost');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const isUnpatch = args.includes('--unpatch');
    const isApp = args.includes('--app');
    const isIde = args.includes('--ide');
    const target = args.find((a) => !a.startsWith('-'));
    if (!target || (!isApp && !isIde)) {
        console.error('Usage: patch_context_cost.js <--app|--ide> [--unpatch] <target_dir>');
        process.exit(1);
    }
    try {
        if (isApp) {
            if (isUnpatch) unpatchAppContextCost(target);
            else patchAppContextCost(target);
        } else {
            if (isUnpatch) unpatchIdeContextCost(target);
            else patchIdeContextCost(target);
        }
        console.log('OK');
    } catch (err) {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
    }
}

module.exports = {
    patchAppContextCost,
    unpatchAppContextCost,
    patchIdeContextCost,
    unpatchIdeContextCost,
};
