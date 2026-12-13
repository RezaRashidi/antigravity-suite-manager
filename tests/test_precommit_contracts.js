const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeHttpRequester(port) {
    return (urlPath, method = 'GET', body = '', headers = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

test('Precommit contracts: /api/turbo/state & /api/turbo/proxy redaction + /gemini-native/ 403 gate', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_precommit_api_'));
    const cfgDir = path.join(tmpDir, '.config', 'antigravity');
    const accDir = path.join(cfgDir, 'accounts');
    fs.mkdirSync(accDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(cfgDir, 'proxy.json'), JSON.stringify({
        mode: 'http',
        url: 'http://alice:super-secret-pw@127.0.0.1:8888',
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(accDir, 'user1@example.com.json'), JSON.stringify({
        email: 'user1@example.com',
        provider: 'custom_endpoint',
        api_key: 'sk-topsecret-custom-key',
        token: { access_token: 'tok-topsecret-access', refresh_token: 'ref-topsecret-refresh' },
    }), { mode: 0o600 });

    const prevRealHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevCfgDir = process.env.ANTIGRAVITY_CONFIG_DIR;
    const prevProxyCfg = process.env.ANTIGRAVITY_PROXY_CONFIG;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.REAL_HOME = tmpDir;
    process.env.ANTIGRAVITY_CONFIG_DIR = cfgDir;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = accDir;
    process.env.ANTIGRAVITY_PROXY_CONFIG = path.join(cfgDir, 'proxy.json');
    process.env.ANTIGRAVITY_TEST = '1';

    let srv = null;
    try {
        const { startMultiAccountRouter } = require('../bin/lib/patch/router/server.js');
        srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => srv.once('listening', r));
        const port = srv.address().port;
        const req = makeHttpRequester(port);
        const hdr = { 'X-Agy-Session-Token': srv.sessionToken };

        const stateRes = await req('/api/turbo/state?target=app', 'GET', '', hdr);
        assert.equal(stateRes.status, 200);
        assert.ok(!stateRes.body.includes('super-secret-pw'), '/api/turbo/state leaked proxy password');
        assert.ok(!stateRes.body.includes('sk-topsecret-custom-key'), '/api/turbo/state leaked api_key');
        assert.ok(!stateRes.body.includes('tok-topsecret-access'), '/api/turbo/state leaked access_token');
        assert.ok(!stateRes.body.includes('ref-topsecret-refresh'), '/api/turbo/state leaked refresh_token');

        const proxyRes = await req('/api/turbo/proxy', 'POST', JSON.stringify({
            mode: 'http',
            url: 'http://bob:another-secret-pass@127.0.0.1:8899',
        }), { 'Content-Type': 'application/json', ...hdr });
        assert.equal(proxyRes.status, 200);
        assert.ok(!proxyRes.body.includes('another-secret-pass'), '/api/turbo/proxy leaked proxy password');

        // Disabled gemini_key addon patch must return HTTP 403 on /gemini-native/
        const prevDisabledAddons = process.env.ANTIGRAVITY_DISABLED_ADDONS;
        process.env.ANTIGRAVITY_DISABLED_ADDONS = 'gemini_key';
        try {
            const gemRes = await req('/gemini-native/v1beta/models/gemini-2.5-flash:generateContent', 'POST', '{}', {
                'Content-Type': 'application/json',
            });
            assert.equal(gemRes.status, 403);
            const gemJson = JSON.parse(gemRes.body);
            assert.equal(gemJson.error.code, 403);
        } finally {
            if (prevDisabledAddons === undefined) delete process.env.ANTIGRAVITY_DISABLED_ADDONS;
            else process.env.ANTIGRAVITY_DISABLED_ADDONS = prevDisabledAddons;
        }
    } finally {
        if (srv) await new Promise((r) => srv.close(r));
        process.env.REAL_HOME = prevRealHome;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        process.env.ANTIGRAVITY_CONFIG_DIR = prevCfgDir;
        process.env.ANTIGRAVITY_PROXY_CONFIG = prevProxyCfg;
        process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Precommit contracts: usage_live incremental tailing, allTotals.sessions, and searchAllTranscriptsAsync', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_precommit_usage_'));
    const accDir = path.join(tmpDir, '.config', 'antigravity', 'accounts');
    const cid = 'cid-precommit-usage-1';
    const transcriptDir = path.join(tmpDir, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
    fs.mkdirSync(accDir, { recursive: true });
    fs.mkdirSync(transcriptDir, { recursive: true });

    const baseMs = Date.now();
    const nowIso = new Date(baseMs).toISOString();
    const timingsPath = path.join(transcriptDir, 'router_timings.jsonl');
    const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, [
        JSON.stringify({ timestamp: nowIso, role: 'user', text: 'Investigate antigravity_unique_needle_42 latency' }),
        JSON.stringify({ timestamp: nowIso, role: 'model', model: 'gemini-2.5-pro', step_index: 1, input_tokens: 1200, cache_read_tokens: 600, output_tokens: 250, thoughts_tokens: 80 }),
    ].join('\n') + '\n');

    fs.writeFileSync(timingsPath, JSON.stringify({
        ts: baseMs, endedAt: baseMs, startedAt: baseMs - 2710, model: 'gemini-2.5-pro', provider: 'google_oauth', account: 'user1@example.com',
        ttftMs: 210, genMs: 2500, totalMs: 2710, outputTokens: 250, inputTokens: 1200,
    }) + '\n');

    const prevRealHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    process.env.REAL_HOME = tmpDir;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = accDir;

    try {
        delete require.cache[require.resolve('../bin/lib/patch/router/usage_live.js')];
        const usageLive = require('../bin/lib/patch/router/usage_live.js');

        const dash = usageLive.getMultiAccountDashboard({ range: 'today', account: 'all' });
        assert.ok(dash.allAccountsTotals && dash.allAccountsTotals.sessions >= 1, `expected allAccountsTotals.sessions >= 1, got ${JSON.stringify(dash.allAccountsTotals)}`);

        const audit1 = usageLive.getSessionAudit(cid);
        assert.equal(audit1.turns.length, 1);

        // Append second user+model turn + timing line incrementally and verify incremental tailing picks up both
        const laterMs = baseMs + 2000;
        const laterIso = new Date(laterMs).toISOString();
        fs.appendFileSync(transcriptPath, [
            JSON.stringify({ timestamp: laterIso, role: 'user', step_index: 2, text: 'Follow up timing check' }),
            JSON.stringify({ timestamp: laterIso, role: 'model', model: 'gemini-2.5-pro', step_index: 3, input_tokens: 600, cache_read_tokens: 400, output_tokens: 140, thoughts_tokens: 20 }),
        ].join('\n') + '\n');
        fs.appendFileSync(timingsPath, JSON.stringify({
            ts: laterMs, endedAt: laterMs, startedAt: laterMs - 2180, model: 'gemini-2.5-pro', provider: 'google_oauth', account: 'user1@example.com',
            ttftMs: 180, genMs: 2000, totalMs: 2180, outputTokens: 140, inputTokens: 600,
        }) + '\n');
        const audit2 = usageLive.getSessionAudit(cid);
        assert.equal(audit2.turns.length, 2, 'expected incremental router_timings.jsonl + transcript.jsonl tailing to include appended turn');
        assert.equal(audit2.turns[1].ttftMs, 180);

        const searchOut = await usageLive.searchAllTranscriptsAsync('antigravity_unique_needle_42', 10);
        assert.ok(searchOut.results.some((r) => r.cascadeId === cid), 'expected async transcript search to match cid');
    } finally {
        process.env.REAL_HOME = prevRealHome;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Precommit contracts: flyout.js clamps box within viewport edges', () => {
    class MockEl {
        constructor(tag) {
            this.tagName = tag;
            this.className = '';
            this.textContent = '';
            this.style = {};
            this.attrs = {};
            this.children = [];
            this.offsetWidth = 320;
            this.classList = { _s: new Set(), add: (c) => this.classList._s.add(c), remove: (c) => this.classList._s.delete(c), contains: (c) => this.classList._s.has(c) };
        }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        appendChild(c) { this.children.push(c); return c; }
        replaceChildren(...nodes) { this.children = nodes; }
    }
    const sandbox = {
        window: { innerWidth: 800, innerHeight: 600, __antigravityFlyoutInit: false },
        document: {
            createElement: (t) => new MockEl(t),
            createElementNS: (_n, t) => new MockEl(t),
            createTextNode: (txt) => ({ textContent: String(txt) }),
        },
        URL,
        Date,
        Math,
        Number,
        Set,
        Object,
        Array,
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8'), sandbox);

    const flyout = new MockEl('div');
    const dropdown = { getBoundingClientRect: () => ({ left: 680, right: 790, top: 520, bottom: 590 }) };
    sandbox.window.__antigravityShowFlyout(flyout, {
        email: 'user1@example.com',
        provider: 'google_oauth',
        tier: 'Free Pro',
        buckets: [{ label: 'Gemini 2.5 Pro', remaining_fraction: 0.75 }],
    }, dropdown);

    const leftVal = parseFloat(flyout.style.left);
    assert.ok(leftVal >= 8 && leftVal + 320 <= 792, `flyout leaked outside 800px viewport: left=${flyout.style.left}`);
    assert.equal(flyout.style.maxWidth, 'calc(100vw - 16px)');
    assert.equal(flyout.style.maxHeight, 'calc(100vh - 20px)');
});

test('Precommit contracts: Bash CLI parses patch-codex, checksums, and trailing downgrade -y', () => {
    const parseSh = path.join(REPO_ROOT, 'bin/lib/sh/cli_parse.sh');
    const flagsSh = path.join(REPO_ROOT, 'bin/lib/sh/cli_flags.sh');

    const runParse = (argsStr) => {
        const script = `source "${flagsSh}"; source "${parseSh}"; show_help() { :; }; log_err() { echo "$*" >&2; }; parse_cli_args ${argsStr}; printf 'CMD=%s|SUB=%s|VER=%s|YES=%s|FORCE=%s|ARGS=%s\\n' "$COMMAND" "$SUB_COMMAND" "\${TARGET_DOWNGRADE_VER:-}" "\${NON_INTERACTIVE:-false}" "\${FORCE_INSTALL:-false}" "\${CMD_ARGS[*]}"`;
        return execFileSync('bash', ['-c', script], { encoding: 'utf8' }).trim();
    };

    const r1 = runParse('patch-codex ide --force');
    assert.match(r1, /^CMD=patch-codex\|SUB=ide\|VER=\|YES=false\|FORCE=true\|ARGS=--force$/);

    const r2 = runParse('unpatch-codex app');
    assert.match(r2, /^CMD=unpatch-codex\|SUB=app\|/);

    const r3 = runParse('checksums app --verify');
    assert.match(r3, /^CMD=checksums\|SUB=\|VER=\|YES=false\|FORCE=false\|ARGS=app --verify$/);

    const r4 = runParse('downgrade app 2.30.0 -y');
    assert.match(r4, /^CMD=downgrade\|SUB=app\|VER=2\.30\.0\|YES=true\|FORCE=false\|ARGS=$/);

    const r5 = runParse('downgrade-ide 2.31.1 --yes --force');
    assert.match(r5, /^CMD=downgrade\|SUB=ide\|VER=2\.31\.1\|YES=true\|FORCE=true\|ARGS=$/);
});
