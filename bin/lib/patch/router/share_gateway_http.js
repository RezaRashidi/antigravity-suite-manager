'use strict';
/**
 * HTTP request dispatcher for Share Gateway (login, /s/<token>, ConnectRPC firewall, API proxy).
 */
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const path = require('path');
const { logTraffic } = require('./bindings.js');
const {
    MAX_RPC_BODY_BYTES,
    MAX_VIEWERS_PER_SHARE,
    MAX_SESSIONS_PER_SHARE,
    MAX_SERVER_SESSIONS,
    ACTIVE_CONN_HTTP_WINDOW_MS,
    gwState,
    sessionKeyOf,
    tokenHint,
    summarizeUserAgent,
    recordShareHistoryEvent,
    getLanguageServerAuth,
    hashUserAgent,
    persistSharesSync,
    schedulePersistShares,
    verifyServerPassword,
    safeTimingEqual,
    persistServerConfigSync,
    safeDecodeUriComponent,
    parseCookies,
    resolveRealTitle,
    renderEntryBlockedHtml,
    isProtocolMismatchError,
    invalidateUpstreamProtocol,
    resolveUpstreamProtocol,
} = require('./share_gateway_store.js');

const MAX_BUFFERED_UPSTREAM_BYTES = 16 * 1024 * 1024;
const GATEWAY_HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' ws: wss:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

function extractConnectGetMessageBuf(effectiveInputUrl) {
    try {
        const u = new URL(effectiveInputUrl, 'http://127.0.0.1');
        if (u.searchParams.has('message')) {
            const msg = u.searchParams.get('message') || '';
            const isB64 = u.searchParams.get('base64') === '1' || u.searchParams.get('base64') === 'true';
            const enc = String(u.searchParams.get('encoding') || '').toLowerCase();
            if (isB64) {
                const normB64 = msg.replace(/-/g, '+').replace(/_/g, '/');
                return Buffer.from(normB64, 'base64');
            }
            if (enc === 'proto' && /^[A-Za-z0-9+/=_-]+$/.test(msg) && msg.length >= 4) {
                return Buffer.from(msg.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
            }
            return Buffer.from(msg, 'utf8');
        }
        if (u.search && u.search.length > 1) {
            return Buffer.from(safeDecodeUriComponent(u.search.slice(1)), 'utf8');
        }
    } catch (_) {}
    return Buffer.alloc(0);
}
const { pruneExpiredShares } = require('./share_gateway_persist.js');
const {
    CONNECT_RPC_PATH_RE,
    normalizeGatewayUrl,
    evaluateRpcPermission,
    isBlockedGuestPagePath,
    filterTrajectoriesJson,
    filterSummariesJson,
} = require('./share_gateway_firewall.js');
const {
    isSocketAllowedForShare,
    mintLsBootstrapToken,
    isEntryRateLimited,
    recordEntryFailure,
    getEffectiveClientIp,
    isRequestOverHttps,
    isAllowedGatewayHostHeader,
    isSameOriginGatewayRequest,
    isSameOriginGatewayMutationAllowed,
    resolveAuthenticatedSession,
    isEntryPrefetchRequest,
    listShareAccountsSafe,
    checkServerLoginRateLimit,
    recordServerLoginFailure,
    clearServerLoginFailures,
    normalizeLoginNextPath,
} = require('./share_gateway_security.js');
const {
    sanitizeHtmlHeadForBrowser,
    isRemoteBrowserClient,
    serveSuiteAsset,
    proxyToLocalRouter,
    buildGuestInjectScript,
    renderServerLoginHtml,
} = require('./share_gateway_html.js');
const {
    getServerConfig,
    revokeAllServerSessions,
    updateServerConfig,
    updateModePorts,
    createShare,
    updateShare,
    revokeShare,
    listShares,
} = require('./share_gateway_ops.js');

function handleGatewayShareApi(req, res, pathname, effectiveInputUrl, share, options = {}) {
    if (pathname === '/api/share/register-ls') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Forbidden route on share gateway' }));
    }
    const isServerCfgRoute = pathname.startsWith('/api/share/server/');
    if (isServerCfgRoute && !share.isServerSession) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Server configuration is restricted to Server Mode admin sessions' }));
    }
    if (!isServerCfgRoute && !share.allowShare) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Share management is disabled for this Full Access link' }));
    }
    if (!isSameOriginGatewayRequest(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin share request' }));
    }
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.on('data', (c) => {
        if (aborted) return;
        bytes += c.length;
        if (bytes > 1024 * 1024) {
            aborted = true;
            if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"error":"Payload too large"}'); }
            req.destroy();
            return;
        }
        chunks.push(c);
    });
    req.on('end', () => {
        if (aborted) return;
        try {
            const bodyStr = Buffer.concat(chunks).toString('utf8');
            if (pathname.startsWith('/api/share/server/config') && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: true, server: getServerConfig(), counts: listShares().counts }));
            }
            if (pathname.startsWith('/api/share/server/update') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = updateServerConfig(payload, options);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/server/revoke-sessions') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = revokeAllServerSessions(options, payload.sessionKey || '');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/list') && req.method === 'GET') {
                let cid = '', activeCid = '';
                try {
                    const u = new URL(effectiveInputUrl, 'http://127.0.0.1');
                    cid = u.searchParams.get('cascadeId') || '';
                    activeCid = u.searchParams.get('activeCascadeId') || '';
                } catch (_) {}
                const out = listShares(cid, { activeCascadeId: activeCid, ...options, callerShare: share });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({
                    ...out,
                    ...(share.isServerSession ? { server: getServerConfig() } : {}),
                    accounts: listShareAccountsSafe(),
                }));
            }
            if (pathname.startsWith('/api/share/create') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = createShare(payload, { ...options, allowNewInstance: false });
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/update') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = updateShare(payload.token, payload);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/revoke') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = revokeShare(payload.token);
                res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            if (pathname.startsWith('/api/share/ports') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                if (!share.isServerSession && payload.server !== undefined) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ ok: false, error: 'Server port configuration requires Server Mode admin session' }));
                }
                const out = updateModePorts(payload, { ...options, allowNewInstance: false });
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(out));
            }
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'share api error' }));
        }
    });
}

function handleGatewayRequest(req, res, options = {}) {
    pruneExpiredShares();
    const modeScope = options.modeScope || 'any';
    const rawUrl = req.url || '/';
    const norm = normalizeGatewayUrl(rawUrl);
    if (!norm) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        return res.end('Bad Request');
    }
    const pathname = norm.pathname;
    const effectiveInputUrl = norm.normalizedRawUrl;
    const overHttps = isRequestOverHttps(req);

    if (pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok' }));
    }

    if (!isAllowedGatewayHostHeader(req, gwState.serverConfig.enabled && (modeScope === 'server' || !pathname.startsWith('/s/')))) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden: untrusted Host header');
    }

    // 0. Server Mode Auth Endpoints (/_auth/login, /_auth/logout)
    if (pathname === '/_auth/login') {
        if (!gwState.serverConfig.enabled || (modeScope !== 'any' && modeScope !== 'server')) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Server Mode is not active on this port');
        }
        let nextRaw = '/';
        try { nextRaw = new URL(effectiveInputUrl, 'http://127.0.0.1').searchParams.get('next') || '/'; } catch (_) {}
        const nextPath = normalizeLoginNextPath(nextRaw);
        if (req.method === 'GET' || req.method === 'HEAD') {
            const curAuth = resolveAuthenticatedSession(req, req.socket);
            if (curAuth.ok && curAuth.isServerSession) {
                res.writeHead(302, { Location: nextPath, 'Cache-Control': 'no-store' });
                return res.end();
            }
            const hdrs = {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Frame-Options': 'DENY',
                'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'no-referrer',
                'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
            };
            if (overHttps) hdrs['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
            res.writeHead(200, hdrs);
            return res.end(req.method === 'HEAD' ? undefined : renderServerLoginHtml(nextPath, gwState.serverConfig.domain));
        }
        if (req.method === 'POST') {
            if (!isSameOriginGatewayRequest(req)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin login request' }));
            }
            const chunks = [];
            let bytes = 0;
            let aborted = false;
            req.on('data', (c) => {
                if (aborted) return;
                bytes += c.length;
                if (bytes > 16384) {
                    aborted = true;
                    if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"ok":false,"error":"Payload too large"}'); }
                    req.destroy();
                    return;
                }
                chunks.push(c);
            });
            req.on('end', () => {
                if (aborted) return;
                let username = '';
                let password = '';
                let bodyNext = nextPath;
                const rawBody = Buffer.concat(chunks).toString('utf8');
                const ct = String(req.headers['content-type'] || '').toLowerCase();
                try {
                    if (ct.includes('application/x-www-form-urlencoded')) {
                        const qs = new URLSearchParams(rawBody);
                        username = String(qs.get('username') || '').trim();
                        password = String(qs.get('password') || '');
                        bodyNext = normalizeLoginNextPath(qs.get('next') || nextPath);
                    } else {
                        const parsed = rawBody ? JSON.parse(rawBody) : {};
                        username = String(parsed.username || '').trim();
                        password = String(parsed.password || '');
                        bodyNext = normalizeLoginNextPath(parsed.next || nextPath);
                    }
                } catch (_) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ ok: false, error: 'Malformed login request' }));
                }

                const clientIp = getEffectiveClientIp(req, req.socket);
                if (checkServerLoginRateLimit(clientIp, username)) {
                    logTraffic(`[SERVER_AUTH_LOCKOUT] ip=${clientIp} user=${username.slice(0, 24)}`);
                    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '600', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({ ok: false, error: 'Too many failed login attempts. Try again later.' }));
                }

                const userOk = safeTimingEqual(username, gwState.serverConfig.username);
                const passOk = verifyServerPassword(password, gwState.serverConfig.passwordSalt, gwState.serverConfig.passwordHash);
                if (!userOk || !passOk) {
                    recordServerLoginFailure(clientIp, username);
                    logTraffic(`[SERVER_AUTH_FAIL] ip=${clientIp}`);
                    if (ct.includes('application/x-www-form-urlencoded')) {
                        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                        return res.end(renderServerLoginHtml(bodyNext, gwState.serverConfig.domain, 'Invalid username or password.'));
                    }
                    res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({ ok: false, error: 'Invalid username or password.' }));
                }

                const uaHash = hashUserAgent(req.headers?.['user-agent'] || '');
                if (gwState.serverConfig.lockFirstDevice && gwState.serverSessions.size >= 1) {
                    const existing = gwState.serverSessions.values().next().value;
                    if (existing && (existing.boundIp !== clientIp || existing.uaHash !== uaHash)) {
                        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                        return res.end(JSON.stringify({ ok: false, error: 'Server access is currently locked to another active device.' }));
                    }
                }

                clearServerLoginFailures(clientIp, username);
                const now = Date.now();
                for (const [k, s] of gwState.serverSessions.entries()) {
                    if (!s || (s.expiresAt > 0 && now >= s.expiresAt)) {
                        if (s?.wsSockets) {
                            for (const wsSock of s.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                            s.wsSockets.clear();
                        }
                        gwState.serverSessions.delete(k);
                    }
                }
                while (gwState.serverSessions.size >= MAX_SERVER_SESSIONS) {
                    let oldestKey = null;
                    let oldestTs = Infinity;
                    for (const [k, s] of gwState.serverSessions.entries()) {
                        const ts = Number(s?.lastSeenAt || s?.createdAt || 0);
                        if (ts < oldestTs) { oldestTs = ts; oldestKey = k; }
                    }
                    if (!oldestKey) break;
                    const evicted = gwState.serverSessions.get(oldestKey);
                    if (evicted?.wsSockets) {
                        for (const wsSock of evicted.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                        evicted.wsSockets.clear();
                    }
                    gwState.serverSessions.delete(oldestKey);
                }
                const srvSid = crypto.randomBytes(32).toString('base64url');
                const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
                const expiresAt = gwState.serverConfig.ttlMinutes > 0 ? now + gwState.serverConfig.ttlMinutes * 60000 : 0;
                gwState.serverSessions.set(srvSid, {
                    sessionId: srvSid,
                    username: gwState.serverConfig.username,
                    boundIp: clientIp,
                    uaHash,
                    uaLabel,
                    lastIp: clientIp,
                    lastSeenAt: now,
                    httpActiveUntil: now + ACTIVE_CONN_HTTP_WINDOW_MS,
                    wsSockets: new Set(),
                    createdAt: now,
                    expiresAt,
                });
                persistServerConfigSync(options);
                recordShareHistoryEvent({
                    ts: now,
                    type: 'connected',
                    targetType: 'server',
                    scope: 'server',
                    sessionKey: sessionKeyOf(srvSid),
                    title: gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Mode',
                    username: gwState.serverConfig.username,
                    ip: clientIp,
                    ua: uaLabel,
                    expiresAt,
                    details: 'Signed in via /_auth/login',
                }, options);
                logTraffic(`[SERVER_AUTH_OK] user=${gwState.serverConfig.username} ip=${clientIp} https=${overHttps}`);

                const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
                void mintLsBootstrapToken(lsAuth, options).then((bootTok) => {
                    const dest = bootTok ? `${bodyNext}#t=${encodeURIComponent(bootTok)}` : bodyNext;
                    const cookieStr = `agy_srv_sid=${encodeURIComponent(srvSid)}; Path=/; HttpOnly; SameSite=Lax${overHttps ? '; Secure' : ''}`;
                    if (ct.includes('application/x-www-form-urlencoded')) {
                        res.writeHead(302, { 'Set-Cookie': cookieStr, Location: dest, 'Cache-Control': 'no-store' });
                        return res.end();
                    }
                    res.writeHead(200, { 'Set-Cookie': cookieStr, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                    return res.end(JSON.stringify({ ok: true, redirect: dest }));
                });
            });
            return;
        }
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        return res.end('Method Not Allowed');
    }

    if (pathname === '/_auth/logout' && req.method === 'POST') {
        if (modeScope !== 'any' && modeScope !== 'server') {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Not Found');
        }
        if (!isSameOriginGatewayRequest(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Forbidden cross-origin logout request' }));
        }
        const cookies = parseCookies(req.headers.cookie || '');
        const srvSid = cookies.agy_srv_sid || '';
        const removedSess = srvSid ? gwState.serverSessions.get(srvSid) : null;
        if (srvSid && gwState.serverSessions.delete(srvSid)) {
            if (removedSess?.wsSockets) {
                for (const wsSock of removedSess.wsSockets) { try { wsSock.destroy(); } catch (_) {} }
                removedSess.wsSockets.clear();
            }
            persistServerConfigSync(options);
            recordShareHistoryEvent({
                type: 'revoked',
                targetType: 'server',
                scope: 'server',
                sessionKey: sessionKeyOf(srvSid),
                title: gwState.serverConfig.domain ? `Server (${gwState.serverConfig.domain})` : 'Server Mode',
                username: removedSess?.username || gwState.serverConfig.username,
                ip: getEffectiveClientIp(req, req.socket),
                details: 'Signed out',
            }, options);
        }
        const clearCookie = `agy_srv_sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${overHttps ? '; Secure' : ''}`;
        res.writeHead(200, { 'Set-Cookie': clearCookie, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, redirect: '/_auth/login' }));
    }

    // 1. Entry link: GET /s/<token> -> set HttpOnly bound session cookie & redirect to /c/<cascadeId>
    if (pathname.startsWith('/s/')) {
        if (modeScope === 'server') {
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Server Mode Port', 'Share /s/ links are disabled on the Server Mode port. Open Server Mode at /_auth/login.'));
        }
        const clientIp = getEffectiveClientIp(req, req.socket) || 'guest';
        if (isEntryRateLimited(clientIp)) {
            res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
            return res.end('Too Many Requests');
        }
        const token = (pathname.slice(3).split('/')[0] || '').trim();
        const share = gwState.shares.get(token);
        if (!share || share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
            recordEntryFailure(clientIp);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Share Link Expired or Revoked', 'Ask the host to generate a new Antigravity chat share link.'));
        }
        if (modeScope !== 'any' && share.scope !== modeScope) {
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Wrong Share Mode Port', `This port only serves ${modeScope} share links.`));
        }
        if (!isSocketAllowedForShare(req.socket, share)) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            return res.end('Forbidden: share is restricted to a different network interface.');
        }
        // Do not let HEAD probes or browser link-prefetch burn One-Time links or claim the 1-device slot
        if (isEntryPrefetchRequest(req)) {
            res.writeHead(204, { 'Cache-Control': 'no-store' });
            return res.end();
        }
        // One-Time Entry check: once redeemed once, /s/<token> can never be redeemed again
        if (share.oneTime && share.entryConsumed) {
            logTraffic(`[SHARE_ENTRY_DENY] reason=one_time_consumed token=...${token.slice(-6)} ip=${clientIp}`);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('One-Time Share Link Already Used', 'This share link was configured for one-time entry and has already been opened.'));
        }

        const existingCookies = parseCookies(req.headers.cookie || '');
        const cookieName = modeScope === 'chat' ? 'agy_chat_sid' : (modeScope === 'full' ? 'agy_full_sid' : 'agy_share_sid');
        const existingSid = existingCookies[cookieName] || existingCookies.agy_share_sid || '';
        const existingSess = existingSid ? gwState.sessions.get(existingSid) : null;
        const uaHash = hashUserAgent(req.headers?.['user-agent'] || '');
        const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
        const isSameExistingViewer = Boolean(
            existingSess &&
            existingSess.shareToken === token &&
            (!existingSess.boundIp || existingSess.boundIp === clientIp) &&
            (share.maxViewers !== 1 || !existingSess.uaHash || existingSess.uaHash === uaHash)
        );

        // Device / Guest Count Lock: reject new devices once maxViewers active sessions exist
        if (share.maxViewers > 0 && share.sessions.size >= share.maxViewers && !isSameExistingViewer) {
            logTraffic(`[SHARE_ENTRY_DENY] reason=max_viewers_${share.maxViewers} token=...${token.slice(-6)} ip=${clientIp}`);
            res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            return res.end(renderEntryBlockedHtml('Share Locked to First Device', 'This share link has already been claimed by another device and cannot be opened elsewhere.'));
        }

        const now = Date.now();
        let sidToSet = isSameExistingViewer ? existingSess.sessionId : '';
        if (!sidToSet) {
            if (share.maxViewers === 0) {
                while (share.sessions.size >= MAX_SESSIONS_PER_SHARE) {
                    let oldestSid = null;
                    let oldestTs = Infinity;
                    for (const [k, s] of share.sessions.entries()) {
                        const ts = Number(s?.lastSeenAt || s?.createdAt || 0);
                        if (ts < oldestTs) { oldestTs = ts; oldestSid = k; }
                    }
                    if (!oldestSid) break;
                    share.sessions.delete(oldestSid);
                    gwState.sessions.delete(oldestSid);
                }
            }
            sidToSet = crypto.randomBytes(24).toString('base64url');
            const sessObj = {
                sessionId: sidToSet,
                shareToken: token,
                boundIp: clientIp,
                uaHash,
                uaLabel,
                lastIp: clientIp,
                lastSeenAt: now,
                httpActiveUntil: now + ACTIVE_CONN_HTTP_WINDOW_MS,
                createdAt: now,
            };
            gwState.sessions.set(sidToSet, sessObj);
            share.sessions.set(sidToSet, sessObj);
        } else {
            existingSess.lastIp = clientIp;
            existingSess.uaLabel = uaLabel || existingSess.uaLabel;
            existingSess.lastSeenAt = now;
            existingSess.httpActiveUntil = now + ACTIVE_CONN_HTTP_WINDOW_MS;
        }
        share.lastIp = clientIp;
        share.lastActivityAt = now;
        if (share.oneTime) {
            share.entryConsumed = true;
            share.entryConsumedAt = now;
        }
        if (share.viewers.size < MAX_VIEWERS_PER_SHARE) {
            share.viewers.add(clientIp);
        }
        recordShareHistoryEvent({
            ts: now,
            type: 'connected',
            targetType: 'share',
            scope: share.scope,
            tokenHint: tokenHint(token),
            sessionKey: sessionKeyOf(sidToSet),
            cascadeId: share.cascadeId,
            title: resolveRealTitle(share.cascadeId, share.title, share.scope, options),
            ip: clientIp,
            ua: uaLabel,
            details: 'Opened via /s/ link',
        }, { ...options, deferPersist: true });
        if (share.oneTime || share.maxViewers > 0) {
            persistSharesSync(options);
        } else {
            schedulePersistShares(options);
        }
        const dest = share.scope === 'full'
            ? (share.cascadeId ? `/c/${encodeURIComponent(share.cascadeId)}` : '/')
            : `/c/${encodeURIComponent(share.cascadeId)}`;
        const cookieNameOut = modeScope === 'chat' ? 'agy_chat_sid' : (modeScope === 'full' ? 'agy_full_sid' : 'agy_share_sid');
        const finishRedirect = (bootTok) => {
            const loc = (share.scope === 'full' && bootTok) ? `${dest}#t=${encodeURIComponent(bootTok)}` : dest;
            res.writeHead(302, {
                'Set-Cookie': `${cookieNameOut}=${encodeURIComponent(sidToSet)}; Path=/; HttpOnly; SameSite=Lax${overHttps ? '; Secure' : ''}`,
                'Location': loc,
                'Cache-Control': 'no-store',
                'Referrer-Policy': 'no-referrer',
            });
            res.end();
        };
        if (share.scope === 'full') {
            const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
            void mintLsBootstrapToken(lsAuth, options).then(finishRedirect);
            return;
        }
        return finishRedirect('');
    }

    // 2. Authenticate bound session cookie on all subsequent requests (strictly cookie-only, no URL query token)
    const isRpc = CONNECT_RPC_PATH_RE.test(pathname);
    const authSess = resolveAuthenticatedSession(req, req.socket, modeScope);
    if (!authSess.ok) {
        const wantsHtml = gwState.serverConfig.enabled &&
            (modeScope === 'any' || modeScope === 'server') &&
            authSess.status === 401 &&
            req.method === 'GET' &&
            !isRpc &&
            !pathname.startsWith('/api/') &&
            !pathname.startsWith('/_suite/') &&
            !pathname.startsWith('/_auth/') &&
            String(req.headers?.accept || '').toLowerCase().includes('text/html');
        if (wantsHtml) {
            const nextSafe = normalizeLoginNextPath(effectiveInputUrl);
            const loc = nextSafe === '/' ? '/_auth/login' : `/_auth/login?next=${encodeURIComponent(nextSafe)}`;
            res.writeHead(302, { Location: loc, 'Cache-Control': 'no-store' });
            return res.end();
        }
        res.writeHead(authSess.status, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: authSess.error }));
    }
    const share = authSess.share;
    if (authSess.session) {
        const clientIp = getEffectiveClientIp(req, req.socket);
        const uaLabel = summarizeUserAgent(req.headers?.['user-agent'] || '');
        const nowTs = Date.now();
        authSess.session.lastIp = clientIp;
        authSess.session.lastSeenAt = nowTs;
        authSess.session.uaLabel = uaLabel || authSess.session.uaLabel;
        if (!pathname.startsWith('/api/share/list')) {
            authSess.session.httpActiveUntil = nowTs + ACTIVE_CONN_HTTP_WINDOW_MS;
        }
        if (!authSess.isServerSession && share) {
            share.lastIp = clientIp;
            share.lastActivityAt = nowTs;
        }
    }

    // Enforce same-origin check on all state-changing requests (CSRF protection)
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        if (!isSameOriginGatewayMutationAllowed(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden cross-origin request on share gateway' }));
        }
    }

    // 2b. Serve authenticated Suite patch assets (RTL for all; Multi-Account & Experiments UI for Full Access only)
    if (pathname.startsWith('/_suite/')) {
        return serveSuiteAsset(pathname, share, res, req);
    }

    // 3. Route enforcement (Full Access allows all LS routes + authenticated local router API; Single Chat locks strictly to 1 chat)
    const normPath = pathname.replace(/\/+/g, '/').replace(/\/+$/, '') || '/';
    const matchesPrefix = (p, prefix) => p === prefix || p.startsWith(prefix + '/');
    if (share.scope === 'full') {
        if (matchesPrefix(normPath, '/auth/mint')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden route on share gateway' }));
        }
        if (matchesPrefix(normPath, '/api/turbo') || matchesPrefix(normPath, '/api/updater')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden: Turbo and Updater routes require direct local loopback access' }));
        }
        if (matchesPrefix(normPath, '/api/share')) {
            return handleGatewayShareApi(req, res, normPath, effectiveInputUrl, share, options);
        }
        if (matchesPrefix(normPath, '/api/multi-account') || matchesPrefix(normPath, '/api/usage') || matchesPrefix(normPath, '/api/experiments')) {
            if (!isSameOriginGatewayMutationAllowed(req)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Forbidden cross-origin request on local router proxy' }));
            }
            const isAdminOnlyRoute = matchesPrefix(normPath, '/api/multi-account/proxy-config')
                || matchesPrefix(normPath, '/api/multi-account/proxy-test')
                || matchesPrefix(normPath, '/api/multi-account/proxy-scan')
                || matchesPrefix(normPath, '/api/multi-account/proxy-status')
                || matchesPrefix(normPath, '/api/multi-account/remove')
                || matchesPrefix(normPath, '/api/multi-account/add-provider')
                || matchesPrefix(normPath, '/api/multi-account/native-gemini-key')
                || matchesPrefix(normPath, '/api/multi-account/provider-context')
                || matchesPrefix(normPath, '/api/multi-account/ls-restart')
                || matchesPrefix(normPath, '/api/multi-account/set-primary')
                || matchesPrefix(normPath, '/api/multi-account/reorder')
                || matchesPrefix(normPath, '/api/multi-account/set-shared')
                || matchesPrefix(normPath, '/api/multi-account/set-active')
                || matchesPrefix(normPath, '/api/multi-account/smart-switch')
                || matchesPrefix(normPath, '/api/multi-account/errors')
                || matchesPrefix(normPath, '/api/multi-account/events')
                || normPath.startsWith('/api/multi-account/codex-')
                || normPath.startsWith('/api/multi-account/login')
                || matchesPrefix(normPath, '/api/usage/audit')
                || matchesPrefix(normPath, '/api/usage/search')
                || matchesPrefix(normPath, '/api/usage/abort-stream')
                || (matchesPrefix(normPath, '/api/multi-account/failover-policy') && req.method === 'POST')
                || (matchesPrefix(normPath, '/api/experiments') && req.method === 'POST');
            if (isAdminOnlyRoute && !share.isServerSession) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Forbidden: host administration route requires Server Mode session' }));
            }
            return proxyToLocalRouter(req, res, effectiveInputUrl, share);
        }
    } else {
        if (isBlockedGuestPagePath(pathname, share)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden route in guest share session' }));
        }
        if (req.method !== 'GET' && req.method !== 'HEAD' && !isRpc) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden non-RPC method in guest share session' }));
        }
        if (pathname.startsWith('/c/') || pathname.startsWith('/chat/')) {
            const prefixLen = pathname.startsWith('/c/') ? 3 : 6;
            const requestedId = (pathname.slice(prefixLen).split('/')[0] || '');
            if (requestedId && requestedId !== share.cascadeId) {
                res.writeHead(403, { 'Content-Type': 'text/plain' });
                return res.end('Forbidden: access is restricted to the shared conversation only.');
            }
        }
    }

    const lsAuth = options.lsAuthOverride || getLanguageServerAuth();
    if (!lsAuth || !lsAuth.port) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Antigravity Language Server is not running' }));
    }
    const bodyChunks = [];
    let bodyBytes = 0;
    let aborted = false;

    req.on('data', (c) => {
        if (aborted) return;
        bodyBytes += c.length;
        if (bodyBytes > MAX_RPC_BODY_BYTES) {
            aborted = true;
            if (!res.headersSent) {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Payload too large' }));
            }
            req.destroy();
            return;
        }
        bodyChunks.push(c);
    });

    req.on('end', () => {
        if (aborted) return;
        const bodyBuf = Buffer.concat(bodyChunks);

        let rpcDecision = null;
        if (isRpc) {
            const rpcCheckBuf = (bodyBuf.length === 0 && (req.method === 'GET' || req.method === 'HEAD') && norm.search)
                ? extractConnectGetMessageBuf(effectiveInputUrl)
                : bodyBuf;
            rpcDecision = evaluateRpcPermission(pathname, rpcCheckBuf, share);
            if (!rpcDecision.allowed) {
                logTraffic(`[SHARE_BLOCK] token=...${share.token.slice(-6)} path=${pathname} reason=${rpcDecision.reason}`);
                res.writeHead(rpcDecision.status || 403, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ code: 'permission_denied', message: `Blocked by share policy (${rpcDecision.reason})` }));
            }
            if (rpcDecision.emptySafeResponse) {
                const ct = String(req.headers['content-type'] || '').toLowerCase();
                if (ct.includes('json')) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    return res.end('{}');
                }
                res.writeHead(200, { 'Content-Type': 'application/proto' });
                return res.end(Buffer.alloc(0));
            }
        }

        const dispatchUpstream = (upProto, retriedProto = false) => {
            const upClient = upProto === 'http:' ? http : https;
            const upHeaders = { ...req.headers };
            upHeaders.host = `127.0.0.1:${lsAuth.port}`;
            upHeaders.origin = `${upProto}//127.0.0.1:${lsAuth.port}`;
            delete upHeaders.cookie;
            delete upHeaders.referer;
            delete upHeaders['accept-encoding']; // Simplify HTML injection & JSON filtering
            delete upHeaders['x-agy-session-token'];
            delete upHeaders['x-turbo-token'];
            delete upHeaders['x-agy-gateway-internal'];
            delete upHeaders['x-agy-remote-gateway'];
            delete upHeaders['x-agy-share-scope'];
            const incomingCsrf = String(req.headers['x-codeium-csrf-token'] || '');
            if (share.scope === 'full' && incomingCsrf && incomingCsrf !== 'guest-proxy-session') {
                upHeaders['x-codeium-csrf-token'] = incomingCsrf;
            } else if (lsAuth.csrfToken) {
                upHeaders['x-codeium-csrf-token'] = lsAuth.csrfToken;
            }
            const isSpaPageRoute = req.method === 'GET' && !isRpc && (
                pathname.startsWith('/c/') ||
                pathname.startsWith('/chat/') ||
                pathname.startsWith('/view/') ||
                pathname.startsWith('/settings') ||
                pathname.startsWith('/customizations') ||
                pathname.startsWith('/sidecars') ||
                pathname.startsWith('/feeds') ||
                pathname.startsWith('/forked/')
            ) && !/\.[a-z0-9]{2,6}$/i.test(pathname);
            const effectiveRawUrl = isSpaPageRoute ? '/' : effectiveInputUrl;
            const upPath = lsAuth.csrfToken && effectiveRawUrl.includes('guest-proxy-session')
                ? effectiveRawUrl.replace(/guest-proxy-session/g, encodeURIComponent(lsAuth.csrfToken))
                : effectiveRawUrl;
            if (bodyBuf.length > 0) {
                upHeaders['content-length'] = bodyBuf.length;
            } else {
                delete upHeaders['content-length'];
            }
            delete upHeaders['transfer-encoding'];

            const upOpts = {
                hostname: '127.0.0.1',
                port: lsAuth.port,
                path: upPath,
                method: req.method,
                headers: upHeaders,
                // Safe strictly because hostname is pinned to loopback 127.0.0.1
                ...(upProto === 'https:' ? { rejectUnauthorized: false } : {}),
            };

            const upReq = upClient.request(upOpts, (upRes) => {
                const ct = String(upRes.headers['content-type'] || '').toLowerCase();
                const isHtml = ct.includes('text/html');
                const needsFilterList = Boolean(rpcDecision && rpcDecision.filterList);
                const needsFilterSummaries = Boolean(rpcDecision && rpcDecision.filterSummaries);

                if (isHtml || needsFilterList || needsFilterSummaries) {
                    const chunks = [];
                    let upBytes = 0;
                    let upAborted = false;
                    upRes.on('data', (c) => {
                        if (upAborted) return;
                        upBytes += c.length;
                        if (upBytes > MAX_BUFFERED_UPSTREAM_BYTES) {
                            upAborted = true;
                            try { upRes.destroy(); } catch (_) {}
                            try { upReq.destroy(); } catch (_) {}
                            if (!res.headersSent) {
                                res.writeHead(502, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ error: 'Upstream response exceeded size limit' }));
                            }
                            return;
                        }
                        chunks.push(c);
                    });
                    upRes.on('end', () => {
                        if (upAborted) return;
                        let payloadBuf = Buffer.concat(chunks);
                        const resHeaders = { ...upRes.headers };
                        delete resHeaders['content-encoding'];
                        delete resHeaders['transfer-encoding'];
                        delete resHeaders['set-cookie'];
                        delete resHeaders['content-security-policy'];
                        delete resHeaders['content-security-policy-report-only'];
                        delete resHeaders['cross-origin-opener-policy'];

                        const finishPayload = (bootTok = '') => {
                            if (isHtml) {
                                resHeaders['x-frame-options'] = 'SAMEORIGIN';
                                resHeaders['x-content-type-options'] = 'nosniff';
                                resHeaders['referrer-policy'] = 'no-referrer';
                                resHeaders['content-security-policy'] = GATEWAY_HTML_CSP;
                                let html = sanitizeHtmlHeadForBrowser(payloadBuf.toString('utf8'), share);
                                const inject = buildGuestInjectScript(share, { ...options, isRemoteClient: isRemoteBrowserClient(req, req.socket), bootstrapToken: bootTok });
                                if (html.includes('</head>')) html = html.replace('</head>', () => inject + '\n</head>');
                                else html = inject + '\n' + html;
                                payloadBuf = Buffer.from(html, 'utf8');
                            } else if (needsFilterList) {
                                if (ct.includes('json')) {
                                    payloadBuf = Buffer.from(filterTrajectoriesJson(payloadBuf.toString('utf8'), share.cascadeId), 'utf8');
                                } else {
                                    // Never leak binary protobuf list of other conversations
                                    payloadBuf = Buffer.alloc(0);
                                }
                            } else if (needsFilterSummaries) {
                                if (ct.includes('json')) {
                                    payloadBuf = Buffer.from(filterSummariesJson(payloadBuf.toString('utf8'), share.cascadeId, Boolean(share.allowFiles)), 'utf8');
                                } else {
                                    payloadBuf = Buffer.alloc(0);
                                }
                            }

                            resHeaders['content-length'] = payloadBuf.length;
                            if (!res.headersSent) {
                                res.writeHead(upRes.statusCode || 200, resHeaders);
                                res.end(payloadBuf);
                            }
                        };

                        if (isHtml && share.scope === 'full' && req.method === 'GET') {
                            const rawHtml = payloadBuf.toString('utf8');
                            const hasCsrf = /"?csrfToken"?\s*:\s*"[^"]+"/.test(rawHtml);
                            if (!hasCsrf) {
                                void mintLsBootstrapToken(lsAuth, { ...options, upstreamProtocol: upProto }).then((tok) => finishPayload(tok));
                                return;
                            }
                        }
                        finishPayload('');
                    });
                    upRes.on('error', () => {
                        if (upAborted) return;
                        if (!res.headersSent) {
                            res.writeHead(502, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'Upstream response error' }));
                        }
                    });
                    return;
                }

                // Disable inactivity timeout on pass-through long-lived streams once response headers arrive
                upReq.setTimeout(0);
                const resHeaders = { ...upRes.headers };
                delete resHeaders['set-cookie'];
                delete resHeaders['connection'];
                delete resHeaders['keep-alive'];
                if (!res.headersSent) {
                    res.writeHead(upRes.statusCode || 200, resHeaders);
                }
                upRes.pipe(res);
                upRes.on('error', () => {
                    if (!res.destroyed) res.destroy();
                });
                upRes.on('close', () => {
                    if (!res.writableEnded && !res.destroyed) res.destroy();
                });
            });

            upReq.setTimeout(30000);
            upReq.on('timeout', () => {
                try { upReq.destroy(new Error('Upstream LS request timeout')); } catch (_) {}
            });

            upReq.on('error', (err) => {
                if (!retriedProto && !options.upstreamProtocol && !res.headersSent && isProtocolMismatchError(err)) {
                    invalidateUpstreamProtocol(lsAuth.port);
                    const altProto = upProto === 'https:' ? 'http:' : 'https:';
                    return dispatchUpstream(altProto, true);
                }
                if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err && err.message ? err.message : 'Upstream LS error' }));
                }
            });

            res.on('close', () => {
                if (!res.writableEnded) upReq.destroy();
            });

            if (bodyBuf.length > 0) upReq.write(bodyBuf);
            upReq.end();
        };

        void resolveUpstreamProtocol(lsAuth, options).then((upProto) => {
            if (!res.destroyed) dispatchUpstream(upProto, false);
        });
    });
}


module.exports = {
    handleGatewayShareApi,
    handleGatewayRequest,
};
