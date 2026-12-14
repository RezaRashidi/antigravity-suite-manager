'use strict';

/**
 * Electron main-process hook for Clean Copy & Response Export (MD + PDF) in Antigravity App.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserWindow, shell } = require('electron');
const {
    loadConfig,
    readCommonUIJS,
    attachRendererInjector,
} = require('../ui/suite_hook_shared.cjs');

let sanitizeFn = null;
try {
    const catPath = fs.existsSync(path.join(__dirname, '..', 'experiments_catalog.cjs')) ? '../experiments_catalog.cjs' : '../experiments_catalog.js';
    if (fs.existsSync(path.join(__dirname, catPath))) {
        sanitizeFn = require(catPath).sanitizeExperimentsPayload;
    }
} catch (_) {}

let cachedUiCode = null;
function getUiCode() {
    if (cachedUiCode === null) {
        const p = path.join(__dirname, 'response_export_ui.js');
        cachedUiCode = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return cachedUiCode;
}

module.exports = function attachAppResponseExportHook(win) {
    attachRendererInjector({
        win,
        mode: 'app',
        markerProp: '_antigravitySuiteResponseExportAttached',
        onConsoleMessage: (message, bridgeToken) => {
            const exportPrefix = `SUITE_EXPORT_RESPONSE|${bridgeToken}|`;
            if (!message.startsWith(exportPrefix)) return;
            try {
                const { exportResponseBundle } = require('./response_exporter.js');
                void exportResponseBundle(message.substring(exportPrefix.length), { BrowserWindow, shell, baseTmp: os.tmpdir() })
                    .catch((e) => console.error('[Suite Export] Error:', e && e.message ? e.message : String(e)));
            } catch (e) {
                console.error('[Suite Export] Load error:', e && e.message ? e.message : String(e));
            }
        },
        buildInjectionJS: ({ bridgeToken }) => {
            const uiCode = getUiCode();
            if (!uiCode) return '';
            const cfg = loadConfig(sanitizeFn);
            const commonCode = readCommonUIJS([__dirname, path.join(__dirname, '..')]);
            return `${commonCode}${uiCode}\n;\nif (window.__antigravityMountResponseExport) { window.__antigravityMountResponseExport(${JSON.stringify(cfg)}, function(payload){ try { console.log('SUITE_EXPORT_RESPONSE|' + ${JSON.stringify(bridgeToken)} + '|' + JSON.stringify(payload)); } catch (_) {} }); }`;
        },
    });
};
