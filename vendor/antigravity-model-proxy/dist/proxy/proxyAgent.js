"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkPort = checkPort;
exports.detectLocalProxy = detectLocalProxy;
exports.createTunnelAgent = createTunnelAgent;
exports.getProxyAgent = getProxyAgent;
exports.getRelayUrl = getRelayUrl;
exports.resetProxyCache = resetProxyCache;
const http = __importStar(require("node:http"));
const https = __importStar(require("node:https"));
const tls = __importStar(require("node:tls"));
const net = __importStar(require("node:net"));
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const os = __importStar(require("node:os"));

let cachedProxyUrl = undefined;
let cachedAgent = undefined;

function readSuiteProxyUrl() {
    if (process.env.ANTIGRAVITY_TEST === '1' && !process.env.ANTIGRAVITY_PROXY_CONFIG) return undefined;
    try {
        const cfgPath = process.env.ANTIGRAVITY_PROXY_CONFIG ||
            path.join(process.env.REAL_HOME || os.homedir(), '.config', 'antigravity', 'proxy.json');
        if (!fs.existsSync(cfgPath)) return undefined;
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const mode = String(cfg?.mode || 'auto').toLowerCase();
        if (mode === 'direct') return null;
        if (mode === 'auto') {
            return cfg?.lastGoodUrl ? String(cfg.lastGoodUrl).trim() : undefined;
        }
        if ((mode === 'http' || mode === 'socks5') && cfg.url) {
            return String(cfg.url).trim();
        }
        if ((mode === 'http' || mode === 'socks5') && cfg.host && cfg.port) {
            const proto = mode === 'socks5' ? 'socks5' : (cfg.protocol === 'https' ? 'https' : 'http');
            const auth = cfg.username
                ? `${encodeURIComponent(String(cfg.username))}:${encodeURIComponent(String(cfg.password || ''))}@`
                : '';
            return `${proto}://${auth}${cfg.host}:${cfg.port}`;
        }
    } catch (_) {}
    return undefined;
}

function checkPort(port, host = '127.0.0.1', timeout = 250) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const finish = (open) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(open);
        };
        socket.setTimeout(timeout);
        socket.on('connect', () => finish(true));
        socket.on('timeout', () => finish(false));
        socket.on('error', () => finish(false));
        socket.connect(port, host);
    });
}

async function detectLocalProxy() {
    const suiteUrl = readSuiteProxyUrl();
    if (suiteUrl === null) {
        cachedProxyUrl = null;
        return undefined;
    }
    if (typeof suiteUrl === 'string' && suiteUrl) {
        cachedProxyUrl = suiteUrl;
        return suiteUrl;
    }
    if (cachedProxyUrl !== undefined) {
        return cachedProxyUrl || undefined;
    }
    const envProxy = process.env.HTTPS_PROXY || process.env.ALL_PROXY || process.env.HTTP_PROXY;
    if (envProxy) {
        cachedProxyUrl = envProxy;
        return envProxy;
    }
    const commonPorts = [2070, 7890, 10809, 2081, 10808, 1080];
    for (const port of commonPorts) {
        if (await checkPort(port)) {
            const url = `http://127.0.0.1:${port}`;
            cachedProxyUrl = url;
            return url;
        }
    }
    cachedProxyUrl = null;
    return undefined;
}

function socks5ConnectSocket(proxyParsed, targetHost, targetPort) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let buffer = Buffer.alloc(0);
        let waiter = null;
        const sock = net.createConnection({
            host: proxyParsed.hostname.replace(/^\[|\]$/g, ''),
            port: Number(proxyParsed.port) || 1080,
        });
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
        const onData = (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            if (waiter && buffer.length >= waiter.needed) {
                const w = waiter;
                waiter = null;
                const out = buffer.subarray(0, w.needed);
                buffer = buffer.subarray(w.needed);
                w.res(out);
            }
        };
        const onErr = (err) => fail(err);
        const onClose = () => fail(new Error('SOCKS5 proxy closed connection'));
        const onTimeout = () => fail(new Error('SOCKS5 proxy timeout'));
        const readExact = (n) => new Promise((res, rej) => {
            if (settled) return rej(new Error('Socket closed'));
            if (buffer.length >= n) {
                const out = buffer.subarray(0, n);
                buffer = buffer.subarray(n);
                return res(out);
            }
            waiter = { needed: n, res };
        });

        sock.setTimeout(10000);
        sock.on('data', onData);
        sock.on('error', onErr);
        sock.on('close', onClose);
        sock.on('timeout', onTimeout);

        sock.once('connect', async () => {
            try {
                const username = proxyParsed.username ? decodeURIComponent(proxyParsed.username) : '';
                const password = proxyParsed.password ? decodeURIComponent(proxyParsed.password) : '';
                const hasCreds = Boolean(username || password);
                sock.write(hasCreds ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
                const mReply = await readExact(2);
                if (mReply[0] !== 0x05) throw new Error('Invalid SOCKS5 reply');
                if (mReply[1] === 0x02) {
                    if (!hasCreds) throw new Error('SOCKS5 auth required');
                    const uBuf = Buffer.from(username, 'utf8').subarray(0, 255);
                    const pBuf = Buffer.from(password, 'utf8').subarray(0, 255);
                    sock.write(Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]));
                    const aReply = await readExact(2);
                    if (aReply[1] !== 0x00) throw new Error('SOCKS5 auth failed');
                } else if (mReply[1] !== 0x00) {
                    throw new Error(`SOCKS5 rejected auth method ${mReply[1]}`);
                }

                const cleanHost = String(targetHost).replace(/^\[|\]$/g, '');
                let addrFrame;
                if (net.isIPv4(cleanHost)) {
                    addrFrame = Buffer.concat([Buffer.from([0x01]), Buffer.from(cleanHost.split('.').map(Number))]);
                } else {
                    const hBuf = Buffer.from(cleanHost, 'utf8');
                    addrFrame = Buffer.concat([Buffer.from([0x03, hBuf.length]), hBuf]);
                }
                const portBuf = Buffer.allocUnsafe(2);
                portBuf.writeUInt16BE(Number(targetPort) || 443, 0);
                sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrFrame, portBuf]));

                const hdr = await readExact(4);
                if (hdr[0] !== 0x05 || hdr[1] !== 0x00) throw new Error(`SOCKS5 CONNECT rejected (${hdr[1]})`);
                if (hdr[3] === 0x01) await readExact(6);
                else if (hdr[3] === 0x03) {
                    const lb = await readExact(1);
                    await readExact(lb[0] + 2);
                } else if (hdr[3] === 0x04) await readExact(18);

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

function createTunnelAgent(proxyUrl) {
    let norm = String(proxyUrl || '').trim();
    if (/^socks5h:\/\//i.test(norm)) norm = 'socks5://' + norm.slice('socks5h://'.length);
    else if (/^socks:\/\//i.test(norm)) norm = 'socks5://' + norm.slice('socks://'.length);
    const parsed = new URL(norm);
    const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 64 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent.createConnection = (options, callback) => {
        const targetHost = options.host || options.hostname;
        const targetPort = options.port || 443;
        const finishTargetTls = (socket, options, callback) => {
            let cbDone = false;
            const finishCb = (err, sock) => {
                if (cbDone) return;
                cbDone = true;
                callback(err, sock);
            };
            const onTlsErr = (err) => finishCb(err);
            const tlsSocket = tls.connect({
                socket,
                servername: options.servername || (typeof targetHost === 'string' ? targetHost : undefined),
                rejectUnauthorized: options.rejectUnauthorized !== false,
            }, () => {
                tlsSocket.removeListener('error', onTlsErr);
                finishCb(null, tlsSocket);
            });
            tlsSocket.once('error', onTlsErr);
        };
        if (parsed.protocol === 'socks5:') {
            socks5ConnectSocket(parsed, targetHost, targetPort)
                .then((socket) => finishTargetTls(socket, options, callback))
                .catch((err) => callback(err));
            return;
        }
        const isHttpsProxy = parsed.protocol === 'https:';
        const proxyTransport = isHttpsProxy ? https : http;
        const req = proxyTransport.request({
            host: parsed.hostname,
            port: Number(parsed.port) || (isHttpsProxy ? 443 : 80),
            method: 'CONNECT',
            path: `${targetHost}:${targetPort}`,
            agent: false,
            ...(isHttpsProxy ? { rejectUnauthorized: options.rejectUnauthorized !== false } : {}),
            headers: {
                Host: `${targetHost}:${targetPort}`,
                ...(parsed.username
                    ? {
                        'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString('base64')}`,
                    }
                    : {}),
            },
        });
        let reqCbDone = false;
        const failReq = (err) => {
            if (reqCbDone) return;
            reqCbDone = true;
            callback(err);
        };
        req.setTimeout(10000, () => {
            req.destroy(new Error(`Proxy CONNECT timeout to ${targetHost}:${targetPort}`));
        });
        req.on('connect', (res, socket) => {
            req.setTimeout(0);
            if (res.statusCode === 200) {
                reqCbDone = true;
                finishTargetTls(socket, options, callback);
            }
            else {
                socket.destroy();
                failReq(new Error(`Proxy CONNECT rejected with HTTP ${res.statusCode}`));
            }
        });
        req.once('error', failReq);
        req.end();
    };
    return agent;
}

function getProxyAgent(customProxyUrl) {
    if (customProxyUrl) {
        return createTunnelAgent(customProxyUrl);
    }
    const suiteUrl = readSuiteProxyUrl();
    if (suiteUrl === null) {
        return undefined;
    }
    if (typeof suiteUrl === 'string' && suiteUrl) {
        if (cachedProxyUrl !== suiteUrl || !cachedAgent) {
            cachedProxyUrl = suiteUrl;
            cachedAgent = createTunnelAgent(suiteUrl);
        }
        return cachedAgent;
    }
    if (cachedAgent !== undefined) {
        return cachedAgent || undefined;
    }
    const envProxy = process.env.HTTPS_PROXY || process.env.ALL_PROXY || process.env.HTTP_PROXY || (cachedProxyUrl || undefined);
    if (envProxy) {
        cachedProxyUrl = envProxy;
        cachedAgent = createTunnelAgent(envProxy);
        return cachedAgent;
    }
    return undefined;
}

function getRelayUrl() {
    return process.env.GOOGLE_RELAY_URL?.replace(/\/$/, '') || undefined;
}

function resetProxyCache() {
    cachedProxyUrl = undefined;
    if (cachedAgent) {
        try { cachedAgent.destroy(); } catch (_) {}
    }
    cachedAgent = undefined;
}
//# sourceMappingURL=proxyAgent.js.map
