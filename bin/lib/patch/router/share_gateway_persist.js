'use strict';
/**
 * Persisted share/server config storage, expiration pruning, and gateway HTTP listener lifecycle.
 */
const fs = require('fs');
const http = require('http');
const { logTraffic } = require('./bindings.js');
const { isValidEmailIdentifier } = require('./accounts.js');
const {
    DEFAULT_SHARE_PORT,
    DEFAULT_CHAT_PORT,
    DEFAULT_FULL_PORT,
    DEFAULT_SERVER_PORT,
    MAX_VIEWERS_PER_SHARE,
    MAX_HISTORY_ENTRIES,
    gwState,
    sessionKeyOf,
    tokenHint,
    recordShareHistoryEvent,
    normalizeModePort,
    defaultPortForScope,
    countSharesByScope,
    defaultServerConfig,
    isValidCascadeId,
    deleteShareSessions,
    resolveSharesFilePath,
    persistSharesSync,
    resolveServerConfigFilePath,
    normalizeServerDomain,
    persistServerConfigSync,
    schedulePersistServerConfig,
    cancelScheduledPersistence,
    resolveRealTitle,
    closeShareSockets,
} = require('./share_gateway_store.js');

let _expiryPruneTimer = null;

function ensureExpiryPruneTimer() {
    if (_expiryPruneTimer) return;
    _expiryPruneTimer = setInterval(() => {
        try { pruneExpiredShares(); } catch (_) {}
    }, 15000);
    if (_expiryPruneTimer.unref) _expiryPruneTimer.unref();
}

function clearExpiryPruneTimer() {
    if (_expiryPruneTimer) {
        clearInterval(_expiryPruneTimer);
        _expiryPruneTimer = null;
    }
}

function initPersistedServerConfig(options = {}) {
    if (typeof options.serverConfigFile === 'string') {
        gwState.activeServerConfigFile = options.serverConfigFile;
    }
    if (gwState.serverConfigLoaded && !options.forceReload) return gwState.serverConfig.enabled;
    gwState.serverConfigLoaded = true;
    const fp = resolveServerConfigFilePath(options);
    if (!fp || !fs.existsSync(fp)) return false;

    let dirty = false;
    try {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const c = parsed?.config || {};
        gwState.serverConfig = {
            enabled: Boolean(c.enabled) && Boolean(c.passwordSalt && c.passwordHash),
            username: String(c.username || 'admin').trim() || 'admin',
            passwordSalt: String(c.passwordSalt || ''),
            passwordHash: String(c.passwordHash || ''),
            domain: normalizeServerDomain(c.domain || ''),
            bindIp: typeof c.bindIp === 'string' && c.bindIp.trim() ? c.bindIp.trim() : '0.0.0.0',
            port: Math.max(1024, Math.min(65535, Math.round(Number(c.port || DEFAULT_SERVER_PORT) || DEFAULT_SERVER_PORT))),
            ttlMinutes: Math.max(15, Math.min(43200, Math.round(Number(c.ttlMinutes || 720) || 720))),
            trustProxy: Boolean(c.trustProxy),
            strictDomainOnly: Boolean(c.strictDomainOnly),
            lockFirstDevice: Boolean(c.lockFirstDevice),
            updatedAt: Number(c.updatedAt || 0),
        };
        if (gwState.serverConfig.port !== gwState.modePorts.chat && gwState.serverConfig.port !== gwState.modePorts.full) {
            gwState.modePorts.server = gwState.serverConfig.port;
        } else {
            gwState.serverConfig.port = gwState.modePorts.server;
        }
        const now = Date.now();
        const sessList = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
        for (const s of sessList) {
            if (!s || typeof s.sessionId !== 'string' || !s.sessionId) { dirty = true; continue; }
            if (s.expiresAt > 0 && now >= s.expiresAt) {
                dirty = true;
                recordShareHistoryEvent({
                    ts: s.expiresAt,
                    type: 'expired',
                    targetType: 'server',
                    scope: 'server',
                    sessionKey: sessionKeyOf(s.sessionId),
                    title: gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Session',
                    username: String(s.username || gwState.serverConfig.username),
                    ip: String(s.lastIp || s.boundIp || ''),
                    expiresAt: s.expiresAt,
                    details: 'Session TTL expired',
                }, { ...options, deferPersist: true });
                continue;
            }
            gwState.serverSessions.set(s.sessionId, {
                sessionId: s.sessionId,
                username: String(s.username || gwState.serverConfig.username),
                boundIp: String(s.boundIp || ''),
                uaHash: String(s.uaHash || ''),
                uaLabel: String(s.uaLabel || ''),
                lastIp: String(s.lastIp || s.boundIp || ''),
                lastSeenAt: Number(s.lastSeenAt || s.createdAt || now),
                httpActiveUntil: 0,
                wsSockets: new Set(),
                createdAt: Number(s.createdAt || now),
                expiresAt: Number(s.expiresAt || 0),
            });
        }
    } catch (_) {
        dirty = true;
    }
    if (dirty) persistServerConfigSync(options);
    return gwState.serverConfig.enabled;
}

function initPersistedShares(options = {}) {
    if (typeof options.sharesFile === 'string') {
        gwState.activeSharesFile = options.sharesFile;
    }
    initPersistedServerConfig(options);
    if (gwState.sharesLoaded && !options.forceReload) return gwState.shares.size;
    gwState.sharesLoaded = true;
    const fp = resolveSharesFilePath(options);
    let dirty = false;
    let savedPort = 0;
    if (fp && fs.existsSync(fp)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            savedPort = Number(parsed?.port || 0);
            if (parsed?.ports && typeof parsed.ports === 'object') {
                const pChat = normalizeModePort(parsed.ports.chat, gwState.modePorts.chat);
                const pFull = normalizeModePort(parsed.ports.full, gwState.modePorts.full);
                const pSrv = gwState.serverConfigLoaded && gwState.serverConfig.port !== DEFAULT_SERVER_PORT
                    ? gwState.serverConfig.port
                    : normalizeModePort(parsed.ports.server, gwState.modePorts.server);
                if (new Set([pChat, pFull, pSrv]).size === 3) {
                    gwState.modePorts = { chat: pChat, full: pFull, server: pSrv };
                    gwState.serverConfig.port = pSrv;
                }
            } else if (savedPort >= 1024 && savedPort <= 65535 && savedPort !== gwState.modePorts.full && savedPort !== gwState.modePorts.server) {
                gwState.modePorts.chat = savedPort;
            }
            if (Array.isArray(parsed?.history)) {
                gwState.shareHistory.length = 0;
                for (const h of parsed.history.slice(-MAX_HISTORY_ENTRIES)) {
                    if (h && typeof h === 'object' && h.type) gwState.shareHistory.push(h);
                }
            }
            const list = Array.isArray(parsed?.shares) ? parsed.shares : [];
            const now = Date.now();
            for (const rec of list) {
                if (!rec || typeof rec.token !== 'string' || !rec.token || rec.revoked) { dirty = true; continue; }
                const scope = rec.scope === 'full' ? 'full' : 'chat';
                const cascadeId = String(rec.cascadeId || '').trim();
                if (scope === 'chat' && !isValidCascadeId(cascadeId)) { dirty = true; continue; }
                const expiresAt = Number(rec.expiresAt || 0);
                const resolvedTitle = resolveRealTitle(cascadeId, rec.title, scope, options);
                if (expiresAt > 0 && now >= expiresAt) {
                    dirty = true;
                    recordShareHistoryEvent({
                        ts: expiresAt,
                        type: 'expired',
                        targetType: 'share',
                        scope,
                        tokenHint: tokenHint(rec.token),
                        cascadeId,
                        title: resolvedTitle,
                        ip: String(rec.lastIp || rec.lanIp || ''),
                        expiresAt,
                        details: 'Share TTL expired',
                    }, { ...options, deferPersist: true });
                    continue;
                }
                const sh = {
                    token: rec.token,
                    scope,
                    cascadeId,
                    title: resolvedTitle,
                    mode: scope === 'full' ? 'interactive' : (rec.mode === 'readonly' ? 'readonly' : 'interactive'),
                    allowFiles: scope === 'full' ? true : Boolean(rec.allowFiles),
                    allowFileWrite: scope === 'full' ? true : Boolean(rec.allowFileWrite),
                    allowCommands: scope === 'full' ? true : Boolean(rec.allowCommands),
                    allowShare: scope === 'full' ? Boolean(rec.allowShare) : false,
                    accountEmail: typeof rec.accountEmail === 'string' && isValidEmailIdentifier(rec.accountEmail.trim()) ? rec.accountEmail.trim() : '',
                    lanIp: typeof rec.lanIp === 'string' && rec.lanIp.trim() ? rec.lanIp.trim() : '127.0.0.1',
                    useDomain: Boolean(rec.useDomain),
                    maxViewers: Math.max(0, Math.min(100, Math.round(Number(rec.maxViewers || 0) || 0))),
                    oneTime: Boolean(rec.oneTime),
                    entryConsumed: Boolean(rec.entryConsumed),
                    entryConsumedAt: Number(rec.entryConsumedAt || 0),
                    createdAt: Number(rec.createdAt || now),
                    expiresAt,
                    lastIp: String(rec.lastIp || ''),
                    lastActivityAt: Number(rec.lastActivityAt || 0),
                    revoked: false,
                    viewers: new Set(Array.isArray(rec.viewers) ? rec.viewers.slice(0, MAX_VIEWERS_PER_SHARE) : []),
                    sessions: new Map(),
                    wsSockets: new Set(),
                };
                const sessList = Array.isArray(rec.sessions) ? rec.sessions : [];
                for (const s of sessList) {
                    if (!s || typeof s.sessionId !== 'string' || !s.sessionId) continue;
                    const sessObj = {
                        sessionId: s.sessionId,
                        shareToken: sh.token,
                        boundIp: String(s.boundIp || ''),
                        uaHash: String(s.uaHash || ''),
                        uaLabel: String(s.uaLabel || ''),
                        lastIp: String(s.lastIp || s.boundIp || ''),
                        lastSeenAt: Number(s.lastSeenAt || s.createdAt || now),
                        httpActiveUntil: 0,
                        createdAt: Number(s.createdAt || now),
                    };
                    sh.sessions.set(sessObj.sessionId, sessObj);
                    gwState.sessions.set(sessObj.sessionId, sessObj);
                }
                gwState.shares.set(sh.token, sh);
            }
        } catch (_) {
            dirty = true;
        }
    }

    if (dirty) persistSharesSync(options);
    if (!options.skipServerStart) {
        const scCounts = countSharesByScope();
        if (options.port !== undefined) {
            const singlePort = Number(options.port);
            if (scCounts.chat > 0 || scCounts.full > 0 || gwState.serverConfig.enabled) {
                ensureShareGatewayRunning(singlePort, options);
                logTraffic(`[SHARE_RESTORE] Restored ${gwState.shares.size} share(s), serverMode=${gwState.serverConfig.enabled} on port ${singlePort}`);
            }
        } else {
            if (scCounts.chat > 0) {
                ensureShareGatewayRunning(gwState.modePorts.chat, { ...options, modeScope: 'chat' });
            }
            if (scCounts.full > 0) {
                ensureShareGatewayRunning(gwState.modePorts.full, { ...options, modeScope: 'full' });
            }
            if (gwState.serverConfig.enabled) {
                ensureShareGatewayRunning(gwState.modePorts.server, { ...options, modeScope: 'server', host: gwState.serverConfig.bindIp || '0.0.0.0' });
            }
            if (scCounts.chat > 0 || scCounts.full > 0 || gwState.serverConfig.enabled) {
                logTraffic(`[SHARE_RESTORE] Restored chat=${scCounts.chat}(:${gwState.modePorts.chat}) full=${scCounts.full}(:${gwState.modePorts.full}) server=${gwState.serverConfig.enabled}(:${gwState.modePorts.server})`);
            }
        }
    }
    return gwState.shares.size;
}

function resetSharesMemoryForTest() {
    clearExpiryPruneTimer();
    cancelScheduledPersistence();
    for (const sh of gwState.shares.values()) closeShareSockets(sh);
    gwState.shares.clear();
    gwState.sessions.clear();
    gwState.serverSessions.clear();
    gwState.loginFailures.clear();
    gwState.liveConnMeta.clear();
    gwState.shareHistory.length = 0;
    gwState.failedEntryAttempts.clear();
    gwState.sharesLoaded = false;
    gwState.serverConfigLoaded = false;
    gwState.modePorts = { chat: DEFAULT_CHAT_PORT, full: DEFAULT_FULL_PORT, server: DEFAULT_SERVER_PORT };
    gwState.serverConfig = defaultServerConfig();
    stopShareGateway();
}

function pruneExpiredShares() {
    initPersistedShares();
    const now = Date.now();
    let removed = 0;
    for (const [tok, sh] of gwState.shares.entries()) {
        if (sh.revoked || (sh.expiresAt > 0 && now >= sh.expiresAt)) {
            if (!sh.revoked && sh.expiresAt > 0 && now >= sh.expiresAt) {
                recordShareHistoryEvent({
                    ts: now,
                    type: 'expired',
                    targetType: 'share',
                    scope: sh.scope,
                    tokenHint: tokenHint(tok),
                    cascadeId: sh.cascadeId,
                    title: resolveRealTitle(sh.cascadeId, sh.title, sh.scope),
                    ip: sh.lastIp || sh.lanIp,
                    expiresAt: sh.expiresAt,
                    details: 'Share TTL expired',
                }, { deferPersist: true });
            }
            closeShareSockets(sh);
            deleteShareSessions(sh);
            gwState.shares.delete(tok);
            removed += 1;
        }
    }
    let expiredServerSess = 0;
    for (const [sid, ss] of gwState.serverSessions.entries()) {
        if (!ss || (ss.expiresAt > 0 && now >= ss.expiresAt)) {
            if (ss) {
                if (ss.wsSockets) {
                    for (const wsSock of ss.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                    ss.wsSockets.clear();
                }
                recordShareHistoryEvent({
                    ts: now,
                    type: 'expired',
                    targetType: 'server',
                    scope: 'server',
                    sessionKey: sessionKeyOf(sid),
                    title: gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Session',
                    username: ss.username,
                    ip: ss.lastIp || ss.boundIp,
                    expiresAt: ss.expiresAt,
                    details: 'Server session expired',
                }, { deferPersist: true });
            }
            gwState.serverSessions.delete(sid);
            expiredServerSess += 1;
        }
    }
    if (expiredServerSess > 0) {
        schedulePersistServerConfig();
        if (removed === 0) persistSharesSync();
    }
    if (removed > 0) {
        persistSharesSync();
        const scCounts = countSharesByScope();
        if (scCounts.chat === 0 && gwState.modeGateways.has('chat')) stopShareGateway('chat');
        if (scCounts.full === 0 && gwState.modeGateways.has('full')) stopShareGateway('full');
        if (gwState.shares.size === 0 && !gwState.serverConfig.enabled && gwState.gatewayServer) stopShareGateway();
    }
}


function ensureShareGatewayRunning(port = DEFAULT_SHARE_PORT, options = {}) {
    const desiredHost = options.host || process.env.ANTIGRAVITY_SHARE_HOST || '0.0.0.0';
    if (options.allowNewInstance) {
        const srv = http.createServer((req, res) => gwState.requestHandler(req, res, options));
        gwState.extraServers.add(srv);
        srv.once('close', () => gwState.extraServers.delete(srv));
        srv.on('upgrade', (req, socket, head) => {
            Promise.resolve(gwState.upgradeHandler(req, socket, head, options)).catch((err) => {
                logTraffic(`[SHARE_GW] Upgrade error: ${err && err.message ? err.message : String(err)}`);
                try { socket?.destroy?.(); } catch (_) {}
            });
        });
        srv.on('connection', (sock) => {
            sock._agyModeScope = options.modeScope || 'any';
            gwState.activeSockets.add(sock);
            sock.on('close', () => gwState.activeSockets.delete(sock));
        });
        srv.on('error', (err) => {
            logTraffic(`[SHARE_GW] Server error: ${err && err.message ? err.message : String(err)}`);
        });
        srv.listen(port, desiredHost, () => {
            const addr = srv.address();
            const actualPort = addr && typeof addr === 'object' ? addr.port : port;
            logTraffic(`[SHARE_GW] Test Share Gateway (${options.modeScope || 'any'}) listening on ${desiredHost}:${actualPort}`);
        });
        ensureExpiryPruneTimer();
        return { server: srv, port, modeScope: options.modeScope || 'any' };
    }

    const modeScope = options.modeScope || 'chat';
    const targetPort = Number(port || gwState.modePorts[modeScope] || defaultPortForScope(modeScope));
    const existing = gwState.modeGateways.get(modeScope);
    if (existing) {
        if (existing.port === targetPort && existing.host === desiredHost) {
            return { server: existing.server, port: existing.port, modeScope };
        }
        stopShareGateway(modeScope);
    }

    const sockets = new Set();
    const modeOpts = { ...options, modeScope, listenerPort: targetPort };
    const srv = http.createServer((req, res) => gwState.requestHandler(req, res, modeOpts));
    srv.on('upgrade', (req, socket, head) => {
        Promise.resolve(gwState.upgradeHandler(req, socket, head, modeOpts)).catch((err) => {
            logTraffic(`[SHARE_GW:${modeScope}] Upgrade error: ${err && err.message ? err.message : String(err)}`);
            try { socket?.destroy?.(); } catch (_) {}
        });
    });
    srv.on('connection', (sock) => {
        sock._agyModeScope = modeScope;
        sockets.add(sock);
        gwState.activeSockets.add(sock);
        sock.on('close', () => { sockets.delete(sock); gwState.activeSockets.delete(sock); });
    });
    srv.on('error', (err) => {
        logTraffic(`[SHARE_GW:${modeScope}] Server error: ${err && err.message ? err.message : String(err)}`);
    });
    const entry = { server: srv, port: targetPort, host: desiredHost, sockets, modeScope };
    gwState.modeGateways.set(modeScope, entry);
    srv.listen(targetPort, desiredHost, () => {
        const addr = srv.address();
        const actualPort = addr && typeof addr === 'object' ? addr.port : targetPort;
        entry.port = actualPort;
        if (modeScope === 'chat') {
            gwState.gatewayServer = srv;
            gwState.gatewayPort = actualPort;
            gwState.gatewayHost = desiredHost;
        }
        logTraffic(`[SHARE_GW:${modeScope}] Listening on ${desiredHost}:${actualPort}`);
    });
    if (modeScope === 'chat') {
        gwState.gatewayServer = srv;
        gwState.gatewayPort = targetPort;
        gwState.gatewayHost = desiredHost;
    }
    ensureExpiryPruneTimer();
    return { server: srv, port: targetPort, modeScope };
}


function stopShareGateway(targetScope = null) {
    if (targetScope) {
        const entry = gwState.modeGateways.get(targetScope);
        if (!entry) return false;
        gwState.modeGateways.delete(targetScope);
        if (entry.server === gwState.gatewayServer) gwState.gatewayServer = null;
        for (const sock of entry.sockets) {
            try { sock.destroy(); } catch (_) {}
        }
        entry.sockets.clear();
        try { entry.server.closeAllConnections?.(); } catch (_) {}
        try { entry.server.close(); } catch (_) {}
        if (gwState.modeGateways.size === 0 && gwState.extraServers.size === 0 && !gwState.gatewayServer) {
            clearExpiryPruneTimer();
        }
        logTraffic(`[SHARE_GW:${targetScope}] Stopped`);
        return true;
    }
    clearExpiryPruneTimer();
    let stoppedAny = false;
    for (const [sc, entry] of Array.from(gwState.modeGateways.entries())) {
        gwState.modeGateways.delete(sc);
        for (const sock of entry.sockets) {
            try { sock.destroy(); } catch (_) {}
        }
        entry.sockets.clear();
        try { entry.server.closeAllConnections?.(); } catch (_) {}
        try { entry.server.close(); } catch (_) {}
        stoppedAny = true;
    }
    for (const sock of gwState.activeSockets) {
        try { sock.destroy(); } catch (_) {}
    }
    gwState.activeSockets.clear();
    for (const srv of Array.from(gwState.extraServers)) {
        gwState.extraServers.delete(srv);
        try { srv.closeAllConnections?.(); } catch (_) {}
        try { srv.close(); } catch (_) {}
        stoppedAny = true;
    }
    if (gwState.gatewayServer) {
        const srv = gwState.gatewayServer;
        gwState.gatewayServer = null;
        try { srv.closeAllConnections?.(); } catch (_) {}
        try { srv.close(); } catch (_) {}
        stoppedAny = true;
    }
    if (stoppedAny) logTraffic('[SHARE_GW] All gateway listeners stopped');
    return stoppedAny;
}


module.exports = {
    initPersistedServerConfig,
    initPersistedShares,
    resetSharesMemoryForTest,
    pruneExpiredShares,
    ensureShareGatewayRunning,
    stopShareGateway,
};
