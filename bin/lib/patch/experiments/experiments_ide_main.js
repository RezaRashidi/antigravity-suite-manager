/**
 * Antigravity IDE Main-Process Experiment Flags Hook.
 * Prepended as `import './antigravity-experiments-main.js';` in resources/app/out/main.js.
 */
import crypto from 'crypto';
import { app, BrowserWindow, shell, webFrameMain } from 'electron';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const BLOCKED_OPEN_EXTS = new Set([
    '.desktop', '.sh', '.bash', '.zsh', '.ksh', '.csh', '.fish', '.command',
    '.appimage', '.exe', '.bat', '.cmd', '.com', '.msi', '.run', '.bin', '.elf', '.so', '.dll',
]);
const SAFE_OPEN_EXTS = new Set([
    '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env', '.log',
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp',
    '.html', '.htm', '.css', '.scss', '.xml', '.svg', '.csv', '.tsv', '.sql', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mp3', '.wav',
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
function requireCompatCjs(...relCandidatesNoExt) {
    for (const rel of relCandidatesNoExt) {
        for (const ext of ['.cjs', '.js']) {
            const fp = path.join(__dirname, `${rel}${ext}`);
            if (fs.existsSync(fp)) return require(fp);
        }
    }
    return require(path.join(__dirname, `${relCandidatesNoExt[0]}.cjs`));
}
const { EXPERIMENT_CATALOG, sanitizeExperimentsPayload } = requireCompatCjs('./experiments_catalog');

const CONFIG_FILE = path.join(process.env.REAL_HOME || os.homedir(), '.config', 'antigravity', 'experiments.json');

function loadConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            return sanitizeExperimentsPayload(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
        }
    } catch (_) {}
    return sanitizeExperimentsPayload(null);
}

const bootFlags = { ...loadConfig().flags };
let saveChain = Promise.resolve();
function saveConfig(rawJson) {
    let incoming;
    try { incoming = JSON.parse(rawJson); } catch (_) { return; }
    const clean = sanitizeExperimentsPayload(incoming);
    saveChain = saveChain.then(async () => {
        await fs.promises.mkdir(path.dirname(CONFIG_FILE), { recursive: true });
        const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(clean, null, 2), 'utf8');
        await fs.promises.rename(tmp, CONFIG_FILE);
    }).catch(() => {});
}

let cachedClient = null;
function getClientCode() {
    if (cachedClient === null) {
        const featPath = path.join(__dirname, 'suite_features_ui.js');
        const featCode = fs.existsSync(featPath) ? fs.readFileSync(featPath, 'utf8') + '\n;\n' : '';
        const p = path.join(__dirname, 'experiments_ui_ide.js');
        cachedClient = fs.existsSync(p) ? (featCode + fs.readFileSync(p, 'utf8')) : '';
    }
    return cachedClient;
}

function isSafeOpenTarget(fp) {
    try {
        const st = fs.statSync(fp);
        if (st.isDirectory()) return true;
        if (!st.isFile()) return false;
        const ext = path.extname(fp).toLowerCase();
        if (BLOCKED_OPEN_EXTS.has(ext)) return false;
        if (SAFE_OPEN_EXTS.has(ext)) return true;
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

app.on('browser-window-created', (_event, win) => {
    const bridgeToken = crypto.randomBytes(16).toString('hex');
    const savePrefix = `SAVE_EXPERIMENTS_CONFIG|${bridgeToken}|`;
    const filePrefix = `SUITE_FILE_ACTION|${bridgeToken}|`;
    const exportPrefix = `SUITE_EXPORT_RESPONSE|${bridgeToken}|`;
    const relaunchMsg = `SUITE_RELAUNCH_IDE|${bridgeToken}`;

    win.webContents.on('console-message', (_e, ...args) => {
        const msg = (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) ? args[0].message : args[1];
        if (typeof msg !== 'string') return;
        if (msg.startsWith(savePrefix)) {
            saveConfig(msg.substring(savePrefix.length));
        } else if (msg.startsWith(filePrefix)) {
            handleFileAction(msg.substring(filePrefix.length));
        } else if (msg.startsWith(exportPrefix)) {
            try {
                const exporter = requireCompatCjs('./response_exporter');
                void exporter.exportResponseBundle(msg.substring(exportPrefix.length), { BrowserWindow, shell, baseTmp: os.tmpdir() })
                    .catch((e) => console.error('[Suite Export] Error:', e && e.message ? e.message : String(e)));
            } catch (e) {
                console.error('[Suite Export] Load error:', e && e.message ? e.message : String(e));
            }
        } else if (msg === relaunchMsg) {
            try {
                requireCompatCjs('./experiments/relaunch_helper', './relaunch_helper').scheduleCleanRelaunch(app);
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
            if (!target || target.isDestroyed?.()) return;
            const url = (typeof target.getURL === 'function' ? target.getURL() : target.url) || '';
            if (url.includes('agy-export-')) return;
            const baseUrl = url.split(/[?#]/)[0];
            const isWebview = url.startsWith('vscode-webview://');
            if (!url.includes('workbench') && !url.includes('jetski') && !isWebview && !baseUrl.endsWith('.html') && url !== '') return;
            const uiCode = getClientCode();
            if (!uiCode) return;
            const cfg = loadConfig();
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            let tokBoot = '';
            try { tokBoot = require('./router/api_session.js').buildRendererSessionBootstrapJS(routerPort) + '\n;\n'; } catch (_) {}
            const payload = `${tokBoot}${uiCode}\n;\nif (window.__antigravityMountIdeExperiments) { window.__antigravityMountIdeExperiments(${JSON.stringify(EXPERIMENT_CATALOG)}, ${JSON.stringify(cfg)}, ${JSON.stringify(bootFlags)}, ${Boolean(isSubframe || isWebview)}, ${JSON.stringify(bridgeToken)}); }`;
            if (typeof target.executeJavaScript === 'function') {
                await target.executeJavaScript(payload);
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
