'use strict';
/**
 * Share & server-mode CRUD operations, session revocation, and LAN listing APIs.
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { logTraffic } = require('./bindings.js');
const { isValidEmailIdentifier } = require('./accounts.js');
const {
    DEFAULT_CHAT_PORT,
    DEFAULT_FULL_PORT,
    DEFAULT_SERVER_PORT,
    gwState,
    sessionKeyOf,
    tokenHint,
    formatDomainPublicUrl,
    recordShareHistoryEvent,
    getShareHistory,
    normalizeModePort,
    countSharesByScope,
    defaultServerConfig,
    isValidCascadeId,
    getLanguageServerAuth,
    deleteShareSessions,
    persistSharesSync,
    cancelScheduledPersistence,
    normalizeServerDomain,
    hashServerPassword,
    persistServerConfigSync,
    resolveRealTitle,
    closeShareSockets,
} = require('./share_gateway_store.js');
const {
    initPersistedServerConfig,
    initPersistedShares,
    pruneExpiredShares,
    ensureShareGatewayRunning,
    stopShareGateway,
} = require('./share_gateway_persist.js');
const {
    getLanInterfaces,
    getLanAddresses,
    buildConnectionSnapshot,
    sanitizeShareForClient,
} = require('./share_gateway_security.js');

function getServerConfig() {
    initPersistedServerConfig();
    const srvGw = gwState.modeGateways.get('server');
    const port = Number(gwState.serverConfig.port || srvGw?.port || gwState.modePorts.server || DEFAULT_SERVER_PORT);
    const domain = gwState.serverConfig.domain || '';
    const bindIp = gwState.serverConfig.bindIp || '0.0.0.0';
    const allIfaces = getLanInterfaces();
    const concreteIfaces = allIfaces.filter((x) => x.ip !== '0.0.0.0' && x.ip !== '127.0.0.1');
    const primaryConcrete = (bindIp !== '0.0.0.0') ? bindIp : (concreteIfaces[0]?.ip || '127.0.0.1');
    const directUrl = `http://${primaryConcrete}:${port}`;
    const publicUrl = formatDomainPublicUrl(domain) || directUrl;
    const urls = bindIp === '0.0.0.0'
        ? concreteIfaces.map((x) => ({ ip: x.ip, iface: x.iface, label: x.label, url: `http://${x.ip}:${port}` }))
        : [{ ip: bindIp, iface: '', label: bindIp, url: `http://${bindIp}:${port}` }];
    if (!urls.length) {
        urls.push({ ip: '127.0.0.1', iface: 'lo', label: '127.0.0.1 (Localhost)', url: `http://127.0.0.1:${port}` });
    }
    if (domain) {
        urls.unshift({ ip: domain, iface: 'nginx', label: `https://${domain} (Nginx)`, url: publicUrl });
    }
    const now = Date.now();
    const activeEntries = [];
    let firstIp = '';
    for (const s of gwState.serverSessions.values()) {
        if (!s || (s.expiresAt > 0 && now >= s.expiresAt)) continue;
        activeEntries.push(s);
        if (!firstIp && s.boundIp) firstIp = s.boundIp;
    }
    const snap = buildConnectionSnapshot(activeEntries, (m) => m.isServerSession, now);
    return {
        enabled: Boolean(gwState.serverConfig.enabled),
        running: Boolean(srvGw),
        username: gwState.serverConfig.username || 'admin',
        hasPassword: Boolean(gwState.serverConfig.passwordSalt && gwState.serverConfig.passwordHash),
        domain,
        bindIp,
        port,
        ttlMinutes: Number(gwState.serverConfig.ttlMinutes || 720),
        trustProxy: Boolean(gwState.serverConfig.trustProxy),
        strictDomainOnly: Boolean(gwState.serverConfig.strictDomainOnly),
        lockFirstDevice: Boolean(gwState.serverConfig.lockFirstDevice),
        activeSessions: activeEntries.length,
        boundIp: firstIp,
        isConnected: snap.isConnected,
        liveWsCount: snap.liveWsCount,
        connectedIps: snap.connectedIps,
        lastIp: snap.lastIp || firstIp,
        lastSeenAt: snap.lastSeenAt,
        sessions: snap.connections,
        directUrl,
        publicUrl,
        urls,
        updatedAt: gwState.serverConfig.updatedAt || 0,
    };
}

function revokeAllServerSessions(options = {}, targetSessionKey = '') {
    initPersistedServerConfig(options);
    let count = 0;
    const sk = String(targetSessionKey || '').trim();
    if (sk) {
        for (const [sid, sess] of gwState.serverSessions.entries()) {
            if (sessionKeyOf(sid) !== sk) continue;
            if (sess?.wsSockets) {
                for (const wsSock of sess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                sess.wsSockets.clear();
            }
            gwState.serverSessions.delete(sid);
            count += 1;
            recordShareHistoryEvent({
                type: 'revoked',
                targetType: 'server',
                scope: 'server',
                sessionKey: sk,
                title: gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Mode',
                username: sess?.username || gwState.serverConfig.username,
                ip: sess?.lastIp || sess?.boundIp || '',
                details: 'Session manually revoked',
            }, { ...options, deferPersist: true });
        }
    } else {
        count = gwState.serverSessions.size;
        for (const sess of gwState.serverSessions.values()) {
            if (sess?.wsSockets) {
                for (const wsSock of sess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                sess.wsSockets.clear();
            }
        }
        gwState.serverSessions.clear();
        const srvEntry = gwState.modeGateways.get('server');
        if (srvEntry && srvEntry.sockets) {
            for (const sock of [...srvEntry.sockets]) {
                try { sock.destroy(); } catch (_) {}
            }
            srvEntry.sockets.clear();
        }
        for (const sock of [...gwState.activeSockets]) {
            if (sock?._agyModeScope === 'server') {
                try { sock.destroy(); } catch (_) {}
                gwState.activeSockets.delete(sock);
            }
        }
        recordShareHistoryEvent({
            type: 'revoked',
            targetType: 'server',
            scope: 'server',
            title: gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Mode',
            username: gwState.serverConfig.username,
            details: `Terminated ${count} active session(s)`,
        }, { ...options, deferPersist: true });
    }
    persistServerConfigSync(options);
    persistSharesSync(options);
    logTraffic(`[SERVER_SESSIONS_REVOKED] count=${count} single=${Boolean(sk)}`);
    return { ok: true, revokedCount: count, server: getServerConfig() };
}

function updateServerConfig(patch = {}, options = {}) {
    initPersistedShares(options);
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : gwState.serverConfig.enabled;
    const nextUser = typeof patch.username === 'string' ? patch.username.trim() : gwState.serverConfig.username;
    if (!nextUser || nextUser.length < 2 || nextUser.length > 64 || !/^[A-Za-z0-9._@-]+$/.test(nextUser)) {
        return { ok: false, error: 'Username must be 2-64 safe characters (letters, digits, ., _, @, -)' };
    }
    const newPassword = typeof patch.password === 'string' ? patch.password : '';
    let nextSalt = gwState.serverConfig.passwordSalt;
    let nextHash = gwState.serverConfig.passwordHash;
    if (newPassword) {
        if (newPassword.length < 8) {
            return { ok: false, error: 'Server password must be at least 8 characters' };
        }
        const hashed = hashServerPassword(newPassword);
        nextSalt = hashed.salt;
        nextHash = hashed.hash;
    } else if (nextEnabled && (!nextSalt || !nextHash)) {
        return { ok: false, error: 'Please set a password (min 8 chars) before enabling Server Mode' };
    }

    let nextDomain = gwState.serverConfig.domain;
    if (patch.domain !== undefined) {
        const rawDom = String(patch.domain || '').trim();
        if (rawDom) {
            const normDom = normalizeServerDomain(rawDom);
            if (!normDom) return { ok: false, error: 'Invalid custom domain hostname' };
            nextDomain = normDom;
        } else {
            nextDomain = '';
        }
    }

    const nextPort = patch.port !== undefined
        ? normalizeModePort(patch.port, gwState.modePorts.server)
        : gwState.serverConfig.port;
    if (!options.skipServerStart && (nextPort === gwState.modePorts.chat || nextPort === gwState.modePorts.full)) {
        return { ok: false, error: `Port ${nextPort} is already assigned to ${nextPort === gwState.modePorts.chat ? 'Single Chat' : 'Full Access'} mode — each mode must have a separate port` };
    }

    const lanIps = getLanAddresses();
    let nextBindIp = gwState.serverConfig.bindIp || '0.0.0.0';
    if (typeof patch.bindIp === 'string' && patch.bindIp.trim()) {
        const cand = patch.bindIp.trim();
        if (cand === '0.0.0.0' || cand === '127.0.0.1' || lanIps.includes(cand)) nextBindIp = cand;
    }

    const nextTtl = patch.ttlMinutes !== undefined
        ? Math.max(15, Math.min(43200, Math.round(Number(patch.ttlMinutes) || 720)))
        : gwState.serverConfig.ttlMinutes;
    const nextTrustProxy = patch.trustProxy !== undefined ? Boolean(patch.trustProxy) : gwState.serverConfig.trustProxy;
    const nextStrictDomain = patch.strictDomainOnly !== undefined ? Boolean(patch.strictDomainOnly) : gwState.serverConfig.strictDomainOnly;
    const nextLockDevice = patch.lockFirstDevice !== undefined ? Boolean(patch.lockFirstDevice) : gwState.serverConfig.lockFirstDevice;

    const wasEnabled = gwState.serverConfig.enabled;
    const credsChanged = Boolean(newPassword) || nextUser !== gwState.serverConfig.username;
    const srvGw = gwState.modeGateways.get('server');
    const listenerChanged = !srvGw || srvGw.port !== nextPort || srvGw.host !== nextBindIp;

    gwState.serverConfig = {
        enabled: nextEnabled,
        username: nextUser,
        passwordSalt: nextSalt,
        passwordHash: nextHash,
        domain: nextDomain,
        bindIp: nextBindIp,
        port: nextPort,
        ttlMinutes: nextTtl,
        trustProxy: nextTrustProxy,
        strictDomainOnly: nextStrictDomain,
        lockFirstDevice: nextLockDevice,
        updatedAt: Date.now(),
    };
    if (!options.skipServerStart) {
        gwState.modePorts.server = nextPort;
    }

    if (!nextEnabled || credsChanged) {
        for (const sess of gwState.serverSessions.values()) {
            if (sess?.wsSockets) {
                for (const wsSock of sess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                sess.wsSockets.clear();
            }
        }
        gwState.serverSessions.clear();
        gwState.loginFailures.clear();
    }
    persistServerConfigSync(options);
    persistSharesSync(options);
    if (nextEnabled && (!wasEnabled || credsChanged || patch.domain !== undefined)) {
        recordShareHistoryEvent({
            type: 'created',
            targetType: 'server',
            scope: 'server',
            title: nextDomain ? `Server (${nextDomain})` : 'Server Mode',
            username: nextUser,
            ip: nextDomain || `${nextBindIp}:${nextPort}`,
            details: nextDomain ? `Configured for domain ${nextDomain}` : `Enabled on ${nextBindIp}:${nextPort}`,
        }, options);
    } else if (wasEnabled && !nextEnabled) {
        recordShareHistoryEvent({
            type: 'revoked',
            targetType: 'server',
            scope: 'server',
            title: 'Server Mode',
            username: nextUser,
            details: 'Server Mode disabled',
        }, options);
    }

    if (!options.skipServerStart) {
        if (nextEnabled) {
            if (srvGw && listenerChanged && !options.allowNewInstance) {
                stopShareGateway('server');
            }
            ensureShareGatewayRunning(nextPort, { ...options, modeScope: 'server', host: nextBindIp });
        } else if (wasEnabled || gwState.modeGateways.has('server')) {
            stopShareGateway('server');
        }
    }
    logTraffic(`[SERVER_MODE_CONFIG] enabled=${nextEnabled} user=${nextUser} domain=${nextDomain || 'none'} bind=${nextBindIp}:${nextPort} strict=${nextStrictDomain}`);
    return { ok: true, server: getServerConfig(), ports: { ...gwState.modePorts } };
}

function updateModePorts(patch = {}, options = {}) {
    initPersistedShares(options);
    const nextChat = patch.chat !== undefined ? normalizeModePort(patch.chat, gwState.modePorts.chat) : gwState.modePorts.chat;
    const nextFull = patch.full !== undefined ? normalizeModePort(patch.full, gwState.modePorts.full) : gwState.modePorts.full;
    const nextServer = patch.server !== undefined ? normalizeModePort(patch.server, gwState.modePorts.server) : gwState.modePorts.server;
    if (new Set([nextChat, nextFull, nextServer]).size !== 3) {
        return { ok: false, error: 'Single Chat, Full Access, and Server Mode must each use a unique port' };
    }
    const changed = {
        chat: nextChat !== gwState.modePorts.chat,
        full: nextFull !== gwState.modePorts.full,
        server: nextServer !== gwState.modePorts.server,
    };
    gwState.modePorts = { chat: nextChat, full: nextFull, server: nextServer };
    gwState.serverConfig.port = nextServer;
    persistSharesSync(options);
    persistServerConfigSync(options);
    if (!options.skipServerStart) {
        if (changed.chat && gwState.modeGateways.has('chat')) {
            ensureShareGatewayRunning(nextChat, { ...options, modeScope: 'chat' });
        }
        if (changed.full && gwState.modeGateways.has('full')) {
            ensureShareGatewayRunning(nextFull, { ...options, modeScope: 'full' });
        }
        if (changed.server && (gwState.serverConfig.enabled || gwState.modeGateways.has('server'))) {
            ensureShareGatewayRunning(nextServer, { ...options, modeScope: 'server', host: gwState.serverConfig.bindIp || '0.0.0.0' });
        }
    }
    logTraffic(`[MODE_PORTS_UPDATE] chat=${nextChat} full=${nextFull} server=${nextServer}`);
    return { ok: true, ports: { ...gwState.modePorts }, server: getServerConfig() };
}


function createShare(params = {}, options = {}) {
    pruneExpiredShares();
    const scope = params.scope === 'full' ? 'full' : 'chat';
    const cascadeId = String(params.cascadeId || '').trim();
    if (scope === 'chat' && !isValidCascadeId(cascadeId)) {
        return { ok: false, error: 'Valid cascadeId is required for Single Chat share' };
    }
    if (scope === 'full' && cascadeId && !isValidCascadeId(cascadeId)) {
        return { ok: false, error: 'Invalid cascadeId' };
    }
    const mode = scope === 'full' ? 'interactive' : (params.mode === 'readonly' ? 'readonly' : 'interactive');
    const allowFiles = scope === 'full' ? true : (params.allowFiles !== undefined ? Boolean(params.allowFiles) : true);
    const allowFileWrite = scope === 'full' ? true : (Boolean(params.allowFileWrite) && allowFiles && mode === 'interactive');
    const allowCommands = scope === 'full' ? true : (Boolean(params.allowCommands) && mode === 'interactive');
    const allowShare = scope === 'full' ? Boolean(params.allowShare) : false;
    const accountEmail = (typeof params.accountEmail === 'string' && isValidEmailIdentifier(params.accountEmail.trim()))
        ? params.accountEmail.trim()
        : '';
    const ttlMinutes = Math.max(0, Math.min(10080, Number(params.ttlMinutes ?? 60) || 0));
    const lanIps = getLanAddresses();
    const requestedIp = typeof params.lanIp === 'string' ? params.lanIp.trim() : '';
    const wantsDomain = Boolean(params.useDomain) || requestedIp === 'domain';
    const useDomain = Boolean(wantsDomain && gwState.serverConfig.domain);
    const lanIp = (requestedIp === '0.0.0.0' || (requestedIp && lanIps.includes(requestedIp)))
        ? requestedIp
        : (wantsDomain ? '127.0.0.1' : (lanIps.find((ip) => ip !== '0.0.0.0' && ip !== '127.0.0.1') || lanIps.find((ip) => ip !== '0.0.0.0') || '127.0.0.1'));

    const rawMaxViewers = params.maxViewers !== undefined ? Number(params.maxViewers) : (params.lockFirstDevice ? 1 : 0);
    const maxViewers = Number.isFinite(rawMaxViewers) ? Math.max(0, Math.min(100, Math.round(rawMaxViewers))) : 0;
    const oneTime = Boolean(params.oneTime);

    if (params.port !== undefined && !options.skipServerStart) {
        const reqPort = normalizeModePort(params.port, gwState.modePorts[scope]);
        for (const other of ['chat', 'full', 'server']) {
            if (other !== scope && gwState.modePorts[other] === reqPort) {
                return { ok: false, error: `Port ${reqPort} is already assigned to ${other} mode — choose a separate port` };
            }
        }
        gwState.modePorts[scope] = reqPort;
    }

    const token = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();
    const resolvedTitle = resolveRealTitle(cascadeId, params.title, scope, options);
    const share = {
        token,
        scope,
        cascadeId,
        title: resolvedTitle,
        mode,
        allowFiles,
        allowFileWrite,
        allowCommands,
        allowShare,
        accountEmail,
        lanIp,
        useDomain,
        maxViewers,
        oneTime,
        entryConsumed: false,
        entryConsumedAt: 0,
        createdAt: now,
        expiresAt: ttlMinutes > 0 ? now + ttlMinutes * 60000 : 0,
        lastIp: '',
        lastActivityAt: 0,
        revoked: false,
        viewers: new Set(),
        sessions: new Map(),
        wsSockets: new Set(),
    };
    gwState.shares.set(token, share);

    if (!options.skipServerStart) {
        ensureShareGatewayRunning(gwState.modePorts[scope], { ...options, modeScope: scope });
    }
    recordShareHistoryEvent({
        ts: now,
        type: 'created',
        targetType: 'share',
        scope,
        tokenHint: tokenHint(token),
        cascadeId,
        title: resolvedTitle,
        ip: useDomain ? gwState.serverConfig.domain : lanIp,
        expiresAt: share.expiresAt,
        details: scope === 'full' ? `Full Access (:${gwState.modePorts.full})` : `${mode} share (:${gwState.modePorts.chat})`,
    }, { ...options, deferPersist: true });
    persistSharesSync(options);
    logTraffic(`[SHARE_CREATE] scope=${scope} port=${gwState.modePorts[scope]} cascade=${cascadeId || 'all'} mode=${mode} files=${allowFiles} write=${allowFileWrite} cmds=${allowCommands} allowShare=${allowShare} acct=${accountEmail || 'inherit'} ip=${lanIp} domain=${useDomain} maxV=${maxViewers} oneTime=${oneTime}`);
    return { ok: true, share: sanitizeShareForClient(share, options), ports: { ...gwState.modePorts } };
}

function updateShare(token, patch = {}) {
    pruneExpiredShares();
    const sh = gwState.shares.get(String(token || '').trim());
    if (!sh || sh.revoked) return { ok: false, error: 'Share not found' };
    const prevMode = sh.mode;
    const prevFiles = sh.allowFiles;
    const prevWrite = sh.allowFileWrite;
    const prevCmds = sh.allowCommands;
    const prevAllowShare = Boolean(sh.allowShare);
    if (patch.mode === 'readonly' || patch.mode === 'interactive') sh.mode = patch.mode;
    if (typeof patch.allowFiles === 'boolean') sh.allowFiles = patch.allowFiles;
    if (typeof patch.allowFileWrite === 'boolean') sh.allowFileWrite = patch.allowFileWrite;
    if (typeof patch.allowCommands === 'boolean') sh.allowCommands = patch.allowCommands;
    if (sh.scope === 'full' && typeof patch.allowShare === 'boolean') sh.allowShare = patch.allowShare;
    if (sh.mode === 'readonly') {
        sh.allowFileWrite = false;
        sh.allowCommands = false;
    }
    if (!sh.allowFiles) sh.allowFileWrite = false;
    if (typeof patch.accountEmail === 'string') {
        const trimmed = patch.accountEmail.trim();
        sh.accountEmail = trimmed && isValidEmailIdentifier(trimmed) ? trimmed : '';
    }
    if (typeof patch.oneTime === 'boolean') {
        sh.oneTime = patch.oneTime;
    }
    if (patch.resetLock === true) {
        deleteShareSessions(sh);
        if (sh.viewers) sh.viewers.clear();
        sh.entryConsumed = false;
        sh.entryConsumedAt = 0;
        closeShareSockets(sh);
    }
    let viewersEvicted = false;
    if (patch.maxViewers !== undefined) {
        const mv = Number(patch.maxViewers);
        if (Number.isFinite(mv)) {
            sh.maxViewers = Math.max(0, Math.min(100, Math.round(mv)));
            if (sh.maxViewers > 0 && sh.sessions.size > sh.maxViewers) {
                const keep = Array.from(sh.sessions.entries()).slice(0, sh.maxViewers);
                const keepSet = new Set(keep.map(([k]) => k));
                for (const sid of Array.from(sh.sessions.keys())) {
                    if (!keepSet.has(sid)) {
                        sh.sessions.delete(sid);
                        gwState.sessions.delete(sid);
                        viewersEvicted = true;
                    }
                }
            }
        }
    }
    const downgraded = (
        viewersEvicted ||
        (prevMode === 'interactive' && sh.mode === 'readonly') ||
        (prevFiles && !sh.allowFiles) ||
        (prevWrite && !sh.allowFileWrite) ||
        (prevCmds && !sh.allowCommands) ||
        (prevAllowShare && !sh.allowShare)
    );
    if (downgraded) {
        // Force active streaming RPCs (e.g. terminal / file watchers) to reconnect under the stricter policy
        closeShareSockets(sh);
    }
    persistSharesSync();
    logTraffic(`[SHARE_UPDATE] token=...${sh.token.slice(-6)} mode=${sh.mode} files=${sh.allowFiles} write=${sh.allowFileWrite} cmds=${sh.allowCommands} allowShare=${sh.allowShare} acct=${sh.accountEmail || 'inherit'} maxV=${sh.maxViewers} oneTime=${sh.oneTime}`);
    return { ok: true, share: sanitizeShareForClient(sh) };
}

function revokeShare(token) {
    initPersistedShares();
    const t = String(token || '').trim();
    const sh = gwState.shares.get(t);
    if (!sh) return { ok: false, error: 'Share not found' };
    sh.revoked = true;
    closeShareSockets(sh);
    deleteShareSessions(sh);
    gwState.shares.delete(t);
    recordShareHistoryEvent({
        type: 'revoked',
        targetType: 'share',
        scope: sh.scope,
        tokenHint: tokenHint(t),
        cascadeId: sh.cascadeId,
        title: resolveRealTitle(sh.cascadeId, sh.title, sh.scope),
        ip: sh.lastIp || sh.lanIp,
        expiresAt: sh.expiresAt,
        details: 'Manually revoked',
    }, { deferPersist: true });
    persistSharesSync();
    logTraffic(`[SHARE_REVOKE] cascade=${sh.cascadeId} token=...${t.slice(-6)}`);
    const scCounts = countSharesByScope();
    if (scCounts[sh.scope] === 0 && gwState.modeGateways.has(sh.scope)) stopShareGateway(sh.scope);
    if (gwState.shares.size === 0 && !gwState.serverConfig.enabled && gwState.gatewayServer) stopShareGateway();
    return { ok: true, revoked: true, activeCount: gwState.shares.size };
}

function listShares(cascadeIdFilter = '', options = {}) {
    pruneExpiredShares();
    const out = [];
    let limitedCount = 0;
    let fullCount = 0;
    for (const sh of gwState.shares.values()) {
        if (sh.scope === 'full') fullCount += 1;
        else limitedCount += 1;
        if (cascadeIdFilter && sh.cascadeId !== cascadeIdFilter) continue;
        out.push(sanitizeShareForClient(sh, options));
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    const lsAuth = getLanguageServerAuth();
    const lanInterfaces = getLanInterfaces();
    const activeCid = String(options.activeCascadeId || '').trim();
    const activeTitle = (activeCid && isValidCascadeId(activeCid)) ? resolveRealTitle(activeCid, '', 'chat', options) : '';
    return {
        ok: true,
        shares: out,
        history: getShareHistory(200),
        counts: { total: limitedCount + fullCount, limited: limitedCount, full: fullCount, server: gwState.serverConfig.enabled ? 1 : 0 },
        lanIps: lanInterfaces.map((x) => x.ip),
        lanInterfaces,
        serverDomain: gwState.serverConfig.domain || '',
        activeTitle,
        port: gwState.modePorts.chat,
        ports: { ...gwState.modePorts },
        runningModes: {
            chat: gwState.modeGateways.has('chat'),
            full: gwState.modeGateways.has('full'),
            server: gwState.modeGateways.has('server'),
        },
        running: gwState.modeGateways.size > 0 || Boolean(gwState.gatewayServer),
        lsConnected: Boolean(lsAuth && lsAuth.port > 0),
    };
}

function clearAllSharesForTest() {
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
    gwState.activeSharesFile = '';
    gwState.activeServerConfigFile = '';
    gwState.modePorts = { chat: DEFAULT_CHAT_PORT, full: DEFAULT_FULL_PORT, server: DEFAULT_SERVER_PORT };
    gwState.serverConfig = defaultServerConfig();
    gwState.bridgeLsAuth = null;
    stopShareGateway();
}


module.exports = {
    getServerConfig,
    revokeAllServerSessions,
    updateServerConfig,
    updateModePorts,
    createShare,
    updateShare,
    revokeShare,
    listShares,
    clearAllSharesForTest,
};
