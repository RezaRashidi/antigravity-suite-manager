#!/usr/bin/env node
/**
 * Modular LAN Chat Share & Server Mode Patcher (App & IDE).
 * Supports --app <unpackedDir> and --ide <ideDir>, with --unpatch.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { recordPatchApplied, removePatchRecorded, getPatchVersion } = require('./patch_manifest.js');
const { assembleUiFile } = require('./ui_parts_loader.js');

const APP_START = '/* ANTIGRAVITY_SUITE_SHARE_START */';
const APP_END = '/* ANTIGRAVITY_SUITE_SHARE_END */';
const APP_MARKER = 'antigravity_share_patch.marker';
const APP_MARKER_ID = 'ANTIGRAVITY_SUITE_SHARE_PATCH_V1';
const IDE_IMPORT = "import './antigravity-share-main.js';\n";
const IDE_MARKER = 'antigravity_share_patch.marker';
const SHARE_ROUTER_FILES = [
    'share_gateway.js',
    'share_gateway_store.js',
    'share_gateway_persist.js',
    'share_gateway_firewall.js',
    'share_gateway_security.js',
    'share_gateway_html.js',
    'share_gateway_ops.js',
    'share_gateway_http.js',
    'ws_proxy.js',
];

function isAppEsmDist(distDir) {
    try {
        const pkgPath = path.join(distDir, '..', 'package.json');
        return fs.existsSync(pkgPath) && JSON.parse(fs.readFileSync(pkgPath, 'utf8')).type === 'module';
    } catch (_) {
        return false;
    }
}

function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
}

function resolveIdeOutDir(inputPath) {
    if (!inputPath || !fs.existsSync(inputPath)) return null;
    if (fs.existsSync(path.join(inputPath, 'out', 'main.js'))) return path.join(inputPath, 'out');
    const std = path.join(inputPath, 'resources', 'app', 'out');
    if (fs.existsSync(path.join(std, 'main.js'))) return std;
    return null;
}

function stripAppShareHook(distDir) {
    const utilsPath = path.join(distDir, 'utils.js');
    if (!fs.existsSync(utilsPath)) return;
    let code = fs.readFileSync(utilsPath, 'utf8');
    code = code.replace(/[ \t]*\/\* ANTIGRAVITY_SUITE_SHARE_START \*\/[\s\S]*?\/\* ANTIGRAVITY_SUITE_SHARE_END \*\/\r?\n?/g, '');
    fs.writeFileSync(utilsPath, code, 'utf8');
}

function patchAppShare(unpackedDir) {
    const distDir = fs.existsSync(path.join(unpackedDir, 'dist')) ? path.join(unpackedDir, 'dist') : unpackedDir;
    const utilsPath = path.join(distDir, 'utils.js');
    if (!fs.existsSync(utilsPath)) {
        throw new Error(`dist/utils.js not found in ${unpackedDir}`);
    }

    stripAppShareHook(distDir);

    const uiDestDir = path.join(distDir, 'ui');
    const routerDestDir = path.join(distDir, 'router');
    ensureDir(uiDestDir);
    ensureDir(routerDestDir);

    assembleUiFile(path.join(__dirname, 'ui', 'share_ui.js'), path.join(uiDestDir, 'share_ui.js'));
    fs.copyFileSync(path.join(__dirname, 'share_app_hook.js'), path.join(distDir, 'share_app_hook.js'));
    for (const rf of SHARE_ROUTER_FILES) {
        const src = path.join(__dirname, 'router', rf);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(routerDestDir, rf));
    }
    for (const sharedRf of ['bindings.js', 'proxy_agent.js', 'api_session.js']) {
        const src = path.join(__dirname, 'router', sharedRf);
        const dst = path.join(routerDestDir, sharedRf);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
        }
    }
    const expCatSrc = path.join(__dirname, 'experiments_catalog.js');
    if (fs.existsSync(expCatSrc)) {
        const dstCjs = path.join(distDir, 'experiments_catalog.cjs');
        const dstJs = path.join(distDir, 'experiments_catalog.js');
        if (isAppEsmDist(distDir)) {
            if (!fs.existsSync(dstCjs)) fs.copyFileSync(expCatSrc, dstCjs);
        } else if (!fs.existsSync(dstJs) && !fs.existsSync(dstCjs)) {
            fs.copyFileSync(expCatSrc, dstJs);
        }
    }
    const routerPkg = path.join(routerDestDir, 'package.json');
    if (!fs.existsSync(routerPkg)) {
        fs.writeFileSync(routerPkg, JSON.stringify({ type: 'commonjs' }, null, 2), 'utf8');
    }

    let code = fs.readFileSync(utilsPath, 'utf8');
    const snippet =
        `    ${APP_START}\n` +
        `    try { require('./share_app_hook.js')(win); } catch (e) { console.error('[Suite Share] Hook error:', e.message); }\n` +
        `    ${APP_END}`;
    const anchorRe = /([ \t]*(?:await|void)\s+win\.loadURL\(url\);)/;
    if (!anchorRe.test(code)) {
        throw new Error('Could not find win.loadURL(url) anchor in dist/utils.js');
    }
    code = code.replace(anchorRe, `${snippet}\n$1`);
    fs.writeFileSync(utilsPath, code, 'utf8');

    const ver = getPatchVersion('share');
    fs.writeFileSync(path.join(distDir, APP_MARKER), `${APP_MARKER_ID}|VER=${ver}\n`, 'utf8');
    recordPatchApplied('app', distDir, 'share');
}

function unpatchAppShare(unpackedDir) {
    const distDir = fs.existsSync(path.join(unpackedDir, 'dist')) ? path.join(unpackedDir, 'dist') : unpackedDir;
    stripAppShareHook(distDir);
    fs.rmSync(path.join(distDir, 'share_app_hook.js'), { force: true });
    fs.rmSync(path.join(distDir, 'ui', 'share_ui.js'), { force: true });
    try {
        const uiDir = path.join(distDir, 'ui');
        if (fs.existsSync(uiDir) && fs.readdirSync(uiDir).length === 0) fs.rmdirSync(uiDir);
    } catch (_) {}

    const routerDir = path.join(distDir, 'router');
    for (const rf of SHARE_ROUTER_FILES) {
        fs.rmSync(path.join(routerDir, rf), { force: true });
    }
    const hasSelector = fs.existsSync(path.join(distDir, 'antigravity_selector_patch.marker'));
    const hasUpdater = fs.existsSync(path.join(distDir, 'antigravity_auto_updater_patch.marker'));
    const hasExp = fs.existsSync(path.join(distDir, 'antigravity_experiments_patch.marker'));
    const hasCost = fs.existsSync(path.join(distDir, 'antigravity_context_cost_patch.marker'));
    if (!hasSelector) {
        fs.rmSync(path.join(routerDir, 'bindings.js'), { force: true });
        if (!hasUpdater) fs.rmSync(path.join(routerDir, 'proxy_agent.js'), { force: true });
    }
    if (!hasSelector && !hasExp && !hasCost) {
        fs.rmSync(path.join(distDir, 'experiments_catalog.cjs'), { force: true });
        fs.rmSync(path.join(distDir, 'experiments_catalog.js'), { force: true });
    }
    try {
        if (fs.existsSync(routerDir) && fs.readdirSync(routerDir).filter((n) => n !== 'package.json').length === 0) {
            fs.rmSync(routerDir, { recursive: true, force: true });
        }
    } catch (_) {}

    fs.rmSync(path.join(distDir, APP_MARKER), { force: true });
    removePatchRecorded('app', distDir, 'share');
}

function patchIdeShare(ideDir) {
    const outDir = resolveIdeOutDir(ideDir);
    if (!outDir) {
        throw new Error(`IDE out/main.js not found under ${ideDir}`);
    }
    fs.copyFileSync(path.join(__dirname, 'share_ide_main.js'), path.join(outDir, 'antigravity-share-main.js'));
    assembleUiFile(path.join(__dirname, 'ui', 'share_ui.js'), path.join(outDir, 'share_ui.js'));

    const mainJsPath = path.join(outDir, 'main.js');
    let mainCode = fs.readFileSync(mainJsPath, 'utf8');
    if (!mainCode.includes('antigravity-share-main.js')) {
        mainCode = IDE_IMPORT + mainCode;
        fs.writeFileSync(mainJsPath, mainCode, 'utf8');
    }

    const ver = getPatchVersion('share');
    fs.writeFileSync(path.join(outDir, IDE_MARKER), `${APP_MARKER_ID}|VER=${ver}\n`, 'utf8');
    recordPatchApplied('ide', outDir, 'share');
}

function unpatchIdeShare(ideDir) {
    const outDir = resolveIdeOutDir(ideDir);
    if (!outDir) return;
    const mainJsPath = path.join(outDir, 'main.js');
    if (fs.existsSync(mainJsPath)) {
        let code = fs.readFileSync(mainJsPath, 'utf8');
        code = code.replace(IDE_IMPORT, () => '');
        fs.writeFileSync(mainJsPath, code, 'utf8');
    }
    for (const f of ['antigravity-share-main.js', 'share_ui.js', IDE_MARKER]) {
        fs.rmSync(path.join(outDir, f), { force: true });
    }
    removePatchRecorded('ide', outDir, 'share');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const isUnpatch = args.includes('--unpatch');
    const isApp = args.includes('--app');
    const isIde = args.includes('--ide');
    const target = args.find((a) => !a.startsWith('-'));
    if (!target || (!isApp && !isIde)) {
        console.error('Usage: patch_share.js <--app|--ide> [--unpatch] <target_dir>');
        process.exit(1);
    }
    try {
        if (isApp) {
            if (isUnpatch) unpatchAppShare(target);
            else patchAppShare(target);
        } else {
            if (isUnpatch) unpatchIdeShare(target);
            else patchIdeShare(target);
        }
        console.log('OK');
    } catch (err) {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
    }
}

module.exports = {
    patchAppShare,
    unpatchAppShare,
    patchIdeShare,
    unpatchIdeShare,
};
