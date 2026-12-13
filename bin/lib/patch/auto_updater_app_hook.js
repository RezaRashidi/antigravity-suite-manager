'use strict';

/**
 * Electron main-process hook for Antigravity App In-App Auto-Updater patch.
 */

const fs = require('fs');
const path = require('path');

let _cachedUiCode = null;
function getUpdaterUiCode() {
    if (_cachedUiCode === null) {
        const uiPath = path.join(__dirname, 'ui', 'auto_updater_ui.js');
        _cachedUiCode = fs.existsSync(uiPath) ? fs.readFileSync(uiPath, 'utf8') : '';
    }
    return _cachedUiCode;
}

module.exports = function attachAppAutoUpdaterHook(win) {
    if (!win || !win.webContents || win._antigravitySuiteAutoUpdaterAttached) return;
    win._antigravitySuiteAutoUpdaterAttached = true;

    const injectIntoTarget = (target) => {
        try {
            if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
            const currentURL = typeof target.getURL === 'function' ? target.getURL() : '';
            if (!currentURL || !/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(currentURL)) return;
            const code = getUpdaterUiCode();
            if (!code) return;
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            let tokBoot = '';
            try { tokBoot = require('./router/api_session.js').buildRendererSessionBootstrapJS(routerPort) + '\n;\n'; } catch (_) {}
            const payload = `${tokBoot}window.__AGY_ROUTER_HOST__ = ${JSON.stringify(`http://127.0.0.1:${routerPort}`)};\nwindow.__AGY_UPDATER_TARGET__ = 'app';\n${code}`;
            if (typeof target.executeJavaScript === 'function') {
                void target.executeJavaScript(payload).catch(() => {});
            }
        } catch (_) {}
    };

    win.webContents.on('did-finish-load', () => injectIntoTarget(win.webContents));
    win.webContents.on('did-frame-finish-load', (_e, isMainFrame, frameProcessId, frameRoutingId) => {
        if (isMainFrame) return;
        try {
            const { webFrameMain } = require('electron');
            if (webFrameMain && typeof webFrameMain.fromId === 'function' && frameRoutingId != null) {
                const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
                if (frame) injectIntoTarget(frame);
            }
        } catch (_) {}
    });
    win.webContents.on('did-create-window', (childWin) => {
        try { attachAppAutoUpdaterHook(childWin); } catch (_) {}
    });
};
