const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');

// Isolate ALL state inside a temporary directory with RFC 2606 mock identities only
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_proxy_socks5_test_'));
const accountsDir = path.join(tmpDir, 'accounts');
fs.mkdirSync(accountsDir, { recursive: true });
const proxyCfgFile = path.join(tmpDir, 'proxy.json');

const prevEnv = {
    ANTIGRAVITY_TEST: process.env.ANTIGRAVITY_TEST,
    REAL_HOME: process.env.REAL_HOME,
    ANTIGRAVITY_ACCOUNTS_DIR: process.env.ANTIGRAVITY_ACCOUNTS_DIR,
    ANTIGRAVITY_PROXY_CONFIG: process.env.ANTIGRAVITY_PROXY_CONFIG,
};

process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accountsDir;
process.env.ANTIGRAVITY_PROXY_CONFIG = proxyCfgFile;

const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
fs.writeFileSync(path.join(accountsDir, 'paid@example.com.json'), JSON.stringify({
    email: 'paid@example.com',
    is_primary: false,
    license_status: 'ok',
    tier_type: 'Paid Pro',
    token: { access_token: 'tok-paid-example', refresh_token: 'rt-paid', expiry: futureIso },
}, null, 2));
fs.writeFileSync(path.join(accountsDir, 'free@example.com.json'), JSON.stringify({
    email: 'free@example.com',
    is_primary: false,
    license_status: 'ok',
    tier_type: 'Free',
    token: { access_token: 'tok-free-example', refresh_token: 'rt-free', expiry: futureIso },
}, null, 2));

const {
    startMultiAccountRouter,
    updateModelCatalogCache,
    mergeModelCatalogResponse,
} = require('../bin/lib/patch/router/server.js');
const proxyAgentMod = require('../bin/lib/patch/router/proxy_agent.js');
const proxyDiscoveryMod = require('../bin/lib/patch/router/proxy_discovery.js');
const { setActiveAccount, getBindings, setBinding } = require('../bin/lib/patch/router/bindings.js');

const cleanups = [];

function closeServerSafe(srv) {
    return new Promise((resolve) => {
        try {
            if (!srv || !srv.listening) return resolve();
            try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch (_) {}
            srv.close(() => resolve());
        } catch (_) {
            resolve();
        }
    });
}

after(async () => {
    for (const fn of cleanups.reverse()) {
        try { await fn(); } catch (_) {}
    }
    try { proxyAgentMod.resetProxyAgent(); } catch (_) {}
    for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function httpRequestJson(urlStr, opts = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const body = opts.body !== undefined
            ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
            : null;
        const headers = {
            ...(opts.headers || {}),
            ...(body !== null ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        };
        const req = http.request({
            hostname: u.hostname,
            port: Number(u.port),
            path: u.pathname + u.search,
            method: opts.method || 'GET',
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(raw); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, raw, json });
            });
        });
        req.on('error', reject);
        if (body !== null) req.write(body);
        req.end();
    });
}

function createMockSocks5Server({ requireAuth = false, username = '', password = '', forwardPort }) {
    const server = net.createServer((clientSock) => {
        let state = 'greeting';
        let buf = Buffer.alloc(0);
        let targetSock = null;
        let lastTargetHost = null;

        const onClientData = (chunk) => {
            if (state === 'tunnel') {
                if (targetSock && !targetSock.destroyed) targetSock.write(chunk);
                return;
            }
            buf = Buffer.concat([buf, chunk]);
            if (state === 'greeting') {
                if (buf.length < 2) return;
                const nMethods = buf[1];
                if (buf.length < 2 + nMethods) return;
                const methods = buf.subarray(2, 2 + nMethods);
                buf = buf.subarray(2 + nMethods);
                if (requireAuth) {
                    if (methods.includes(0x02)) {
                        clientSock.write(Buffer.from([0x05, 0x02]));
                        state = 'auth';
                    } else {
                        clientSock.write(Buffer.from([0x05, 0xff]));
                        clientSock.end();
                        return;
                    }
                } else if (methods.includes(0x00)) {
                    clientSock.write(Buffer.from([0x05, 0x00]));
                    state = 'request';
                } else {
                    clientSock.write(Buffer.from([0x05, 0xff]));
                    clientSock.end();
                    return;
                }
            }
            if (state === 'auth') {
                if (buf.length < 2) return;
                const uLen = buf[1];
                if (buf.length < 2 + uLen + 1) return;
                const uVal = buf.subarray(2, 2 + uLen).toString('utf8');
                const pLen = buf[2 + uLen];
                if (buf.length < 3 + uLen + pLen) return;
                const pVal = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
                buf = buf.subarray(3 + uLen + pLen);
                if (uVal === username && pVal === password) {
                    clientSock.write(Buffer.from([0x01, 0x00]));
                    state = 'request';
                } else {
                    clientSock.write(Buffer.from([0x01, 0x01]));
                    clientSock.end();
                    return;
                }
            }
            if (state === 'request') {
                if (buf.length < 4) return;
                const atyp = buf[3];
                let hostEnd = 4;
                if (atyp === 0x01) {
                    hostEnd = 8;
                    if (buf.length < hostEnd + 2) return;
                    lastTargetHost = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
                } else if (atyp === 0x03) {
                    if (buf.length < 5) return;
                    const len = buf[4];
                    hostEnd = 5 + len;
                    if (buf.length < hostEnd + 2) return;
                    lastTargetHost = buf.subarray(5, hostEnd).toString('utf8');
                } else {
                    clientSock.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
                    clientSock.end();
                    return;
                }
                const remainder = buf.subarray(hostEnd + 2);
                buf = Buffer.alloc(0);
                server.lastTargetHost = lastTargetHost;
                targetSock = net.createConnection({ host: '127.0.0.1', port: forwardPort }, () => {
                    clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
                    state = 'tunnel';
                    if (remainder.length > 0) targetSock.write(remainder);
                });
                targetSock.on('data', (d) => {
                    if (!clientSock.destroyed) clientSock.write(d);
                });
                targetSock.on('error', () => { try { clientSock.destroy(); } catch (_) {} });
                targetSock.on('close', () => { try { clientSock.end(); } catch (_) {} });
            }
        };

        clientSock.on('data', onClientData);
        clientSock.on('error', () => { if (targetSock) try { targetSock.destroy(); } catch (_) {} });
        clientSock.on('close', () => { if (targetSock) try { targetSock.destroy(); } catch (_) {} });
    });
    return server;
}

function createMockHttpConnectProxy() {
    const server = http.createServer((req, res) => {
        res.writeHead(405);
        res.end();
    });
    server.on('connect', (req, clientSock, head) => {
        const [host, portStr] = String(req.url || '').split(':');
        const port = Number(portStr || 80);
        const srvSock = net.connect(port, host || '127.0.0.1', () => {
            clientSock.write('HTTP/1.1 200 Connection Established\r\nProxy-agent: MockConnect/1.0\r\n\r\n');
            if (head && head.length) srvSock.write(head);
            srvSock.pipe(clientSock);
            clientSock.pipe(srvSock);
        });
        srvSock.on('error', () => { try { clientSock.destroy(); } catch (_) {} });
        clientSock.on('error', () => { try { srvSock.destroy(); } catch (_) {} });
    });
    return server;
}

describe('Model Catalog Poisoning & Fallback Fixes', () => {
    it('strips *-disabled entries and restores Paid Pro sorts even after Free cache poisoning', () => {
        const paidFull = {
            models: {
                'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', recommended: true },
                'gemini-4-neon-medium': { displayName: 'Gemini 4 Neon (Medium)', recommended: true },
                'gemini-4-carbon-medium': { displayName: 'Gemini 4 Carbon (Medium)', recommended: true },
                'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', recommended: true },
                'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', recommended: true },
            },
            agentModelSorts: [
                {
                    displayName: 'Recommended',
                    groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-carbon-medium', 'claude-opus-5-5-high'] }],
                },
            ],
            defaultAgentModelId: 'gemini-4-neon-high',
        };
        updateModelCatalogCache(paidFull.models, paidFull);

        // Simulate Free/no-license response with poisoned *-disabled IDs
        const poisonedFree = {
            models: {
                'gemini-4-hydrogen-low': { displayName: 'Gemini 4 Hydrogen (Low)', recommended: true },
                'gemini-4-carbon-disabled': { displayName: 'Carbon Disabled', disabled: true },
                'claude-opus-5-5-disabled': { displayName: 'Opus Disabled', disabled: true },
            },
            agentModelSorts: [
                {
                    displayName: 'Recommended',
                    groups: [{ modelIds: ['gemini-4-hydrogen-low', 'gemini-4-carbon-disabled', 'claude-opus-5-5-disabled'] }],
                },
            ],
        };

        // 1. Free account non-fallback keeps Free sorts scoped, removes *-disabled where enabled paid family exists
        const freeOut = JSON.parse(mergeModelCatalogResponse(JSON.stringify(poisonedFree), { isPaidAccount: false, isFallback: false }));
        assert.ok(Array.isArray(freeOut.agentModelSorts), 'Free keeps sorts array');

        // 2. Paid Pro account receiving partial response without agentModelSorts + *-disabled MUST strip disabled & restore Recommended sorts
        const brokenPaidPartial = {
            models: {
                'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', recommended: true },
                'gemini-4-neon-disabled': { displayName: 'Neon Disabled', disabled: true },
                'gemini-4-carbon-disabled': { displayName: 'Carbon Disabled', disabled: true },
            },
            agentModelSorts: [
                {
                    displayName: 'Recommended',
                    groups: [{ modelIds: ['gemini-4-neon-disabled', 'gemini-4-carbon-disabled'] }],
                },
            ],
        };
        const repairedPaid = JSON.parse(mergeModelCatalogResponse(JSON.stringify(brokenPaidPartial), { isPaidAccount: true }));
        assert.strictEqual(repairedPaid.models['gemini-4-neon-disabled'], undefined, '*-disabled model must be stripped for Paid Pro');
        assert.strictEqual(repairedPaid.models['gemini-4-carbon-disabled'], undefined, 'carbon-disabled must be stripped');
        assert.ok(repairedPaid.models['gemini-4-neon-high'], 'Missing Neon Paid model must be restored');
        assert.ok(repairedPaid.models['gemini-4-carbon-medium'], 'Missing Carbon Paid model must be restored');
        const recSort = (repairedPaid.agentModelSorts || []).find((s) => s.displayName === 'Recommended');
        assert.ok(recSort, 'Recommended sort group must exist');
        const recIds = recSort.groups.flatMap((g) => g.modelIds);
        assert.ok(!recIds.some((id) => id.endsWith('-disabled')), 'No -disabled model IDs allowed in Paid Recommended sort');
        assert.ok(recIds.includes('gemini-4-neon-high'), 'Neon must be included in Recommended sort');
        assert.ok(recIds.includes('claude-opus-5-5-high'), 'Claude must be included in Recommended sort');
    });

    it('proxy.js disk catalog refuses overwriting healthy Paid cache with Free/disabled catalog', () => {
        const geminiDir = path.join(tmpDir, '.gemini', 'antigravity');
        fs.mkdirSync(geminiDir, { recursive: true });
        const cacheFile = path.join(geminiDir, 'cached_available_models.json');

        // Seed disk with a poisoned -disabled sort alongside Paid models
        fs.writeFileSync(cacheFile, JSON.stringify({
            models: {
                'gemini-4-neon-high': { displayName: 'Gemini 4 Neon', recommended: true },
                'gemini-4-carbon-disabled': { displayName: 'Carbon Disabled', disabled: true },
            },
            agentModelSorts: [
                { displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-carbon-disabled', 'gemini-4-neon-high'] }] },
            ],
        }));

        const origLoad = Module._load;
        Module._load = function patchedLoad(request, parent, isMain) {
            if (request === 'electron') {
                return { app: { getPath: () => tmpDir, getAppPath: () => tmpDir } };
            }
            if (request === 'electron-log') {
                const noop = () => {};
                return { default: { info: noop, warn: noop, error: noop }, info: noop, warn: noop, error: noop };
            }
            return origLoad.apply(this, arguments);
        };
        let proxyMod;
        try {
            delete require.cache[require.resolve('../vendor/antigravity-model-proxy/dist/proxy.js')];
            proxyMod = require('../vendor/antigravity-model-proxy/dist/proxy.js');
        } finally {
            Module._load = origLoad;
        }

        proxyMod._resetCachedCatalogForTest();
        const loaded = proxyMod.loadCachedCatalog();
        assert.ok(loaded && loaded.models['gemini-4-neon-high']);
        assert.strictEqual(loaded.models['gemini-4-carbon-disabled'], undefined, 'loadCachedCatalog must sanitize -disabled entries');
        const loadedIds = loaded.agentModelSorts.flatMap((s) => s.groups.flatMap((g) => g.modelIds));
        assert.ok(!loadedIds.includes('gemini-4-carbon-disabled'), 'loadCachedCatalog must strip -disabled sort IDs');

        // Healthy Paid catalog saved -> Free/disabled catalog rejected
        const healthyPaid = {
            models: {
                'gemini-4-neon-high': { displayName: 'Neon', recommended: true },
                'gemini-4-carbon-medium': { displayName: 'Carbon', recommended: true },
            },
            agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-carbon-medium'] }] }],
        };
        proxyMod.saveCachedCatalog(healthyPaid);
        assert.strictEqual(proxyMod.isHealthyPaidCatalog(healthyPaid), true);

        const weakFree = {
            models: { 'gemini-4-hydrogen-low': { displayName: 'Hydrogen', recommended: true } },
            agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-hydrogen-low'] }] }],
        };
        assert.strictEqual(proxyMod.isHealthyPaidCatalog(weakFree), false);
        proxyMod.saveCachedCatalog(weakFree);

        const afterDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        assert.ok(afterDisk.models['gemini-4-neon-high'], 'Healthy Paid disk cache must NOT be overwritten by Free catalog');
    });
});

describe('SOCKS5 Tunneling & Proxy Discovery', () => {
    it('reads/writes proxy.json and redacts password for UI', () => {
        proxyAgentMod.writeProxyConfig({
            mode: 'socks5',
            protocol: 'socks5',
            host: '127.0.0.1',
            port: 10808,
            username: 'proxyuser',
            password: 'super-secret-password',
        });
        const cfg = proxyAgentMod.readProxyConfig();
        assert.strictEqual(cfg.mode, 'socks5');
        assert.strictEqual(cfg.port, 10808);
        assert.strictEqual(proxyAgentMod.getProxyUrl(), 'socks5://proxyuser:super-secret-password@127.0.0.1:10808');

        const safe = proxyAgentMod.sanitizeProxyConfigForClient(cfg);
        assert.strictEqual(safe.hasPassword, true);
        assert.strictEqual(safe.password, undefined, 'Client payload must never expose raw password');
        assert.ok(proxyAgentMod.redactProxyCredentials('socks5://u:secret@127.0.0.1:1080').includes('***'));
    });

    it('socks5ConnectSocket & createAgentForProxyUrl perform RFC 1928 + RFC 1929 auth and ATYP=0x03 domain tunneling', async () => {
        const echoSrv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, via: 'socks5-echo', path: req.url }));
        });
        await new Promise((r) => echoSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(echoSrv));
        const echoPort = echoSrv.address().port;

        // Authenticated SOCKS5 mock server
        const socksAuthSrv = createMockSocks5Server({
            requireAuth: true,
            username: 'testuser',
            password: 'testpass-rfc2606',
            forwardPort: echoPort,
        });
        await new Promise((r) => socksAuthSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(socksAuthSrv));
        const socksPort = socksAuthSrv.address().port;

        // Direct RFC 1928+1929 socket test with domain hostname ATYP=0x03
        const sock = await proxyAgentMod.socks5ConnectSocket({
            proxyHost: '127.0.0.1',
            proxyPort: socksPort,
            targetHost: 'api.example.com',
            targetPort: echoPort,
            username: 'testuser',
            password: 'testpass-rfc2606',
            timeoutMs: 3000,
        });
        assert.strictEqual(socksAuthSrv.lastTargetHost, 'api.example.com', 'SOCKS5 must send remote domain ATYP=0x03');
        sock.destroy();

        // Wrong credentials must fail
        await assert.rejects(
            () => proxyAgentMod.socks5ConnectSocket({
                proxyHost: '127.0.0.1',
                proxyPort: socksPort,
                targetHost: 'api.example.com',
                targetPort: echoPort,
                username: 'testuser',
                password: 'wrong',
                timeoutMs: 3000,
            }),
            /rejected/i
        );

        // Full HTTP request through SOCKS5 agent
        const agent = proxyAgentMod.createAgentForProxyUrl(
            `socks5://testuser:testpass-rfc2606@127.0.0.1:${socksPort}`,
            { protocol: 'http:', noCache: true }
        );
        const bodyJson = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: 'api.example.com',
                port: echoPort,
                path: '/v1internal:probe',
                method: 'GET',
                agent,
            }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
            });
            req.on('error', reject);
            req.end();
        });
        agent.destroy();
        assert.strictEqual(bodyJson.ok, true);
        assert.strictEqual(bodyJson.via, 'socks5-echo');
    });

    it('scanAndSelectWorkingProxy detects 403 direct failure and falls back cleanly to working local HTTP proxy', async () => {
        // Endpoint rejects direct client connections (remoteAddress without proxy header/flag — wait, let proxy CONNECT use loopback host header)
        // Here HTTP CONNECT proxy connects to mock endpoint port, whereas direct hits failing 403 endpoint vs working port via proxy
        const blockedSrv = http.createServer((req, res) => {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'Location unsupported' } }));
        });
        await new Promise((r) => blockedSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(blockedSrv));

        const blockedUrl = `http://127.0.0.1:${blockedSrv.address().port}/v1internal:fetchAvailableModels`;
        const failScan = await proxyDiscoveryMod.scanAndSelectWorkingProxy({
            endpointUrl: blockedUrl,
            allowDirect: true,
            includeSystem: false,
            extraCandidates: [],
        });
        assert.strictEqual(failScan.ok, false);
        assert.strictEqual(failScan.vpnStatus, 'vpn_disconnected');
        assert.strictEqual(proxyDiscoveryMod.getProxyStatus().vpnStatus, 'vpn_disconnected');

        // Now test probe + scan switching to ok via HTTP CONNECT proxy targeting a 200 mock server
        const okSrv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: {} }));
        });
        await new Promise((r) => okSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(okSrv));

        const httpProxy = createMockHttpConnectProxy();
        await new Promise((r) => httpProxy.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(httpProxy));
        const proxyUrl = `http://127.0.0.1:${httpProxy.address().port}`;

        const okUrl = `http://127.0.0.1:${okSrv.address().port}/v1internal:fetchAvailableModels`;
        const probeRes = await proxyDiscoveryMod.probeAntigravityEndpoint(proxyUrl, { endpointUrl: okUrl });
        assert.strictEqual(probeRes.ok, true);
        assert.strictEqual(probeRes.statusCode, 200);

        proxyAgentMod.writeProxyConfig({ mode: 'auto', lastGoodUrl: '' });
        const okScan = await proxyDiscoveryMod.scanAndSelectWorkingProxy({
            endpointUrl: okUrl,
            allowDirect: false,
            includeSystem: false,
            switchToAuto: true,
            extraCandidates: [{ url: proxyUrl, source: 'test-http-proxy' }],
        });
        assert.strictEqual(okScan.ok, true);
        assert.strictEqual(okScan.vpnStatus, 'ok');
        assert.strictEqual(okScan.activeProxy, proxyUrl);
        assert.strictEqual(proxyDiscoveryMod.getProxyStatus().vpnStatus, 'ok');
    });
});

describe('Router Upstream Eligibility Fallback, UA Rewrite & Proxy HTTP API', () => {
    it('rewrites lowercase Antigravity UA, injects aicode-consumers project, survives 403/ECONNREFUSED without logout, and serves proxy APIs', async () => {
        const seenUpstream = [];
        let forceUpstream403 = false;

        const mockUpstream = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                seenUpstream.push({ url: req.url, headers: req.headers, body: raw });
                if (forceUpstream403) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 403, message: 'Forbidden location' } }));
                    return;
                }
                if (req.url.includes('fetchAvailableModels')) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        models: {
                            'gemini-4-neon-high': { displayName: 'Gemini 4 Neon', recommended: true },
                            'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5', recommended: true },
                        },
                    }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ currentTier: 'TEAMS_TIER_PRO' }));
            });
        });
        await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
        const upstreamPort = mockUpstream.address().port;

        setActiveAccount('paid@example.com');
        const routerSrv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            upstreamHost: '127.0.0.1',
            upstreamPort,
            upstreamProtocol: 'http:',
        });
        await new Promise((r) => {
            if (routerSrv.listening) return r();
            routerSrv.once('listening', r);
        });
        cleanups.push(() => closeServerSafe(routerSrv));
        cleanups.push(() => closeServerSafe(mockUpstream));

        const base = `http://127.0.0.1:${routerSrv.address().port}`;

        // 1. Model fetch must rewrite lowercase UA and inject project: aicode-consumers
        const modelRes = await httpRequestJson(`${base}/v1internal:fetchAvailableModels`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'antigravity/2.38.0 (linux; amd64)',
                Authorization: 'Bearer dummy',
            },
            body: {},
        });
        assert.strictEqual(modelRes.status, 200);
        const lastUp = seenUpstream[seenUpstream.length - 1];
        assert.ok(lastUp.headers['user-agent'].startsWith('antigravity/hub/'), `Expected antigravity/hub UA rewrite, got ${lastUp.headers['user-agent']}`);
        assert.strictEqual(JSON.parse(lastUp.body).project, 'aicode-consumers');

        // 2. When upstream closes (network/VPN off -> statusCode 0), eligibility RPCs MUST still return 200 OK AND statusCode 0 must NOT trigger vpn_disconnected
        await closeServerSafe(mockUpstream);
        const eligOffline = await httpRequestJson(`${base}/v1internal:loadCodeAssist`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            body: {},
        });
        assert.strictEqual(eligOffline.status, 200, 'Offline eligibility RPC must return 200 OK so chat history never drops to Login');
        assert.strictEqual(eligOffline.json.cloudaicompanionProject, 'default');
        assert.notStrictEqual(proxyDiscoveryMod.getProxyStatus().vpnStatus, 'vpn_disconnected', 'statusCode 0 network failures must NOT trigger VPN disconnected popup');

        // 2b. Only geo HTTP 403 sets vpn_disconnected, and it must NOT auto-switch the active proxy
        proxyDiscoveryMod.recordUpstreamOutcome({ statusCode: 403, bodyStr: 'UNSUPPORTED_LOCATION', allAccountsBlocked: true });
        assert.strictEqual(proxyDiscoveryMod.getProxyStatus().vpnStatus, 'vpn_disconnected', 'HTTP 403 location block must trigger vpn_disconnected');
        assert.strictEqual(proxyDiscoveryMod.getProxyStatus().scanning, false, '403 must NOT auto-trigger background proxy switch');

        // 3. Proxy HTTP API routes (+ dedicated local 200 mock endpoint + HTTP CONNECT proxy)
        const apiMockEndpoint = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: {} }));
        });
        await new Promise((r) => apiMockEndpoint.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(apiMockEndpoint));
        const apiHttpProxy = createMockHttpConnectProxy();
        await new Promise((r) => apiHttpProxy.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(apiHttpProxy));
        const apiEpUrl = `http://127.0.0.1:${apiMockEndpoint.address().port}/v1internal:fetchAvailableModels`;
        const apiProxyUrl = `http://127.0.0.1:${apiHttpProxy.address().port}`;

        const stRes = await httpRequestJson(`${base}/api/multi-account/proxy-status`, {
            headers: { 'X-Agy-Session-Token': routerSrv.sessionToken },
        });
        assert.strictEqual(stRes.status, 200);
        assert.strictEqual(stRes.json.vpnStatus, 'vpn_disconnected');

        const testRes = await httpRequestJson(`${base}/api/multi-account/proxy-test`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            body: { mode: 'http', url: apiProxyUrl, endpointUrl: apiEpUrl },
        });
        assert.strictEqual(testRes.status, 200);
        assert.strictEqual(testRes.json.ok, true);
        assert.strictEqual(testRes.json.statusCode, 200);

        const scanApiRes = await httpRequestJson(`${base}/api/multi-account/proxy-scan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            body: { allowDirect: false, switchToAuto: true, endpointUrl: apiEpUrl, extraCandidates: [{ url: apiProxyUrl, source: 'api-test' }] },
        });
        assert.strictEqual(scanApiRes.status, 200);
        assert.strictEqual(scanApiRes.json.ok, true);
        assert.strictEqual(scanApiRes.json.vpnStatus, 'ok');
        assert.strictEqual(scanApiRes.json.activeProxy, apiProxyUrl);

        const badCfg = await httpRequestJson(`${base}/api/multi-account/proxy-config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            body: { mode: 'vless' },
        });
        assert.strictEqual(badCfg.status, 400, 'Unsupported modes like vless must be rejected cleanly');

        const okDirectCfg = await httpRequestJson(`${base}/api/multi-account/proxy-config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            body: { mode: 'socks5', host: '127.0.0.1', port: 10809, endpointUrl: apiEpUrl },
        });
        assert.strictEqual(okDirectCfg.status, 200);
        assert.strictEqual(okDirectCfg.json.status.config.mode, 'socks5');
        assert.strictEqual(okDirectCfg.json.status.config.port, 10809);

        // Bundle contains vpn_banner.js + CSS
        const bundleRes = await httpRequestJson(`${base}/ui_bundle.js`);
        assert.strictEqual(bundleRes.status, 200);
        assert.ok(bundleRes.raw.includes('initVpnBannerModule'));
        assert.ok(bundleRes.raw.includes('agy-vpn-banner'));
    });
});

describe('UI VPN Banner Security & DOM Behavior', () => {
    it('vpn_banner.js & styles.css follow security/perf rules and render/scan cleanly', async () => {
        const bannerCode = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/ui/vpn_banner.js'), 'utf8');
        const stylesCss = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/ui/styles.css'), 'utf8');

        const strippedCode = bannerCode.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
        const strippedCss = stylesCss.replace(/\/\*[\s\S]*?\*\//g, '');
        assert.strictEqual(strippedCode.includes('innerHTML'), false, 'innerHTML strictly forbidden');
        assert.strictEqual(strippedCode.includes('insertAdjacentHTML'), false, 'insertAdjacentHTML forbidden');
        assert.strictEqual(strippedCss.includes(':has('), false, ':has() selector forbidden for typing perf');
        assert.strictEqual(/vless|trojan/i.test(bannerCode), false, 'VLESS/Trojan must NOT appear in UI');

        // Lightweight DOM simulation
        const makeEl = (tag) => {
            const el = {
                tagName: tag.toUpperCase(),
                id: '',
                className: '',
                textContent: '',
                value: '',
                disabled: false,
                type: '',
                children: [],
                attrs: {},
                listeners: {},
                style: {},
                setAttribute(k, v) { this.attrs[k] = String(v); },
                addEventListener(ev, fn) { this.listeners[ev] = fn; },
                appendChild(c) { this.children.push(c); return c; },
                replaceChildren(...arr) { this.children = [...arr]; },
                remove() {
                    if (el._parent) {
                        el._parent.children = el._parent.children.filter((x) => x !== el);
                    }
                    el._removed = true;
                },
            };
            const origAppend = el.appendChild.bind(el);
            el.appendChild = (c) => { c._parent = el; return origAppend(c); };
            const origReplace = el.replaceChildren.bind(el);
            el.replaceChildren = (...arr) => { arr.forEach((c) => { if (c) c._parent = el; }); return origReplace(...arr); };
            return el;
        };

        const bodyEl = makeEl('body');
        const findById = (root, id) => {
            if (!root || typeof root !== 'object') return null;
            if (root.id === id && !root._removed) return root;
            for (const ch of root.children || []) {
                const found = findById(ch, id);
                if (found) return found;
            }
            return null;
        };
        const findButtons = (root, out = []) => {
            if (!root || typeof root !== 'object') return out;
            if (root.tagName === 'BUTTON') out.push(root);
            for (const ch of root.children || []) findButtons(ch, out);
            return out;
        };

        let vpnStatusMode = 'vpn_disconnected';
        let modelsRefreshed = 0;
        const win = {
            __AGY_ROUTER_HOST__: 'http://127.0.0.1:43999',
            __antigravityRefreshModels: () => { modelsRefreshed++; },
        };
        const doc = {
            hidden: false,
            body: bodyEl,
            createElement: makeEl,
            createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
            getElementById: (id) => findById(bodyEl, id),
        };
        const fetchMock = async (u, init) => {
            if (String(u).endsWith('/proxy-status')) {
                return {
                    ok: true,
                    json: async () => ({
                        ok: vpnStatusMode === 'ok',
                        vpnStatus: vpnStatusMode,
                        activeProxy: 'direct',
                        lastStatusCode: vpnStatusMode === 'ok' ? 200 : 403,
                        config: { mode: 'auto', host: '127.0.0.1', port: 1080 },
                    }),
                };
            }
            if (String(u).endsWith('/proxy-scan')) {
                vpnStatusMode = 'ok';
                return {
                    ok: true,
                    json: async () => ({
                        ok: true,
                        status: { ok: true, vpnStatus: 'ok', activeProxy: 'http://127.0.0.1:2070', lastStatusCode: 200 },
                    }),
                };
            }
            return { ok: true, json: async () => ({}) };
        };

        vm.runInNewContext(bannerCode, {
            window: win,
            document: doc,
            fetch: fetchMock,
            AbortController,
            setTimeout: () => 0,
            clearTimeout: () => {},
            setInterval: () => ({ unref: () => {} }),
        });

        await win.__antigravityPollProxyStatus();
        const banner = doc.getElementById('agy-vpn-banner');
        assert.ok(banner, 'Top VPN disconnected banner must mount when vpn_disconnected');

        // Trigger scan via button click -> hides banner & refreshes models
        const buttons = findButtons(banner);
        const scanBtn = buttons.find((b) => String(b.textContent).includes('Scan'));
        assert.ok(scanBtn, 'Banner must include Scan button');
        assert.strictEqual(banner.attrs.dir, 'ltr', 'Banner must use clean LTR English layout');
        await win.__antigravityScanProxy();
        assert.strictEqual(modelsRefreshed, 1, 'Successful proxy scan must trigger model refresh');
        assert.strictEqual(doc.getElementById('agy-vpn-banner'), null, 'Banner must disappear once VPN/proxy recovers');

        // Open Proxy / SOCKS5 Modal
        win.__antigravityOpenProxySettings();
        const modal = doc.getElementById('agy-proxy-modal-backdrop');
        assert.ok(modal, 'SOCKS5/Proxy settings modal must mount in body');
        assert.strictEqual(modal.attrs.dir, 'ltr', 'Proxy settings modal must use LTR English layout');
        assert.ok(String(modal.className).includes('agy-theme-dark'), 'Proxy settings modal must apply explicit dark theme class when dark');
        assert.strictEqual(modal.style.colorScheme, 'dark', 'Proxy settings modal must set colorScheme=dark for native select/inputs');
        const findByTag = (root, tag, out = []) => {
            if (!root || typeof root !== 'object') return out;
            if (root.tagName === tag) out.push(root);
            for (const ch of root.children || []) findByTag(ch, tag, out);
            return out;
        };
        const modeSelect = findByTag(modal, 'SELECT')[0];
        assert.ok(modeSelect, 'Proxy settings modal must render mode select');
        const optVals = findByTag(modeSelect, 'OPTION').map((o) => o.value);
        assert.ok(!optVals.includes('tun'), 'Proxy settings UI must merge TUN into Direct instead of separate tun option');
        assert.ok(optVals.includes('direct'), 'Proxy settings UI must expose direct option');
        const directOpt = findByTag(modeSelect, 'OPTION').find((o) => o.value === 'direct');
        assert.ok(String(directOpt?.textContent || '').includes('TUN'), 'Direct option label must mention TUN route support');
        assert.strictEqual(/[\u0600-\u06FF]/.test(bannerCode), false, 'vpn_banner.js must be strictly English without Persian strings');
    });

    it('detects active TUN interfaces, prioritizes TUN in auto scan, and supports mode=tun in API & UI', async () => {
        // 1. detectTunInterface matches kernel tun_flags and common VPN/TUN names while skipping loopback/docker
        const tunDet = proxyDiscoveryMod.detectTunInterface({
            networkInterfaces: {
                lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
                docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
                'throne-tun': [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
                wlp0s20f3: [{ address: '192.168.1.10', family: 'IPv4', internal: false }],
            },
            routeText: 'Iface\tDestination\tGateway\n' +
                'throne-tun\t00000000\t00000000\n' +
                'wlp0s20f3\t00000000\t0101A8C0\n',
        });
        assert.strictEqual(tunDet.active, true);
        assert.deepStrictEqual(tunDet.interfaces, ['throne-tun']);
        assert.strictEqual(tunDet.primaryInterface, 'throne-tun');
        assert.strictEqual(tunDet.defaultRoute, true);

        const noTun = proxyDiscoveryMod.detectTunInterface({
            networkInterfaces: {
                lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
                eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false }],
            },
        });
        assert.strictEqual(noTun.active, false);
        assert.strictEqual(noTun.primaryInterface, null);

        // 2. Auto scan probes TUN-direct ahead of fallback listening ports and clears stale lastGoodUrl
        const epSrv = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: {} }));
        });
        await new Promise((r) => epSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(epSrv));
        const epUrl = `http://127.0.0.1:${epSrv.address().port}/v1internal:fetchAvailableModels`;

        proxyAgentMod.setAutoDiscoveredProxyUrl(null);
        proxyAgentMod.writeProxyConfig({ mode: 'auto', lastGoodUrl: 'http://127.0.0.1:65500' });
        const tunScan = await proxyDiscoveryMod.scanAndSelectWorkingProxy({
            endpointUrl: epUrl,
            allowDirect: true,
            includeSystem: false,
            switchToAuto: true,
            listeningPorts: [65500],
            networkInterfaces: {
                singbox_tun: [{ address: '10.0.0.2', family: 'IPv4', internal: false }],
            },
        });
        assert.strictEqual(tunScan.ok, true);
        assert.strictEqual(tunScan.viaTun, true);
        assert.strictEqual(tunScan.activeProxy, 'direct');
        assert.strictEqual(tunScan.tun.primaryInterface, 'singbox_tun');
        assert.strictEqual(tunScan.results[0].source, 'tun:singbox_tun', 'TUN direct probe must run before fallback listening ports');
        assert.strictEqual(proxyAgentMod.readProxyConfig().mode, 'tun');
        assert.strictEqual(proxyAgentMod.readProxyConfig().lastGoodUrl, '');
        assert.strictEqual(proxyAgentMod.getProxyUrl(), null);

        // 3. API rejects invalid mode but accepts mode=tun for proxy-config & proxy-test
        const accountsDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
        fs.writeFileSync(path.join(accountsDir, 'tunuser@example.com.json'), JSON.stringify({
            email: 'tunuser@example.com',
            token: { access_token: 'tok-1' },
            tier_type: 'Paid Pro',
        }), 'utf8');
        const routerSrv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            upstreamHost: '127.0.0.1',
            upstreamPort: epSrv.address().port,
            upstreamProtocol: 'http:',
        });
        await new Promise((r) => (routerSrv.listening ? r() : routerSrv.once('listening', r)));
        cleanups.push(() => closeServerSafe(routerSrv));
        const base = `http://127.0.0.1:${routerSrv.address().port}`;

        const testTun = await httpRequestJson(`${base}/api/multi-account/proxy-test`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            body: { mode: 'tun', endpointUrl: epUrl },
        });
        assert.strictEqual(testTun.status, 200);
        assert.strictEqual(testTun.json.ok, true);

        const saveTun = await httpRequestJson(`${base}/api/multi-account/proxy-config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            body: { mode: 'tun', endpointUrl: epUrl },
        });
        assert.strictEqual(saveTun.status, 200);
        assert.strictEqual(saveTun.json.status.config.mode, 'tun');
    });
});
