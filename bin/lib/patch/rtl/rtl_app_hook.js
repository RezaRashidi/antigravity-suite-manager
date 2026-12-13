/**
 * Electron main-process RTL hook for Antigravity Standalone App (app.asar/dist/rtl/rtl_app_hook.js).
 * Loaded by invokeWindowLoadUrl in dist/utils.js before win.loadURL(url).
 * Non-blocking async system font discovery + async serialized config writes.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
    loadRtlConfig,
    getFontBase64,
    getSystemFontsAsync,
    resolveUserFontAssets,
    createWindowSyncManager,
} = require('./rtl_host_shared.cjs');

let cachedClientBundle = null;
function getClientBundle() {
    if (cachedClientBundle === null) {
        const parts = ['rtl_engine.js', 'rtl_styles.js', 'rtl_ui_app.js'].map((name) =>
            fs.readFileSync(path.join(__dirname, name), 'utf8')
        );
        cachedClientBundle = parts.join('\n;\n');
    }
    return cachedClientBundle;
}

function isAppRtlTargetUrl(url) {
    return Boolean(url && /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(url));
}

const syncManager = createWindowSyncManager({ isEligibleTarget: isAppRtlTargetUrl });

// Kick off non-blocking background discovery once at module load (~40ms)
void getSystemFontsAsync();

function relaxSessionCspForRtlFonts(webContents) {
    try {
        const ses = webContents?.session;
        if (!ses || ses.__suiteRtlCspHooked || !ses.webRequest?.onHeadersReceived) return;
        ses.__suiteRtlCspHooked = true;
        ses.webRequest.onHeadersReceived((details, cb) => {
            try {
                const hdrs = details?.responseHeaders;
                if (!hdrs) return cb({ cancel: false });
                let changed = false;
                for (const key of Object.keys(hdrs)) {
                    if (key.toLowerCase() !== 'content-security-policy') continue;
                    hdrs[key] = (Array.isArray(hdrs[key]) ? hdrs[key] : [hdrs[key]]).map((val) => {
                        let s = String(val || '');
                        if (/\bstyle-src\b/i.test(s) && !/\bstyle-src\s+'none'/i.test(s) && !s.includes('fonts.googleapis.com')) {
                            s = s.replace(/\bstyle-src\b([^;]*)/i, 'style-src$1 https://fonts.googleapis.com');
                            changed = true;
                        }
                        if (/\bfont-src\b/i.test(s) && !/\bfont-src\s+'none'/i.test(s)) {
                            if (!s.includes('https://fonts.gstatic.com')) {
                                s = s.replace(/\bfont-src\b([^;]*)/i, 'font-src$1 https://fonts.gstatic.com');
                                changed = true;
                            }
                            if (!/\bfont-src[^;]*\bdata:/i.test(s)) {
                                s = s.replace(/\bfont-src\b([^;]*)/i, 'font-src$1 data:');
                                changed = true;
                            }
                        } else if (/\bdefault-src\b/i.test(s) && !/\bfont-src\b/i.test(s) && !/\bstyle-src\s+'none'/i.test(s)) {
                            s += "; font-src 'self' data: https://fonts.gstatic.com";
                            changed = true;
                        }
                        return s;
                    });
                }
                if (changed) return cb({ responseHeaders: hdrs });
            } catch (_) {}
            cb({ cancel: false });
        });
    } catch (_) {}
}

module.exports = function attachAppRtlHook(win) {
    if (!win || !win.webContents || win._antigravitySuiteRtlAttached) return;
    win._antigravitySuiteRtlAttached = true;
    relaxSessionCspForRtlFonts(win.webContents);
    syncManager.registerWebContents(win.webContents);
    const bridgeToken = crypto.randomBytes(16).toString('hex');
    const savePrefix = `SAVE_RTL_CONFIG|${bridgeToken}|`;
    const refreshMsg = `REFRESH_RTL_FONTS|${bridgeToken}`;

    win.webContents.on('console-message', (_event, ...args) => {
        const message = (args.length === 1 && typeof args[0] === 'object' && args[0] !== null)
            ? args[0].message
            : args[1];
        if (typeof message !== 'string') return;
        if (message.startsWith(savePrefix)) {
            syncManager.saveRtlConfigAndBroadcast(message.substring(savePrefix.length));
        } else if (message === refreshMsg) {
            syncManager.handleRefreshFontsRequest();
        }
    });

    const injectIntoTarget = async (target, isSubframe) => {
        try {
            if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
            const currentURL = typeof target.getURL === 'function' ? target.getURL() : (target.url || '');
            if (!isAppRtlTargetUrl(currentURL)) {
                return;
            }
            const fontBase64 = getFontBase64(__dirname);
            const rtlConfig = loadRtlConfig();
            const systemFonts = await getSystemFontsAsync();
            const userFontAssets = await resolveUserFontAssets(rtlConfig);
            const bootCode = `${getClientBundle()}\n;\nwindow.__AGY_RTL_FONTS__ = ${JSON.stringify(systemFonts)};\nwindow.__AGY_RTL_USER_FONTS__ = ${JSON.stringify(userFontAssets)};\nif (window.__antigravityMountAppRtl) { window.__antigravityMountAppRtl(${JSON.stringify(fontBase64)}, ${JSON.stringify(rtlConfig)}, ${JSON.stringify(systemFonts)}, ${Boolean(isSubframe)}, ${JSON.stringify(bridgeToken)}, ${JSON.stringify(userFontAssets)}); }`;
            if (typeof target.executeJavaScript === 'function') {
                void target.executeJavaScript(bootCode).catch((err) => {
                    console.error('[Antigravity RTL] Inject error:', err && err.message ? err.message : String(err));
                });
            }
        } catch (err) {
            console.error('[Antigravity RTL] Hook prepare error:', err && err.message ? err.message : String(err));
        }
    };

    const injectedSubframes = new Map();
    const injectSubframeOnce = (frame) => {
        if (!frame || (typeof frame.isDestroyed === 'function' && frame.isDestroyed())) return;
        const url = (typeof frame.getURL === 'function' ? frame.getURL() : frame.url) || '';
        if (!url || !/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(url)) return;
        const fKey = `${frame.processId || 0}:${frame.routingId || 0}`;
        if (injectedSubframes.get(fKey) === url) return;
        injectedSubframes.set(fKey, url);
        if (injectedSubframes.size > 64) injectedSubframes.clear();
        void injectIntoTarget(frame, true);
    };

    if (win.webContents.__suiteRtlHooked) return;
    win.webContents.__suiteRtlHooked = true;
    try {
        if (typeof win.webContents.setMaxListeners === 'function') {
            win.webContents.setMaxListeners(Math.max(win.webContents.getMaxListeners?.() || 10, 24));
        }
    } catch (_) {}

    win.webContents.on('did-finish-load', () => injectIntoTarget(win.webContents, false));
    win.webContents.on('did-frame-navigate', (_e, _u, _hc, _rc, isMainFrame, frameProcessId, frameRoutingId) => {
        if (!isMainFrame && frameRoutingId != null) {
            injectedSubframes.delete(`${frameProcessId || 0}:${frameRoutingId || 0}`);
        }
    });
    win.webContents.on('did-frame-finish-load', (_e, isMainFrame, frameProcessId, frameRoutingId) => {
        if (isMainFrame) return;
        try {
            const { webFrameMain } = require('electron');
            if (webFrameMain && typeof webFrameMain.fromId === 'function' && frameRoutingId != null) {
                const targetFrame = webFrameMain.fromId(frameProcessId, frameRoutingId);
                if (targetFrame) {
                    injectSubframeOnce(targetFrame);
                    return;
                }
            }
            const root = win.webContents.mainFrame;
            const frames = root && root.framesInSubtree ? root.framesInSubtree : [];
            for (const f of frames) {
                if (f !== root) injectSubframeOnce(f);
            }
        } catch (_) {}
    });
    win.webContents.on('did-create-window', (childWin) => {
        try { attachAppRtlHook(childWin); } catch (_) {}
    });
};
