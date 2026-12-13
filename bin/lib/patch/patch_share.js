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
    const shareRouterFiles = [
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
    for (const rf of shareRouterFiles) {
        const src = path.join(__dirname, 'router', rf);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(routerDestDir, rf));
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
        code = code.replace(IDE_IMPORT, '');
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
