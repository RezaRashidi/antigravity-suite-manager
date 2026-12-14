'use strict';

/**
 * Electron main-process hook for Thinking/Working Stall Guard in Antigravity App.
 */

const fs = require('fs');
const path = require('path');
const {
    loadConfig,
    readTurboBootstrapJS,
    readCommonUIJS,
    attachRendererInjector,
} = require('../ui/suite_hook_shared.cjs');

let sanitizeFn = null;
try {
    const catPath = fs.existsSync(path.join(__dirname, '..', 'experiments_catalog.cjs')) ? '../experiments_catalog.cjs' : '../experiments_catalog.js';
    sanitizeFn = require(catPath).sanitizeExperimentsPayload;
} catch (_) {}

let cachedUiCode = null;
function getUiCode() {
    if (cachedUiCode === null) {
        const p = path.join(__dirname, 'stall_guard_ui.js');
        cachedUiCode = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return cachedUiCode;
}

module.exports = function attachAppStallGuardHook(win) {
    attachRendererInjector({
        win,
        mode: 'app',
        markerProp: '_antigravitySuiteStallGuardAttached',
        buildInjectionJS: () => {
            const uiCode = getUiCode();
            if (!uiCode) return '';
            const cfg = loadConfig(sanitizeFn);
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            const tokBoot = readTurboBootstrapJS([__dirname, path.join(__dirname, '..')], routerPort);
            const commonCode = readCommonUIJS([__dirname, path.join(__dirname, '..')]);
            return `${tokBoot}${commonCode}${uiCode}\n;\nif (window.__antigravityMountStallGuard) { window.__antigravityMountStallGuard(${JSON.stringify(cfg)}); }`;
        },
    });
};
