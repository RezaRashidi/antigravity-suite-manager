/**
 * Antigravity IDE Main-Process LAN Chat Share Hook.
 * Prepended as `import './antigravity-share-main.js';` in resources/app/out/main.js.
 */
import { app } from 'electron';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireCjs = createRequire(import.meta.url);

let _cachedUiCode = null;
function getShareUiCode() {
    if (_cachedUiCode === null) {
        const uiPath = path.join(__dirname, 'share_ui.js');
        _cachedUiCode = fs.existsSync(uiPath) ? fs.readFileSync(uiPath, 'utf8') : '';
    }
    return _cachedUiCode;
}

app.on('browser-window-created', (_event, win) => {
    if (!win || !win.webContents || win._antigravitySuiteIdeShareAttached) return;
    win._antigravitySuiteIdeShareAttached = true;

    const injectIntoTarget = async (target) => {
        try {
            if (!target || target.isDestroyed?.()) return;
            const url = (typeof target.getURL === 'function' ? target.getURL() : target.url) || '';
            if (!url || url.includes('agy-export-') || url.startsWith('vscode-webview://')) return;
            if (!url.includes('workbench') && !url.includes('jetski') && !url.startsWith('vscode-file:')) return;
            const uiCode = getShareUiCode();
            if (!uiCode) return;
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            let tokBoot = '';
            try { tokBoot = requireCjs('./router/api_session.js').buildRendererSessionBootstrapJS(routerPort) + '\n;\n'; } catch (_) {}
            const payload = `${tokBoot}window.__AGY_ROUTER_HOST__ = ${JSON.stringify(`http://127.0.0.1:${routerPort}`)};\n${uiCode}`;
            if (typeof target.executeJavaScript === 'function') {
                await target.executeJavaScript(payload);
            }
        } catch (_) {}
    };

    win.webContents.on('dom-ready', () => {
        void injectIntoTarget(win.webContents);
    });
});
