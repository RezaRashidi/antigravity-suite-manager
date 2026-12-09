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
const MODEL_PROXY_PORT = 50999;
const IDE_MODEL_PROXY_PORT = 50998;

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
    process.env.AICODE_ENDPOINT_URL = ep;
    process.env.ANTIGRAVITY_ROUTER_ALIVE = '1';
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

let _lastModelProxyProbeAt = 0;
globalThis.__agyModelProxyAlive = false;
globalThis.__agyIdeModelProxyAlive = false;
function refreshModelProxyStatus() {
    _lastModelProxyProbeAt = Date.now();
    return Promise.all([
        probeLocalPort(IDE_MODEL_PROXY_PORT, 150),
        probeLocalPort(MODEL_PROXY_PORT, 150),
    ]).then(([ideAlive, appAlive]) => {
        globalThis.__agyIdeModelProxyAlive = ideAlive;
        globalThis.__agyModelProxyAlive = ideAlive || appAlive;
        return globalThis.__agyModelProxyAlive;
    }).catch(() => {
        globalThis.__agyIdeModelProxyAlive = false;
        globalThis.__agyModelProxyAlive = false;
        return false;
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
        if (Date.now() - _lastModelProxyProbeAt > 5000) {
            void refreshModelProxyStatus();
        }
        if (globalThis.__agyIdeModelProxyAlive) {
            return `http://127.0.0.1:${IDE_MODEL_PROXY_PORT}`;
        }
        return globalThis.__agyModelProxyAlive ? `http://127.0.0.1:${MODEL_PROXY_PORT}` : routerEndpoint;
    }
    return trimmed;
};

globalThis.__agySelectCloudCodeUrl = (baseUrl, rpcPath) => {
    ensureLoopbackNoProxy();
    const routerEndpoint = getRouterEndpoint();
    const rpc = String(rpcPath || '');
    // Onboarding, eligibility, auth, admin, and quota RPCs must always hit 41999 directly
    // so a stale or standalone 50999 model-proxy daemon can never bypass region normalization.
    if (!rpc.includes('fetchAvailableModels')) {
        return routerEndpoint;
    }
    const resolved = globalThis.__agyResolveCloudCodeUrl(baseUrl);
    return resolved || baseUrl || routerEndpoint;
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

function getRouter() {
    try {
        return require('./multi_account_router.cjs');
    } catch (_) {
        try {
            return require('./multi_account_router.js');
        } catch (e) {
            console.error('[MultiAccount IDE] Failed to load router:', e?.message || e);
            return null;
        }
    }
}

let _ideRouterSrv = null;
async function ensureIdeRouterAlive() {
    const rPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || ROUTER_PORT) || ROUTER_PORT;
    if (_ideRouterSrv?.listening) {
        syncRouterProcessEnv(rPort);
        return true;
    }
    const alive = await probeLocalPort(rPort, 150);
    if (alive) {
        syncRouterProcessEnv(rPort);
        return true;
    }
    const router = getRouter();
    if (!router?.startMultiAccountRouter) return false;
    const srv = router.startMultiAccountRouter(rPort);
    _ideRouterSrv = srv || null;
    if (srv && !srv.listening && typeof srv.once === 'function') {
        await new Promise((resolve) => {
            srv.once('listening', resolve);
            srv.once('error', resolve);
            const t = setTimeout(resolve, 1500);
            if (t && typeof t.unref === 'function') t.unref();
        });
    }
    const ok = Boolean(srv?.listening) || await probeLocalPort(rPort, 150);
    if (ok) syncRouterProcessEnv(rPort);
    return ok;
}

try {
    const router = getRouter();
    const bootTasks = [refreshModelProxyStatus()];
    try { router?.ensureHealthyPrimaryTokenFile?.(); } catch (_) {}
    if (router?.startMultiAccountRouter) {
        const srv = router.startMultiAccountRouter(ROUTER_PORT);
        _ideRouterSrv = srv || null;
        if (srv && !srv.listening && typeof srv.once === 'function') {
            bootTasks.push(new Promise((resolve) => {
                srv.once('listening', resolve);
                srv.once('error', resolve);
                const t = setTimeout(resolve, 1500);
                if (t && typeof t.unref === 'function') t.unref();
            }));
        }
    }
    await Promise.all(bootTasks);
    if (_ideRouterSrv?.listening || await probeLocalPort(ROUTER_PORT, 150)) {
        syncRouterProcessEnv(ROUTER_PORT);
    }
    const probeTimer = setInterval(() => {
        void refreshModelProxyStatus();
        void ensureIdeRouterAlive();
    }, 5000);
    if (probeTimer && typeof probeTimer.unref === 'function') probeTimer.unref();
} catch (e) {
    console.error('[MultiAccount IDE] Error starting router:', e?.message || e);
}

function registerIpc() {
    try {
        if (ipcMain._multiAccountRegistered) return;
        ipcMain._multiAccountRegistered = true;
        const router = getRouter();
        if (!router) return;
        ipcMain.handle('multi-account:get-state', async () => {
            const raw = router.loadAllAccountsWithQuotasSync ? router.loadAllAccountsWithQuotasSync() : Object.values(router.loadAllAccounts());
            const accounts = router.sanitizeAccountForClient ? raw.map(router.sanitizeAccountForClient) : raw;
            return { accounts, bindings: router.getBindings(), active_default: router.getActiveAccountEmail?.() };
        });
        ipcMain.handle('multi-account:bind-cascade', async (_e, c, em, m) => {
            router.setBinding(c, em, m || '');
            if ((c === '__default__' || c === 'default' || c.startsWith('draft_') || c.startsWith('chat_')) && router.setActiveAccount) router.setActiveAccount(em);
            return true;
        });
        ipcMain.handle('multi-account:set-active-account', async (_e, em) => {
            if (router.setActiveAccount) router.setActiveAccount(em);
            return true;
        });
        ipcMain.handle('multi-account:set-primary', async (_e, em) => {
            if (router.setPrimaryAccount) return router.setPrimaryAccount(em);
            return false;
        });
        ipcMain.handle('multi-account:reorder', async (_e, order) => {
            if (router.setAccountOrder && Array.isArray(order)) return router.setAccountOrder(order);
            return false;
        });
        ipcMain.handle('multi-account:remove-account', async (_e, em) => {
            if (router.removeAccount) router.removeAccount(em);
            return true;
        });
        ipcMain.handle('multi-account:start-login', async () => {
            const { spawn } = require('child_process'), rh = process.env.REAL_HOME || require('os').homedir();
            const py = process.platform === 'win32' ? 'python' : (process.env.PYTHON || 'python3');
            const sDirs = [process.env.ANTIGRAVITY_SUITE_DIR, path.join(rh, 'PhpstormProjects', 'antigravity-suite-manager'), path.join(rh, '.antigravity-suite-manager')].filter(Boolean);
            const env = {
                ...process.env,
                DISPLAY: process.env.DISPLAY || ':0',
                XAUTHORITY: process.env.XAUTHORITY || path.join(rh, '.Xauthority'),
                REAL_HOME: rh,
                ANTIGRAVITY_ACCOUNTS_DIR: process.env.ANTIGRAVITY_ACCOUNTS_DIR || path.join(rh, '.config', 'antigravity', 'accounts'),
                PYTHONPATH: sDirs.map(d => path.join(d, 'src')).join(':') + (process.env.PYTHONPATH ? ':' + process.env.PYTHONPATH : '')
            };
            spawn(py, ['-m', 'antigravity_suite.multi_account.cli', 'login'], { detached: true, stdio: 'ignore', env }).unref();
            return true;
        });
    } catch (_) {}
}
registerIpc();

function getInjectionScripts() {
    const router = getRouter();
    let initialData = { accounts: [], bindings: {}, active_default: null };
    try {
        if (router) {
            const raw = router.loadAllAccountsWithQuotasSync ? router.loadAllAccountsWithQuotasSync() : Object.values(router.loadAllAccounts());
            const accounts = router.sanitizeAccountForClient ? raw.map(router.sanitizeAccountForClient) : raw;
            initialData = { accounts, bindings: router.getBindings(), active_default: router.getActiveAccountEmail?.() };
        }
    } catch (_) {}

    const cssPath = path.join(__dirname, 'ui', 'styles.css');
    let cssCode = '';
    if (fs.existsSync(cssPath)) {
        try { cssCode = fs.readFileSync(cssPath, 'utf8'); } catch (_) {}
    }
    const initStateScript = `window.__AGY_ROUTER_HOST__ = ${JSON.stringify(ROUTER_BASE)}; window.__AGY_INITIAL_STATE__ = ${JSON.stringify(initialData)};`;
    const bridge = `if (!window.antigravityMultiAccount) {
        const __rb = window.__AGY_ROUTER_HOST__ || ${JSON.stringify(ROUTER_BASE)};
        window.antigravityMultiAccount = {
            getState: () => fetch(__rb + '/api/multi-account/state').then(r => r.json()),
            bindCascade: (c, e, m) => fetch(__rb + '/api/multi-account/bind', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cascadeId:c,email:e,model:m})}).then(r => r.json()),
            setActiveAccount: (e) => fetch(__rb + '/api/multi-account/bind', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cascadeId:'__default__',email:e,active:true})}).then(r => r.json()),
            setPrimary: (e) => fetch(__rb + '/api/multi-account/set-primary', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e})}).then(r => r.json()),
            reorder: (o) => fetch(__rb + '/api/multi-account/reorder', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({order:o})}).then(r => r.json()),
            removeAccount: (e) => fetch(__rb + '/api/multi-account/remove', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e})}).then(r => r.json()),
            startLogin: (opts) => fetch(__rb + '/api/multi-account/login', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({remote:Boolean(opts&&opts.remote),copyUrl:Boolean(opts&&opts.copyUrl)})}).then(r => r.json())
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

    const rtlClientPath = path.join(__dirname, 'antigravity-rtl-client.js');
    if (fs.existsSync(rtlClientPath)) {
        try {
            const fontPath = path.join(__dirname, 'Vazirmatn-Variable.woff2');
            const fontBase64 = fs.existsSync(fontPath) ? fs.readFileSync(fontPath).toString('base64') : '';
            let rtlCfg = { faFont: '', enFont: '', codeFont: '', lh: '1.6', fs: '16', fw: '', isRTL: true, forceRTL: false };
            try {
                const cfgPath = path.join(process.env.REAL_HOME || os.homedir(), '.antigravity-rtl.json');
                if (fs.existsSync(cfgPath)) {
                    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
                    for (const k of ['faFont', 'enFont', 'codeFont', 'lh', 'fs', 'fw']) {
                        if (typeof parsed[k] !== 'string' || !/^[\p{L}\p{N} ._-]{0,64}$/u.test(parsed[k])) delete parsed[k];
                    }
                    rtlCfg = { ...rtlCfg, ...parsed };
                }
            } catch (_) {}
            const rtlCode = fs.readFileSync(rtlClientPath, 'utf8')
                .replaceAll('__FONT_BASE64__', fontBase64)
                .replaceAll('__RTL_CONFIG__', () => JSON.stringify(rtlCfg))
                .replaceAll('__SYSTEM_FONTS__', '{"all":[],"fa":[],"en":[],"code":[],"weights":{}}');
            scripts.push(rtlCode);
        } catch (_) {}
    }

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
        setInterval(scanAllTargets, 15000);
    });
}
