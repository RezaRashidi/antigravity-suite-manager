'use strict';
/**
 * Scoped LAN Share Gateway for Antigravity App (modular facade + WebSocket upgrade relay).
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { logTraffic } = require('./bindings.js');
const { proxyFirewalledWebSocket } = require('./ws_proxy.js');

// Reset private submodules whenever top-level share_gateway.js is reloaded (e.g. test cache eviction).
for (const _sub of [
    './share_gateway_store.js',
    './share_gateway_persist.js',
    './share_gateway_firewall.js',
    './share_gateway_security.js',
    './share_gateway_html.js',
    './share_gateway_ops.js',
    './share_gateway_http.js',
]) {
    try { delete require.cache[require.resolve(_sub)]; } catch (_) {}
}

const {
    DEFAULT_SHARE_PORT,
    DEFAULT_CHAT_PORT,
    DEFAULT_FULL_PORT,
    DEFAULT_SERVER_PORT,
    gwState,
    setGatewayHandlers,
    sessionKeyOf,
    tokenHint,
    summarizeUserAgent,
    recordShareHistoryEvent,
    setLanguageServerAuthProvider,
    setBridgeLsAuth,
    getLanguageServerAuth,
    resolveUpstreamProtocol,
    resolveRealTitle,
} = require('./share_gateway_store.js');
const {
    initPersistedShares,
    resetSharesMemoryForTest,
    pruneExpiredShares,
    ensureShareGatewayRunning,
    stopShareGateway,
} = require('./share_gateway_persist.js');
const {
    evaluateRpcPermission,
    normalizeGatewayUrl,
    filterTrajectoriesObj,
    filterSummariesObj,
} = require('./share_gateway_firewall.js');
const {
    getLanInterfaces,
    getLanAddresses,
    getShareAccountOverride,
    registerLiveConnection,
    getEffectiveClientIp,
    isAllowedGatewayHostHeader,
    isSameOriginGatewayRequest,
    resolveAuthenticatedSession,
} = require('./share_gateway_security.js');
const {
    getServerConfig,
    revokeAllServerSessions,
    updateServerConfig,
    updateModePorts,
    createShare,
    updateShare,
    revokeShare,
    listShares,
    clearAllSharesForTest,
} = require('./share_gateway_ops.js');
const { handleGatewayRequest } = require('./share_gateway_http.js');

async function handleGatewayUpgrade(req, socket, head, options = {}) {
    const onEarlySockErr = () => { try { socket.destroy(); } catch (_) {} };
    if (socket && typeof socket.on === 'function') socket.on('error', onEarlySockErr);
    pruneExpiredShares();
    const modeScope = options.modeScope || 'any';
    const norm = normalizeGatewayUrl(req.url || '/');
    if (!norm) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    if (!isAllowedGatewayHostHeader(req, gwState.serverConfig.enabled && (modeScope === 'any' || modeScope === 'server'))) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    const authSess = resolveAuthenticatedSession(req, socket, modeScope);
    if (!authSess.ok) {
        socket.write(`HTTP/1.1 ${authSess.status === 401 ? '401 Unauthorized' : '403 Forbidden'}\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
    }
    const share = authSess.share;
    // Cross-Site WebSocket Hijacking (CSWSH) protection: require matching Origin / non-cross-site
    if (!isSameOriginGatewayRequest(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }
    const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
    if (!lsAuth || !lsAuth.port) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }

    // Route ConnectRPC WebSocket (/connect-websocket) through the RFC 6455 JSON RPC firewall proxy
    // for BOTH Single-Chat Guest (full RPC/UUID isolation over 1 multiplexed WS, preventing HTTP/1.1
    // 6-connection pool starvation) AND Full Access (ensuring valid server-side CSRF injection even
    // after browser refresh or mixed tabs, plus instant socket termination on revoke).
    const clientIp = getEffectiveClientIp(req, socket);
    const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
    let unregisterWs = null;
    const onWsConnected = (sock) => {
        const nowTs = Date.now();
        if (authSess.session) {
            authSess.session.lastIp = clientIp;
            authSess.session.lastSeenAt = nowTs;
            authSess.session.uaLabel = uaLabel || authSess.session.uaLabel;
            authSess.session.httpActiveUntil = 0;
        }
        if (!authSess.isServerSession && share) {
            share.lastIp = clientIp;
            share.lastActivityAt = nowTs;
        }
        unregisterWs = registerLiveConnection(sock, {
            ip: clientIp,
            ua: uaLabel,
            connectedAt: nowTs,
            shareToken: authSess.isServerSession ? '' : share.token,
            sessionId: authSess.session?.sessionId || '',
            isServerSession: authSess.isServerSession,
        });
        recordShareHistoryEvent({
            ts: nowTs,
            type: 'connected',
            targetType: authSess.isServerSession ? 'server' : 'share',
            scope: authSess.isServerSession ? 'server' : share.scope,
            tokenHint: authSess.isServerSession ? '' : tokenHint(share.token),
            sessionKey: sessionKeyOf(authSess.session?.sessionId),
            cascadeId: share.cascadeId || '',
            title: authSess.isServerSession
                ? (gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Mode')
                : resolveRealTitle(share.cascadeId, share.title, share.scope, options),
            username: authSess.isServerSession ? (authSess.session?.username || '') : '',
            ip: clientIp,
            ua: uaLabel,
            details: 'WebSocket connected',
        }, options);
    };
    const onWsClosed = () => {
        if (unregisterWs) unregisterWs();
    };

    const upProto = await resolveUpstreamProtocol(lsAuth, options);
    if (socket.destroyed) return;

    if (norm.pathname === '/connect-websocket') {
        proxyFirewalledWebSocket({
            req,
            clientSocket: socket,
            head,
            lsAuth,
            share,
            options: { ...options, upstreamProtocol: upProto },
            evaluateRpcPermission,
            filterTrajectoriesObj,
            filterSummariesObj,
            logTraffic,
            onOpen: onWsConnected,
            onClose: onWsClosed,
        });
        return;
    }

    // Non-RPC WebSockets (e.g. /voice/ws) are blocked in Single-Chat Guest sessions
    if (share.scope !== 'full') {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
    }

    if (share.wsSockets) share.wsSockets.add(socket);

    const rawUrl = norm.normalizedRawUrl || '/';
    const upPath = lsAuth.csrfToken && rawUrl.includes('guest-proxy-session')
        ? rawUrl.replace(/guest-proxy-session/g, encodeURIComponent(lsAuth.csrfToken))
        : rawUrl;

    const upSock = upProto === 'http:'
        ? net.connect({ host: '127.0.0.1', port: lsAuth.port })
        : tls.connect({ host: '127.0.0.1', port: lsAuth.port, rejectUnauthorized: false });

    const onConnect = () => {
        if (socket.destroyed) { try { upSock.destroy(); } catch (_) {} return; }
        onWsConnected(socket);
        const lines = [`GET ${upPath} HTTP/1.1`];
        for (const [k, v] of Object.entries(req.headers || {})) {
            const lk = k.toLowerCase();
            if (lk === 'host' || lk === 'origin' || lk === 'cookie' || lk === 'x-codeium-csrf-token') continue;
            if (Array.isArray(v)) {
                for (const item of v) lines.push(`${k}: ${String(item).replace(/[\r\n\0]/g, '')}`);
            } else if (v !== undefined) {
                lines.push(`${k}: ${String(v).replace(/[\r\n\0]/g, '')}`);
            }
        }
        lines.push(`Host: 127.0.0.1:${lsAuth.port}`);
        lines.push(`Origin: ${upProto}//127.0.0.1:${lsAuth.port}`);
        if (lsAuth.csrfToken) lines.push(`x-codeium-csrf-token: ${lsAuth.csrfToken}`);
        lines.push('', '');
        upSock.write(lines.join('\r\n'));
        if (head && head.length > 0) upSock.write(head);
        socket.pipe(upSock);
        upSock.pipe(socket);
    };

    if (upProto === 'http:') upSock.once('connect', onConnect);
    else upSock.once('secureConnect', onConnect);

    const onSockEnd = () => {
        onWsClosed();
        if (share.wsSockets) share.wsSockets.delete(socket);
        try { upSock.destroy(); } catch (_) {}
    };
    const onUpEnd = () => {
        onWsClosed();
        if (share.wsSockets) share.wsSockets.delete(socket);
        try { socket.destroy(); } catch (_) {}
    };
    upSock.on('error', onUpEnd);
    upSock.on('end', onUpEnd);
    if (socket && typeof socket.removeListener === 'function') socket.removeListener('error', onEarlySockErr);
    socket.on('error', onSockEnd);
    socket.on('end', onSockEnd);
    socket.on('close', onSockEnd);
    upSock.on('close', onUpEnd);
}


setGatewayHandlers({ handleGatewayRequest, handleGatewayUpgrade });

module.exports = {
    DEFAULT_SHARE_PORT,
    DEFAULT_CHAT_PORT,
    DEFAULT_FULL_PORT,
    DEFAULT_SERVER_PORT,
    setLanguageServerAuthProvider,
    setBridgeLsAuth,
    getLanguageServerAuth,
    initPersistedShares,
    resetSharesMemoryForTest,
    getServerConfig,
    updateServerConfig,
    updateModePorts,
    revokeAllServerSessions,
    getLanInterfaces,
    getLanAddresses,
    evaluateRpcPermission,
    getShareAccountOverride,
    ensureShareGatewayRunning,
    stopShareGateway,
    createShare,
    updateShare,
    revokeShare,
    listShares,
    clearAllSharesForTest,
    handleGatewayRequest,
};
