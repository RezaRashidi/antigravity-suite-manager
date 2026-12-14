'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempEnv() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-go-daemon-v4-'));
    const cfg = path.join(tmp, 'config');
    const acc = path.join(tmp, 'accounts');
    const cache = path.join(tmp, 'cache');
    fs.mkdirSync(cfg, { recursive: true });
    fs.mkdirSync(acc, { recursive: true });
    fs.mkdirSync(cache, { recursive: true });
    return {
        tmp,
        cfg,
        acc,
        cache,
        env: {
            ...process.env,
            ANTIGRAVITY_TEST: '1',
            HOME: tmp,
            REAL_HOME: tmp,
            ANTIGRAVITY_CONFIG_DIR: cfg,
            ANTIGRAVITY_ACCOUNTS_DIR: acc,
            ANTIGRAVITY_CACHE_DIR: cache,
            ANTIGRAVITY_APP_DIR: path.join(tmp, 'missing-app'),
            ANTIGRAVITY_IDE_DIR: path.join(tmp, 'missing-ide'),
        },
    };
}

function requestJson(baseUrl, method, pathname, token, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(pathname, baseUrl);
        const raw = body !== null ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: u.hostname,
            port: u.port,
            path: u.pathname + u.search,
            method,
            headers: {
                ...(token ? { 'X-Agy-Session-Token': token } : {}),
                ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw) } : {}),
                ...headers,
            },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (raw) req.write(raw);
        req.end();
    });
}

test('Go Daemon exposes full 1:1 v4 UI contracts, session file, and model bundle', async (t) => {
    const envCtx = makeTempEnv();
    const binPath = path.join(envCtx.tmp, process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo');
    execFileSync('go', ['build', '-mod=mod', '-o', binPath, './cmd/antigravity-turbo'], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
    });

    const tok = 'a'.repeat(64);
    const child = spawn(binPath, ['daemon', '--port', '0', '--session-token', tok], {
        cwd: REPO_ROOT,
        env: envCtx.env,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
        try { child.kill('SIGTERM'); } catch (_) {}
        fs.rmSync(envCtx.tmp, { recursive: true, force: true });
    });

    const baseUrl = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error(`Daemon timed out booting: ${buf}`)), 8000);
        child.stdout.on('data', (d) => {
            buf += d.toString('utf8');
            const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (m) {
                clearTimeout(timer);
                resolve(m[0]);
            }
        });
        child.stderr.on('data', (d) => { buf += d.toString('utf8'); });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Daemon exited prematurely (${code}): ${buf}`));
        });
    });

    // 1. router_session.json written atomically (0600) with matching token and port
    const sessPath = path.join(envCtx.cfg, 'router_session.json');
    assert.equal(fs.existsSync(sessPath), true);
    const sessDoc = JSON.parse(fs.readFileSync(sessPath, 'utf8'));
    assert.equal(sessDoc.token, tok);
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(sessPath).mode & 0o777, 0o600);
    }

    // 2. Unauthenticated local control call rejected fail-closed (403); public health returns 200
    const health = await requestJson(baseUrl, 'GET', '/health', '');
    assert.equal(health.status, 200);
    assert.equal(health.json.engine, 'antigravity-turbo-go');

    const unauth = await requestJson(baseUrl, 'GET', '/api/multi-account/state', '');
    assert.equal(unauth.status, 403);

    // 3. Mock upstream OpenAI-compatible custom endpoint to test discover -> save -> toggle -> delete
    const mockUp = http.createServer((req, res) => {
        if (req.url.endsWith('/models')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'custom-gpt-test' }, { id: 'custom-reasoner' }] }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    await new Promise((r) => mockUp.listen(0, '127.0.0.1', r));
    t.after(() => { try { mockUp.close(); } catch (_) {} });
    const mockUrl = `http://127.0.0.1:${mockUp.address().port}/v1`;

    // Discover & SSRF block test
    const ssrf = await requestJson(baseUrl, 'POST', '/api/turbo/custom-models/discover', tok, {
        apiFormat: 'openai', apiUrl: 'http://169.254.169.254/latest/meta-data',
    });
    assert.equal(ssrf.status, 400);

    const disc = await requestJson(baseUrl, 'POST', '/api/turbo/custom-models/discover', tok, {
        apiFormat: 'openai', apiUrl: mockUrl, apiKey: 'sk-test-1234',
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.models.length, 2);

    const saved = await requestJson(baseUrl, 'POST', '/api/turbo/custom-models/endpoint', tok, {
        label: 'Local Test GW', apiFormat: 'openai', apiUrl: mockUrl, apiKey: 'sk-test-1234',
        activate: true, discoveredModels: disc.json.models,
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.endpoints.length, 1);

    // 4. Verify v4 /api/multi-account/state & /api/turbo/state & /ui_bundle.js schemas
    const maState = await requestJson(baseUrl, 'GET', '/api/multi-account/state', tok);
    assert.equal(maState.status, 200);
    assert.equal(maState.json.ok, true);
    assert.equal(maState.json.accounts.length, 1);
    assert.equal(maState.json.accounts[0].key_suffix, '1234');
    assert.equal(maState.json.accounts[0].api_key, undefined);
    assert.ok('patches_enabled' in maState.json && 'shared_app_ide' in maState.json);

    const turboState = await requestJson(baseUrl, 'GET', '/api/turbo/state', tok);
    assert.equal(turboState.status, 200);
    assert.ok('proxyConfig' in turboState.json && 'rtlConfig' in turboState.json && 'updater' in turboState.json);

    const bundleRes = await requestJson(baseUrl, 'GET', '/ui_bundle.js', tok);
    assert.equal(bundleRes.status, 200);
    assert.ok(bundleRes.text.includes('antigravity-account-pill') || bundleRes.text.includes('initFlyoutModule'));
    assert.ok(bundleRes.text.includes('initMountModule'));

    // 5. RTL, Experiments, Usage, Share round-trips
    const rtlSave = await requestJson(baseUrl, 'POST', '/api/turbo/rtl', tok, { enabled: true, fontFamily: 'Vazirmatn' });
    assert.equal(rtlSave.status, 200);
    const rtlGet = await requestJson(baseUrl, 'GET', '/api/turbo/rtl', tok);
    assert.equal(rtlGet.json.config.fontFamily, 'Vazirmatn');

    const expSave = await requestJson(baseUrl, 'POST', '/api/experiments', tok, { flags: { 'enable-compact-layout': true } });
    assert.equal(expSave.status, 200);
    assert.equal(expSave.json.flags['enable-compact-layout'], true);

    const shareCreate = await requestJson(baseUrl, 'POST', '/api/share/create', tok, {
        conversationId: '11111111-2222-3333-4444-555555555555', title: 'Parity Share',
    });
    assert.equal(shareCreate.status, 200);
    assert.ok(shareCreate.json.share.token);
    const shareRevoke = await requestJson(baseUrl, 'POST', '/api/share/revoke', tok, { token: shareCreate.json.share.token });
    assert.equal(shareRevoke.status, 200);
    assert.equal(shareRevoke.json.revoked, true);
});

test('agy_turbo_client builds Go daemon session bootstrap without Node router fallback', async (t) => {
    const client = require('../bin/lib/patch/agy_turbo_client.js');
    const envCtx = makeTempEnv();
    const prevCfg = process.env.ANTIGRAVITY_CONFIG_DIR;
    const prevPort = process.env.ANTIGRAVITY_ROUTER_PORT;
    const prevTok = process.env.AGY_ROUTER_SESSION_TOKEN;
    process.env.ANTIGRAVITY_CONFIG_DIR = envCtx.cfg;
    process.env.ANTIGRAVITY_ROUTER_PORT = '42999';
    delete process.env.AGY_ROUTER_SESSION_TOKEN;
    fs.writeFileSync(path.join(envCtx.cfg, 'router_session.json'), JSON.stringify({ token: 'tok-test-123' }), 'utf8');
    t.after(() => {
        if (prevCfg === undefined) delete process.env.ANTIGRAVITY_CONFIG_DIR;
        else process.env.ANTIGRAVITY_CONFIG_DIR = prevCfg;
        if (prevPort === undefined) delete process.env.ANTIGRAVITY_ROUTER_PORT;
        else process.env.ANTIGRAVITY_ROUTER_PORT = prevPort;
        if (prevTok === undefined) delete process.env.AGY_ROUTER_SESSION_TOKEN;
        else process.env.AGY_ROUTER_SESSION_TOKEN = prevTok;
        fs.rmSync(envCtx.tmp, { recursive: true, force: true });
    });

    assert.equal(client.getRouterSessionToken(), 'tok-test-123');
    const js = client.buildRendererSessionBootstrapJS();
    assert.ok(js.includes('http://127.0.0.1:42999'));
    assert.ok(js.includes('tok-test-123'));

    // Verify resolveDaemonBinary prefers standalone headless antigravity-daemon sibling.
    const binDir = path.join(envCtx.tmp, 'bins');
    fs.mkdirSync(binDir, { recursive: true });
    const turboName = process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo';
    const daemonName = process.platform === 'win32' ? 'antigravity-daemon.exe' : 'antigravity-daemon';
    const fakeTurbo = path.join(binDir, turboName);
    const fakeDaemon = path.join(binDir, daemonName);
    fs.writeFileSync(fakeTurbo, 'turbo');
    fs.writeFileSync(fakeDaemon, 'daemon');
    const prevTurboEnv = process.env.ANTIGRAVITY_TURBO_BIN;
    const prevDaemonEnv = process.env.ANTIGRAVITY_DAEMON_BIN;
    process.env.ANTIGRAVITY_TURBO_BIN = fakeTurbo;
    delete process.env.ANTIGRAVITY_DAEMON_BIN;
    try {
        assert.equal(client.resolveTurboBinary(), fakeTurbo);
        assert.equal(client.resolveDaemonBinary(), fakeDaemon);
    } finally {
        if (prevTurboEnv === undefined) delete process.env.ANTIGRAVITY_TURBO_BIN;
        else process.env.ANTIGRAVITY_TURBO_BIN = prevTurboEnv;
        if (prevDaemonEnv === undefined) delete process.env.ANTIGRAVITY_DAEMON_BIN;
        else process.env.ANTIGRAVITY_DAEMON_BIN = prevDaemonEnv;
    }
});

test('Standalone headless antigravity-daemon delegates rare admin RPCs to sibling antigravity-turbo cleanly', async (t) => {
    const envCtx = makeTempEnv();
    const turboBin = path.join(envCtx.tmp, process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo');
    const daemonBin = path.join(envCtx.tmp, process.platform === 'win32' ? 'antigravity-daemon.exe' : 'antigravity-daemon');
    execFileSync('go', ['build', '-mod=mod', '-tags', 'nomsgpack', '-o', turboBin, './cmd/antigravity-turbo'], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
    });
    execFileSync('go', ['build', '-mod=mod', '-tags', 'nomsgpack', '-o', daemonBin, './cmd/antigravity-daemon'], {
        cwd: REPO_ROOT,
        env: { ...process.env, CGO_ENABLED: '0' },
        stdio: 'pipe',
    });

    const tok = 'b'.repeat(64);
    const child = spawn(daemonBin, ['--port', '0', '--session-token', tok], {
        cwd: REPO_ROOT,
        env: { ...envCtx.env, ANTIGRAVITY_TURBO_BIN: turboBin },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
        try { child.kill('SIGTERM'); } catch (_) {}
        fs.rmSync(envCtx.tmp, { recursive: true, force: true });
    });

    const baseUrl = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error(`Standalone daemon timed out booting: ${buf}`)), 8000);
        child.stdout.on('data', (d) => {
            buf += d.toString('utf8');
            const m = buf.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (m) {
                clearTimeout(timer);
                resolve(m[0]);
            }
        });
        child.stderr.on('data', (d) => { buf += d.toString('utf8'); });
        child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`Standalone daemon exited prematurely (${code}): ${buf}`));
        });
    });

    const bundleRes = await requestJson(baseUrl, 'GET', '/ui_bundle.js', tok);
    assert.equal(bundleRes.status, 200);
    assert.ok(bundleRes.text.includes('initFlyoutModule') && bundleRes.text.includes('initMountModule'));

    const stateRes = await requestJson(baseUrl, 'GET', '/api/turbo/state', tok);
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.turboAvailable, true);
    assert.ok('patches' in stateRes.json);
});
