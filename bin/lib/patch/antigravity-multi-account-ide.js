// Antigravity Multi-Account IDE Main-Process Injection Hook
import * as electronModule from 'electron';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const electron = electronModule.default || electronModule;
let app = electronModule.app || electron.app;
let ipcMain = electronModule.ipcMain || electron.ipcMain;
let BrowserWindow = electronModule.BrowserWindow || electron.BrowserWindow;
let webContents = electronModule.webContents || electron.webContents;
let webFrameMain = electronModule.webFrameMain || electron.webFrameMain;
let sessionModule = electronModule.session || electron.session;

if (!app || !webContents) {
    try {
        const el = require('electron');
        app = app || el.app || el.default?.app;
        ipcMain = ipcMain || el.ipcMain || el.default?.ipcMain;
        BrowserWindow = BrowserWindow || el.BrowserWindow || el.default?.BrowserWindow;
        webContents = webContents || el.webContents || el.default?.webContents;
        webFrameMain = webFrameMain || el.webFrameMain || el.default?.webFrameMain;
        sessionModule = sessionModule || el.session || el.default?.session;
    } catch (_) {}
}

const ROUTER_PORT = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
const ROUTER_BASE = `http://127.0.0.1:${ROUTER_PORT}`;

function getRouterEndpoint() {
    return process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || `http://127.0.0.1:${Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999}`;
}

function ensureLoopbackNoProxy() {
    for (const key of ['NO_PROXY', 'no_proxy']) {
        const cur = String(process.env[key] || '');
        const parts = cur.split(',').map(s => s.trim()).filter(Boolean);
        let changed = false;
        for (const host of ['127.0.0.1', 'localhost']) {
            if (!parts.includes(host)) {
                parts.push(host);
                changed = true;
            }
        }
        if (changed) process.env[key] = parts.join(',');
    }
}
ensureLoopbackNoProxy();

function syncRouterProcessEnv(rPort = ROUTER_PORT) {
    const port = Number(rPort || ROUTER_PORT || 41999) || 41999;
    const ep = process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || `http://127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_ROUTER_PORT = String(port);
    process.env.ANTIGRAVITY_CLOUD_CODE_ENDPOINT = ep;
    process.env.CLOUD_CODE_URL = ep;
    process.env.AICODE_ENDPOINT_URL = String(ep || '').replace(/^http:\/\/127\.0\.0\.1:/, 'https://localhost:');
    process.env.ANTIGRAVITY_ROUTER_ALIVE = '1';
    try {
        const caBundle = path.join(process.env.ANTIGRAVITY_CONFIG_DIR || path.join(os.homedir(), '.config', 'antigravity'), 'local_ca_bundle.pem');
        if (!process.env.SSL_CERT_FILE && fs.existsSync(caBundle)) {
            process.env.SSL_CERT_FILE = caBundle;
        }
    } catch (_) {}
    ensureLoopbackNoProxy();
}

function probeLocalPort(port, timeoutMs = 150) {
    return new Promise((resolve) => {
        let settled = false;
        const done = (ok) => {
            if (settled) return;
            settled = true;
            try { sock.destroy(); } catch (_) {}
            resolve(ok);
        };
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.setTimeout(timeoutMs);
        sock.once('connect', () => done(true));
        sock.once('timeout', () => done(false));
        sock.once('error', () => done(false));
    });
}

globalThis.__agyResolveCloudCodeUrl = (overrideUrl) => {
    ensureLoopbackNoProxy();
    const routerEndpoint = getRouterEndpoint();
    if (!overrideUrl || typeof overrideUrl !== 'string') return undefined;
    const trimmed = overrideUrl.trim();
    if (!trimmed) return undefined;
    if (/^https?:\/\/(?:daily-|autopush-|preprod-daily-)?cloudcode-pa(?:\.sandbox)?\.googleapis\.com(?:$|[/?#])/i.test(trimmed)) {
        return routerEndpoint;
    }
    if (/^https?:\/\/(?:127\.0\.0\.1|localhost):5099[89](?:$|[/?#])/i.test(trimmed)) {
        return routerEndpoint;
    }
    return trimmed;
};

globalThis.__agySelectCloudCodeUrl = (baseUrl, _rpcPath) => {
    ensureLoopbackNoProxy();
    const routerEndpoint = getRouterEndpoint();
    return globalThis.__agyResolveCloudCodeUrl(baseUrl) || routerEndpoint;
};

function relaxCsp(ses) {
    if (!ses?.webRequest?.onHeadersReceived || ses._agyCspRelaxed) return;
    ses._agyCspRelaxed = true;
    try {
        ses.webRequest.onHeadersReceived((details, callback) => {
            const responseHeaders = { ...details.responseHeaders };
            for (const key of Object.keys(responseHeaders)) {
                if (key.toLowerCase() === 'content-security-policy') {
                    const cspList = responseHeaders[key];
                    const arr = Array.isArray(cspList) ? cspList : [cspList];
                    responseHeaders[key] = arr.map(csp => {
                        if (/connect-src/i.test(csp)) {
                            return csp.replace(/connect-src\s+/i, `connect-src http://127.0.0.1:${ROUTER_PORT} http://localhost:${ROUTER_PORT} `);
                        }
                        if (/\bdefault-src\b/i.test(csp) && !/\bconnect-src\s+'none'/i.test(csp)) {
                            return csp.replace(/\bdefault-src\s+/i, `default-src http://127.0.0.1:${ROUTER_PORT} http://localhost:${ROUTER_PORT} `);
                        }
                        return csp;
                    });
                }
            }
            callback({ responseHeaders });
        });
    } catch (_) {}
}
if (app?.isReady?.()) {
    try {
        if (sessionModule?.defaultSession) relaxCsp(sessionModule.defaultSession);
    } catch (_) {}
}
if (app?.on) {
    app.on('session-created', (ses) => relaxCsp(ses));
}

function getTurboClient() {
    try { return require('./agy_turbo_client.js'); } catch (_) { return null; }
}

async function ensureIdeRouterAlive() {
    const rPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || ROUTER_PORT) || ROUTER_PORT;
    const cli = getTurboClient();
    if (cli) {
        const res = await cli.ensureGoDaemonRunning(rPort, 2500);
        if (res && res.ok) {
            syncRouterProcessEnv(rPort);
            return true;
        }
    }
    const ok = await probeLocalPort(rPort, 150);
    if (ok) syncRouterProcessEnv(rPort);
    return ok;
}

let _probeTimer = null;
let _scanTimer = null;
try {
    await ensureIdeRouterAlive();
    _probeTimer = setInterval(() => { void ensureIdeRouterAlive(); }, 5000);
    if (_probeTimer && typeof _probeTimer.unref === 'function') _probeTimer.unref();
} catch (e) {
    console.error('[MultiAccount IDE] Error starting Go daemon:', e?.message || e);
}

function registerIpc() {
    try {
        if (ipcMain._multiAccountRegistered) return;
        ipcMain._multiAccountRegistered = true;
        const call = (p, body) => {
            const cli = getTurboClient();
            return cli ? cli.daemonFetch(p, body, ROUTER_PORT) : Promise.resolve({ ok: false });
        };
        ipcMain.handle('multi-account:get-state', () => call('/api/multi-account/state'));
        ipcMain.handle('multi-account:bind-cascade', (_e, c, em, m) => call('/api/multi-account/bind', { cascadeId: c, email: em, model: m || '' }).then(() => true).catch(() => false));
        ipcMain.handle('multi-account:set-active-account', (_e, em) => call('/api/multi-account/set-active', { email: em }).then(() => true).catch(() => false));
        ipcMain.handle('multi-account:set-primary', (_e, em) => call('/api/multi-account/set-primary', { email: em }).then((r) => Boolean(r?.ok)).catch(() => false));
        ipcMain.handle('multi-account:reorder', (_e, order) => call('/api/multi-account/reorder', { order }).then((r) => Boolean(r?.ok)).catch(() => false));
        ipcMain.handle('multi-account:remove-account', (_e, em) => call('/api/multi-account/remove', { email: em }).then(() => true).catch(() => false));
        ipcMain.handle('multi-account:start-login', () => call('/api/multi-account/login', { openBrowser: true }).then((r) => Boolean(r?.ok)).catch(() => false));
    } catch (_) {}
}
registerIpc();

function getInjectionScripts() {
    const cssPath = path.join(__dirname, 'ui', 'styles.css');
    let cssCode = '';
    if (fs.existsSync(cssPath)) {
        try { cssCode = fs.readFileSync(cssPath, 'utf8'); } catch (_) {}
    }
    let tokBoot = '';
    try { tokBoot = require('./agy_turbo_client.js').buildRendererSessionBootstrapJS(ROUTER_PORT) + '\n;\n'; } catch (_) {}
    const initStateScript = `${tokBoot}window.__AGY_ROUTER_HOST__ = ${JSON.stringify(ROUTER_BASE)};`;
    const bridge = `if (!window.antigravityMultiAccount) {
        const __rb = window.__AGY_ROUTER_HOST__ || ${JSON.stringify(ROUTER_BASE)};
        const __agyHdr = (extra) => {
            const h = Object.assign({}, extra || {});
            const t = window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN || '';
            if (t && !h['X-Agy-Session-Token']) h['X-Agy-Session-Token'] = String(t).trim();
            return h;
        };
        window.antigravityMultiAccount = {
            getState: () => fetch(__rb + '/api/multi-account/state', { headers: __agyHdr() }).then(r => r.json()),
            bindCascade: (c, e, m) => fetch(__rb + '/api/multi-account/bind', {method:'POST',headers:__agyHdr({'Content-Type':'application/json'}),body:JSON.stringify({cascadeId:c,email:e,model:m})}).then(r => r.json()),
            setActiveAccount: (e) => fetch(__rb + '/api/multi-account/bind', {method:'POST',headers:__agyHdr({'Content-Type':'application/json'}),body:JSON.stringify({cascadeId:'__default__',email:e,active:true})}).then(r => r.json()),
            setPrimary: (e) => fetch(__rb + '/api/multi-account/set-primary', {method:'POST',headers:__agyHdr({'Content-Type':'application/json'}),body:JSON.stringify({email:e})}).then(r => r.json()),
            reorder: (o) => fetch(__rb + '/api/multi-account/reorder', {method:'POST',headers:__agyHdr({'Content-Type':'application/json'}),body:JSON.stringify({order:o})}).then(r => r.json()),
            removeAccount: (e) => fetch(__rb + '/api/multi-account/remove', {method:'POST',headers:__agyHdr({'Content-Type':'application/json'}),body:JSON.stringify({email:e})}).then(r => r.json()),
            startLogin: (opts) => fetch(__rb + '/api/multi-account/login', {method:'POST',headers:__agyHdr({'Content-Type':'application/json'}),body:JSON.stringify({remote:Boolean(opts&&opts.remote),copyUrl:Boolean(opts&&opts.copyUrl)})}).then(r => r.json())
        };
    };`;
    const scripts = [];
    if (cssCode) {
        scripts.push(`(function(){
            if (!document.getElementById('antigravity-suite-styles')) {
                const s = document.createElement('style');
                s.id = 'antigravity-suite-styles';
                s.textContent = ${JSON.stringify(cssCode)};
                (document.head || document.documentElement).appendChild(s);
            }
        })();`);
    }
    scripts.push(initStateScript);
    scripts.push(bridge);

    for (const s of ['ui/flyout.js', 'ui/mount.js', 'ui/vpn_banner.js', 'multi_account_ui.js']) {
        const sp = path.join(__dirname, s);
        if (fs.existsSync(sp)) {
            try { scripts.push(fs.readFileSync(sp, 'utf8')); } catch (_) {}
        }
    }
    return scripts.join('\n;\n');
}

function tryInjectTarget(target) {
    if (!target) return;
    try {
        if (target._agyInjected) return;
        const url = (typeof target.getURL === 'function' ? target.getURL() : target.url) || '';
        const isTarget = url.includes('127.0.0.1') || url.includes('localhost') || url.includes('workbench') || url.includes('vscode-app') || url.includes('vscode-webview') || url === '';
        if (!isTarget) return;

        const checkScript = `(function() {
            if (window.__antigravityUiActive && document.getElementById('antigravity-account-pill')) return 'active';
            const tb = document.querySelector('[data-testid="input-box-bottom-toolbar"], [data-testid="agent-input-box"], [data-testid="conversation-view"], [data-testid="model-selector-trigger"]');
            if (tb) {
                window.__antigravityUiActive = true;
                return 'inject';
            }
            return 'none';
        })()`;

        if (typeof target.executeJavaScript === 'function') {
            target.executeJavaScript(checkScript).then(status => {
                if (status === 'active') {
                    target._agyInjected = true;
                } else if (status === 'inject') {
                    target._agyInjected = true;
                    const payload = getInjectionScripts();
                    target.executeJavaScript(payload).catch(() => {});
                }
            }).catch(() => {});
        }
    } catch (_) {}
}

function collectAllFramesFromWc(wc) {
    if (!wc || wc.isDestroyed?.()) return [];
    const frames = [];
    try {
        const root = wc.mainFrame;
        if (root) {
            if (root.framesInSubtree) {
                return root.framesInSubtree;
            }
            const queue = [root];
            while (queue.length > 0) {
                const current = queue.shift();
                frames.push(current);
                if (current.frames && Array.isArray(current.frames)) {
                    queue.push(...current.frames);
                }
            }
        }
    } catch (_) {}
    return frames;
}

function processWebContents(wc) {
    if (!wc || wc.isDestroyed?.()) return;
    tryInjectTarget(wc);
    const frames = collectAllFramesFromWc(wc);
    for (const f of frames) {
        tryInjectTarget(f);
    }
}

function scanAllTargets() {
    try {
        let list = [];
        if (webContents?.getAllWebContents) {
            list = webContents.getAllWebContents();
        } else if (BrowserWindow?.getAllWindows) {
            list = BrowserWindow.getAllWindows().map(w => w.webContents).filter(Boolean);
        }
        for (const wc of list) {
            processWebContents(wc);
        }
    } catch (_) {}
}

if (app) {
    const hookWebContents = (wc) => {
        if (!wc || wc.__agyIdeMultiAccountHooked) return;
        wc.__agyIdeMultiAccountHooked = true;
        try {
            if (typeof wc.setMaxListeners === 'function') {
                wc.setMaxListeners(Math.max(wc.getMaxListeners?.() || 10, 24));
            }
        } catch (_) {}
        wc.on('did-finish-load', () => processWebContents(wc));
        wc.on('did-frame-finish-load', () => processWebContents(wc));
    };

    app.on('browser-window-created', (_event, win) => {
        hookWebContents(win?.webContents);
    });

    app.on('web-contents-created', (_event, wc) => {
        hookWebContents(wc);
    });

    app.whenReady().then(() => {
        try {
            if (sessionModule?.defaultSession) relaxCsp(sessionModule.defaultSession);
        } catch (_) {}
        scanAllTargets();
        _scanTimer = setInterval(scanAllTargets, 15000);
        if (_scanTimer && typeof _scanTimer.unref === 'function') _scanTimer.unref();
    });
    if (typeof app.once === 'function') {
        app.once('will-quit', () => {
            if (_probeTimer) { clearInterval(_probeTimer); _probeTimer = null; }
            if (_scanTimer) { clearInterval(_scanTimer); _scanTimer = null; }
            try { require('./agy_turbo_client.js').notifyHostExit(Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999); } catch (_) {}
        });
    }
}
