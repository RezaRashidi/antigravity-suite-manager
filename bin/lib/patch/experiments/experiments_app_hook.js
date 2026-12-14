'use strict';

/**
 * Electron main-process hook for Internal Experiment Flags in Antigravity App.
 * Attached inside dist/utils.js alongside standalone module hooks.
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const {
    loadConfig,
    saveConfig,
    readTurboBootstrapJS,
    readCommonUIJS,
    attachRendererInjector,
} = require('../ui/suite_hook_shared.cjs');

const {
    ARTIFACT_WIDTH_OPTIONS,
    EXPERIMENT_CATALOG,
    sanitizeExperimentsPayload,
} = require(fs.existsSync(path.join(__dirname, '..', 'experiments_catalog.cjs')) ? '../experiments_catalog.cjs' : '../experiments_catalog.js');

let _bootFlags = null;
function getBootFlags() {
    if (!_bootFlags) _bootFlags = { ...loadConfig(sanitizeExperimentsPayload).flags };
    return _bootFlags;
}

let cachedUiCode = null;
function getUiCode() {
    if (cachedUiCode === null) {
        cachedUiCode = fs.readFileSync(path.join(__dirname, 'experiments_ui_app.js'), 'utf8');
    }
    return cachedUiCode;
}

module.exports = function attachAppExperimentsHook(win) {
    const bootFlags = getBootFlags();
    attachRendererInjector({
        win,
        mode: 'app',
        markerProp: '_antigravitySuiteExperimentsAttached',
        onConsoleMessage: (message, bridgeToken) => {
            const savePrefix = `SAVE_EXPERIMENTS_CONFIG|${bridgeToken}|`;
            const relaunchMsg = `SUITE_RELAUNCH_APP|${bridgeToken}`;
            if (message.startsWith(savePrefix)) {
                saveConfig(message.substring(savePrefix.length), sanitizeExperimentsPayload);
            } else if (message === relaunchMsg) {
                try {
                    const relPath = fs.existsSync(path.join(__dirname, '..', 'relaunch_helper.js'))
                        ? '../relaunch_helper.js'
                        : './relaunch_helper.js';
                    require(relPath).scheduleCleanRelaunch(app);
                } catch (_) {
                    setTimeout(() => {
                        try { app.releaseSingleInstanceLock?.(); } catch (_) {}
                        try { app.relaunch(); } catch (_) {}
                        try { app.quit(); } catch (_) {}
                    }, 80);
                }
            }
        },
        buildInjectionJS: ({ isSubframe, bridgeToken }) => {
            const cfg = loadConfig(sanitizeExperimentsPayload);
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            const tokBoot = readTurboBootstrapJS([__dirname, path.join(__dirname, '..')], routerPort);
            const commonCode = readCommonUIJS([__dirname, path.join(__dirname, '..')]);
            return `${tokBoot}${commonCode}${getUiCode()}\n;\nif (window.__antigravityMountAppExperiments) { window.__antigravityMountAppExperiments(${JSON.stringify(EXPERIMENT_CATALOG)}, ${JSON.stringify(cfg)}, ${JSON.stringify(bootFlags)}, ${Boolean(isSubframe)}, ${JSON.stringify(bridgeToken)}); }`;
        },
    });
};

module.exports.ARTIFACT_WIDTH_OPTIONS = ARTIFACT_WIDTH_OPTIONS;
