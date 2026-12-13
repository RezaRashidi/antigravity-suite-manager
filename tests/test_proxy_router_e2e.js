'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const REPO = path.resolve(__dirname, '..');

function httpRequest(port, method, reqPath, headers = {}, body = '') {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            method,
            path: reqPath,
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    raw: Buffer.concat(chunks),
                    text: Buffer.concat(chunks).toString('utf8'),
                });
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('Proxy -> Router -> Mock Google Upstream full E2E flow', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-'));
    const origEnv = {
        HOME: process.env.HOME,
        REAL_HOME: process.env.REAL_HOME,
        ANTIGRAVITY_CONFIG_DIR: process.env.ANTIGRAVITY_CONFIG_DIR,
        ANTIGRAVITY_ACCOUNTS_DIR: process.env.ANTIGRAVITY_ACCOUNTS_DIR,
        ANTIGRAVITY_CACHE_DIR: process.env.ANTIGRAVITY_CACHE_DIR,
        ANTIGRAVITY_ERROR_LOG_DIR: process.env.ANTIGRAVITY_ERROR_LOG_DIR,
        ANTIGRAVITY_ROUTER_PORT: process.env.ANTIGRAVITY_ROUTER_PORT,
    };

    const errDir = path.join(tmp, 'errors');
    fs.mkdirSync(path.join(tmp, 'config', 'accounts'), { recursive: true });
    fs.mkdirSync(errDir, { recursive: true });
    process.env.HOME = tmp;
    process.env.REAL_HOME = tmp;
    process.env.ANTIGRAVITY_CONFIG_DIR = path.join(tmp, 'config');
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmp, 'config', 'accounts');
    process.env.ANTIGRAVITY_CACHE_DIR = path.join(tmp, 'cache');
    process.env.ANTIGRAVITY_ERROR_LOG_DIR = errDir;

    const seenUpstream = [];
    const mockGoogle = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            seenUpstream.push({
                url: req.url,
                host: req.headers.host,
                body: Buffer.concat(chunks).toString('utf8'),
            });
            if (req.url.includes(':loadCodeAssist')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ cloudaicompanionProject: 'proj-e2e', currentTier: { id: 'free' } }));
                return;
            }
            if (req.url.includes(':onboardUser')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ done: true, response: { cloudaicompanionProject: { id: 'proj-e2e' } } }));
                return;
            }
            if (req.url.includes(':listExperiments')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ flags: { e2e_experiment_flag: true } }));
                return;
            }
            if (req.url.includes('fetchAvailableModels')) {
                const gz = zlib.gzipSync(JSON.stringify({
                    models: { 'gemini-2.5-flash': { displayName: 'Gemini 2.5 Flash' } },
                }));
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
                res.end(gz);
                return;
            }
            if (req.url.includes('streamGenerateContent')) {
                const sse =
                    'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'سلام ' }] } }] }) + '\n\n' +
                    'data: ' + JSON.stringify({
                        candidates: [{ content: { parts: [{ text: 'E2E تست 🚀' }] }, finishReason: 'STOP' }],
                        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8 },
                    }) + '\n\n';
                const gz = zlib.gzipSync(Buffer.from(sse, 'utf8'));
                res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Content-Encoding': 'gzip' });
                res.end(gz);
                return;
            }
            res.writeHead(404);
            res.end('{}');
        });
    });

    await new Promise((r) => mockGoogle.listen(0, '127.0.0.1', r));
    const mockGooglePort = mockGoogle.address().port;

    const routerMod = require(path.join(REPO, 'bin/lib/patch/router/server.js'));
    const routerSrv = routerMod.startMultiAccountRouter(0, {
        allowNewInstance: true,
        upstreamHost: '127.0.0.1',
        upstreamPort: mockGooglePort,
        upstreamProtocol: 'http:',
        ttfbTimeoutMs: 5000,
    });
    await new Promise((r) => (routerSrv.listening ? r() : routerSrv.once('listening', r)));
    const routerPort = routerSrv.address().port;

    process.env.ANTIGRAVITY_ROUTER_PORT = String(routerPort);
    const googleUpstreamPath = path.join(REPO, 'vendor/antigravity-model-proxy/dist/proxy/googleUpstream.js');
    delete require.cache[require.resolve(googleUpstreamPath)];
    const { proxyToGoogle } = require(googleUpstreamPath);

    // Thin proxy frontend mimicking model-proxy calling proxyToGoogle(...)
    const proxyFrontend = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            proxyToGoogle(req, res, Buffer.concat(chunks).toString('utf8'), true);
        });
    });
    await new Promise((r) => proxyFrontend.listen(0, '127.0.0.1', r));
    const proxyPort = proxyFrontend.address().port;

    try {
        // 1. Control-plane Google RPCs through proxyToGoogle -> router -> mockGoogle
        const lca = await httpRequest(proxyPort, 'POST', '/v1internal:loadCodeAssist', {
            'Host': 'daily-cloudcode-pa.googleapis.com',
            'Content-Type': 'application/json',
        }, '{"metadata":{}}');
        assert.equal(lca.statusCode, 200);
        assert.equal(JSON.parse(lca.text).cloudaicompanionProject, 'proj-e2e');

        const onb = await httpRequest(proxyPort, 'POST', '/v1internal:onboardUser', {
            'Host': 'daily-cloudcode-pa.googleapis.com',
            'Content-Type': 'application/json',
        }, '{"tierId":"free"}');
        assert.equal(onb.statusCode, 200);
        assert.equal(JSON.parse(onb.text).done, true);

        const exp = await httpRequest(proxyPort, 'POST', '/v1internal:listExperiments', {
            'Host': 'daily-cloudcode-pa.googleapis.com',
            'Content-Type': 'application/json',
        }, '{}');
        assert.equal(exp.statusCode, 200);
        assert.equal(JSON.parse(exp.text).flags.e2e_experiment_flag, true);

        const cat = await httpRequest(proxyPort, 'POST', '/v1internal:fetchAvailableModels', {
            'Host': 'daily-cloudcode-pa.googleapis.com',
            'Content-Type': 'application/json',
        }, '{}');
        assert.equal(cat.statusCode, 200);
        const catBody = cat.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(cat.raw).toString('utf8') : cat.text;
        assert.ok(JSON.parse(catBody).models['gemini-2.5-flash']);

        // 2. Gzipped Persian + Emoji SSE stream end-to-end
        const gen = await httpRequest(proxyPort, 'POST', '/v1internal:streamGenerateContent?alt=sse', {
            'Host': 'daily-cloudcode-pa.googleapis.com',
            'Content-Type': 'application/json',
        }, JSON.stringify({ model: 'gemini-2.5-flash', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }));
        assert.equal(gen.statusCode, 200);
        const sseText = gen.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(gen.raw).toString('utf8') : gen.text;
        assert.ok(sseText.includes('سلام ') && sseText.includes('E2E تست 🚀'), `Expected full UTF-8 SSE, got: ${sseText}`);
        assert.ok(sseText.includes('"finishReason":"STOP"'));
        assert.ok(seenUpstream.length >= 5);

        // 3. Direct DNS-rebinding attack against router MUST return 403 and record security_block
        const evil = await httpRequest(routerPort, 'POST', '/v1internal:loadCodeAssist', {
            'Host': 'evil.example.com',
            'Content-Type': 'application/json',
        }, '{}');
        assert.equal(evil.statusCode, 403);
        const errFiles = fs.readdirSync(errDir).filter((f) => f.endsWith('.jsonl'));
        assert.ok(errFiles.length >= 1, 'expected errors.jsonl written on 403 block');
        const records = fs.readFileSync(path.join(errDir, errFiles[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.ok(records.some((r) => r.category === 'security_block' && r.statusCode === 403 && r.reason === 'forbidden_origin_or_host'));
    } finally {
        await new Promise((r) => proxyFrontend.close(r));
        await new Promise((r) => routerSrv.close(r));
        await new Promise((r) => mockGoogle.close(r));
        for (const [k, v] of Object.entries(origEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
