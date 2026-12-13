'use strict';
/**
 * Shared synchronous loader & IIFE assembler for modular Browser UI and Electron Preload bundles.
 * Keeps source code split into cohesive feature parts (<700 lines) while delivering single runnable
 * browser/preload scripts at patch time and in unit tests.
 */
const fs = require('fs');
const path = require('path');

const BUNDLE_SPECS = {
    share_ui: {
        partsRel: 'ui/share_parts',
        wrapHeader: '(function (root) {\n    \'use strict\';\n',
        wrapFooter: '\n})(typeof window !== \'undefined\' ? window : globalThis);\n',
    },
    multi_account_ui: {
        partsRel: 'ui/multi_account_parts',
        wrapHeader: '(function initUI() {\nif (window.__antigravityRenderSelector) { window.__antigravityRenderSelector(); return; }\n',
        wrapFooter: '\n})();\n',
    },
    suite_features_ui: {
        partsRel: 'experiments/suite_features_parts',
        wrapHeader: '(function (root) {\n    \'use strict\';\n',
        wrapFooter: '\n})(typeof window !== \'undefined\' ? window : globalThis);\n',
    },
    auto_updater_ui: {
        partsRel: 'ui/auto_updater_parts',
        wrapHeader: '(function initTurboAndUpdaterUi() {\n',
        wrapFooter: '\n})();\n',
    },
    customPreload: {
        partsRel: 'preload_parts',
        wrapHeader: [
            '"use strict";',
            'Object.defineProperty(exports, "__esModule", { value: true });',
            '/** Custom-model UI, appended to the vendor preload. Sandboxed preloads require Electron only. */',
            'const electron_1 = require("electron");',
            'const storageAPI = {',
            '    getCustomModels: () => electron_1.ipcRenderer.invoke(\'storage:get-custom-models\'),',
            '    saveCustomModel: (model) => electron_1.ipcRenderer.invoke(\'storage:save-custom-model\', model),',
            '    deleteCustomModel: (name) => electron_1.ipcRenderer.invoke(\'storage:delete-custom-model\', name),',
            '    testModelConnection: (model) => electron_1.ipcRenderer.invoke(\'storage:test-model-connection\', model),',
            '    getPresets: () => electron_1.ipcRenderer.invoke(\'storage:get-provider-presets\'),',
            '    discoverModels: (params) => electron_1.ipcRenderer.invoke(\'storage:discover-models\', params),',
            '    syncModels: () => electron_1.ipcRenderer.invoke(\'storage:sync-models\'),',
            '};',
            'window.addEventListener(\'DOMContentLoaded\', () => {',
            '',
        ].join('\n'),
        wrapFooter: '\n});\n',
    },
};

function readJoinedPartsDir(partsDir, wrapHeader = '', wrapFooter = '') {
    if (!fs.existsSync(partsDir)) return '';
    const files = fs.readdirSync(partsDir)
        .filter((f) => f.endsWith('.js') && !f.startsWith('.'))
        .sort();
    if (!files.length) return '';
    const chunks = files.map((f) => fs.readFileSync(path.join(partsDir, f), 'utf8'));
    return wrapHeader + chunks.join('\n\n') + wrapFooter;
}

function resolveSpecForPath(targetPath) {
    const base = path.basename(String(targetPath || ''), '.js');
    return BUNDLE_SPECS[base] ? { name: base, spec: BUNDLE_SPECS[base] } : null;
}

function loadUiSource(targetPath) {
    const resolved = path.resolve(String(targetPath || ''));
    const info = resolveSpecForPath(resolved);
    if (info) {
        const dir = path.dirname(resolved);
        // Check sibling parts dirs in BOTH repo layout (`ui/share_parts`, `preload_parts`) and dist layout (`share_parts`)
        const candidates = [
            path.join(path.dirname(dir), info.spec.partsRel),
            path.join(dir, info.spec.partsRel),
            path.join(dir, path.basename(info.spec.partsRel)),
        ];
        for (const cand of candidates) {
            if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
                const assembled = readJoinedPartsDir(cand, info.spec.wrapHeader, info.spec.wrapFooter);
                if (assembled) {
                    if (info.name !== 'customPreload') {
                        const coreCand = [
                            path.join(dir, 'runtime_core.bundle.js'),
                            path.join(path.dirname(dir), 'ui', 'runtime_core.bundle.js'),
                        ].find((p) => fs.existsSync(p));
                        if (coreCand) return fs.readFileSync(coreCand, 'utf8') + '\n' + assembled;
                    }
                    return assembled;
                }
            }
        }
    }
    return fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
}

function assembleUiFile(srcEntryPath, destPath) {
    const assembled = loadUiSource(srcEntryPath);
    if (!assembled) throw new Error(`UI bundle parts not found for ${srcEntryPath}`);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, assembled, 'utf8');
    return destPath;
}

module.exports = {
    BUNDLE_SPECS,
    readJoinedPartsDir,
    loadUiSource,
    assembleUiFile,
};
