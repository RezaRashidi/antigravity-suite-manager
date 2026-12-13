// Multi-Account Router: Pure Node.js HTTP/HTTPS & SOCKS5 Proxy Agent Helper
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const url = require('url');
const fs = require('fs');
const path = require('path');
const os = require('os');

const AGENT_CACHE_MAX = 32;
const _agentCache = new Map();
let _autoDiscoveredProxyUrl = null;
let _configCache = { file: null, mtimeMs: -1, size: -1, data: null };

function getProxyConfigPath() {
    if (process.env.ANTIGRAVITY_PROXY_CONFIG && process.env.ANTIGRAVITY_PROXY_CONFIG.trim()) {
        return process.env.ANTIGRAVITY_PROXY_CONFIG.trim();
    }
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'proxy.json');
}

function getLegacyProxyConfigPath() {
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'proxy_config.json');
}

function normalizeProxyUrl(raw, defaultProto = 'http') {
    if (!raw || typeof raw !== 'string') return null;
    let s = raw.trim();
    if (!s) return null;
    if (/^socks5h:\/\//i.test(s)) s = 'socks5://' + s.slice('socks5h://'.length);
    else if (/^socks4a?:\/\//i.test(s)) s = 'socks5://' + s.replace(/^socks4a?:\/\//i, '');
    else if (/^socks:\/\//i.test(s)) s = 'socks5://' + s.slice('socks://'.length);
    if (!/^[a-z0-9+.-]+:\/\//i.test(s)) {
        const proto = defaultProto === 'socks5' ? 'socks5' : 'http';
        s = `${proto}://${s}`;
    }
    try {
        const u = new url.URL(s);
        if (!['http:', 'https:', 'socks5:'].includes(u.protocol)) return null;
        if (!u.hostname || !u.port) return null;
        const pNum = Number(u.port);
        if (!Number.isFinite(pNum) || pNum < 1 || pNum > 65535) return null;
        return u.toString().replace(/\/$/, '');
    } catch (_) {
        return null;
    }
}

function buildUrlFromConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return null;
    const mode = String(cfg.mode || 'auto').toLowerCase();
    if (mode === 'direct' || mode === 'tun') return null;
    if (cfg.url && (mode === 'http' || mode === 'socks5')) {
        const normalized = normalizeProxyUrl(cfg.url, mode === 'socks5' ? 'socks5' : 'http');
        if (normalized) return normalized;
    }
    if ((mode === 'http' || mode === 'socks5') && cfg.host && cfg.port) {
        const proto = mode === 'socks5' ? 'socks5' : (cfg.protocol === 'https' ? 'https' : 'http');
        const host = String(cfg.host).trim();
        const port = Number(cfg.port);
        if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return null;
        let auth = '';
        if (cfg.username) {
            auth = `${encodeURIComponent(String(cfg.username))}:${encodeURIComponent(String(cfg.password || ''))}@`;
        }
        const wrappedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
        return `${proto}://${auth}${wrappedHost}:${port}`;
    }
    return null;
}

function readProxyConfig() {
    const primaryPath = getProxyConfigPath();
    const legacyPath = getLegacyProxyConfigPath();
    const filePath = fs.existsSync(primaryPath) ? primaryPath : (fs.existsSync(legacyPath) ? legacyPath : primaryPath);
    try {
        if (!fs.existsSync(filePath)) {
            _configCache = { file: filePath, mtimeMs: -1, size: -1, data: null };
            return { mode: 'auto', protocol: 'socks5', host: '127.0.0.1', port: 1080, username: '', password: '', lastGoodUrl: '' };
        }
        const st = fs.statSync(filePath);
        if (_configCache.data && _configCache.file === filePath && _configCache.mtimeMs === st.mtimeMs && _configCache.size === st.size) {
            return { ..._configCache.data };
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const clean = {
            mode: ['auto', 'http', 'socks5', 'direct', 'tun'].includes(String(parsed?.mode || '').toLowerCase())
                ? String(parsed.mode).toLowerCase()
                : 'auto',
            protocol: String(parsed?.protocol || 'socks5').toLowerCase(),
            host: String(parsed?.host || '127.0.0.1').trim(),
            port: Number(parsed?.port || 1080) || 1080,
            username: String(parsed?.username || ''),
            password: String(parsed?.password || ''),
            url: String(parsed?.url || ''),
            lastGoodUrl: String(parsed?.lastGoodUrl || ''),
            updatedAt: parsed?.updatedAt || null,
        };
        _configCache = { file: filePath, mtimeMs: st.mtimeMs, size: st.size, data: clean };
        return { ...clean };
    } catch (_) {
        return { mode: 'auto', protocol: 'socks5', host: '127.0.0.1', port: 1080, username: '', password: '', lastGoodUrl: '' };
    }
}

function writeProxyConfig(patch) {
    const cur = readProxyConfig();
    const next = {
        ...cur,
        ...(patch && typeof patch === 'object' ? patch : {}),
        updatedAt: new Date().toISOString(),
    };
    const filePath = getProxyConfigPath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const rand = Math.random().toString(36).slice(2, 8);
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${rand}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    _configCache = { file: filePath, mtimeMs: -1, size: -1, data: null };
    resetProxyAgent();
    return next;
}

function sanitizeProxyConfigForClient(cfg) {
    const c = cfg || readProxyConfig();
    return {
        mode: c.mode || 'auto',
        protocol: c.protocol || 'socks5',
        host: c.host || '127.0.0.1',
        port: c.port || 1080,
        username: c.username || '',
        hasPassword: Boolean(c.password),
        url: c.url ? redactProxyCredentials(c.url) : '',
        lastGoodUrl: c.lastGoodUrl ? redactProxyCredentials(c.lastGoodUrl) : '',
        updatedAt: c.updatedAt || null,
    };
}

function redactProxyCredentials(proxyUrl) {
    if (!proxyUrl || typeof proxyUrl !== 'string') return '';
    try {
        const u = new url.URL(proxyUrl);
        if (u.username || u.password) {
            u.username = u.username ? '***' : '';
            u.password = u.password ? '***' : '';
        }
        return u.toString().replace(/\/$/, '');
    } catch (_) {
        return '';
    }
}

function setAutoDiscoveredProxyUrl(proxyUrl) {
    const next = proxyUrl ? normalizeProxyUrl(proxyUrl) : null;
    if (_autoDiscoveredProxyUrl !== next) {
        _autoDiscoveredProxyUrl = next;
        resetProxyAgent();
    }
    return _autoDiscoveredProxyUrl;
}

function getAutoDiscoveredProxyUrl() {
    return _autoDiscoveredProxyUrl;
}

function resetProxyAgent() {
    for (const ag of _agentCache.values()) {
        try { ag.destroy(); } catch (_) {}
    }
    _agentCache.clear();
    try { require('./go_egress.js').resetGoEgressConnections(); } catch (_) {}
}

function getEnvProxyUrl() {
    const envProxy = process.env.https_proxy || process.env.HTTPS_PROXY ||
                     process.env.all_proxy || process.env.ALL_PROXY ||
                     process.env.http_proxy || process.env.HTTP_PROXY ||
                     process.env.ide_http_proxy;
    return normalizeProxyUrl(envProxy, 'http');
}

function getSettingsProxyUrl() {
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return null;
    const home = process.env.REAL_HOME || os.homedir();
    const candSettings = [
        path.join(home, '.config', 'Antigravity', 'User', 'settings.json'),
        path.join(home, '.config', 'Antigravity IDE', 'User', 'settings.json'),
        path.join(home, '.config', 'antigravity-ide', 'User', 'settings.json'),
        path.join(home, '.config', 'Code', 'User', 'settings.json'),
    ];
    for (const p of candSettings) {
        if (fs.existsSync(p)) {
            try {
                const content = fs.readFileSync(p, 'utf8');
                const m = content.match(/"http\.proxy"\s*:\s*"([^"]+)"/);
                if (m && m[1]) {
                    const norm = normalizeProxyUrl(m[1], 'http');
                    if (norm) return norm;
                }
            } catch (_) {}
        }
    }
    return null;
}

function getProxyUrl() {
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT;
    const hasCustomCfg = Boolean(process.env.ANTIGRAVITY_PROXY_CONFIG);
    if (!isTest || hasCustomCfg) {
        const cfg = readProxyConfig();
        if (cfg.mode === 'direct' || cfg.mode === 'tun') return null;
        if (cfg.mode === 'http' || cfg.mode === 'socks5') {
            return buildUrlFromConfig(cfg);
        }
        if (_autoDiscoveredProxyUrl) return _autoDiscoveredProxyUrl;
        if (cfg.lastGoodUrl) {
            const norm = normalizeProxyUrl(cfg.lastGoodUrl);
            if (norm) return norm;
        }
    } else if (_autoDiscoveredProxyUrl) {
        return _autoDiscoveredProxyUrl;
    }

    const envUrl = getEnvProxyUrl();
    if (envUrl) return envUrl;

    return getSettingsProxyUrl();
}

function socks5ConnectSocket({ proxyHost, proxyPort, targetHost, targetPort, username = '', password = '', timeoutMs = 10000 }) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let buffer = Buffer.alloc(0);
        let waiter = null;

        const sock = net.createConnection({ host: proxyHost, port: Number(proxyPort) });

        const cleanup = () => {
            sock.removeListener('data', onData);
            sock.removeListener('error', onErr);
            sock.removeListener('close', onClose);
            sock.removeListener('timeout', onTimeout);
            sock.setTimeout(0);
        };

        const fail = (err) => {
            if (settled) return;
            settled = true;
            waiter = null;
            cleanup();
            try { sock.destroy(); } catch (_) {}
            reject(err instanceof Error ? err : new Error(String(err)));
        };

        const fulfillWaiter = () => {
            if (!waiter || buffer.length < waiter.needed) return;
            const w = waiter;
            waiter = null;
            const out = buffer.subarray(0, w.needed);
            buffer = buffer.subarray(w.needed);
            w.res(out);
        };

        const onData = (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            fulfillWaiter();
        };
        const onErr = (err) => fail(err);
        const onClose = () => fail(new Error(`SOCKS5 proxy closed connection during handshake to ${targetHost}:${targetPort}`));
        const onTimeout = () => fail(new Error(`SOCKS5 proxy timeout connecting to ${targetHost}:${targetPort}`));

        const readExact = (n) => new Promise((res, rej) => {
            if (settled) return rej(new Error('Socket already closed'));
            if (buffer.length >= n) {
                const out = buffer.subarray(0, n);
                buffer = buffer.subarray(n);
                return res(out);
            }
            waiter = { needed: n, res };
        });

        sock.setTimeout(timeoutMs);
        sock.on('data', onData);
        sock.on('error', onErr);
        sock.on('close', onClose);
        sock.on('timeout', onTimeout);

        sock.once('connect', async () => {
            try {
                const hasCreds = Boolean(username || password);
                const methods = hasCreds ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
                sock.write(methods);

                const methodReply = await readExact(2);
                if (methodReply[0] !== 0x05) {
                    throw new Error(`Invalid SOCKS5 version: ${methodReply[0]}`);
                }
                const method = methodReply[1];
                if (method === 0x02) {
                    if (!hasCreds) throw new Error('SOCKS5 proxy requested username/password auth');
                    const uBuf = Buffer.from(String(username), 'utf8').subarray(0, 255);
                    const pBuf = Buffer.from(String(password), 'utf8').subarray(0, 255);
                    const authReq = Buffer.concat([
                        Buffer.from([0x01, uBuf.length]),
                        uBuf,
                        Buffer.from([pBuf.length]),
                        pBuf,
                    ]);
                    sock.write(authReq);
                    const authReply = await readExact(2);
                    if (authReply[1] !== 0x00) {
                        throw new Error(`SOCKS5 authentication rejected (status=${authReply[1]})`);
                    }
                } else if (method !== 0x00) {
                    throw new Error(`SOCKS5 no acceptable auth method (method=${method})`);
                }

                const cleanHost = String(targetHost).replace(/^\[|\]$/g, '');
                let addrFrame;
                if (net.isIPv4(cleanHost)) {
                    addrFrame = Buffer.concat([Buffer.from([0x01]), Buffer.from(cleanHost.split('.').map(Number))]);
                } else {
                    const hBuf = Buffer.from(cleanHost, 'utf8');
                    if (hBuf.length > 255) throw new Error('Target hostname too long for SOCKS5');
                    addrFrame = Buffer.concat([Buffer.from([0x03, hBuf.length]), hBuf]);
                }
                const portBuf = Buffer.allocUnsafe(2);
                portBuf.writeUInt16BE(Number(targetPort) || 443, 0);
                sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrFrame, portBuf]));

                const hdr = await readExact(4);
                if (hdr[0] !== 0x05 || hdr[1] !== 0x00) {
                    throw new Error(`SOCKS5 CONNECT failed (rep=${hdr[1]}) for ${cleanHost}:${targetPort}`);
                }
                const atyp = hdr[3];
                if (atyp === 0x01) await readExact(6);
                else if (atyp === 0x03) {
                    const lenBuf = await readExact(1);
                    await readExact(lenBuf[0] + 2);
                } else if (atyp === 0x04) await readExact(18);
                else throw new Error(`SOCKS5 unsupported ATYP: ${atyp}`);

                if (settled) return;
                settled = true;
                cleanup();
                if (buffer.length > 0) {
                    try { sock.unshift(buffer); } catch (_) {}
                }
                resolve(sock);
            } catch (err) {
                fail(err);
            }
        });
    });
}

function createAgentForProxyUrl(proxyStr, opts = {}) {
    const normalized = normalizeProxyUrl(proxyStr);
    if (!normalized) return undefined;
    const targetProtocol = opts && opts.protocol === 'http:' ? 'http:' : 'https:';
    const noCache = Boolean(opts && opts.noCache);
    const acctKey = opts && opts.accountKey ? String(opts.accountKey).toLowerCase().trim() : '';
    const cacheKey = `${normalized}|${targetProtocol}|${acctKey}`;
    if (!noCache && _agentCache.has(cacheKey)) return _agentCache.get(cacheKey);

    try {
        const proxy = new url.URL(normalized);
        const proxyHost = proxy.hostname.replace(/^\[|\]$/g, '');
        const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : (proxy.protocol === 'socks5:' ? 1080 : 80));
        const username = proxy.username ? decodeURIComponent(proxy.username) : '';
        const password = proxy.password ? decodeURIComponent(proxy.password) : '';
        const AgentCtor = targetProtocol === 'http:' ? http.Agent : https.Agent;
        const defaultTargetPort = targetProtocol === 'http:' ? 80 : 443;

        let agent = new AgentCtor({
            keepAlive: !noCache,
            keepAliveMsecs: 10000,
            maxSockets: 64,
            maxFreeSockets: 16,
            timeout: 60000,
        });
        if (proxy.protocol === 'socks5:') {
            agent.createConnection = (options, callback) => {
                const targetHost = options.host || options.hostname;
                const targetPort = options.port || defaultTargetPort;
                socks5ConnectSocket({
                    proxyHost,
                    proxyPort,
                    targetHost,
                    targetPort,
                    username,
                    password,
                    timeoutMs: 10000,
                }).then((socket) => {
                    if (targetProtocol === 'http:') {
                        socket.setTimeout(90000, () => {
                            socket.destroy(new Error(`Proxy socket idle timeout to ${targetHost}:${targetPort}`));
                        });
                        return callback(null, socket);
                    }
                    let cbDone = false;
                    const finishCb = (err, sock) => {
                        if (cbDone) return;
                        cbDone = true;
                        callback(err, sock);
                    };
                    const onTlsErr = (err) => finishCb(err);
                    const tlsSocket = tls.connect({
                        socket,
                        servername: options.servername || targetHost,
                        rejectUnauthorized: options.rejectUnauthorized !== false,
                    }, () => {
                        tlsSocket.removeListener('error', onTlsErr);
                        finishCb(null, tlsSocket);
                    });
                    tlsSocket.setTimeout(90000, () => {
                        tlsSocket.destroy(new Error(`Proxy TLS socket idle timeout to ${targetHost}:${targetPort}`));
                    });
                    tlsSocket.once('error', onTlsErr);
                }).catch((err) => callback(err));
            };
        } else {
            agent.createConnection = (options, callback) => {
                const targetHost = options.host || options.hostname;
                const targetPort = options.port || defaultTargetPort;
                let cbDone = false;
                const finishCb = (err, sock) => {
                    if (cbDone) return;
                    cbDone = true;
                    callback(err, sock);
                };
                const proxyTransport = proxy.protocol === 'https:' ? https : http;
                const connectReq = proxyTransport.request({
                    host: proxyHost,
                    port: proxyPort,
                    method: 'CONNECT',
                    path: `${targetHost}:${targetPort}`,
                    agent: false,
                    ...(proxy.protocol === 'https:' ? { rejectUnauthorized: options.rejectUnauthorized !== false } : {}),
                    headers: {
                        Host: `${targetHost}:${targetPort}`,
                        ...(username ? {
                            'Proxy-Authorization': 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64'),
                        } : {}),
                    },
                });

                connectReq.on('connect', (res, socket) => {
                    connectReq.setTimeout(0);
                    if (res.statusCode !== 200) {
                        socket.destroy();
                        return finishCb(new Error(`Proxy CONNECT to ${targetHost}:${targetPort} failed with status: ${res.statusCode}`));
                    }
                    if (targetProtocol === 'http:') {
                        socket.setTimeout(90000, () => {
                            socket.destroy(new Error(`Proxy socket idle timeout to ${targetHost}:${targetPort}`));
                        });
                        return finishCb(null, socket);
                    }
                    const onTlsErr = (err) => finishCb(err);
                    const tlsSocket = tls.connect({
                        socket,
                        servername: options.servername || targetHost,
                        rejectUnauthorized: options.rejectUnauthorized !== false,
                    }, () => {
                        tlsSocket.removeListener('error', onTlsErr);
                        finishCb(null, tlsSocket);
                    });
                    tlsSocket.setTimeout(90000, () => {
                        tlsSocket.destroy(new Error(`Proxy TLS socket idle timeout to ${targetHost}:${targetPort}`));
                    });
                    tlsSocket.once('error', onTlsErr);
                });

                connectReq.once('error', (err) => finishCb(err));
                connectReq.setTimeout(10000, () => {
                    connectReq.destroy(new Error(`Proxy CONNECT timeout to ${targetHost}:${targetPort}`));
                });
                connectReq.end();
            };
        }

        if (!noCache) {
            if (_agentCache.size >= AGENT_CACHE_MAX) {
                const firstKey = _agentCache.keys().next().value;
                const old = _agentCache.get(firstKey);
                _agentCache.delete(firstKey);
                try { old?.destroy(); } catch (_) {}
            }
            _agentCache.set(cacheKey, agent);
        }
        return agent;
    } catch (_) {
        return undefined;
    }
}

function getProxyAgent() {
    const proxyStr = getProxyUrl();
    if (!proxyStr) return undefined;
    return createAgentForProxyUrl(proxyStr);
}

function getProxyAgentForAccount(accountKey = 'default') {
    const acct = String(accountKey || 'default').toLowerCase().trim() || 'default';
    const proxyStr = getProxyUrl();
    if (proxyStr) {
        return createAgentForProxyUrl(proxyStr, { accountKey: acct });
    }
    const directKey = `direct|https:|${acct}`;
    if (_agentCache.has(directKey)) return _agentCache.get(directKey);
    const ag = new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets: 16,
        maxFreeSockets: 4,
        timeout: 60000,
    });
    if (_agentCache.size >= AGENT_CACHE_MAX) {
        const firstKey = _agentCache.keys().next().value;
        const old = _agentCache.get(firstKey);
        _agentCache.delete(firstKey);
        try { old?.destroy(); } catch (_) {}
    }
    _agentCache.set(directKey, ag);
    return ag;
}

module.exports = {
    getProxyConfigPath,
    normalizeProxyUrl,
    buildUrlFromConfig,
    readProxyConfig,
    writeProxyConfig,
    sanitizeProxyConfigForClient,
    redactProxyCredentials,
    setAutoDiscoveredProxyUrl,
    getAutoDiscoveredProxyUrl,
    getProxyUrl,
    getProxyAgent,
    getProxyAgentForAccount,
    createAgentForProxyUrl,
    socks5ConnectSocket,
    resetProxyAgent,
};
