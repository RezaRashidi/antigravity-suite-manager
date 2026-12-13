'use strict';
/**
 * Shared state, configuration persistence primitives, crypto helpers, and title resolution for Share Gateway.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { logTraffic, requireParentCompat } = require('./bindings.js');
const { encodeWsFrame } = require('./ws_proxy.js');

const DEFAULT_CHAT_PORT = Number(
    process.env.ANTIGRAVITY_SHARE_CHAT_PORT ||
    process.env.ANTIGRAVITY_SHARE_PORT ||
    ((Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999) + 1000)
) || 42999;
const DEFAULT_FULL_PORT = Number(process.env.ANTIGRAVITY_SHARE_FULL_PORT || (DEFAULT_CHAT_PORT + 1)) || 43000;
const DEFAULT_SERVER_PORT = Number(process.env.ANTIGRAVITY_SERVER_PORT || (DEFAULT_CHAT_PORT + 2)) || 43001;
const DEFAULT_SHARE_PORT = DEFAULT_CHAT_PORT;
const MAX_RPC_BODY_BYTES = 16 * 1024 * 1024;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MAX_VIEWERS_PER_SHARE = 500;
const MAX_SESSIONS_PER_SHARE = 200;
const MAX_SERVER_SESSIONS = 100;
const MAX_HISTORY_ENTRIES = 300;
const ACTIVE_CONN_HTTP_WINDOW_MS = 35000;
const ENTRY_RATE_WINDOW_MS = 60000;
const ENTRY_RATE_MAX_FAILS = 25;
const SERVER_LOGIN_WINDOW_MS = 10 * 60 * 1000;
const SERVER_LOGIN_MAX_FAILS = 8;

const gwState = {
    shares: new Map(),
    sessions: new Map(),
    serverSessions: new Map(),
    loginFailures: new Map(),
    activeSockets: new Set(),
    extraServers: new Set(),
    liveConnMeta: new Map(),
    shareHistory: [],
    failedEntryAttempts: new Map(),
    gatewayServer: null,
    gatewayPort: DEFAULT_CHAT_PORT,
    gatewayHost: '0.0.0.0',
    modePorts: { chat: DEFAULT_CHAT_PORT, full: DEFAULT_FULL_PORT, server: DEFAULT_SERVER_PORT },
    modeGateways: new Map(),
    lsAuthProvider: null,
    bridgeLsAuth: null,
    sharesLoaded: false,
    serverConfigLoaded: false,
    activeSharesFile: '',
    activeServerConfigFile: '',
    serverConfig: null,
    cachedRtlFontB64: null,
    requestHandler: null,
    upgradeHandler: null,
};

function isTestRuntime() {
    return process.env.ANTIGRAVITY_TEST === '1' ||
        process.env.NODE_ENV === 'test' ||
        Boolean(process.env.NODE_TEST_CONTEXT);
}

function sessionKeyOf(sid) {
    if (!sid) return '';
    return crypto.createHash('sha256').update(String(sid)).digest('hex').slice(0, 12);
}

function tokenHint(tok) {
    const s = String(tok || '');
    return s.length > 8 ? `...${s.slice(-6)}` : s;
}

function summarizeUserAgent(ua) {
    const s = String(ua || '').trim();
    if (!s) return 'Unknown client';
    let browser = 'Browser';
    if (/Electron\//i.test(s)) browser = 'Electron';
    else if (/Edg\//i.test(s)) browser = 'Edge';
    else if (/Firefox\//i.test(s)) browser = 'Firefox';
    else if (/Chrome\//i.test(s) && !/Edg\//i.test(s)) browser = 'Chrome';
    else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';
    else if (/curl\//i.test(s)) browser = 'curl';
    else if (/node|undici/i.test(s)) browser = 'HTTP Client';
    let osName = '';
    if (/Android/i.test(s)) osName = 'Android';
    else if (/iPhone|iPad|iOS/i.test(s)) osName = 'iOS';
    else if (/Windows/i.test(s)) osName = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(s)) osName = 'macOS';
    else if (/Linux|X11/i.test(s)) osName = 'Linux';
    return osName ? `${browser} / ${osName}` : browser;
}

function formatDomainPublicUrl(domain) {
    const dom = normalizeServerDomain(domain);
    if (!dom) return '';
    const hostOnly = extractHostname(dom);
    const proto = (hostOnly === 'localhost' || hostOnly === '127.0.0.1' || hostOnly === '::1') ? 'http' : 'https';
    return `${proto}://${dom}`;
}

function recordShareHistoryEvent(evt = {}, options = {}) {
    const ts = Number(evt.ts || Date.now());
    const type = String(evt.type || 'info');
    const targetType = evt.targetType === 'server' ? 'server' : 'share';
    const tokenHintVal = String(evt.tokenHint || '');
    const sessionKey = String(evt.sessionKey || '');
    const ip = String(evt.ip || '');
    if (type === 'connected') {
        for (let i = gwState.shareHistory.length - 1; i >= 0 && i >= gwState.shareHistory.length - 25; i--) {
            const prev = gwState.shareHistory[i];
            if (ts - prev.ts > 60000) break;
            if (
                prev.type === 'connected' &&
                prev.targetType === targetType &&
                prev.tokenHint === tokenHintVal &&
                prev.sessionKey === sessionKey &&
                prev.ip === ip
            ) {
                return false;
            }
        }
    }
    gwState.shareHistory.push({
        id: crypto.randomBytes(8).toString('hex'),
        ts,
        type,
        targetType,
        scope: String(evt.scope || (targetType === 'server' ? 'server' : 'chat')),
        tokenHint: tokenHintVal,
        sessionKey,
        cascadeId: String(evt.cascadeId || ''),
        title: String(evt.title || ''),
        ip,
        ua: String(evt.ua || ''),
        username: String(evt.username || ''),
        expiresAt: Number(evt.expiresAt || 0),
        details: String(evt.details || ''),
    });
    if (gwState.shareHistory.length > MAX_HISTORY_ENTRIES) {
        gwState.shareHistory.splice(0, gwState.shareHistory.length - MAX_HISTORY_ENTRIES);
    }
    if (!options.deferPersist) persistSharesSync(options);
    return true;
}

function getShareHistory(limit = 200) {
    const lim = Math.max(1, Math.min(MAX_HISTORY_ENTRIES, Number(limit || 200)));
    return gwState.shareHistory.slice(-lim).reverse();
}

function normalizeModePort(raw, fallback) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return Math.max(1024, Math.min(65535, Math.round(n)));
}

function defaultPortForScope(scope) {
    if (scope === 'full') return DEFAULT_FULL_PORT;
    if (scope === 'server') return DEFAULT_SERVER_PORT;
    return DEFAULT_CHAT_PORT;
}

function countSharesByScope() {
    let chat = 0;
    let full = 0;
    for (const sh of gwState.shares.values()) {
        if (!sh || sh.revoked) continue;
        if (sh.scope === 'full') full += 1;
        else chat += 1;
    }
    return { chat, full };
}

function defaultServerConfig() {
    return {
        enabled: false,
        username: 'admin',
        passwordSalt: '',
        passwordHash: '',
        domain: '',
        bindIp: '0.0.0.0',
        port: DEFAULT_SERVER_PORT,
        ttlMinutes: 720,
        trustProxy: false,
        strictDomainOnly: false,
        lockFirstDevice: false,
        updatedAt: 0,
    };
}

gwState.serverConfig = defaultServerConfig();

function isValidCascadeId(cid) {
    if (!cid || typeof cid !== 'string') return false;
    if (cid.length > 128 || cid.includes('..') || cid.includes('/') || cid.includes('\\') || cid.includes('\0')) return false;
    return /^[A-Za-z0-9._-]+$/.test(cid);
}

function setLanguageServerAuthProvider(fn) {
    gwState.lsAuthProvider = typeof fn === 'function' ? fn : null;
}

function setBridgeLsAuth(info) {
    if (!info || typeof info !== 'object') return false;
    const port = Number(info.port || 0);
    const csrfToken = String(info.csrfToken || '').trim();
    const pid = Number(info.pid || 0);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !csrfToken) return false;
    gwState.bridgeLsAuth = { port, csrfToken, pid: Number.isInteger(pid) && pid > 0 ? pid : 0, updatedAt: Date.now() };
    return true;
}

function isPidAlive(pid) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return true;
    try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function getLanguageServerAuth() {
    if (typeof gwState.lsAuthProvider === 'function') {
        try {
            const res = gwState.lsAuthProvider();
            if (res && res.port > 0) return res;
        } catch (_) {}
    }
    try {
        const authBoot = require('../authBootstrap.js');
        const port = typeof authBoot.getActiveLsPort === 'function' ? authBoot.getActiveLsPort() : 0;
        const csrfToken = typeof authBoot.getActiveLsCsrfToken === 'function' ? authBoot.getActiveLsCsrfToken() : '';
        if (port > 0) {
            return { port, csrfToken, mintBootstrapToken: authBoot.mintActiveLsBootstrapToken || null };
        }
    } catch (_) {}
    if (gwState.bridgeLsAuth && gwState.bridgeLsAuth.port > 0) {
        if (isPidAlive(gwState.bridgeLsAuth.pid)) {
            return { port: gwState.bridgeLsAuth.port, csrfToken: gwState.bridgeLsAuth.csrfToken, mintBootstrapToken: null };
        }
        gwState.bridgeLsAuth = null;
    }
    try {
        const tel = require('./telemetry.js');
        if (tel && typeof tel.findLanguageServerInfo === 'function') {
            const info = tel.findLanguageServerInfo();
            if (info && Array.isArray(info.ports) && info.ports.length && info.csrf) {
                return { port: Number(info.ports[0]) || 0, csrfToken: info.csrf, mintBootstrapToken: null };
            }
        }
    } catch (_) {}
    return { port: 0, csrfToken: '', mintBootstrapToken: null };
}

const UPSTREAM_PROTO_CACHE_TTL_MS = 60 * 1000;
const _upstreamProtoCache = new Map();
const _upstreamProtoInflight = new Map();

function isProtocolMismatchError(err) {
    if (!err) return false;
    const code = String(err.code || '').toUpperCase();
    const msg = String(err.message || '');
    return (
        code === 'ERR_SSL_WRONG_VERSION_NUMBER' ||
        code === 'EPROTO' ||
        /WRONG_VERSION_NUMBER|http request to an https server|ssl routines|socket disconnected before secure tls connection/i.test(msg)
    );
}

function invalidateUpstreamProtocol(port) {
    const p = Number(port) || 0;
    if (p > 0) _upstreamProtoCache.delete(p);
}

function resolveUpstreamProtocol(lsAuth, options = {}) {
    if (options && (options.upstreamProtocol === 'http:' || options.upstreamProtocol === 'https:')) {
        return Promise.resolve(options.upstreamProtocol);
    }
    if (lsAuth && (lsAuth.protocol === 'http:' || lsAuth.protocol === 'https:')) {
        return Promise.resolve(lsAuth.protocol);
    }
    const port = Number(lsAuth && lsAuth.port) || 0;
    if (port <= 0) return Promise.resolve('https:');

    const cached = _upstreamProtoCache.get(port);
    if (cached && (Date.now() - cached.ts) < UPSTREAM_PROTO_CACHE_TTL_MS) {
        return Promise.resolve(cached.proto);
    }
    if (_upstreamProtoInflight.has(port)) {
        return _upstreamProtoInflight.get(port);
    }

    const p = new Promise((resolve) => {
        let settled = false;
        const finish = (proto, cacheIt) => {
            if (settled) return;
            settled = true;
            if (cacheIt) _upstreamProtoCache.set(port, { proto, ts: Date.now() });
            try { sock.destroy(); } catch (_) {}
            resolve(proto);
        };
        const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
            finish('https:', true);
        });
        sock.setTimeout(800, () => finish('https:', false));
        sock.on('error', (err) => {
            const code = String(err && err.code || '').toUpperCase();
            if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT') {
                return finish('https:', false);
            }
            if (isProtocolMismatchError(err) || code === 'ECONNRESET') {
                return finish('http:', true);
            }
            finish('https:', false);
        });
    }).finally(() => {
        _upstreamProtoInflight.delete(port);
    });
    _upstreamProtoInflight.set(port, p);
    return p;
}


function deleteShareSessions(sh) {
    if (!sh) return;
    if (sh.sessions instanceof Map) {
        for (const sid of sh.sessions.keys()) {
            gwState.sessions.delete(sid);
        }
        sh.sessions.clear();
    }
    for (const [sid, sess] of gwState.sessions.entries()) {
        if (sess && sess.shareToken === sh.token) {
            gwState.sessions.delete(sid);
        }
    }
}

function hashUserAgent(ua) {
    return crypto.createHash('sha256').update(String(ua || '').trim().slice(0, 512)).digest('hex').slice(0, 24);
}

function resolveSharesFilePath(options = {}) {
    if (typeof options.sharesFile === 'string') return options.sharesFile;
    if (gwState.activeSharesFile) return gwState.activeSharesFile;
    if (process.env.ANTIGRAVITY_SHARES_FILE) return process.env.ANTIGRAVITY_SHARES_FILE;
    if (
        options.persist === false ||
        process.env.ANTIGRAVITY_SHARE_PERSIST === '0' ||
        process.env.ANTIGRAVITY_TEST === '1' ||
        process.env.NODE_ENV === 'test' ||
        process.env.NODE_TEST_CONTEXT
    ) {
        return '';
    }
    const rh = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1'
        ? os.homedir()
        : (process.env.REAL_HOME || os.homedir());
    return path.join(rh, '.config', 'antigravity', 'shares.json');
}

function serializeShareRecord(sh) {
    return {
        token: sh.token,
        scope: sh.scope || 'chat',
        cascadeId: sh.cascadeId || '',
        title: sh.title || '',
        mode: sh.mode,
        allowFiles: Boolean(sh.allowFiles),
        allowFileWrite: Boolean(sh.allowFileWrite),
        allowCommands: Boolean(sh.allowCommands),
        allowShare: Boolean(sh.allowShare),
        accountEmail: sh.accountEmail || '',
        lanIp: sh.lanIp || '127.0.0.1',
        useDomain: Boolean(sh.useDomain),
        maxViewers: Number(sh.maxViewers || 0),
        oneTime: Boolean(sh.oneTime),
        entryConsumed: Boolean(sh.entryConsumed),
        entryConsumedAt: Number(sh.entryConsumedAt || 0),
        createdAt: Number(sh.createdAt || Date.now()),
        expiresAt: Number(sh.expiresAt || 0),
        lastIp: String(sh.lastIp || ''),
        lastActivityAt: Number(sh.lastActivityAt || 0),
        viewers: Array.from(sh.viewers || []),
        sessions: Array.from((sh.sessions instanceof Map ? sh.sessions : new Map()).values()).map((s) => ({
            sessionId: s.sessionId,
            shareToken: sh.token,
            boundIp: s.boundIp || '',
            uaHash: s.uaHash || '',
            uaLabel: s.uaLabel || '',
            lastIp: s.lastIp || s.boundIp || '',
            lastSeenAt: Number(s.lastSeenAt || s.createdAt || Date.now()),
            createdAt: Number(s.createdAt || Date.now()),
        })),
    };
}

let _sharesPersistTimer = null;
let _sharesPersistOpts = {};
let _sharesWriteChain = Promise.resolve();
let _serverPersistTimer = null;
let _serverPersistOpts = {};
let _serverWriteChain = Promise.resolve();

function buildSharesPersistPayload() {
    return JSON.stringify({
        version: 1,
        port: gwState.modePorts.chat,
        ports: { ...gwState.modePorts },
        shares: Array.from(gwState.shares.values()).filter((s) => !s.revoked).map(serializeShareRecord),
        history: gwState.shareHistory.slice(-MAX_HISTORY_ENTRIES),
    }, null, 2);
}

function persistSharesSync(options = {}) {
    if (_sharesPersistTimer) {
        clearTimeout(_sharesPersistTimer);
        _sharesPersistTimer = null;
    }
    const fp = resolveSharesFilePath(options);
    if (!fp) return;
    try {
        const dir = path.dirname(fp);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${fp}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, buildSharesPersistPayload(), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, fp);
    } catch (_) {}
}

function schedulePersistShares(options = {}) {
    _sharesPersistOpts = options || {};
    const fp = resolveSharesFilePath(_sharesPersistOpts);
    if (!fp) return;
    if (_sharesPersistTimer) return;
    _sharesPersistTimer = setTimeout(() => {
        _sharesPersistTimer = null;
        const targetFp = resolveSharesFilePath(_sharesPersistOpts);
        if (!targetFp) return;
        const data = buildSharesPersistPayload();
        _sharesWriteChain = _sharesWriteChain.then(async () => {
            try {
                await fs.promises.mkdir(path.dirname(targetFp), { recursive: true, mode: 0o700 });
                const tmp = `${targetFp}.${process.pid}.async.tmp`;
                await fs.promises.writeFile(tmp, data, { encoding: 'utf8', mode: 0o600 });
                await fs.promises.rename(tmp, targetFp);
            } catch (_) {}
        });
    }, 250);
    if (_sharesPersistTimer.unref) _sharesPersistTimer.unref();
}

function resolveServerConfigFilePath(options = {}) {
    if (typeof options.serverConfigFile === 'string') return options.serverConfigFile;
    if (gwState.activeServerConfigFile) return gwState.activeServerConfigFile;
    if (gwState.activeSharesFile && !options.serverConfigFile) return '';
    if (process.env.ANTIGRAVITY_SERVER_CONFIG_FILE) return process.env.ANTIGRAVITY_SERVER_CONFIG_FILE;
    if (
        options.persist === false ||
        process.env.ANTIGRAVITY_SHARE_PERSIST === '0' ||
        process.env.ANTIGRAVITY_TEST === '1' ||
        process.env.NODE_ENV === 'test' ||
        process.env.NODE_TEST_CONTEXT
    ) {
        return '';
    }
    const rh = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1'
        ? os.homedir()
        : (process.env.REAL_HOME || os.homedir());
    return path.join(rh, '.config', 'antigravity', 'server_config.json');
}

function normalizeServerDomain(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    s = s.replace(/^https?:\/\//i, '');
    s = s.split('/')[0].split('?')[0].split('#')[0].trim().toLowerCase();
    if (!s || s.length > 253 || /[\s@\0\r\n\\]/.test(s)) return '';
    if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(s)) return '';
    return s;
}

function extractHostname(hostStr) {
    const s = String(hostStr || '').trim().toLowerCase();
    if (!s) return '';
    if (s.startsWith('[')) {
        const end = s.indexOf(']');
        return end !== -1 ? s.slice(1, end) : s;
    }
    const idx = s.lastIndexOf(':');
    if (idx !== -1 && /^\d+$/.test(s.slice(idx + 1))) {
        return s.slice(0, idx);
    }
    return s;
}

function hashServerPassword(password, saltHex) {
    const salt = saltHex || crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(String(password || ''), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    return { salt, hash };
}

function verifyServerPassword(password, saltHex, expectedHashHex) {
    if (!password || !saltHex || !expectedHashHex) return false;
    try {
        const actual = Buffer.from(crypto.scryptSync(String(password), String(saltHex), 64, { N: 16384, r: 8, p: 1 }).toString('hex'), 'hex');
        const expected = Buffer.from(String(expectedHashHex), 'hex');
        if (!actual.length || actual.length !== expected.length) return false;
        return crypto.timingSafeEqual(actual, expected);
    } catch (_) {
        return false;
    }
}

function safeTimingEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (!ba.length || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function buildServerConfigPersistPayload() {
    const now = Date.now();
    return JSON.stringify({
        version: 1,
        config: {
            enabled: Boolean(gwState.serverConfig.enabled),
            username: String(gwState.serverConfig.username || 'admin'),
            passwordSalt: String(gwState.serverConfig.passwordSalt || ''),
            passwordHash: String(gwState.serverConfig.passwordHash || ''),
            domain: String(gwState.serverConfig.domain || ''),
            bindIp: String(gwState.serverConfig.bindIp || '0.0.0.0'),
            port: Number(gwState.serverConfig.port || DEFAULT_SERVER_PORT),
            ttlMinutes: Number(gwState.serverConfig.ttlMinutes || 720),
            trustProxy: Boolean(gwState.serverConfig.trustProxy),
            strictDomainOnly: Boolean(gwState.serverConfig.strictDomainOnly),
            lockFirstDevice: Boolean(gwState.serverConfig.lockFirstDevice),
            updatedAt: Number(gwState.serverConfig.updatedAt || now),
        },
        sessions: Array.from(gwState.serverSessions.values())
            .filter((s) => s && (!s.expiresAt || s.expiresAt > now))
            .map((s) => ({
                sessionId: s.sessionId,
                username: s.username,
                boundIp: s.boundIp || '',
                uaHash: s.uaHash || '',
                uaLabel: s.uaLabel || '',
                lastIp: s.lastIp || s.boundIp || '',
                lastSeenAt: Number(s.lastSeenAt || s.createdAt || now),
                createdAt: Number(s.createdAt || now),
                expiresAt: Number(s.expiresAt || 0),
            })),
    }, null, 2);
}

function persistServerConfigSync(options = {}) {
    if (_serverPersistTimer) {
        clearTimeout(_serverPersistTimer);
        _serverPersistTimer = null;
    }
    const fp = resolveServerConfigFilePath(options);
    if (!fp) return;
    try {
        const dir = path.dirname(fp);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${fp}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, buildServerConfigPersistPayload(), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, fp);
    } catch (_) {}
}

function schedulePersistServerConfig(options = {}) {
    _serverPersistOpts = options || {};
    const fp = resolveServerConfigFilePath(_serverPersistOpts);
    if (!fp) return;
    if (_serverPersistTimer) return;
    _serverPersistTimer = setTimeout(() => {
        _serverPersistTimer = null;
        const targetFp = resolveServerConfigFilePath(_serverPersistOpts);
        if (!targetFp) return;
        const data = buildServerConfigPersistPayload();
        _serverWriteChain = _serverWriteChain.then(async () => {
            try {
                await fs.promises.mkdir(path.dirname(targetFp), { recursive: true, mode: 0o700 });
                const tmp = `${targetFp}.${process.pid}.async.tmp`;
                await fs.promises.writeFile(tmp, data, { encoding: 'utf8', mode: 0o600 });
                await fs.promises.rename(tmp, targetFp);
            } catch (_) {}
        });
    }, 250);
    if (_serverPersistTimer.unref) _serverPersistTimer.unref();
}

function cancelScheduledPersistence() {
    if (_sharesPersistTimer) {
        clearTimeout(_sharesPersistTimer);
        _sharesPersistTimer = null;
    }
    if (_serverPersistTimer) {
        clearTimeout(_serverPersistTimer);
        _serverPersistTimer = null;
    }
}


function safeDecodeUriComponent(s) {
    try { return decodeURIComponent(s); } catch (_) { return String(s || ''); }
}

function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return out;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) out[k] = safeDecodeUriComponent(v);
    }
    return out;
}

function stripUiEmojis(str) {
    return String(str || '')
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0E\uFE0F]/gu, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

function escapeHtmlText(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
    return JSON.stringify(obj)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function normalizeShareTitle(title, scope = 'chat', cascadeId = '') {
    const fallback = scope === 'full' ? 'Full Access (Personal Browser)' : (cascadeId ? `Chat ${cascadeId.slice(0, 8)}` : 'Shared Chat');
    let clean = stripUiEmojis(title || '');
    clean = clean.replace(/\s+-\s+(?:Antigravity(?:\s+IDE)?|Jetbox|Jetski Web)$/i, '').trim();
    if (!clean || /^untitled conversation$/i.test(clean) || /^antigravity$/i.test(clean)) return fallback;
    return clean.slice(0, 96);
}

function resolveRealTitle(cascadeId, rawTitle, scope = 'chat', options = {}) {
    const normalized = normalizeShareTitle(rawTitle, scope, cascadeId);
    if (scope === 'full') return normalized || 'Full Access (Personal Browser)';
    if (!cascadeId) return normalized;
    const shortPrefix = `chat ${cascadeId.slice(0, 8)}`.toLowerCase();
    const looksGeneric = !rawTitle ||
        !normalized ||
        normalized.toLowerCase() === shortPrefix ||
        /^untitled conversation$/i.test(normalized) ||
        /^antigravity$/i.test(normalized);
    const canLookupDb = !isTestRuntime() && !options.sharesFile && !options.skipTitleDbLookup;
    if (looksGeneric && canLookupDb) {
        try {
            const ul = require('./usage_live.js');
            if (ul && typeof ul.loadConversationTitlesMap === 'function') {
                const dbTitle = ul.loadConversationTitlesMap()[cascadeId];
                if (dbTitle) {
                    const cleanedDb = normalizeShareTitle(dbTitle, 'chat', cascadeId);
                    if (cleanedDb && cleanedDb.toLowerCase() !== shortPrefix) return cleanedDb;
                }
            }
        } catch (_) {}
    }
    return normalized;
}


function closeShareSockets(sh) {
    if (!sh || !sh.wsSockets) return;
    for (const sock of sh.wsSockets) {
        try { sock.write(encodeWsFrame(0x8, Buffer.from([0x03, 0xf0]), false)); } catch (_) {}
        try { sock.destroy(); } catch (_) {}
    }
    sh.wsSockets.clear();
}


function renderEntryBlockedHtml(title, msg) {
    return `<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#e2e8f0;padding:40px;text-align:center;"><h2>${escapeHtmlText(title)}</h2><p>${escapeHtmlText(msg)}</p></body></html>`;
}


function setGatewayHandlers(handlers = {}) {
    if (typeof handlers.handleGatewayRequest === 'function') gwState.requestHandler = handlers.handleGatewayRequest;
    if (typeof handlers.handleGatewayUpgrade === 'function') gwState.upgradeHandler = handlers.handleGatewayUpgrade;
}

module.exports = {
    DEFAULT_CHAT_PORT,
    DEFAULT_FULL_PORT,
    DEFAULT_SERVER_PORT,
    DEFAULT_SHARE_PORT,
    MAX_RPC_BODY_BYTES,
    UUID_RE,
    MAX_VIEWERS_PER_SHARE,
    MAX_SESSIONS_PER_SHARE,
    MAX_SERVER_SESSIONS,
    MAX_HISTORY_ENTRIES,
    ACTIVE_CONN_HTTP_WINDOW_MS,
    ENTRY_RATE_WINDOW_MS,
    ENTRY_RATE_MAX_FAILS,
    SERVER_LOGIN_WINDOW_MS,
    SERVER_LOGIN_MAX_FAILS,
    gwState,
    setGatewayHandlers,
    isTestRuntime,
    sessionKeyOf,
    tokenHint,
    summarizeUserAgent,
    formatDomainPublicUrl,
    recordShareHistoryEvent,
    getShareHistory,
    normalizeModePort,
    defaultPortForScope,
    countSharesByScope,
    defaultServerConfig,
    isValidCascadeId,
    setLanguageServerAuthProvider,
    setBridgeLsAuth,
    isPidAlive,
    getLanguageServerAuth,
    isProtocolMismatchError,
    invalidateUpstreamProtocol,
    resolveUpstreamProtocol,
    deleteShareSessions,
    hashUserAgent,
    resolveSharesFilePath,
    serializeShareRecord,
    persistSharesSync,
    schedulePersistShares,
    resolveServerConfigFilePath,
    normalizeServerDomain,
    extractHostname,
    hashServerPassword,
    verifyServerPassword,
    safeTimingEqual,
    persistServerConfigSync,
    schedulePersistServerConfig,
    cancelScheduledPersistence,
    safeDecodeUriComponent,
    parseCookies,
    stripUiEmojis,
    escapeHtmlText,
    safeJsonForScript,
    normalizeShareTitle,
    resolveRealTitle,
    closeShareSockets,
    renderEntryBlockedHtml,
};
