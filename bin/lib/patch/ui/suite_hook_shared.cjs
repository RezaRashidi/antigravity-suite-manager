'use strict';

/**
 * Shared Electron main-process helper for Antigravity Suite hooks (App & IDE).
 * Keeps experiments.json I/O, session token bootstrap, and BrowserWindow/subframe injection uniform.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function getConfigPath() {
    if (process.env.ANTIGRAVITY_EXPERIMENTS_CONFIG_PATH) return process.env.ANTIGRAVITY_EXPERIMENTS_CONFIG_PATH;
    if (process.env.ANTIGRAVITY_CONFIG_DIR) return path.join(process.env.ANTIGRAVITY_CONFIG_DIR, 'experiments.json');
    const rh = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1'
        ? os.homedir()
        : (process.env.REAL_HOME || os.homedir());
    return path.join(rh, '.config', 'antigravity', 'experiments.json');
}

function loadConfig(sanitizeFn) {
    const file = getConfigPath();
    try {
        if (fs.existsSync(file)) {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            return typeof sanitizeFn === 'function' ? sanitizeFn(parsed) : parsed;
        }
    } catch (_) {}
    return typeof sanitizeFn === 'function' ? sanitizeFn(null) : { flags: {}, config: {}, uiSeen: false };
}

let saveChain = Promise.resolve();
function saveConfig(rawJson, sanitizeFn) {
    let incoming;
    try { incoming = JSON.parse(rawJson); } catch (_) { return; }
    const clean = typeof sanitizeFn === 'function' ? sanitizeFn(incoming) : incoming;
    const file = getConfigPath();
    saveChain = saveChain.then(async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(clean, null, 2), 'utf8');
        await fs.promises.rename(tmp, file);
    }).catch(() => {});
}

function resolveCompatFile(searchDirs, candidates) {
    for (const dir of searchDirs) {
        for (const rel of candidates) {
            const fp = path.join(dir, rel);
            if (fs.existsSync(fp)) return fp;
        }
    }
    return '';
}

function readTurboBootstrapJS(searchDirs, routerPort) {
    const port = Number(routerPort || process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
    const fallbackHost = `http://127.0.0.1:${port}`;
    const fp = resolveCompatFile(searchDirs, ['agy_turbo_client.js', '../agy_turbo_client.js']);
    if (fp) {
        try {
            return require(fp).buildRendererSessionBootstrapJS(port) + '\n;\n';
        } catch (_) {}
    }
    return `window.__AGY_ROUTER_HOST__ = window.__AGY_ROUTER_HOST__ || ${JSON.stringify(fallbackHost)};\n;\n`;
}

function readCommonUIJS(searchDirs) {
    const fp = resolveCompatFile(searchDirs, ['suite_ui_common.js', 'ui/suite_ui_common.js', '../ui/suite_ui_common.js']);
    if (!fp) return '';
    try {
        return fs.readFileSync(fp, 'utf8') + '\n;\n';
    } catch (_) {
        return '';
    }
}

function isSafeAppUrl(url) {
    return Boolean(url && /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(url));
}

function isSafeIdeUrl(url) {
    if (!url || url.includes('agy-export-')) return false;
    const baseUrl = url.split(/[?#]/)[0];
    const isWebview = url.startsWith('vscode-webview://');
    return Boolean(url.includes('workbench') || url.includes('jetski') || isWebview || baseUrl.endsWith('.html') || url === '');
}

function attachRendererInjector(opts) {
    const {
        win,
        mode, // 'app' | 'ide'
        markerProp,
        webFrameMain,
        onConsoleMessage,
        buildInjectionJS,
    } = opts || {};

    if (!win || !win.webContents || (markerProp && win[markerProp])) return;
    if (markerProp) win[markerProp] = true;

    const bridgeToken = crypto.randomBytes(16).toString('hex');
    const urlCheck = mode === 'ide' ? isSafeIdeUrl : isSafeAppUrl;

    if (typeof onConsoleMessage === 'function') {
        win.webContents.on('console-message', (_e, ...args) => {
            const message = (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) ? args[0].message : args[1];
            if (typeof message === 'string') {
                onConsoleMessage(message, bridgeToken);
            }
        });
    }

    const injectIntoTarget = async (target, isSubframe) => {
        try {
            if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
            const currentURL = typeof target.getURL === 'function' ? target.getURL() : (target.url || '');
            if (!urlCheck(currentURL)) return;
            const isWebview = currentURL.startsWith('vscode-webview://');
            const code = await buildInjectionJS({
                url: currentURL,
                isSubframe: Boolean(isSubframe || isWebview),
                isWebview,
                bridgeToken,
            });
            if (code && typeof target.executeJavaScript === 'function') {
                void target.executeJavaScript(code).catch(() => {});
            }
        } catch (_) {}
    };

    const injectedSubframes = new Map();
    const injectSubframeOnce = (frame) => {
        if (!frame || (typeof frame.isDestroyed === 'function' && frame.isDestroyed())) return;
        const url = (typeof frame.getURL === 'function' ? frame.getURL() : frame.url) || '';
        if (!urlCheck(url)) return;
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

    try {
        if (typeof win.webContents.setMaxListeners === 'function') {
            win.webContents.setMaxListeners(Math.max(win.webContents.getMaxListeners?.() || 10, 32));
        }
    } catch (_) {}

    if (mode === 'ide') {
        win.webContents.on('dom-ready', () => {
            void injectIntoTarget(win.webContents, false);
            injectAllSubframes();
        });
    } else {
        win.webContents.on('did-finish-load', () => {
            void injectIntoTarget(win.webContents, false);
        });
        win.webContents.on('did-create-window', (childWin) => {
            try { attachRendererInjector(Object.assign({}, opts, { win: childWin })); } catch (_) {}
        });
    }

    win.webContents.on('did-frame-navigate', (_e, _u, _hc, _rc, isMainFrame, frameProcessId, frameRoutingId) => {
        if (!isMainFrame && frameRoutingId != null) {
            injectedSubframes.delete(`${frameProcessId || 0}:${frameRoutingId || 0}`);
        }
    });

    win.webContents.on('did-frame-finish-load', (_e, isMainFrame, frameProcessId, frameRoutingId) => {
        if (isMainFrame) return;
        try {
            let wf = webFrameMain;
            if (!wf && mode !== 'ide') {
                wf = require('electron').webFrameMain;
            }
            if (wf && typeof wf.fromId === 'function' && frameRoutingId != null) {
                const targetFrame = wf.fromId(frameProcessId, frameRoutingId);
                if (targetFrame) {
                    injectSubframeOnce(targetFrame);
                    return;
                }
            }
        } catch (_) {}
        injectAllSubframes();
    });
}

module.exports = {
    getConfigPath,
    loadConfig,
    saveConfig,
    readTurboBootstrapJS,
    readCommonUIJS,
    isSafeAppUrl,
    isSafeIdeUrl,
    attachRendererInjector,
};
