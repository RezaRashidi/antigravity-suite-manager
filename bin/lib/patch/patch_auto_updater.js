#!/usr/bin/env node
/**
 * Modular In-App / In-IDE Auto-Updater Patcher.
 * Supports --app <unpackedDir> and --ide <ideDir>, with --unpatch.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { recordPatchApplied, removePatchRecorded, getPatchVersion } = require('./patch_manifest.js');
const { assembleUiFile } = require('./ui_parts_loader.js');

const APP_START = '/* ANTIGRAVITY_SUITE_AUTO_UPDATER_START */';
const APP_END = '/* ANTIGRAVITY_SUITE_AUTO_UPDATER_END */';
const APP_MARKER = 'antigravity_auto_updater_patch.marker';
const APP_MARKER_ID = 'ANTIGRAVITY_SUITE_AUTO_UPDATER_PATCH_V1';
const IDE_IMPORT = "import './antigravity-auto-updater-main.js';\n";
const IDE_MARKER = 'antigravity_auto_updater_patch.marker';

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

function stripAppAutoUpdaterHook(distDir) {
    const utilsPath = path.join(distDir, 'utils.js');
    if (!fs.existsSync(utilsPath)) return;
    let code = fs.readFileSync(utilsPath, 'utf8');
    code = code.replace(/[ \t]*\/\* ANTIGRAVITY_SUITE_AUTO_UPDATER_START \*\/[\s\S]*?\/\* ANTIGRAVITY_SUITE_AUTO_UPDATER_END \*\/\r?\n?/g, '');
    fs.writeFileSync(utilsPath, code, 'utf8');
}

function patchAppAutoUpdater(unpackedDir) {
    const distDir = fs.existsSync(path.join(unpackedDir, 'dist')) ? path.join(unpackedDir, 'dist') : unpackedDir;
    const utilsPath = path.join(distDir, 'utils.js');
    if (!fs.existsSync(utilsPath)) {
        throw new Error(`dist/utils.js not found in ${unpackedDir}`);
    }

    stripAppAutoUpdaterHook(distDir);

    const uiDestDir = path.join(distDir, 'ui');
    const routerDestDir = path.join(distDir, 'router');
    ensureDir(uiDestDir);
    ensureDir(routerDestDir);

    assembleUiFile(path.join(__dirname, 'ui', 'auto_updater_ui.js'), path.join(uiDestDir, 'auto_updater_ui.js'));
    fs.copyFileSync(path.join(__dirname, 'auto_updater_app_hook.js'), path.join(distDir, 'auto_updater_app_hook.js'));
    fs.copyFileSync(path.join(__dirname, 'router', 'updater.js'), path.join(routerDestDir, 'updater.js'));
    for (const sharedRf of ['proxy_agent.js', 'api_session.js']) {
        const src = path.join(__dirname, 'router', sharedRf);
        const dst = path.join(routerDestDir, sharedRf);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
        }
    }
    const routerPkg = path.join(routerDestDir, 'package.json');
    if (!fs.existsSync(routerPkg)) {
        fs.writeFileSync(routerPkg, JSON.stringify({ type: 'commonjs' }, null, 2), 'utf8');
    }

    let code = fs.readFileSync(utilsPath, 'utf8');
    const snippet =
        `    ${APP_START}\n` +
        `    try { require('./auto_updater_app_hook.js')(win); } catch (e) { console.error('[Suite AutoUpdater] Hook error:', e.message); }\n` +
        `    ${APP_END}`;
    const anchorRe = /([ \t]*(?:await|void)\s+win\.loadURL\(url\);)/;
    if (!anchorRe.test(code)) {
        throw new Error('Could not find win.loadURL(url) anchor in dist/utils.js');
    }
    code = code.replace(anchorRe, `${snippet}\n$1`);
    fs.writeFileSync(utilsPath, code, 'utf8');

    const ver = getPatchVersion('auto_updater');
    fs.writeFileSync(path.join(distDir, APP_MARKER), `${APP_MARKER_ID}|VER=${ver}\n`, 'utf8');
    recordPatchApplied('app', distDir, 'auto_updater');
}

function cleanupUpdaterRouterDir(rootDir, isIde) {
    const routerDir = path.join(rootDir, 'router');
    fs.rmSync(path.join(routerDir, 'updater.js'), { force: true });
    const selectorMarker = isIde ? 'antigravity_ide_selector_patch.marker' : 'antigravity_selector_patch.marker';
    const hasSelector = fs.existsSync(path.join(rootDir, selectorMarker));
    const hasShare = fs.existsSync(path.join(rootDir, 'antigravity_share_patch.marker'));
    if (!hasSelector && !hasShare) {
        fs.rmSync(path.join(routerDir, 'proxy_agent.js'), { force: true });
    }
    try {
        if (fs.existsSync(routerDir) && fs.readdirSync(routerDir).filter((n) => n !== 'package.json').length === 0) {
            fs.rmSync(routerDir, { recursive: true, force: true });
        }
    } catch (_) {}
}

function unpatchAppAutoUpdater(unpackedDir) {
    const distDir = fs.existsSync(path.join(unpackedDir, 'dist')) ? path.join(unpackedDir, 'dist') : unpackedDir;
    stripAppAutoUpdaterHook(distDir);
    fs.rmSync(path.join(distDir, 'auto_updater_app_hook.js'), { force: true });
    fs.rmSync(path.join(distDir, 'ui', 'auto_updater_ui.js'), { force: true });
    try {
        const uiDir = path.join(distDir, 'ui');
        if (fs.existsSync(uiDir) && fs.readdirSync(uiDir).length === 0) fs.rmdirSync(uiDir);
    } catch (_) {}
    cleanupUpdaterRouterDir(distDir, false);
    fs.rmSync(path.join(distDir, APP_MARKER), { force: true });
    removePatchRecorded('app', distDir, 'auto_updater');
}

function patchIdeAutoUpdater(ideDir) {
    const outDir = resolveIdeOutDir(ideDir);
    if (!outDir) {
        throw new Error(`IDE out/main.js not found under ${ideDir}`);
    }
    const routerDestDir = path.join(outDir, 'router');
    ensureDir(routerDestDir);

    fs.copyFileSync(path.join(__dirname, 'auto_updater_ide_main.js'), path.join(outDir, 'antigravity-auto-updater-main.js'));
    assembleUiFile(path.join(__dirname, 'ui', 'auto_updater_ui.js'), path.join(outDir, 'auto_updater_ui.js'));
    fs.copyFileSync(path.join(__dirname, 'router', 'updater.js'), path.join(routerDestDir, 'updater.js'));
    for (const sharedRf of ['proxy_agent.js', 'api_session.js']) {
        const src = path.join(__dirname, 'router', sharedRf);
        const dst = path.join(routerDestDir, sharedRf);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
        }
    }
    const routerPkg = path.join(routerDestDir, 'package.json');
    if (!fs.existsSync(routerPkg)) {
        fs.writeFileSync(routerPkg, JSON.stringify({ type: 'commonjs' }, null, 2), 'utf8');
    }

    const mainJsPath = path.join(outDir, 'main.js');
    let mainCode = fs.readFileSync(mainJsPath, 'utf8');
    if (!mainCode.includes('antigravity-auto-updater-main.js')) {
        mainCode = IDE_IMPORT + mainCode;
        fs.writeFileSync(mainJsPath, mainCode, 'utf8');
    }

    const ver = getPatchVersion('auto_updater');
    fs.writeFileSync(path.join(outDir, IDE_MARKER), `${APP_MARKER_ID}|VER=${ver}\n`, 'utf8');
    recordPatchApplied('ide', outDir, 'auto_updater');
}

function unpatchIdeAutoUpdater(ideDir) {
    const outDir = resolveIdeOutDir(ideDir);
    if (!outDir) return;
    const mainJsPath = path.join(outDir, 'main.js');
    if (fs.existsSync(mainJsPath)) {
        let code = fs.readFileSync(mainJsPath, 'utf8');
        code = code.replace(IDE_IMPORT, () => '');
        fs.writeFileSync(mainJsPath, code, 'utf8');
    }
    for (const f of ['antigravity-auto-updater-main.js', 'auto_updater_ui.js', IDE_MARKER]) {
        fs.rmSync(path.join(outDir, f), { force: true });
    }
    cleanupUpdaterRouterDir(outDir, true);
    removePatchRecorded('ide', outDir, 'auto_updater');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const isUnpatch = args.includes('--unpatch');
    const isApp = args.includes('--app');
    const isIde = args.includes('--ide');
    const target = args.find((a) => !a.startsWith('-'));
    if (!target || (!isApp && !isIde)) {
        console.error('Usage: patch_auto_updater.js <--app|--ide> [--unpatch] <target_dir>');
        process.exit(1);
    }
    try {
        if (isApp) {
            if (isUnpatch) unpatchAppAutoUpdater(target);
            else patchAppAutoUpdater(target);
        } else {
            if (isUnpatch) unpatchIdeAutoUpdater(target);
            else patchIdeAutoUpdater(target);
        }
        console.log('OK');
    } catch (err) {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
    }
}

module.exports = {
    patchAppAutoUpdater,
    unpatchAppAutoUpdater,
    patchIdeAutoUpdater,
    unpatchIdeAutoUpdater,
};
