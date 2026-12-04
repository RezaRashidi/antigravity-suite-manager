'use strict';

/**
 * Electron main-process hook for Experiment Flags in Antigravity App.
 * Attached inside dist/utils.js invokeWindowLoadUrl alongside rtl_app_hook.js.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, shell } = require('electron');

const BLOCKED_OPEN_EXTS = new Set([
    '.desktop', '.sh', '.bash', '.zsh', '.ksh', '.csh', '.fish', '.command',
    '.appimage', '.exe', '.bat', '.cmd', '.com', '.msi', '.run', '.bin', '.elf', '.so', '.dll',
]);
const SAFE_OPEN_EXTS = new Set([
    '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env', '.log',
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp',
    '.html', '.htm', '.css', '.scss', '.xml', '.svg', '.csv', '.tsv', '.sql', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mp3', '.wav',
]);

let _expRouter = null;
let _lastPushedLsKey = '';
try { _expRouter = require('../router/experiments.js'); } catch (_) {}
function readActiveAuthBootLs() {
    try {
        const authBoot = require('../authBootstrap.js');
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
    const shareGw = require('../router/share_gateway.js');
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
        const req = http.request({
            hostname: '127.0.0.1',
            port: routerPort,
            path: '/api/share/register-ls',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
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

const {
    ARTIFACT_WIDTH_OPTIONS,
    EXPERIMENT_CATALOG,
    sanitizeExperimentsPayload,
} = require(fs.existsSync(path.join(__dirname, '..', 'experiments_catalog.cjs')) ? '../experiments_catalog.cjs' : '../experiments_catalog.js');

function getConfigPath() {
    if (_expRouter) return _expRouter.resolveConfigPath();
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'experiments.json');
}

function loadConfig() {
    if (_expRouter) return _expRouter.readExperimentsState();
    const file = getConfigPath();
    try {
        if (fs.existsSync(file)) {
            return sanitizeExperimentsPayload(JSON.parse(fs.readFileSync(file, 'utf8')));
        }
    } catch (_) {}
    return sanitizeExperimentsPayload(null);
}

let _bootFlags = null;
function getBootFlags() {
    if (!_bootFlags) _bootFlags = { ...loadConfig().flags };
    return _bootFlags;
}

let saveChain = Promise.resolve();
function saveConfig(rawJson) {
    let incoming;
    try { incoming = JSON.parse(rawJson); } catch (_) { return; }
    if (_expRouter) {
        try { _expRouter.writeExperimentsPatch(incoming); } catch (_) {}
        return;
    }
    const clean = sanitizeExperimentsPayload(incoming);
    const file = getConfigPath();
    saveChain = saveChain.then(async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(clean, null, 2), 'utf8');
        await fs.promises.rename(tmp, file);
    }).catch(() => {});
}

let cachedUiCode = null;
function getUiCode() {
    if (cachedUiCode === null) {
        const featPath = path.join(__dirname, 'suite_features_ui.js');
        const featCode = fs.existsSync(featPath) ? fs.readFileSync(featPath, 'utf8') + '\n;\n' : '';
        cachedUiCode = featCode + fs.readFileSync(path.join(__dirname, 'experiments_ui_app.js'), 'utf8');
    }
    return cachedUiCode;
}

function isSafeOpenTarget(fp) {
    try {
        const st = fs.statSync(fp);
        if (st.isDirectory()) return true;
        if (!st.isFile()) return false;
        const ext = path.extname(fp).toLowerCase();
        if (BLOCKED_OPEN_EXTS.has(ext)) return false;
        if (SAFE_OPEN_EXTS.has(ext)) return true;
        // Avoid executing arbitrary chmod +x binaries with unknown/no extension via shell.openPath
        if ((st.mode & 0o111) !== 0) return false;
        return true;
    } catch (_) {
        return false;
    }
}

function handleFileAction(rawJson) {
    try {
        const data = JSON.parse(rawJson);
        let fp = String(data?.filePath || '').trim();
        if (!fp) return;
        fp = fp.replace(/^file:\/\//i, '').replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
        try { fp = decodeURIComponent(fp); } catch (_) { return; }
        if (!fp || fp.includes('\0') || /[\r\n]/.test(fp)) return;
        if (!path.isAbsolute(fp) || !fs.existsSync(fp)) return;
        if (data.action === 'reveal') {
            shell.showItemInFolder(fp);
        } else if (data.action === 'open') {
            if (isSafeOpenTarget(fp)) void shell.openPath(fp);
            else shell.showItemInFolder(fp);
        }
    } catch (_) {}
}

module.exports = function attachAppExperimentsHook(win) {
    if (!win || !win.webContents || win._antigravitySuiteExperimentsAttached) return;
    win._antigravitySuiteExperimentsAttached = true;
    const bootFlags = getBootFlags();
    const bridgeToken = crypto.randomBytes(16).toString('hex');
    const savePrefix = `SAVE_EXPERIMENTS_CONFIG|${bridgeToken}|`;
    const filePrefix = `SUITE_FILE_ACTION|${bridgeToken}|`;
    const exportPrefix = `SUITE_EXPORT_RESPONSE|${bridgeToken}|`;
    const relaunchMsg = `SUITE_RELAUNCH_APP|${bridgeToken}`;

    win.webContents.on('console-message', (_event, ...args) => {
        const message = (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) ? args[0].message : args[1];
        if (typeof message !== 'string') return;
        if (message.startsWith(savePrefix)) {
            saveConfig(message.substring(savePrefix.length));
        } else if (message.startsWith(filePrefix)) {
            handleFileAction(message.substring(filePrefix.length));
        } else if (message.startsWith(exportPrefix)) {
            try {
                const { exportResponseBundle } = require('./response_exporter.js');
                void exportResponseBundle(message.substring(exportPrefix.length), { BrowserWindow, shell, baseTmp: '/tmp' })
                    .catch((e) => console.error('[Suite Export] Error:', e && e.message ? e.message : String(e)));
            } catch (e) {
                console.error('[Suite Export] Load error:', e && e.message ? e.message : String(e));
            }
        } else if (message === relaunchMsg) {
            try {
                require('./relaunch_helper.js').scheduleCleanRelaunch(app);
            } catch (_) {
                setTimeout(() => {
                    try { app.releaseSingleInstanceLock?.(); } catch (_) {}
                    try { app.relaunch(); } catch (_) {}
                    try { app.quit(); } catch (_) {}
                }, 80);
            }
        }
    });

    const injectIntoTarget = async (target, isSubframe) => {
        try {
            if (!target || (typeof target.isDestroyed === 'function' && target.isDestroyed())) return;
            const currentURL = typeof target.getURL === 'function' ? target.getURL() : (target.url || '');
            if (!currentURL || !/^https?:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(currentURL)) return;
            const cfg = loadConfig();
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            const routerHost = `http://127.0.0.1:${routerPort}`;
            const boot = `window.__AGY_ROUTER_HOST__ = ${JSON.stringify(routerHost)};\n${getUiCode()}\n;\nif (window.__antigravityMountAppExperiments) { window.__antigravityMountAppExperiments(${JSON.stringify(EXPERIMENT_CATALOG)}, ${JSON.stringify(cfg)}, ${JSON.stringify(bootFlags)}, ${Boolean(isSubframe)}, ${JSON.stringify(bridgeToken)}); }`;
            if (typeof target.executeJavaScript === 'function') {
                void target.executeJavaScript(boot).catch(() => {});
            }
        } catch (_) {}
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

    if (win.webContents.__suiteExpHooked) return;
    win.webContents.__suiteExpHooked = true;
    try {
        if (typeof win.webContents.setMaxListeners === 'function') {
            win.webContents.setMaxListeners(Math.max(win.webContents.getMaxListeners?.() || 10, 24));
        }
    } catch (_) {}

    win.webContents.on('did-finish-load', () => { schedulePushLsAuthToRouter(); injectIntoTarget(win.webContents, false); });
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
        try { attachAppExperimentsHook(childWin); } catch (_) {}
    });
};

module.exports.ARTIFACT_WIDTH_OPTIONS = ARTIFACT_WIDTH_OPTIONS;
