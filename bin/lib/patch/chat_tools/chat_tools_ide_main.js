/**
 * Antigravity IDE Main-Process Chat & Editor Tools Hook.
 * Prepended as `import './antigravity-chat-tools-main.js';` in resources/app/out/main.js.
 */
import { app, shell, webFrameMain } from 'electron';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const {
    loadConfig,
    readTurboBootstrapJS,
    readCommonUIJS,
    attachRendererInjector,
} = require('./ui/suite_hook_shared.cjs');

const BLOCKED_OPEN_EXTS = new Set([
    '.desktop', '.sh', '.bash', '.zsh', '.ksh', '.csh', '.fish', '.command',
    '.appimage', '.exe', '.bat', '.cmd', '.com', '.msi', '.run', '.bin', '.elf', '.so', '.dll',
]);
const SAFE_OPEN_EXTS = new Set([
    '.txt', '.md', '.markdown', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env', '.log',
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp',
    '.html', '.htm', '.css', '.scss', '.xml', '.svg', '.csv', '.tsv', '.sql', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mp3', '.wav',
]);

let sanitizeFn = null;
try {
    const catFp = fs.existsSync(path.join(__dirname, 'experiments_catalog.cjs'))
        ? path.join(__dirname, 'experiments_catalog.cjs')
        : path.join(__dirname, 'experiments_catalog.js');
    if (fs.existsSync(catFp)) sanitizeFn = require(catFp).sanitizeExperimentsPayload;
} catch (_) {}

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

let cachedUiCode = null;
function getUiCode() {
    if (cachedUiCode === null) {
        const p = path.join(__dirname, 'chat_tools_ui.js');
        cachedUiCode = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    }
    return cachedUiCode;
}

app.on('browser-window-created', (_event, win) => {
    attachRendererInjector({
        win,
        mode: 'ide',
        markerProp: '_antigravitySuiteChatToolsAttached',
        webFrameMain,
        onConsoleMessage: (message, bridgeToken) => {
            const filePrefix = `SUITE_FILE_ACTION|${bridgeToken}|`;
            if (message.startsWith(filePrefix)) {
                handleFileAction(message.substring(filePrefix.length));
            }
        },
        buildInjectionJS: ({ bridgeToken }) => {
            const uiCode = getUiCode();
            if (!uiCode) return '';
            const cfg = loadConfig(sanitizeFn);
            const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
            const tokBoot = readTurboBootstrapJS([__dirname, path.join(__dirname, '..')], routerPort);
            const commonCode = readCommonUIJS([__dirname, path.join(__dirname, '..')]);
            return `${tokBoot}${commonCode}${uiCode}\n;\nif (window.__antigravityMountChatTools) { window.__antigravityMountChatTools(${JSON.stringify(cfg)}, function(action, filePath){ try { console.log('SUITE_FILE_ACTION|' + ${JSON.stringify(bridgeToken)} + '|' + JSON.stringify({ action, filePath })); } catch (_) {} }); }`;
        },
    });
});
