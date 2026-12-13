// Multi-Account Router: Proxy Port Discovery & Antigravity Endpoint Prober
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { bufferStreamDecoded } = require('./stream_helpers.js');
const {
    normalizeProxyUrl,
    buildUrlFromConfig,
    readProxyConfig,
    writeProxyConfig,
    sanitizeProxyConfigForClient,
    redactProxyCredentials,
    setAutoDiscoveredProxyUrl,
    getAutoDiscoveredProxyUrl,
    createAgentForProxyUrl,
    getProxyUrl,
    resetProxyAgent,
} = require('./proxy_agent.js');
const { getAuthenticUserAgent } = require('./ua.js');
const { decodeUpstreamBuffer } = require('./upstream_http.js');

const DEFAULT_ENDPOINT_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels';
const EXCLUDED_PORTS = new Set([22, 53, 631, 41999, 42999, 50998, 50999]);
const KNOWN_PROXY_PORTS = [
    2070, 2071, 7890, 7891, 7897, 10808, 10809, 10810,
    2080, 2081, 1080, 1081, 1075, 1076, 1077, 14122,
    38324, 8080, 8118, 8888, 9050, 9999, 10801, 10802,
];
const IGNORED_IFACE_RE = /^(?:lo|docker\d*|veth|br-|virbr)/i;
const TUN_IFACE_RE = /(?:^|[-_])(?:tun|tap)\d*$|^utun\d*$|^(?:tun|tap|ppp|wg|tailscale|zt|nordlynx|warp|singbox|mihomo|clash|v2ray|nekobox|nekoray|throne|xray|hiddify|amnezia|outline|meta|vpn)/i;

let _gnomeProxyCache = { ts: 0, urls: [], inflight: null };
let _turboProbeCache = { ts: 0, urls: [], inflight: null };
let _activeScanPromise = null;

const _vpnState = {
    vpnStatus: 'unknown', // 'ok' | 'vpn_disconnected' | 'checking' | 'unknown'
    lastStatusCode: null,
    lastError: '',
    activeProxy: null,
    lastCheckedAt: null,
    checkedCandidates: [],
    scanning: false,
};

function detectTunInterface(opts = {}) {
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT;
    const hasMockInputs = Boolean(opts.networkInterfaces || opts.routeText !== undefined || opts.tunFlagsCheck);
    if (isTest && !opts.includeSystem && !hasMockInputs) {
        return { active: false, interfaces: [], primaryInterface: null, defaultRoute: false };
    }
    let ifacesMap = {};
    try {
        ifacesMap = opts.networkInterfaces || os.networkInterfaces() || {};
    } catch (_) {
        ifacesMap = {};
    }
    const matched = [];
    for (const [name, addrs] of Object.entries(ifacesMap)) {
        if (!name || IGNORED_IFACE_RE.test(name) || !Array.isArray(addrs)) continue;
        const hasActiveIp = addrs.some((a) => {
            if (!a || a.internal || !a.address) return false;
            if (a.family === 'IPv6' || a.family === 6) {
                return !/^fe80:/i.test(a.address) && a.address !== '::1';
            }
            return !/^127\./.test(a.address);
        });
        if (!hasActiveIp) continue;
        let isKernelTun = false;
        if (typeof opts.tunFlagsCheck === 'function') {
            try { isKernelTun = Boolean(opts.tunFlagsCheck(name)); } catch (_) {}
        } else if (process.platform === 'linux' && !opts.networkInterfaces) {
            try { isKernelTun = fs.existsSync(`/sys/class/net/${name}/tun_flags`); } catch (_) {}
        }
        if (isKernelTun || TUN_IFACE_RE.test(name)) {
            matched.push(name);
        }
    }

    let defaultRouteIface = null;
    if (matched.length > 0) {
        let routeRaw = '';
        if (typeof opts.routeText === 'string') {
            routeRaw = opts.routeText;
        } else if (process.platform === 'linux' && !opts.networkInterfaces) {
            try {
                if (fs.existsSync('/proc/net/route')) routeRaw = fs.readFileSync('/proc/net/route', 'utf8');
            } catch (_) {}
        }
        if (routeRaw) {
            const lines = routeRaw.split('\n');
            for (let i = 1; i < lines.length; i++) {
                const cols = lines[i].trim().split(/\s+/);
                if (cols.length >= 2 && cols[1] === '00000000' && matched.includes(cols[0])) {
                    defaultRouteIface = cols[0];
                    break;
                }
            }
        }
    }
    const primaryInterface = defaultRouteIface || matched[0] || null;
    return {
        active: matched.length > 0,
        interfaces: matched,
        primaryInterface,
        defaultRoute: Boolean(defaultRouteIface),
    };
}

function parseHexPortList(procText, expectedStates) {
    const out = new Set();
    if (!procText) return out;
    const lines = procText.split('\n');
    for (let i = 1; i < lines.length; i++) {
        const parts = lines[i].trim().split(/\s+/);
        if (parts.length < 4) continue;
        const state = parts[3];
        if (!expectedStates.has(state)) continue;
        const addrPort = parts[1];
        const colonIdx = addrPort.lastIndexOf(':');
        if (colonIdx <= 0) continue;
        const hexIp = addrPort.slice(0, colonIdx).toUpperCase();
        const port = parseInt(addrPort.slice(colonIdx + 1), 16);
        if (!Number.isFinite(port) || port < 1 || port > 65535 || EXCLUDED_PORTS.has(port)) continue;
        // Loopback or wildcard bind IPv4/IPv6
        const isLocalOrWildcard =
            hexIp === '0100007F' ||
            hexIp === '00000000' ||
            hexIp === '00000000000000000000000000000000' ||
            hexIp === '00000000000000000000000001000000' ||
            hexIp === '00000000000000000000000000000001' ||
            hexIp === '0000000000000000FFFF00000100007F' ||
            hexIp === '0000000000000000FFFF000000000000';
        if (isLocalOrWildcard) out.add(port);
    }
    return out;
}

function execFileTextAsync(cmd, args, timeout = 1200) {
    return new Promise((resolve) => {
        try {
            execFile(cmd, args, { encoding: 'utf8', timeout, windowsHide: true }, (err, stdout) => {
                if (err) return resolve('');
                resolve(String(stdout || ''));
            });
        } catch (_) {
            resolve('');
        }
    });
}

function refreshTurboNetProbeAsync() {
    if (process.platform !== 'win32') return Promise.resolve([]);
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return Promise.resolve([]);
    if (_turboProbeCache.inflight) return _turboProbeCache.inflight;
    const p = (async () => {
        const urls = [];
        try {
            const turboBin = require('./turbo_bin.js').findTurboBinary();
            if (turboBin) {
                const stdout = await execFileTextAsync(turboBin, ['net-probe', '--json'], 1500);
                if (stdout) {
                    const parsed = JSON.parse(stdout);
                    if (Array.isArray(parsed.candidates)) {
                        for (const c of parsed.candidates) {
                            if (c && c.url) urls.push(c.url);
                        }
                    }
                }
            }
        } catch (_) {}
        _turboProbeCache = { ts: Date.now(), urls, inflight: null };
        return urls.slice();
    })();
    _turboProbeCache.inflight = p;
    return p;
}

function readTurboNetProbeCandidates() {
    if (process.platform !== 'win32') return [];
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return [];
    if (Date.now() - _turboProbeCache.ts >= 30000) {
        void refreshTurboNetProbeAsync();
    }
    return _turboProbeCache.urls.slice();
}

function readListeningProxyPorts() {
    if (process.platform !== 'linux') return [];
    const found = new Set();
    const listenStates = new Set(['0A']);
    for (const procFile of ['/proc/net/tcp', '/proc/net/tcp6']) {
        try {
            if (fs.existsSync(procFile)) {
                const raw = fs.readFileSync(procFile, 'utf8');
                for (const p of parseHexPortList(raw, listenStates)) found.add(p);
            }
        } catch (_) {}
    }
    return KNOWN_PROXY_PORTS.filter((p) => found.has(p));
}

function refreshGnomeProxyAsync() {
    if (process.platform !== 'linux') return Promise.resolve([]);
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return Promise.resolve([]);
    if (_gnomeProxyCache.inflight) return _gnomeProxyCache.inflight;
    const p = (async () => {
        const urls = [];
        try {
            const modeOut = await execFileTextAsync('gsettings', ['get', 'org.gnome.system.proxy', 'mode'], 800);
            const mode = modeOut.trim().replace(/^'+|'+$/g, '');
            if (mode === 'manual') {
                const specs = [
                    ['org.gnome.system.proxy.https', 'http'],
                    ['org.gnome.system.proxy.http', 'http'],
                    ['org.gnome.system.proxy.socks', 'socks5'],
                ];
                const pairs = await Promise.all(specs.map(async ([schema, proto]) => {
                    const [hOut, pOut] = await Promise.all([
                        execFileTextAsync('gsettings', ['get', schema, 'host'], 600),
                        execFileTextAsync('gsettings', ['get', schema, 'port'], 600),
                    ]);
                    return { proto, h: hOut.trim().replace(/^'+|'+$/g, ''), p: Number(pOut.trim()) };
                }));
                for (const { proto, h, p: portNum } of pairs) {
                    if (h && Number.isFinite(portNum) && portNum > 0) {
                        const norm = normalizeProxyUrl(`${proto}://${h}:${portNum}`, proto);
                        if (norm && !urls.includes(norm)) urls.push(norm);
                    }
                }
            }
        } catch (_) {}
        _gnomeProxyCache = { ts: Date.now(), urls, inflight: null };
        return urls.slice();
    })();
    _gnomeProxyCache.inflight = p;
    return p;
}

function readGnomeProxyCandidates() {
    if (process.platform !== 'linux') return [];
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return [];
    if (Date.now() - _gnomeProxyCache.ts >= 30000) {
        void refreshGnomeProxyAsync();
    }
    return _gnomeProxyCache.urls.slice();
}

function readLocalAppConfigCandidates() {
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return [];
    const home = process.env.REAL_HOME || os.homedir();
    const out = [];
    const settingsPaths = [
        path.join(home, '.config', 'Antigravity', 'User', 'settings.json'),
        path.join(home, '.config', 'Antigravity IDE', 'User', 'settings.json'),
        path.join(home, '.config', 'antigravity-ide', 'User', 'settings.json'),
        path.join(home, '.config', 'Code', 'User', 'settings.json'),
    ];
    for (const fp of settingsPaths) {
        try {
            if (!fs.existsSync(fp)) continue;
            const raw = fs.readFileSync(fp, 'utf8');
            const m = raw.match(/"http\.proxy"\s*:\s*"([^"]+)"/);
            if (m && m[1]) {
                const norm = normalizeProxyUrl(m[1], 'http');
                if (norm && !out.includes(norm)) out.push(norm);
            }
        } catch (_) {}
    }

    // Read mihomo/clash yaml ports if present on system (ports only, never secrets)
    for (const yamlPath of [
        path.join(home, '.config', 'mihomo-party', 'mihomo.yaml'),
        path.join(home, '.config', 'clash', 'config.yaml'),
    ]) {
        try {
            if (!fs.existsSync(yamlPath)) continue;
            const head = fs.readFileSync(yamlPath, 'utf8').slice(0, 8192);
            const mixed = head.match(/^mixed-port:\s*(\d+)/m);
            const httpPort = head.match(/^port:\s*(\d+)/m);
            const socksPort = head.match(/^socks-port:\s*(\d+)/m);
            if (mixed && Number(mixed[1]) > 0) {
                const p = Number(mixed[1]);
                for (const proto of ['http', 'socks5']) {
                    const u = normalizeProxyUrl(`${proto}://127.0.0.1:${p}`, proto);
                    if (u && !out.includes(u)) out.push(u);
                }
            }
            if (httpPort && Number(httpPort[1]) > 0) {
                const u = normalizeProxyUrl(`http://127.0.0.1:${Number(httpPort[1])}`, 'http');
                if (u && !out.includes(u)) out.push(u);
            }
            if (socksPort && Number(socksPort[1]) > 0) {
                const u = normalizeProxyUrl(`socks5://127.0.0.1:${Number(socksPort[1])}`, 'socks5');
                if (u && !out.includes(u)) out.push(u);
            }
        } catch (_) {}
    }
    return out;
}

function discoverProxyCandidates(opts = {}) {
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT;
    const seen = new Set();
    const list = [];
    const add = (rawUrl, source, defaultProto = 'http') => {
        const norm = normalizeProxyUrl(rawUrl, defaultProto);
        if (!norm || seen.has(norm)) return;
        seen.add(norm);
        list.push({ url: norm, redactedUrl: redactProxyCredentials(norm), source });
    };

    if (Array.isArray(opts.extraCandidates)) {
        for (const c of opts.extraCandidates) {
            if (typeof c === 'string') add(c, 'custom');
            else if (c && c.url) add(c.url, c.source || 'custom');
        }
    }

    const cfg = readProxyConfig();
    const cfgUrl = buildUrlFromConfig(cfg);
    if (cfgUrl) add(cfgUrl, 'configured');
    const autoUrl = getAutoDiscoveredProxyUrl();
    if (autoUrl) add(autoUrl, 'active_auto');
    if (cfg.lastGoodUrl) add(cfg.lastGoodUrl, 'last_good');

    for (const k of ['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'http_proxy', 'HTTP_PROXY', 'ide_http_proxy']) {
        if (process.env[k]) add(process.env[k], `env:${k}`);
    }

    if (!isTest || opts.includeSystem) {
        if (process.platform === 'win32') {
            for (const u of readTurboNetProbeCandidates()) add(u, 'windows_netprobe');
        }
        for (const u of readGnomeProxyCandidates()) add(u, 'gnome_gsettings');
        for (const u of readLocalAppConfigCandidates()) add(u, 'app_config');
        const openPorts = opts.listeningPorts || readListeningProxyPorts();
        for (const port of openPorts) {
            add(`http://127.0.0.1:${port}`, `port:${port}`);
            add(`socks5://127.0.0.1:${port}`, `port:${port}:socks5`, 'socks5');
        }
    } else if (Array.isArray(opts.listeningPorts)) {
        for (const port of opts.listeningPorts) {
            add(`http://127.0.0.1:${port}`, `port:${port}`);
            add(`socks5://127.0.0.1:${port}`, `port:${port}:socks5`, 'socks5');
        }
    }

    return list;
}

async function resolveProbeToken(opts = {}) {
    if (opts.token) return opts.token;
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return null;
    try {
        const { loadAllAccounts, isAccountHealthy } = require('./accounts.js');
        const { refreshGoogleToken } = require('./oauth.js');
        const accounts = loadAllAccounts();
        const vals = Object.values(accounts || {}).filter(a => a && a.email && isAccountHealthy(a, accounts));
        vals.sort((a, b) => {
            const aPaid = String(a.tier_type || a.tier || '').toLowerCase().includes('paid') ? 1 : 0;
            const bPaid = String(b.tier_type || b.tier || '').toLowerCase().includes('paid') ? 1 : 0;
            return bPaid - aPaid;
        });
        for (const acc of vals.slice(0, 2)) {
            if (acc.token?.access_token && (!acc.token.expiry || new Date(acc.token.expiry).getTime() - Date.now() > 60000)) {
                return acc.token.access_token;
            }
            const t = await refreshGoogleToken(acc);
            if (t) return t;
        }
    } catch (_) {}
    return null;
}

const ALLOWED_PROBE_HOSTS = new Set([
    'daily-cloudcode-pa.googleapis.com',
    'cloudcode-pa.googleapis.com',
    'aicode.googleapis.com',
    'generativelanguage.googleapis.com',
]);

function isAllowedProbeEndpointUrl(u) {
    if (!u || !u.hostname) return false;
    const host = u.hostname.toLowerCase();
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
    if (isTest && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
        return u.protocol === 'http:' || u.protocol === 'https:';
    }
    return u.protocol === 'https:' && ALLOWED_PROBE_HOSTS.has(host);
}

function probeAntigravityEndpoint(proxyUrl, opts = {}) {
    const endpoint = opts.endpointUrl || DEFAULT_ENDPOINT_URL;
    const timeoutMs = Number(opts.timeoutMs || 3500) || 3500;
    const startMs = Date.now();

    return new Promise((resolve) => {
        let settled = false;
        let agent = null;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (agent) {
                try { agent.destroy(); } catch (_) {}
            }
            resolve({
                proxyUrl: proxyUrl ? redactProxyCredentials(proxyUrl) : null,
                redactedProxy: proxyUrl ? redactProxyCredentials(proxyUrl) : 'direct',
                latencyMs: Date.now() - startMs,
                ...result,
            });
        };

        let u;
        try {
            u = new URL(endpoint);
        } catch (err) {
            return finish({ ok: false, statusCode: 0, networkError: true, error: err.message });
        }
        if (!isAllowedProbeEndpointUrl(u)) {
            return finish({ ok: false, statusCode: 400, networkError: false, error: 'Forbidden probe endpoint host' });
        }

        const isHttps = u.protocol === 'https:';
        const transport = isHttps ? https : http;
        if (proxyUrl) {
            agent = createAgentForProxyUrl(proxyUrl, { protocol: u.protocol, noCache: true });
            if (!agent) {
                return finish({ ok: false, statusCode: 0, networkError: true, error: 'Invalid proxy URL' });
            }
        }

        const body = JSON.stringify({ project: 'aicode-consumers' });
        const headers = {
            Host: u.host,
            'Content-Type': 'application/json',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(body),
        };
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`;

        const reqOpts = {
            hostname: u.hostname,
            port: u.port ? Number(u.port) : (isHttps ? 443 : 80),
            path: u.pathname + u.search,
            method: 'POST',
            headers,
            timeout: timeoutMs,
            ...(agent ? { agent } : {}),
        };

        const req = transport.request(reqOpts, (res) => {
            bufferStreamDecoded(res, 16384).then((text) => {
                const code = Number(res.statusCode || 0);
                if (code === 403 && !/verify your account|VALIDATION_REQUIRED/i.test(text)) {
                    return finish({
                        ok: false,
                        blocked403: true,
                        statusCode: 403,
                        error: 'HTTP 403 Forbidden from Antigravity endpoint',
                    });
                }
                if (code >= 200 && code < 500 && code !== 403) {
                    return finish({ ok: true, blocked403: false, statusCode: code, error: '' });
                }
                return finish({
                    ok: false,
                    blocked403: false,
                    statusCode: code,
                    error: `Upstream HTTP ${code}`,
                });
            });
        });

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Probe timeout after ${timeoutMs}ms`));
        });
        req.on('error', (err) => finish({
            ok: false,
            blocked403: false,
            networkError: true,
            statusCode: 0,
            error: err && err.message ? err.message : 'Connection failed',
        }));
        req.write(body);
        req.end();
    });
}

async function scanAndSelectWorkingProxy(opts = {}) {
    if (_activeScanPromise && !opts.forceConcurrent) return _activeScanPromise;

    const run = (async () => {
        _vpnState.scanning = true;
        if (_vpnState.vpnStatus === 'unknown') _vpnState.vpnStatus = 'checking';

        const cfg = readProxyConfig();
        const tun = detectTunInterface(opts);
        const token = await resolveProbeToken(opts);
        if (Date.now() - _gnomeProxyCache.ts >= 30000) await refreshGnomeProxyAsync().catch(() => []);
        if (Date.now() - _turboProbeCache.ts >= 30000) await refreshTurboNetProbeAsync().catch(() => []);
        const candidates = discoverProxyCandidates(opts);
        const toProbe = [];
        const directCand = {
            url: null,
            redactedUrl: 'direct',
            source: tun.active ? `tun:${tun.primaryInterface}` : 'direct',
        };

        if ((cfg.mode === 'direct' || cfg.mode === 'tun') && !opts.probeAll) {
            toProbe.push(directCand);
        } else if (tun.active && opts.allowDirect !== false) {
            const explicitSources = new Set(['custom', 'configured']);
            const prioritized = candidates.filter((c) => explicitSources.has(c.source));
            const fallbackCands = candidates.filter((c) => !explicitSources.has(c.source));
            for (const c of prioritized) toProbe.push(c);
            toProbe.push(directCand);
            for (const c of fallbackCands) toProbe.push(c);
        } else {
            for (const c of candidates) toProbe.push(c);
            if (opts.allowDirect !== false) {
                toProbe.push(directCand);
            }
        }

        const results = [];
        let winner = null;
        for (const cand of toProbe) {
            const res = await probeAntigravityEndpoint(cand.url, {
                endpointUrl: opts.endpointUrl,
                token,
                timeoutMs: opts.timeoutMs || 3500,
            });
            results.push({
                url: res.redactedProxy,
                source: cand.source,
                ok: res.ok,
                blocked403: Boolean(res.blocked403),
                statusCode: res.statusCode,
                latencyMs: res.latencyMs,
                error: res.error || '',
            });
            if (res.ok) {
                winner = { ...cand, result: res };
                break;
            }
        }

        const isTest = process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT;
        const canPersist = !isTest || Boolean(process.env.ANTIGRAVITY_PROXY_CONFIG);
        _vpnState.checkedCandidates = results;
        _vpnState.lastCheckedAt = new Date().toISOString();
        _vpnState.scanning = false;

        if (winner) {
            setAutoDiscoveredProxyUrl(winner.url);
            if (canPersist && winner.url) {
                try {
                    const patch = { lastGoodUrl: winner.url };
                    if (opts.switchToAuto) patch.mode = 'auto';
                    writeProxyConfig(patch);
                } catch (_) {}
            } else if (canPersist && winner.url === null) {
                try {
                    const patch = { lastGoodUrl: '' };
                    if (opts.switchToAuto) patch.mode = tun.active ? 'tun' : 'auto';
                    writeProxyConfig(patch);
                } catch (_) {}
            }
            _vpnState.vpnStatus = 'ok';
            _vpnState.activeProxy = winner.url ? redactProxyCredentials(winner.url) : 'direct';
            _vpnState.lastStatusCode = winner.result.statusCode;
            _vpnState.lastError = '';
            return {
                ok: true,
                vpnStatus: 'ok',
                activeProxy: _vpnState.activeProxy,
                viaTun: Boolean(!winner.url && tun.active),
                tun,
                statusCode: winner.result.statusCode,
                results,
            };
        }

        const lastFail = results[results.length - 1] || {};
        _vpnState.vpnStatus = 'vpn_disconnected';
        _vpnState.lastStatusCode = lastFail.statusCode ?? 403;
        _vpnState.lastError = lastFail.error || 'VPN/Proxy not reachable or returned 403';
        return {
            ok: false,
            vpnStatus: 'vpn_disconnected',
            activeProxy: null,
            viaTun: false,
            tun,
            statusCode: _vpnState.lastStatusCode,
            error: _vpnState.lastError,
            results,
        };
    })();

    _activeScanPromise = run;
    try {
        return await run;
    } finally {
        if (_activeScanPromise === run) _activeScanPromise = null;
        _vpnState.scanning = false;
    }
}

function recordUpstreamOutcome({ statusCode = 0, errorMsg = '', bodyStr = '', allAccountsBlocked = false } = {}) {
    const nowIso = new Date().toISOString();
    const curProxy = getProxyUrl();
    _vpnState.activeProxy = curProxy ? redactProxyCredentials(curProxy) : 'direct';

    if (statusCode >= 200 && statusCode < 400) {
        _vpnState.vpnStatus = 'ok';
        _vpnState.lastStatusCode = statusCode;
        _vpnState.lastError = '';
        _vpnState.lastCheckedAt = nowIso;
        return;
    }

    const body = String(bodyStr || '');
    const isAccountSpecific = /verify your account|VALIDATION_REQUIRED|SUBSCRIPTION_REQUIRED|valid license|UNAUTHENTICATED|invalid_grant/i.test(body);
    const isGeo403 = statusCode === 403 && !isAccountSpecific && (
        allAccountsBlocked ||
        /location|region|country|not.*available|UNSUPPORTED_LOCATION|PERMISSION_DENIED/i.test(body) ||
        !body
    );

    if (isGeo403) {
        _vpnState.vpnStatus = 'vpn_disconnected';
        _vpnState.lastStatusCode = 403;
        _vpnState.lastError = errorMsg || 'Upstream HTTP 403 Forbidden (VPN/Proxy disconnected or blocked)';
        _vpnState.lastCheckedAt = nowIso;
    }
}

function getProxyStatus(opts = {}) {
    const cfg = readProxyConfig();
    const activeRaw = getProxyUrl();
    const tun = detectTunInterface(opts);
    const viaTun = Boolean(!activeRaw && tun.active);
    return {
        ok: _vpnState.vpnStatus !== 'vpn_disconnected',
        vpnStatus: _vpnState.vpnStatus,
        scanning: _vpnState.scanning,
        lastStatusCode: _vpnState.lastStatusCode,
        lastError: _vpnState.lastError,
        activeProxy: activeRaw ? redactProxyCredentials(activeRaw) : 'direct',
        viaTun,
        tun,
        lastCheckedAt: _vpnState.lastCheckedAt,
        checkedCandidates: _vpnState.checkedCandidates,
        config: sanitizeProxyConfigForClient(cfg),
    };
}

module.exports = {
    DEFAULT_ENDPOINT_URL,
    parseHexPortList,
    readListeningProxyPorts,
    readGnomeProxyCandidates,
    detectTunInterface,
    discoverProxyCandidates,
    probeAntigravityEndpoint,
    scanAndSelectWorkingProxy,
    recordUpstreamOutcome,
    getProxyStatus,
};
