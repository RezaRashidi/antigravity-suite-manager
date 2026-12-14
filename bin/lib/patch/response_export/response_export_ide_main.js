/**
 * Antigravity IDE Main-Process Clean Copy & Response Export Hook.
 * Prepended as `import './antigravity-response-export-main.js';` in resources/app/out/main.js.
 */
import { app, BrowserWindow, shell, webFrameMain } from 'electron';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const {
    loadConfig,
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
        const p = path.join(__dirname, 'response_export_ui.js');
        cachedUiCode = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return cachedUiCode;
}

app.on('browser-window-created', (_event, win) => {
    attachRendererInjector({
        win,
        mode: 'ide',
        markerProp: '_antigravitySuiteResponseExportAttached',
        webFrameMain,
        onConsoleMessage: (message, bridgeToken) => {
            const exportPrefix = `SUITE_EXPORT_RESPONSE|${bridgeToken}|`;
            if (!message.startsWith(exportPrefix)) return;
            try {
                const expPath = fs.existsSync(path.join(__dirname, 'response_exporter.cjs'))
                    ? path.join(__dirname, 'response_exporter.cjs')
                    : path.join(__dirname, 'response_exporter.js');
                const exporter = require(expPath);
                void exporter.exportResponseBundle(message.substring(exportPrefix.length), { BrowserWindow, shell, baseTmp: os.tmpdir() })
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
});
