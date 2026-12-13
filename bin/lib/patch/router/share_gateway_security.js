'use strict';
/**
 * LAN interface detection, request IP/origin validation, session auth, rate limits, and connection tracking.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const { requireParentCompat } = require('./bindings.js');
const {
    ENTRY_RATE_WINDOW_MS,
    ENTRY_RATE_MAX_FAILS,
    SERVER_LOGIN_WINDOW_MS,
    SERVER_LOGIN_MAX_FAILS,
    gwState,
    sessionKeyOf,
    tokenHint,
    formatDomainPublicUrl,
    defaultPortForScope,
    hashUserAgent,
    normalizeServerDomain,
    extractHostname,
    persistServerConfigSync,
    parseCookies,
    resolveRealTitle,
    resolveUpstreamProtocol,
} = require('./share_gateway_store.js');
const { pruneExpiredShares } = require('./share_gateway_persist.js');

const VPN_IFACE_RE = /^(?:ppp|tun|tap|wg|tailscale|zt|utun|nordlynx|warp|singbox|mihomo|clash|v2ray|nekobox|xray|vpn)/i;
const VIRTUAL_BRIDGE_RE = /^(?:docker|br-|veth|virbr|podman|cni|flannel|kube|lxc|lxd|vboxnet|vmnet)/i;
const PHYSICAL_NIC_RE = /^(?:eth|enp|eno|ens|enx|em|wlan|wlp|wlo|wls|wlx)/i;

function classifyInterface(name, info) {
    const n = String(name || '');
    const ip = String(info?.address || '');
    const mask = String(info?.netmask || '');
    if (ip === '127.0.0.1' || n === 'lo') return { priority: 4, kind: 'local', tag: 'Local' };
    if (VPN_IFACE_RE.test(n) || mask === '255.255.255.255') return { priority: 2, kind: 'vpn', tag: 'VPN' };
    if (VIRTUAL_BRIDGE_RE.test(n)) return { priority: 3, kind: 'virtual', tag: 'Virtual' };
    if (PHYSICAL_NIC_RE.test(n)) {
        const isPrivate = ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
        return { priority: isPrivate ? 0 : 1, kind: 'lan', tag: 'LAN' };
    }
    const isPrivate = ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
    return { priority: isPrivate ? 1 : 2, kind: 'lan', tag: 'Net' };
}

function getLanInterfaces(ifacesOverride = null) {
    const out = [];
    try {
        const ifaces = ifacesOverride || os.networkInterfaces();
        for (const [name, list] of Object.entries(ifaces || {})) {
            if (!Array.isArray(list)) continue;
            for (const info of list) {
                if (!info || info.family !== 'IPv4' || info.internal) continue;
                const ip = info.address;
                const cls = classifyInterface(name, info);
                out.push({
                    ip,
                    iface: name,
                    kind: cls.kind,
                    priority: cls.priority,
                    label: `${ip} (${name} · ${cls.tag})`,
                });
            }
        }
    } catch (_) {}
    out.sort((a, b) => a.priority - b.priority || a.iface.localeCompare(b.iface) || a.ip.localeCompare(b.ip));
    const unique = [];
    const seen = new Set();
    for (const item of out) {
        if (!seen.has(item.ip)) {
            seen.add(item.ip);
            unique.push(item);
        }
    }
    if (!seen.has('127.0.0.1')) {
        unique.push({ ip: '127.0.0.1', iface: 'lo', kind: 'local', priority: 4, label: '127.0.0.1 (lo · Nginx / Loopback Only)' });
    } else {
        for (const item of unique) {
            if (item.ip === '127.0.0.1') item.label = '127.0.0.1 (lo · Nginx / Loopback Only)';
        }
    }
    // Insert 0.0.0.0 (All Networks) right after primary physical LAN NICs so default selection stays concrete LAN IP
    const insertIdx = unique.findIndex((x) => x.priority > 0);
    const allEntry = { ip: '0.0.0.0', iface: 'all', kind: 'all', priority: 1, label: '0.0.0.0 (All Networks)' };
    if (insertIdx === -1) unique.push(allEntry);
    else unique.splice(insertIdx, 0, allEntry);
    return unique;
}

function getLanAddresses(ifacesOverride = null) {
    return getLanInterfaces(ifacesOverride).map((x) => x.ip);
}


function normalizeSocketIp(addr) {
    const s = String(addr || '').trim();
    if (!s) return '';
    if (s === '::1') return '127.0.0.1';
    if (s.startsWith('::ffff:')) return s.slice(7);
    return s;
}

function isSocketAllowedForShare(socket, share) {
    if (!share || !share.lanIp || share.lanIp === '0.0.0.0') return true;
    const localIp = normalizeSocketIp(socket?.localAddress);
    if (!localIp) return true;
    if (share.lanIp === '127.0.0.1') return localIp === '127.0.0.1';
    // Allow exact bound NIC IP plus host loopback for local testing; reject other NICs (e.g. VPN/Docker)
    return localIp === share.lanIp || localIp === '127.0.0.1';
}

function registerLiveConnection(socket, meta = {}) {
    if (!socket) return () => {};
    const entry = {
        ip: String(meta.ip || ''),
        ua: String(meta.ua || ''),
        connectedAt: Number(meta.connectedAt || Date.now()),
        shareToken: String(meta.shareToken || ''),
        sessionId: String(meta.sessionId || ''),
        isServerSession: Boolean(meta.isServerSession),
    };
    gwState.liveConnMeta.set(socket, entry);
    let cleaned = false;
    return () => {
        if (cleaned) return;
        cleaned = true;
        gwState.liveConnMeta.delete(socket);
        if (entry.sessionId) {
            let hasOther = false;
            for (const [s, m] of gwState.liveConnMeta.entries()) {
                if (s && !s.destroyed && m.sessionId === entry.sessionId) {
                    hasOther = true;
                    break;
                }
            }
            if (!hasOther) {
                const sessRec = entry.isServerSession ? gwState.serverSessions.get(entry.sessionId) : gwState.sessions.get(entry.sessionId);
                if (sessRec) sessRec.httpActiveUntil = 0;
            }
        }
    };
}

function buildConnectionSnapshot(sessionsIterable, filterFn, now = Date.now()) {
    const wsBySession = new Map();
    const extraWsIps = new Set();
    let liveWsCount = 0;
    for (const [sock, m] of gwState.liveConnMeta.entries()) {
        if (!sock || sock.destroyed) {
            gwState.liveConnMeta.delete(sock);
            continue;
        }
        if (!filterFn(m)) continue;
        liveWsCount += 1;
        if (m.sessionId) {
            wsBySession.set(m.sessionId, (wsBySession.get(m.sessionId) || 0) + 1);
        } else if (m.ip) {
            extraWsIps.add(m.ip);
        }
    }
    const connections = [];
    const connectedIpsSet = new Set(extraWsIps);
    let latestIp = '';
    let latestSeenAt = 0;
    for (const s of sessionsIterable) {
        if (!s) continue;
        const wsCount = wsBySession.get(s.sessionId) || 0;
        const httpAlive = Boolean(s.httpActiveUntil && now < s.httpActiveUntil);
        const conn = wsCount > 0 || httpAlive;
        const ip = s.lastIp || s.boundIp || '';
        const seenAt = Number(s.lastSeenAt || s.createdAt || 0);
        if (conn && ip) connectedIpsSet.add(ip);
        if (seenAt >= latestSeenAt && ip) {
            latestSeenAt = seenAt;
            latestIp = ip;
        }
        connections.push({
            sessionKey: sessionKeyOf(s.sessionId),
            ...(s.username ? { username: s.username } : {}),
            ip: ip || 'unknown',
            ua: s.uaLabel || '',
            isConnected: conn,
            liveWsCount: wsCount,
            createdAt: Number(s.createdAt || 0),
            lastSeenAt: seenAt,
            ...(s.expiresAt ? { expiresAt: Number(s.expiresAt) } : {}),
        });
    }
    connections.sort((a, b) => Number(b.isConnected) - Number(a.isConnected) || b.lastSeenAt - a.lastSeenAt);
    return {
        isConnected: connectedIpsSet.size > 0 || liveWsCount > 0,
        liveWsCount,
        connectedIps: Array.from(connectedIpsSet),
        lastIp: latestIp,
        lastSeenAt: latestSeenAt,
        connections,
    };
}

function sanitizeShareForClient(sh, options = {}) {
    const scope = sh.scope === 'full' ? 'full' : 'chat';
    const modeGw = gwState.modeGateways.get(scope);
    const port = Number(options.port || modeGw?.port || gwState.modePorts[scope] || (gwState.gatewayServer ? gwState.gatewayPort : defaultPortForScope(scope)));
    const allIfaces = getLanInterfaces();
    const concreteIfaces = allIfaces.filter((x) => x.ip !== '0.0.0.0');
    const allNetworks = sh.lanIp === '0.0.0.0';
    const primaryConcreteIp = (concreteIfaces[0] && concreteIfaces[0].ip) || '127.0.0.1';
    const displayIp = allNetworks ? primaryConcreteIp : (sh.lanIp || primaryConcreteIp);
    const domBase = formatDomainPublicUrl(gwState.serverConfig.domain);
    const domainUrl = domBase ? `${domBase}/s/${sh.token}` : '';
    const useDomainUrl = Boolean(sh.useDomain && domainUrl);
    const urls = allNetworks
        ? concreteIfaces.map((x) => ({ ip: x.ip, iface: x.iface, label: x.label, url: `http://${x.ip}:${port}/s/${sh.token}` }))
        : [{ ip: displayIp, iface: '', label: displayIp, url: `http://${displayIp}:${port}/s/${sh.token}` }];
    if (domainUrl) {
        urls.unshift({ ip: gwState.serverConfig.domain, iface: 'nginx', label: `https://${gwState.serverConfig.domain} (Nginx)`, url: domainUrl });
    }
    const activeSessions = sh.sessions instanceof Map ? sh.sessions.size : 0;
    const firstSess = activeSessions > 0 ? sh.sessions.values().next().value : null;
    const cleanTitle = resolveRealTitle(sh.cascadeId, sh.title, sh.scope, options);
    if (cleanTitle && cleanTitle !== sh.title) sh.title = cleanTitle;
    const snap = buildConnectionSnapshot(
        sh.sessions instanceof Map ? sh.sessions.values() : [],
        (m) => !m.isServerSession && m.shareToken === sh.token
    );
    const isNonAdmin = Boolean(options.nonAdmin || (options.callerShare && !options.callerShare.isServerSession));
    const callerToken = options.callerShare?.token || options.selfToken || '';
    const redactTokens = Boolean(options.redactTokens || (isNonAdmin && sh.token !== callerToken));
    return {
        token: redactTokens ? '' : sh.token,
        tokenHint: tokenHint(sh.token),
        ...(redactTokens ? { tokenRedacted: true } : {}),
        scope: sh.scope || 'chat',
        cascadeId: sh.cascadeId || '',
        title: cleanTitle,
        mode: sh.mode,
        allowFiles: Boolean(sh.allowFiles),
        allowFileWrite: Boolean(sh.allowFileWrite),
        allowCommands: Boolean(sh.allowCommands),
        allowShare: Boolean(sh.allowShare),
        accountEmail: sh.accountEmail || '',
        lanIp: sh.lanIp || displayIp,
        useDomain: useDomainUrl,
        domainUrl: redactTokens ? '' : domainUrl,
        allNetworks,
        port,
        url: redactTokens ? '' : (useDomainUrl ? domainUrl : `http://${displayIp}:${port}/s/${sh.token}`),
        urls: redactTokens ? [] : urls,
        createdAt: sh.createdAt,
        expiresAt: sh.expiresAt,
        viewerCount: sh.viewers ? sh.viewers.size : 0,
        maxViewers: Number(sh.maxViewers || 0),
        oneTime: Boolean(sh.oneTime),
        entryConsumed: Boolean(sh.entryConsumed),
        activeSessions,
        boundIp: firstSess?.boundIp || '',
        isConnected: snap.isConnected,
        liveWsCount: snap.liveWsCount,
        connectedIps: snap.connectedIps,
        lastIp: sh.lastIp || snap.lastIp || firstSess?.boundIp || '',
        lastSeenAt: snap.lastSeenAt || Number(sh.lastActivityAt || 0),
        connections: snap.connections,
    };
}

function getShareAccountOverride(cascadeId) {
    pruneExpiredShares();
    let match = null;
    for (const sh of gwState.shares.values()) {
        if (!sh.accountEmail || sh.revoked) continue;
        const matchesChat = cascadeId && sh.scope !== 'full' && sh.cascadeId === cascadeId;
        const matchesFull = sh.scope === 'full';
        if (matchesChat || matchesFull) {
            if (!match || (matchesChat && match.scope === 'full') || (sh.scope === match.scope && sh.createdAt > match.createdAt)) {
                match = sh;
            }
        }
    }
    return match ? match.accountEmail : null;
}


function mintLsBootstrapToken(lsAuth, options = {}) {
    if (!lsAuth || !lsAuth.port) return Promise.resolve('');
    if (typeof lsAuth.mintBootstrapToken === 'function') {
        return Promise.resolve(lsAuth.mintBootstrapToken()).then((t) => String(t || '')).catch(() => '');
    }
    if (!lsAuth.csrfToken) return Promise.resolve('');
    return resolveUpstreamProtocol(lsAuth, options).then((upProto) => {
        const client = upProto === 'http:' ? http : https;
        const payload = '{}';
        return new Promise((resolve) => {
            let settled = false;
            const finish = (tok) => {
                if (settled) return;
                settled = true;
                resolve(tok);
            };
            const req = client.request({
                hostname: '127.0.0.1',
                port: lsAuth.port,
                path: '/auth/mint',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                    'x-codeium-csrf-token': lsAuth.csrfToken,
                },
                ...(upProto === 'https:' ? { rejectUnauthorized: false } : {}),
                timeout: 3000,
            }, (res) => {
                let body = '';
                res.setEncoding('utf8');
                res.on('error', () => finish(''));
                res.on('close', () => finish(''));
                res.on('data', (c) => { if (body.length < 4096) body += c; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(body);
                        finish(String(parsed.bootstrapToken || parsed.token || ''));
                    } catch (_) {
                        finish('');
                    }
                });
            });
            req.on('error', () => finish(''));
            req.on('close', () => finish(''));
            req.on('timeout', () => { try { req.destroy(); } catch (_) {} finish(''); });
            req.write(payload);
            req.end();
        });
    });
}

function isEntryRateLimited(remoteIp) {
    const ip = normalizeSocketIp(remoteIp) || 'unknown';
    const now = Date.now();
    const rec = gwState.failedEntryAttempts.get(ip);
    if (!rec) return false;
    if (now >= rec.resetAt) {
        gwState.failedEntryAttempts.delete(ip);
        return false;
    }
    return rec.count >= ENTRY_RATE_MAX_FAILS;
}

function pruneBoundedRateMap(map, maxEntries, now) {
    const isActivelyLimited = (v) => Boolean(
        v && (
            (v.lockUntil && now < v.lockUntil) ||
            (v.locked && v.resetAt && now < v.resetAt) ||
            (v.count >= ENTRY_RATE_MAX_FAILS && !v.lockUntil && v.resetAt && now < v.resetAt)
        )
    );
    for (const [k, v] of map.entries()) {
        if (!v || (!isActivelyLimited(v) && v.resetAt && now >= v.resetAt) || (v.lockUntil && now >= v.lockUntil && (!v.resetAt || now >= v.resetAt))) {
            map.delete(k);
        }
    }
    // Evict unlocked entries before any actively locked/rate-limited entry so spray floods cannot bypass lockouts
    if (map.size >= maxEntries) {
        for (const [k, v] of map.entries()) {
            if (map.size < maxEntries) break;
            if (!isActivelyLimited(v)) map.delete(k);
        }
    }
    while (map.size >= maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
    }
}

function recordEntryFailure(remoteIp) {
    const ip = normalizeSocketIp(remoteIp) || 'unknown';
    const now = Date.now();
    if (gwState.failedEntryAttempts.size >= 1000) pruneBoundedRateMap(gwState.failedEntryAttempts, 900, now);
    const rec = gwState.failedEntryAttempts.get(ip);
    if (!rec || now >= rec.resetAt) {
        gwState.failedEntryAttempts.set(ip, { count: 1, locked: ENTRY_RATE_MAX_FAILS <= 1, resetAt: now + ENTRY_RATE_WINDOW_MS });
    } else {
        rec.count += 1;
        if (rec.count >= ENTRY_RATE_MAX_FAILS) rec.locked = true;
    }
}

function isLoopbackSocket(socket) {
    const ip = normalizeSocketIp(socket?.remoteAddress);
    return ip === '127.0.0.1' || ip === '::1';
}

function getEffectiveClientIp(req, socket) {
    const rawIp = normalizeSocketIp(socket?.remoteAddress) || 'unknown';
    if (gwState.serverConfig.trustProxy && isLoopbackSocket(socket)) {
        const xff = String(req?.headers?.['x-forwarded-for'] || '');
        if (xff) {
            const parts = xff.split(',').map((s) => normalizeSocketIp(s)).filter((s) => s && net.isIP(s));
            for (let i = parts.length - 1; i >= 0; i--) {
                if (parts[i] !== '127.0.0.1' && parts[i] !== '::1') return parts[i];
            }
            if (parts.length > 0) return parts[0];
        }
        const realIp = String(req?.headers?.['x-real-ip'] || '').trim();
        const normReal = normalizeSocketIp(realIp);
        if (normReal && net.isIP(normReal)) return normReal;
    }
    return rawIp;
}

function isRequestOverHttps(req) {
    if (req?.socket?.encrypted) return true;
    if (gwState.serverConfig.trustProxy && isLoopbackSocket(req?.socket)) {
        const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
        if (proto === 'https') return true;
    }
    return false;
}

function isAllowedGatewayHostHeader(req, isServerRequest = false) {
    const hostHdr = String(req?.headers?.host || '').trim();
    if (!hostHdr) return !isServerRequest;
    const hostname = extractHostname(hostHdr);
    if (!hostname) return false;
    const cfgHost = extractHostname(gwState.serverConfig.domain);
    const xfRaw = String(req?.headers?.['x-forwarded-host'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    const xfHost = (gwState.serverConfig.trustProxy && isLoopbackSocket(req?.socket) && xfRaw.length)
        ? extractHostname(xfRaw[xfRaw.length - 1])
        : '';

    if (cfgHost && (hostname === cfgHost || xfHost === cfgHost)) return true;
    if (isServerRequest && gwState.serverConfig.strictDomainOnly && cfgHost) {
        return hostname === cfgHost;
    }
    if (hostname === 'localhost' || net.isIP(hostname) !== 0) return true;
    return false;
}

function isSameOriginGatewayRequest(req) {
    const headers = req?.headers || {};
    const secFetch = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetch === 'cross-site') return false;
    const origin = headers.origin || headers.Origin || '';
    const host = String(headers.host || headers.Host || '').trim().toLowerCase();
    if (origin) {
        try {
            const u = new URL(origin);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
            const origHost = u.host.toLowerCase();
            const overHttps = isRequestOverHttps(req);
            const cfgDom = normalizeServerDomain(gwState.serverConfig.domain);
            const cfgPublicUrl = formatDomainPublicUrl(cfgDom);
            const cfgProto = cfgPublicUrl.startsWith('https://') ? 'https:' : 'http:';

            if (host && origHost === host) {
                if (overHttps) return u.protocol === 'https:';
                if (gwState.serverConfig.enabled && cfgDom && origHost === cfgDom) {
                    return u.protocol === cfgProto;
                }
                return u.protocol === 'http:';
            }
            if (gwState.serverConfig.trustProxy && isLoopbackSocket(req?.socket)) {
                const xfParts = String(headers['x-forwarded-host'] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
                const xfHost = xfParts.length ? xfParts[xfParts.length - 1] : '';
                if (xfHost && origHost === xfHost) {
                    const isVerifiedXf = Boolean((cfgDom && xfHost === cfgDom) || (host && xfHost === host));
                    if (!isVerifiedXf) return false;
                    if (overHttps) return u.protocol === 'https:';
                    if (cfgDom && xfHost === cfgDom) return u.protocol === cfgProto;
                    return u.protocol === 'http:';
                }
            }
            if (gwState.serverConfig.enabled && cfgDom && origHost === cfgDom) {
                return overHttps ? u.protocol === 'https:' : u.protocol === cfgProto;
            }
            return false;
        } catch (_) {
            return false;
        }
    }
    return true;
}

function isSameOriginGatewayMutationAllowed(req) {
    if (!isSameOriginGatewayRequest(req)) return false;
    const headers = req?.headers || {};
    const method = String(req?.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const ct = String(headers['content-type'] || '').toLowerCase();
        const te = String(headers['transfer-encoding'] || '').toLowerCase();
        const len = Number(headers['content-length'] || 0);
        const hasBody = te.includes('chunked') || len > 0 || (headers['content-length'] !== undefined && String(headers['content-length']).trim() !== '0');
        if ((hasBody || ct) && !ct.includes('application/json') && !ct.includes('application/proto') && !ct.includes('application/connect') && !ct.includes('application/x-www-form-urlencoded')) {
            return false;
        }
    }
    return true;
}

function resolveAuthenticatedSession(req, socket, modeScope = 'any') {
    const cookies = parseCookies(req?.headers?.cookie || '');
    const srvSid = (modeScope === 'any' || modeScope === 'server') ? (cookies.agy_srv_sid || '') : '';
    if (gwState.serverConfig.enabled && srvSid) {
        const srvSess = gwState.serverSessions.get(srvSid);
        if (!srvSess || (srvSess.expiresAt > 0 && Date.now() >= srvSess.expiresAt)) {
            if (srvSess) {
                gwState.serverSessions.delete(srvSid);
                persistServerConfigSync();
            }
        } else {
            if (!isAllowedGatewayHostHeader(req, true)) {
                return { ok: false, status: 403, error: 'Forbidden: untrusted Host header for Server Mode' };
            }
            if (gwState.serverConfig.lockFirstDevice) {
                const reqIp = getEffectiveClientIp(req, socket);
                const reqUa = hashUserAgent(req?.headers?.['user-agent'] || '');
                if (srvSess.boundIp && reqIp && srvSess.boundIp !== reqIp) {
                    return { ok: false, status: 403, error: 'Forbidden: server session is locked to another device/IP' };
                }
                if (srvSess.uaHash && reqUa !== srvSess.uaHash) {
                    return { ok: false, status: 403, error: 'Forbidden: server session is locked to the first browser' };
                }
            }
            return {
                ok: true,
                isServerSession: true,
                session: srvSess,
                share: {
                    token: '__server__',
                    scope: 'full',
                    isServerSession: true,
                    serverUsername: srvSess.username,
                    cascadeId: '',
                    title: 'Antigravity Server Mode',
                    mode: 'interactive',
                    allowFiles: true,
                    allowFileWrite: true,
                    allowCommands: true,
                    allowShare: true,
                    accountEmail: '',
                    maxViewers: gwState.serverConfig.lockFirstDevice ? 1 : 0,
                    oneTime: false,
                    wsSockets: srvSess.wsSockets || (srvSess.wsSockets = new Set()),
                },
            };
        }
    }

    if (modeScope === 'server') {
        return { ok: false, status: 401, error: 'Unauthorized: Server Mode login required' };
    }

    const sid = modeScope === 'chat'
        ? (cookies.agy_chat_sid || cookies.agy_share_sid || '')
        : (modeScope === 'full'
            ? (cookies.agy_full_sid || cookies.agy_share_sid || '')
            : (cookies.agy_share_sid || cookies.agy_full_sid || cookies.agy_chat_sid || ''));
    const sess = sid ? gwState.sessions.get(sid) : null;
    const share = sess ? gwState.shares.get(sess.shareToken) : null;
    if (!sess || !share || share.revoked || (share.expiresAt > 0 && Date.now() >= share.expiresAt)) {
        return { ok: false, status: 401, error: 'Unauthorized: invalid or expired share session' };
    }
    if (modeScope !== 'any' && share.scope !== modeScope) {
        return { ok: false, status: 403, error: `Forbidden: session belongs to ${share.scope} mode port` };
    }
    if (!isSocketAllowedForShare(socket, share)) {
        return { ok: false, status: 403, error: 'Forbidden: network interface mismatch' };
    }
    if (share.maxViewers > 0) {
        const reqIp = getEffectiveClientIp(req, socket);
        const reqUa = hashUserAgent(req?.headers?.['user-agent'] || '');
        if (sess.boundIp && reqIp && sess.boundIp !== reqIp) {
            return { ok: false, status: 403, error: 'Forbidden: session is locked to another device/IP' };
        }
        if (share.maxViewers === 1 && sess.uaHash && reqUa !== sess.uaHash) {
            return { ok: false, status: 403, error: 'Forbidden: session is locked to the first browser' };
        }
    }
    return { ok: true, isServerSession: false, share, session: sess };
}

function isEntryPrefetchRequest(req) {
    if (!req) return false;
    if (String(req.method || 'GET').toUpperCase() === 'HEAD') return true;
    const secPurpose = String(req.headers?.['sec-purpose'] || '').toLowerCase();
    const purpose = String(req.headers?.purpose || '').toLowerCase();
    const xMoz = String(req.headers?.['x-moz'] || '').toLowerCase();
    return secPurpose.includes('prefetch') || purpose.includes('prefetch') || xMoz.includes('prefetch');
}


function listShareAccountsSafe() {
    try {
        const mar = requireParentCompat('multi_account_router');
        const { loadAllAccounts, sanitizeAccountForClient } = require('./accounts.js');
        const rawAccs = mar.loadAllAccountsWithQuotasSync ? mar.loadAllAccountsWithQuotasSync() : Object.values(loadAllAccounts());
        return rawAccs.map(sanitizeAccountForClient).map((a) => ({
            email: a.email,
            tier: a.tier_type || a.tier || 'PRO',
            is_primary: Boolean(a.is_primary),
        }));
    } catch (_) {
        return [];
    }
}

function checkServerLoginRateLimit(ip, username) {
    const now = Date.now();
    const rec = gwState.loginFailures.get(`ip:${ip}`);
    if (rec) {
        if (rec.lockUntil && now < rec.lockUntil) return true;
        if (now >= rec.resetAt) gwState.loginFailures.delete(`ip:${ip}`);
    }
    const iuKey = `ipuser:${ip}:${String(username || '').toLowerCase()}`;
    const uRec = gwState.loginFailures.get(iuKey);
    if (uRec) {
        if (uRec.lockUntil && now < uRec.lockUntil) return true;
        if (now >= uRec.resetAt) gwState.loginFailures.delete(iuKey);
    }
    return false;
}

function recordServerLoginFailure(ip, username) {
    const now = Date.now();
    if (gwState.loginFailures.size >= 2000) pruneBoundedRateMap(gwState.loginFailures, 1800, now);
    const ipKey = `ip:${ip}`;
    const ipRec = gwState.loginFailures.get(ipKey);
    if (!ipRec || now >= ipRec.resetAt) {
        gwState.loginFailures.set(ipKey, { count: 1, lockUntil: 0, resetAt: now + SERVER_LOGIN_WINDOW_MS });
    } else {
        ipRec.count += 1;
        if (ipRec.count >= SERVER_LOGIN_MAX_FAILS) ipRec.lockUntil = now + SERVER_LOGIN_WINDOW_MS;
    }
    // Scope per-username lockout strictly to the originating IP so remote attackers cannot DoS owner login
    const iuKey = `ipuser:${ip}:${String(username || '').toLowerCase()}`;
    const uRec = gwState.loginFailures.get(iuKey);
    if (!uRec || now >= uRec.resetAt) {
        gwState.loginFailures.set(iuKey, { count: 1, lockUntil: 0, resetAt: now + SERVER_LOGIN_WINDOW_MS });
    } else {
        uRec.count += 1;
        if (uRec.count >= SERVER_LOGIN_MAX_FAILS) uRec.lockUntil = now + SERVER_LOGIN_WINDOW_MS;
    }
}

function clearServerLoginFailures(ip, username) {
    gwState.loginFailures.delete(`ip:${ip}`);
    const iuKey = `ipuser:${ip}:${String(username || '').toLowerCase()}`;
    gwState.loginFailures.delete(iuKey);
}

function normalizeLoginNextPath(raw) {
    const s = String(raw || '').trim();
    if (!s || /[\x00-\x1f\x7f]/.test(s) || !s.startsWith('/') || s.startsWith('//') || s.startsWith('/\\') || s.startsWith('/_auth')) return '/';
    return s;
}


module.exports = {
    classifyInterface,
    getLanInterfaces,
    getLanAddresses,
    normalizeSocketIp,
    isSocketAllowedForShare,
    registerLiveConnection,
    buildConnectionSnapshot,
    sanitizeShareForClient,
    getShareAccountOverride,
    mintLsBootstrapToken,
    isEntryRateLimited,
    recordEntryFailure,
    isLoopbackSocket,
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
};
