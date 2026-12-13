'use strict';

/**
 * Electron main-process hook for Antigravity App LAN Chat Share & Server Mode patch.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

let _lastPushedLsKey = '';
function readActiveAuthBootLs() {
    try {
        const authBoot = require('./authBootstrap.js');
        return {
            port: typeof authBoot.getActiveLsPort === 'function' ? Number(authBoot.getActiveLsPort() || 0) : 0,
            csrfToken: typeof authBoot.getActiveLsCsrfToken === 'function' ? String(authBoot.getActiveLsCsrfToken() || '') : '',
            mintBootstrapToken: typeof authBoot.mintActiveLsBootstrapToken === 'function' ? authBoot.mintActiveLsBootstrapToken : null,
        };
    } catch (_) {
        return { port: 0, csrfToken: '', mintBootstrapToken: null };
    }
}

try {
    const shareGw = require('./router/share_gateway.js');
    if (shareGw && typeof shareGw.setLanguageServerAuthProvider === 'function') {
        shareGw.setLanguageServerAuthProvider(readActiveAuthBootLs);
    }
} catch (_) {}

function pushLsAuthToRouter() {
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return false;
    const info = readActiveAuthBootLs();
    if (!info.port || !info.csrfToken) return false;
    const key = `${info.port}:${info.csrfToken}`;
    if (key === _lastPushedLsKey) return true;
    const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
    try {
        const payload = JSON.stringify({ port: info.port, csrfToken: info.csrfToken, pid: process.pid });
        let tok = '';
        try { tok = require('./router/api_session.js').getRouterSessionToken(); } catch (_) {}
        const req = http.request({
            hostname: '127.0.0.1',
            port: routerPort,
            path: '/api/share/register-ls',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
                ...(tok ? { 'X-Agy-Session-Token': tok } : {}),
            },
            timeout: 2000,
        }, (res) => {
            if (res.statusCode === 200) _lastPushedLsKey = key;
            res.resume();
        });
        req.on('error', () => {});
        req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
        req.write(payload);
        req.end();
    } catch (_) {}
    return true;
}

function schedulePushLsAuthToRouter() {
    pushLsAuthToRouter();
    for (const ms of [1200, 3500, 7500]) {
        const t = setTimeout(() => { pushLsAuthToRouter(); }, ms);
        if (t && typeof t.unref === 'function') t.unref();
    }
}

let _cachedUiCode = null;
function getShareUiCode() {
    if (_cachedUiCode === null) {
        const uiPath = path.join(__dirname, 'ui', 'share_ui.js');
        _cachedUiCode = fs.existsSync(uiPath) ? fs.readFileSync(uiPath, 'utf8') : '';
    }
    return _cachedUiCode;
}

module.exports = function attachAppShareHook(win) {
    if (!win || !win.webContents || win._antigravitySuiteShareAttached) return;
    win._antigravitySuiteShareAttached = true;

    const injectIntoTarget = (target) => {
        try {
            if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
            const currentURL = typeof target.getURL === 'function' ? target.getURL() : '';
            if (!currentURL || !/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(currentURL)) return;
            const code = getShareUiCode();
            if (!code) return;
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            let tokBoot = '';
            try { tokBoot = require('./router/api_session.js').buildRendererSessionBootstrapJS(routerPort) + '\n;\n'; } catch (_) {}
            const payload = `${tokBoot}window.__AGY_ROUTER_HOST__ = ${JSON.stringify(`http://127.0.0.1:${routerPort}`)};\n${code}`;
            if (typeof target.executeJavaScript === 'function') {
                void target.executeJavaScript(payload).catch(() => {});
            }
        } catch (_) {}
    };

    try {
        if (typeof win.webContents.setMaxListeners === 'function') {
            win.webContents.setMaxListeners(Math.max(win.webContents.getMaxListeners?.() || 10, 24));
        }
    } catch (_) {}

    win.webContents.on('did-finish-load', () => {
        schedulePushLsAuthToRouter();
        injectIntoTarget(win.webContents);
    });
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
        try { attachAppShareHook(childWin); } catch (_) {}
    });
};
