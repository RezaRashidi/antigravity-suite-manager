/**
 * Antigravity IDE Main-Process Context & Cost UI Hook.
 * Prepended as `import './antigravity-context-cost-main.js';` in resources/app/out/main.js.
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
    readTurboBootstrapJS,
    readCommonUIJS,
    attachRendererInjector,
} = require('./ui/suite_hook_shared.cjs');

let sanitizeFn = null;
try {
    const catFp = fs.existsSync(path.join(__dirname, 'experiments_catalog.cjs'))
        ? path.join(__dirname, 'experiments_catalog.cjs')
        : path.join(__dirname, 'experiments_catalog.js');
    if (fs.existsSync(catFp)) sanitizeFn = require(catFp).sanitizeExperimentsPayload;
} catch (_) {}

let cachedUiCode = null;
function getUiCode() {
    if (cachedUiCode === null) {
        const p = path.join(__dirname, 'response_cost_ui.js');
        cachedUiCode = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return cachedUiCode;
}

app.on('browser-window-created', (_event, win) => {
    attachRendererInjector({
        win,
        mode: 'ide',
        markerProp: '_antigravitySuiteContextCostAttached',
        webFrameMain,
        buildInjectionJS: () => {
            const uiCode = getUiCode();
            if (!uiCode) return '';
            const cfg = loadConfig(sanitizeFn);
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            const tokBoot = readTurboBootstrapJS([__dirname, path.join(__dirname, '..')], routerPort);
            const commonCode = readCommonUIJS([__dirname, path.join(__dirname, '..')]);
            return `${tokBoot}${commonCode}${uiCode}\n;\nif (window.__antigravityMountContextCost) { window.__antigravityMountContextCost(${JSON.stringify(cfg)}, { isIde: true }); }`;
        },
    });
});
