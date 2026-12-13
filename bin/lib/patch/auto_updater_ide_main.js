/**
 * Antigravity IDE Main-Process Auto-Updater Hook.
 * Prepended as `import './antigravity-auto-updater-main.js';` in resources/app/out/main.js.
 */
import { app, webFrameMain } from 'electron';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireCjs = createRequire(import.meta.url);

let _cachedUiCode = null;
function getUpdaterUiCode() {
    if (_cachedUiCode === null) {
        const uiPath = path.join(__dirname, 'auto_updater_ui.js');
        _cachedUiCode = fs.existsSync(uiPath) ? fs.readFileSync(uiPath, 'utf8') : '';
    }
    return _cachedUiCode;
}

app.on('browser-window-created', (_event, win) => {
    if (!win || !win.webContents || win._antigravitySuiteIdeUpdaterAttached) return;
    win._antigravitySuiteIdeUpdaterAttached = true;

    const injectIntoTarget = async (target) => {
        try {
            if (!target || target.isDestroyed?.()) return;
            const url = (typeof target.getURL === 'function' ? target.getURL() : target.url) || '';
            if (!url || (!url.includes('workbench') && !url.includes('jetski') && !url.startsWith('vscode-webview://') && !url.startsWith('vscode-file:'))) return;
            const uiCode = getUpdaterUiCode();
            if (!uiCode) return;
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            let tokBoot = '';
            try { tokBoot = requireCjs('./router/api_session.js').buildRendererSessionBootstrapJS(routerPort) + '\n;\n'; } catch (_) {}
            const payload = `${tokBoot}window.__AGY_ROUTER_HOST__ = ${JSON.stringify(`http://127.0.0.1:${routerPort}`)};\nwindow.__AGY_UPDATER_TARGET__ = 'ide';\n${uiCode}`;
            if (typeof target.executeJavaScript === 'function') {
                await target.executeJavaScript(payload);
            }
        } catch (_) {}
    };

    win.webContents.on('dom-ready', () => {
        void injectIntoTarget(win.webContents);
    });
    win.webContents.on('did-frame-finish-load', (_e, isMainFrame, frameProcessId, frameRoutingId) => {
        if (isMainFrame) return;
        try {
            if (typeof webFrameMain?.fromId === 'function' && frameRoutingId != null) {
                const targetFrame = webFrameMain.fromId(frameProcessId, frameRoutingId);
                if (targetFrame) void injectIntoTarget(targetFrame);
            }
        } catch (_) {}
    });
});
