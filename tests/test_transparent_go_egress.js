const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const zlib = require('zlib');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_go_egress_test_'));
process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpDir;
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_TEST = '1';

const { getAuthenticUserAgent, isGenuineAntigravityUserAgent } = require('../bin/lib/patch/router/ua.js');
const { getProxyAgentForAccount, resetProxyAgent } = require('../bin/lib/patch/router/proxy_agent.js');
const {
    ensureGoEgress,
    openGoEgressRequestAsync,
    resetGoEgressConnections,
    shutdownGoEgress,
} = require('../bin/lib/patch/router/go_egress.js');
const {
    startMultiAccountRouter,
    recordAccountProject,
    rewriteBodyProjectForAccount,
} = require('../bin/lib/patch/router/server.js');
const { fetchAccountLoadCodeAssist } = require('../bin/lib/patch/router/telemetry.js');

test.after(() => {
    shutdownGoEgress();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('ua.js emits genuine aidev_client + cl= User-Agent and validates format', () => {
    const ua = getAuthenticUserAgent();
    assert.match(ua, /^antigravity\/[a-z]+\/\d+\.\d+\.\d+ \(aidev_client; os_type=[a-z0-9]+; arch=[a-z0-9]+; cl=\d+\)$/i);
    assert.strictEqual(isGenuineAntigravityUserAgent(ua), true);
    assert.strictEqual(
        isGenuineAntigravityUserAgent('antigravity/hub/2.39.0 (aidev_client; os_type=linux; arch=amd64; cl=1038497264)'),
        true
    );
    assert.strictEqual(isGenuineAntigravityUserAgent('antigravity/hub/2.39.0 (os_type=linux; arch=amd64)'), false);
    assert.strictEqual(isGenuineAntigravityUserAgent('node'), false);
});

test('proxy_agent isolates persistent HTTPS agents per account', () => {
    resetProxyAgent();
    const a1 = getProxyAgentForAccount('user1@example.com');
    const a1Again = getProxyAgentForAccount('user1@example.com');
    const a2 = getProxyAgentForAccount('user2@example.com');
    assert.ok(a1 && a2);
    assert.strictEqual(a1, a1Again);
    assert.notStrictEqual(a1, a2);
    resetProxyAgent();
});

test('server.js rewrites foreign/placeholder project ID to target account cloudaicompanionProject', () => {
    recordAccountProject('primary@example.com', 'projects/prim-111', true);
    recordAccountProject('user2@example.com', 'projects/sec-222', false);

    const primBody = Buffer.from(JSON.stringify({ project: 'projects/prim-111', model: 'gemini-4-neon-high' }));
    const secOut = JSON.parse(
        rewriteBodyProjectForAccount(primBody, 'user2@example.com', { email: 'user2@example.com', is_primary: false }, true, true).toString('utf8')
    );
    assert.strictEqual(secOut.project, 'projects/sec-222');

    const primKeep = JSON.parse(
        rewriteBodyProjectForAccount(primBody, 'primary@example.com', { email: 'primary@example.com', is_primary: true }, true, true).toString('utf8')
    );
    assert.strictEqual(primKeep.project, 'projects/prim-111');
});

test('server.js preserves genuine User-Agent and Accept-Encoding: gzip and decodes gzipped upstream JSON', async () => {
    fs.writeFileSync(path.join(tmpDir, 'user1@example.com.json'), JSON.stringify({
        email: 'user1@example.com',
        token: { access_token: 'tok-u1', refresh_token: 'rt-u1', expiry: new Date(Date.now() + 3600000).toISOString() },
        license_status: 'ok',
        cloudaicompanion_project: 'projects/u1-real',
    }));

    const captured = [];
    const mockUpstream = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            captured.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
            const gz = zlib.gzipSync(Buffer.from(JSON.stringify({
                models: {
                    'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)' },
                },
            })));
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
            res.end(gz);
        });
    });

    await new Promise(r => mockUpstream.listen(0, '127.0.0.1', r));
    const upPort = mockUpstream.address().port;
    const routerSrv = startMultiAccountRouter(0, {
        allowNewInstance: true,
        upstreamHost: '127.0.0.1',
        upstreamPort: upPort,
        upstreamProtocol: 'http:',
    });
    await new Promise(r => routerSrv.once('listening', r));
    const rPort = routerSrv.address().port;

    try {
        const genuineUa = 'antigravity/hub/2.39.0 (aidev_client; os_type=linux; arch=amd64; cl=1038497264)';
        const payload = JSON.stringify({ project: 'aicode-consumers' });
        const resp = await new Promise((resolve, reject) => {
            const rq = http.request({
                hostname: '127.0.0.1',
                port: rPort,
                path: '/v1internal:fetchAvailableModels',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'User-Agent': genuineUa,
                    'Accept-Encoding': 'gzip',
                    'Content-Length': Buffer.byteLength(payload),
                },
            }, (rs) => {
                let d = '';
                rs.on('data', c => d += c);
                rs.on('end', () => resolve({ status: rs.statusCode, body: d }));
            });
            rq.on('error', reject);
            rq.write(payload);
            rq.end();
        });

        assert.strictEqual(resp.status, 200);
        const parsedOut = JSON.parse(resp.body);
        assert.ok(parsedOut.models && parsedOut.models['gemini-4-hydrogen-high']);
        assert.strictEqual(captured.length, 1);
        assert.strictEqual(captured[0].headers['user-agent'], genuineUa);
        assert.strictEqual(captured[0].headers['accept-encoding'], 'gzip');
        assert.strictEqual(JSON.parse(captured[0].body).project, 'projects/u1-real');
    } finally {
        await new Promise(r => routerSrv.close(r));
        await new Promise(r => mockUpstream.close(r));
    }
});

test('telemetry loadCodeAssist sends minimal metadata payload without pluginType and extracts cloudaicompanionProject', async () => {
    const origHttpsReq = require('https').request;
    let sentHeaders = null;
    let sentBody = '';
    require('https').request = (opts, cb) => {
        sentHeaders = opts.headers;
        const ev = new (require('events').EventEmitter)();
        ev.write = (d) => { sentBody += String(d || ''); };
        ev.end = () => {
            const res = new (require('events').EventEmitter)();
            res.statusCode = 200;
            res.headers = { 'content-encoding': 'gzip' };
            process.nextTick(() => {
                cb(res);
                res.emit('data', zlib.gzipSync(Buffer.from(JSON.stringify({
                    currentTier: { id: 'g1-pro-tier' },
                    cloudaicompanionProject: 'projects/proj-from-lca',
                }))));
                res.emit('end');
            });
        };
        ev.destroy = () => {};
        return ev;
    };
    try {
        const info = await fetchAccountLoadCodeAssist('tok-test', 'user1@example.com');
        assert.strictEqual(sentBody, '{"metadata":{"ideType":"ANTIGRAVITY"}}');
        assert.strictEqual(sentHeaders['Accept-Encoding'], 'gzip');
        assert.ok(isGenuineAntigravityUserAgent(sentHeaders['User-Agent']));
        assert.strictEqual(info.cloudaicompanionProject, 'projects/proj-from-lca');
    } finally {
        require('https').request = origHttpsReq;
    }
});

test('go_egress sidecar strips internal headers, preserves genuine headers, and streams compressed/SSE responses', async () => {
    process.env.ANTIGRAVITY_FORCE_GO_EGRESS = '1';
    process.env.ANTIGRAVITY_GO_EGRESS_ALLOW_TEST = '1';
    const captured = [];
    const targetSrv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            captured.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
            if (req.url.includes('stream')) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('data: {"ok":1}\n\n');
                setTimeout(() => {
                    res.write('data: {"ok":2}\n\n');
                    res.end();
                }, 40);
                return;
            }
            const gz = zlib.gzipSync(Buffer.from(JSON.stringify({ hello: 'world' })));
            res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
            res.end(gz);
        });
    });

    await new Promise(r => targetSrv.listen(0, '127.0.0.1', r));
    const tPort = targetSrv.address().port;

    try {
        const state = await ensureGoEgress();
        assert.ok(state && state.port > 0 && state.token, 'go_egress binary should start and report port/token');

        const genuineUa = 'antigravity/hub/2.39.0 (aidev_client; os_type=linux; arch=amd64; cl=1038497264)';
        const jsonRes = await new Promise(async (resolve, reject) => {
            const rq = await openGoEgressRequestAsync({
                hostname: '127.0.0.1',
                port: tPort,
                protocol: 'http:',
                path: '/v1internal:fetchAvailableModels',
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer tok-go',
                    'User-Agent': genuineUa,
                    'Accept-Encoding': 'gzip',
                    'Content-Type': 'application/json',
                    'Content-Length': '2',
                },
                accountKey: 'user1@example.com',
            }, (rs) => {
                const bufs = [];
                rs.on('data', c => bufs.push(c));
                rs.on('end', () => {
                    const out = zlib.gunzipSync(Buffer.concat(bufs)).toString('utf8');
                    resolve({ status: rs.statusCode, body: JSON.parse(out) });
                });
            });
            rq.on('error', reject);
            rq.write('{}');
            rq.end();
        });
        assert.strictEqual(jsonRes.status, 200);
        assert.strictEqual(jsonRes.body.hello, 'world');

        const sseRes = await new Promise(async (resolve, reject) => {
            const rq = await openGoEgressRequestAsync({
                hostname: '127.0.0.1',
                port: tPort,
                protocol: 'http:',
                path: '/v1internal:streamGenerateContent?alt=sse',
                method: 'POST',
                headers: {
                    'Authorization': 'Bearer tok-go-2',
                    'User-Agent': genuineUa,
                    'Content-Type': 'application/json',
                    'Content-Length': '2',
                },
                accountKey: 'user2@example.com',
            }, (rs) => {
                let txt = '';
                rs.on('data', c => txt += c.toString('utf8'));
                rs.on('end', () => resolve({ status: rs.statusCode, text: txt }));
            });
            rq.on('error', reject);
            rq.write('{}');
            rq.end();
        });
        assert.strictEqual(sseRes.status, 200);
        assert.ok(sseRes.text.includes('{"ok":1}') && sseRes.text.includes('{"ok":2}'));

        assert.strictEqual(captured.length, 2);
        for (const reqInfo of captured) {
            assert.strictEqual(reqInfo.headers['user-agent'], genuineUa);
            const xAgyKeys = Object.keys(reqInfo.headers).filter(k => k.toLowerCase().startsWith('x-agy-'));
            assert.deepStrictEqual(xAgyKeys, [], 'go_egress must strip all internal X-Agy-* headers');
        }
        assert.strictEqual(captured[0].headers['accept-encoding'], 'gzip');

        resetGoEgressConnections('user1@example.com');
    } finally {
        shutdownGoEgress();
        delete process.env.ANTIGRAVITY_FORCE_GO_EGRESS;
        delete process.env.ANTIGRAVITY_GO_EGRESS_ALLOW_TEST;
        await new Promise(r => targetSrv.close(r));
    }
});
