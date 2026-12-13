'use strict';

/**
 * Antigravity Suite Experiment Flags, Artifact Width, Search, Speed Telemetry & Clean Export Patcher (App & IDE).
 */

const fs = require('fs');
const path = require('path');
const { recordPatchApplied, removePatchRecorded, getPatchVersion } = require('./patch_manifest.js');
const { assembleUiFile } = require('./ui_parts_loader.js');

const EXP_APP_START = '/* ANTIGRAVITY_SUITE_EXPERIMENTS_START */';
const EXP_APP_END = '/* ANTIGRAVITY_SUITE_EXPERIMENTS_END */';
const IDE_HOOK_IMPORT = "import './antigravity-experiments-main.js';\n";

const EXP_SHARED_FILES = [
    'experiments_app_hook.js',
    'experiments_ide_main.js',
    'experiments_ui_app.js',
    'experiments_ui_ide.js',
    'relaunch_helper.js',
    'response_exporter.js',
];

function stripAppExperimentsHooks(distDir) {
    const utilsPath = path.join(distDir, 'utils.js');
    if (fs.existsSync(utilsPath)) {
        let code = fs.readFileSync(utilsPath, 'utf8');
        code = code.replace(/[ \t]*\/\* ANTIGRAVITY_SUITE_EXPERIMENTS_START \*\/[\s\S]*?\/\* ANTIGRAVITY_SUITE_EXPERIMENTS_END \*\/\r?\n?/g, '');
        fs.writeFileSync(utilsPath, code, 'utf8');
    }
}

function patchAppExperiments(unpackedDir) {
    const distDir = path.join(unpackedDir, 'dist');
    const utilsPath = path.join(distDir, 'utils.js');
    if (!fs.existsSync(utilsPath)) {
        throw new Error(`dist/utils.js not found in ${unpackedDir}`);
    }

    stripAppExperimentsHooks(distDir);

    const patchDir = __dirname;
    fs.copyFileSync(path.join(patchDir, 'experiments_catalog.js'), path.join(distDir, 'experiments_catalog.js'));
    const expDest = path.join(distDir, 'experiments');
    fs.mkdirSync(expDest, { recursive: true });
    for (const f of EXP_SHARED_FILES) {
        const src = path.join(patchDir, 'experiments', f);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(expDest, f));
    }
    assembleUiFile(path.join(patchDir, 'experiments', 'suite_features_ui.js'), path.join(expDest, 'suite_features_ui.js'));

    // Inject UI & console persistence hook into dist/utils.js before win.loadURL(url)
    let utilsCode = fs.readFileSync(utilsPath, 'utf8');
    const hookSnippet =
        `    ${EXP_APP_START}\n` +
        `    try { require('./experiments/experiments_app_hook.js')(win); } catch (e) { console.error('[Suite Experiments] Hook error:', e.message); }\n` +
        `    ${EXP_APP_END}`;
    const anchorRe = /([ \t]*(?:await|void)\s+win\.loadURL\(url\);)/;
    if (!anchorRe.test(utilsCode)) {
        throw new Error('Could not find win.loadURL(url) anchor in dist/utils.js');
    }
    utilsCode = utilsCode.replace(anchorRe, `${hookSnippet}\n$1`);
    fs.writeFileSync(utilsPath, utilsCode, 'utf8');

    fs.writeFileSync(path.join(distDir, 'antigravity_experiments_patch.marker'), `ANTIGRAVITY_SUITE_EXPERIMENTS_PATCH_V1|VER=${getPatchVersion('experiments')}\n`, 'utf8');
    recordPatchApplied('app', distDir, 'experiments');
}

function unpatchAppExperiments(unpackedDir) {
    const distDir = path.join(unpackedDir, 'dist');
    stripAppExperimentsHooks(distDir);
    for (const f of [...EXP_SHARED_FILES, 'suite_features_ui.js']) {
        fs.rmSync(path.join(distDir, 'experiments', f), { force: true });
    }
    try {
        const expDir = path.join(distDir, 'experiments');
        if (fs.existsSync(expDir) && fs.readdirSync(expDir).length === 0) fs.rmdirSync(expDir);
    } catch (_) {}
    fs.rmSync(path.join(distDir, 'antigravity_experiments_patch.marker'), { force: true });
    removePatchRecorded('app', distDir, 'experiments');
}

function resolveIdeAppDir(inputPath) {
    if (!inputPath || !fs.existsSync(inputPath)) return null;
    if (fs.existsSync(path.join(inputPath, 'out', 'main.js'))) return inputPath;
    const std = path.join(inputPath, 'resources', 'app');
    if (fs.existsSync(path.join(std, 'out', 'main.js'))) return std;
    return null;
}

function patchIdeExperiments(ideDir) {
    const ideAppDir = resolveIdeAppDir(ideDir);
    if (!ideAppDir) throw new Error(`IDE out/main.js not found under ${ideDir}`);
    const outDir = path.join(ideAppDir, 'out');
    const patchDir = __dirname;

    fs.copyFileSync(path.join(patchDir, 'experiments_catalog.js'), path.join(outDir, 'experiments_catalog.cjs'));
    fs.copyFileSync(path.join(patchDir, 'experiments', 'experiments_ui_ide.js'), path.join(outDir, 'experiments_ui_ide.js'));
    assembleUiFile(path.join(patchDir, 'experiments', 'suite_features_ui.js'), path.join(outDir, 'suite_features_ui.js'));
    fs.copyFileSync(path.join(patchDir, 'experiments', 'experiments_ide_main.js'), path.join(outDir, 'antigravity-experiments-main.js'));
    fs.copyFileSync(path.join(patchDir, 'experiments', 'relaunch_helper.js'), path.join(outDir, 'relaunch_helper.cjs'));
    fs.copyFileSync(path.join(patchDir, 'experiments', 'response_exporter.js'), path.join(outDir, 'response_exporter.cjs'));
    for (const staleJs of ['experiments_catalog.js', 'relaunch_helper.js', 'response_exporter.js']) {
        fs.rmSync(path.join(outDir, staleJs), { force: true });
    }

    const mainJsPath = path.join(outDir, 'main.js');
    let mainCode = fs.readFileSync(mainJsPath, 'utf8');
    if (!mainCode.includes('antigravity-experiments-main.js')) {
        mainCode = IDE_HOOK_IMPORT + mainCode;
        fs.writeFileSync(mainJsPath, mainCode, 'utf8');
    }

    fs.writeFileSync(path.join(outDir, 'antigravity_ide_experiments_patch.marker'), `ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_PATCH_V1|VER=${getPatchVersion('experiments')}\n`, 'utf8');
    recordPatchApplied('ide', outDir, 'experiments');
}

function unpatchIdeExperiments(ideDir) {
    const ideAppDir = resolveIdeAppDir(ideDir);
    if (!ideAppDir) return;
    const outDir = path.join(ideAppDir, 'out');

    const mainJsPath = path.join(outDir, 'main.js');
    if (fs.existsSync(mainJsPath)) {
        let code = fs.readFileSync(mainJsPath, 'utf8');
        code = code.replace(IDE_HOOK_IMPORT, () => '');
        fs.writeFileSync(mainJsPath, code, 'utf8');
    }

    const keepCatalog =
        fs.existsSync(path.join(outDir, 'antigravity_ide_selector_patch.marker')) ||
        fs.existsSync(path.join(outDir, 'antigravity_share_patch.marker')) ||
        fs.existsSync(path.join(outDir, 'antigravity_context_cost_patch.marker'));
    const expOnlyFiles = ['experiments_ui_ide.js', 'suite_features_ui.js', 'antigravity-experiments-main.js', 'relaunch_helper.cjs', 'relaunch_helper.js', 'response_exporter.cjs', 'response_exporter.js', 'antigravity_ide_experiments_patch.marker'];
    if (!keepCatalog) {
        expOnlyFiles.push('experiments_catalog.cjs', 'experiments_catalog.js');
    }
    for (const f of expOnlyFiles) {
        fs.rmSync(path.join(outDir, f), { force: true });
    }
    removePatchRecorded('ide', outDir, 'experiments');
}

module.exports = {
    patchAppExperiments,
    unpatchAppExperiments,
    patchIdeExperiments,
    unpatchIdeExperiments,
};
