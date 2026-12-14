/**
 * Antigravity IDE Main-Process Internal Experiment Flags Hook.
 * Prepended as `import './antigravity-experiments-main.js';` in resources/app/out/main.js.
 */
import { app, webFrameMain } from 'electron';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const {
    loadConfig,
    saveConfig,
    readTurboBootstrapJS,
    readCommonUIJS,
    attachRendererInjector,
} = require('./ui/suite_hook_shared.cjs');

function requireCompatCjs(...relCandidatesNoExt) {
    for (const rel of relCandidatesNoExt) {
        for (const ext of ['.cjs', '.js']) {
            const fp = path.join(__dirname, `${rel}${ext}`);
            if (fs.existsSync(fp)) return require(fp);
        }
    }
    return require(path.join(__dirname, `${relCandidatesNoExt[0]}.cjs`));
}

const { EXPERIMENT_CATALOG, sanitizeExperimentsPayload } = requireCompatCjs('./experiments_catalog');
const bootFlags = { ...loadConfig(sanitizeExperimentsPayload).flags };

let cachedClient = null;
function getClientCode() {
    if (cachedClient === null) {
        const p = path.join(__dirname, 'experiments_ui_ide.js');
        cachedClient = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return cachedClient;
}

app.on('browser-window-created', (_event, win) => {
    attachRendererInjector({
        win,
        mode: 'ide',
        markerProp: '_antigravitySuiteExperimentsAttached',
        webFrameMain,
        onConsoleMessage: (msg, bridgeToken) => {
            const savePrefix = `SAVE_EXPERIMENTS_CONFIG|${bridgeToken}|`;
            const relaunchMsg = `SUITE_RELAUNCH_IDE|${bridgeToken}`;
            if (msg.startsWith(savePrefix)) {
                saveConfig(msg.substring(savePrefix.length), sanitizeExperimentsPayload);
            } else if (msg === relaunchMsg) {
                try {
                    requireCompatCjs('./relaunch_helper', './experiments/relaunch_helper').scheduleCleanRelaunch(app);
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
            const uiCode = getClientCode();
            if (!uiCode) return '';
            const cfg = loadConfig(sanitizeExperimentsPayload);
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            const tokBoot = readTurboBootstrapJS([__dirname, path.join(__dirname, '..')], routerPort);
            const commonCode = readCommonUIJS([__dirname, path.join(__dirname, '..')]);
            return `${tokBoot}${commonCode}${uiCode}\n;\nif (window.__antigravityMountIdeExperiments) { window.__antigravityMountIdeExperiments(${JSON.stringify(EXPERIMENT_CATALOG)}, ${JSON.stringify(cfg)}, ${JSON.stringify(bootFlags)}, ${Boolean(isSubframe)}, ${JSON.stringify(bridgeToken)}); }`;
        },
    });
});
