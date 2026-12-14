/**
 * Antigravity RTL Main-Process Injection Hook for Antigravity IDE
 * Prepend-imported at the top of resources/app/out/main.js
 * Non-blocking async font discovery, async serialized config writes, zero log-file bloat.
 */
import crypto from 'crypto';
import { app, webFrameMain } from 'electron';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireCjs = createRequire(import.meta.url);
const {
    loadRtlConfig: loadSharedRtlConfig,
    getFontBase64,
    getSystemFontsAsync,
    resolveUserFontAssets,
    createWindowSyncManager,
} = requireCjs('./rtl_host_shared.cjs');

let cachedClientTemplate = null;
function getClientTemplate() {
    if (cachedClientTemplate === null) {
        const clientPath = path.join(__dirname, 'antigravity-rtl-client.js');
        cachedClientTemplate = fs.existsSync(clientPath) ? fs.readFileSync(clientPath, 'utf8') : '';
    }
    return cachedClientTemplate;
}

function isIdeRtlTargetUrl(url) {
    const u = String(url || '');
    if (u.includes('agy-export-')) return false;
    const baseUrl = u.split(/[?#]/)[0];
    const isWebview = u.startsWith('vscode-webview://');
    return Boolean(u.includes('workbench') || u.includes('jetski') || isWebview || baseUrl.endsWith('.html') || u === '');
}

const syncManager = createWindowSyncManager({ isEligibleTarget: isIdeRtlTargetUrl });

void getSystemFontsAsync();

export function loadRtlConfig() {
    return loadSharedRtlConfig();
}

function relaxIdeSessionCspForRtlFonts(webContents) {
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

app.on('browser-window-created', (_event, win) => {
    relaxIdeSessionCspForRtlFonts(win.webContents);
    syncManager.registerWebContents(win.webContents);
    const bridgeToken = crypto.randomBytes(16).toString('hex');
    const savePrefix = `SAVE_RTL_CONFIG|${bridgeToken}|`;
    const refreshMsg = `REFRESH_RTL_FONTS|${bridgeToken}`;

    win.webContents.on('console-message', (_e, ...args) => {
        const msg = (args.length === 1 && typeof args[0] === 'object' && args[0] !== null)
            ? args[0].message
            : args[1];
        if (typeof msg !== 'string') return;
        if (msg.startsWith(savePrefix)) {
            syncManager.saveRtlConfigAndBroadcast(msg.substring(savePrefix.length));
        } else if (msg === refreshMsg) {
            syncManager.handleRefreshFontsRequest();
        }
    });

    const injectIntoTarget = async (target, isSubframe) => {
        try {
            if (!target || target.isDestroyed?.()) return;
            const url = (typeof target.getURL === 'function' ? target.getURL() : target.url) || '';
            if (!isIdeRtlTargetUrl(url)) {
                return;
            }
            const isWebview = url.startsWith('vscode-webview://');
            const tpl = getClientTemplate();
            if (!tpl) return;

            const fontBase64 = getFontBase64(__dirname);
            const rtlConfig = loadRtlConfig();
            const systemFonts = await getSystemFontsAsync();
            const userFontAssets = await resolveUserFontAssets(rtlConfig);
            const tplWithMode = tpl.replace(
                '__SYSTEM_FONTS__);',
                () => `__SYSTEM_FONTS__, ${Boolean(isSubframe || isWebview)}, ${JSON.stringify(bridgeToken)}, ${JSON.stringify(userFontAssets)});`
            );
            const clientCode = tplWithMode
                .replaceAll('__FONT_BASE64__', () => fontBase64)
                .replaceAll('__RTL_CONFIG__', () => JSON.stringify(rtlConfig))
                .replaceAll('__SYSTEM_FONTS__', () => JSON.stringify(systemFonts));

            if (typeof target.executeJavaScript === 'function') {
                await target.executeJavaScript(clientCode);
            }
        } catch (_) {}
    };

    const injectedSubframes = new Map();
    const injectSubframeOnce = (frame) => {
        if (!frame || frame.isDestroyed?.()) return;
        const url = (typeof frame.getURL === 'function' ? frame.getURL() : frame.url) || '';
        const fKey = `${frame.processId || 0}:${frame.routingId || 0}`;
        if (injectedSubframes.get(fKey) === url) return;
        injectedSubframes.set(fKey, url);
        if (injectedSubframes.size > 64) injectedSubframes.clear();
        void injectIntoTarget(frame, true);
    };

    const injectAllSubframes = () => {
        try {
            const root = win.webContents.mainFrame;
            const frames = root && root.framesInSubtree ? root.framesInSubtree : [];
            for (const f of frames) {
                if (f !== root) injectSubframeOnce(f);
            }
        } catch (_) {}
    };

    win.webContents.on('dom-ready', () => {
        void injectIntoTarget(win.webContents, false);
        injectAllSubframes();
    });
    win.webContents.on('did-frame-navigate', (_e, _u, _hc, _rc, isMainFrame, frameProcessId, frameRoutingId) => {
        if (!isMainFrame && frameRoutingId != null) {
            injectedSubframes.delete(`${frameProcessId || 0}:${frameRoutingId || 0}`);
        }
    });
    win.webContents.on('did-frame-finish-load', (_e, isMainFrame, frameProcessId, frameRoutingId) => {
        if (isMainFrame) return;
        try {
            if (typeof webFrameMain?.fromId === 'function' && frameRoutingId != null) {
                const targetFrame = webFrameMain.fromId(frameProcessId, frameRoutingId);
                if (targetFrame) {
                    injectSubframeOnce(targetFrame);
                    return;
                }
            }
        } catch (_) {}
        injectAllSubframes();
    });
});
