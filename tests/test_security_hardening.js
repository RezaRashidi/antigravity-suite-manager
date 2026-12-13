const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_sec_test_'));
const accountsDir = path.join(tmpDir, 'accounts');
fs.mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accountsDir;
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_TEST = '1';

const { startMultiAccountRouter } = require('../bin/lib/patch/router/server.js');
const { handleApiRequest, isAllowedOrigin } = require('../bin/lib/patch/router/api.js');
const { writeJsonAtomic, isValidEmailIdentifier } = require('../bin/lib/patch/router/accounts.js');
const { getSessionAudit } = require('../bin/lib/patch/router/usage_live.js');

async function run() {
    let srv = null;
    try {
        // Seed account with sensitive OAuth tokens
        const accPath = path.join(accountsDir, 'user1@example.com.json');
        writeJsonAtomic(accPath, {
            email: 'user1@example.com',
            tier: 'Paid Pro',
            token: { access_token: 'secret-access-tok', refresh_token: 'secret-refresh-tok' },
            id_token: 'secret-id-tok',
            access_token: 'secret-top-access',
        });

        // 1. Token file permissions must be 0600
        const mode = fs.statSync(accPath).mode & 0o777;
        assert.strictEqual(mode, 0o600, `Expected 0600 mode on account JSON, got ${mode.toString(8)}`);

        // 2. Router default bind address must be 127.0.0.1 (never 0.0.0.0)
        srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((resolve) => srv.once('listening', resolve));
        const addr = srv.address();
        assert.strictEqual(addr.address, '127.0.0.1', 'Router must bind strictly to 127.0.0.1 by default');

        // 3. CORS & Origin allowlist enforcement
        assert.strictEqual(isAllowedOrigin('http://127.0.0.1:51234'), true);
        assert.strictEqual(isAllowedOrigin('http://localhost:3000'), true);
        assert.strictEqual(isAllowedOrigin('vscode-webview://abc123'), true);
        assert.strictEqual(isAllowedOrigin('vscode-file://vscode-app'), true);
        assert.strictEqual(isAllowedOrigin('https://evil.example'), false);
        assert.strictEqual(isAllowedOrigin('null'), false);

        const httpReq = (urlPath, method, headers = {}, body = '', opts = {}) => new Promise((resolve, reject) => {
            const finalHeaders = { ...headers };
            if (!opts.omitToken && !finalHeaders['X-Agy-Session-Token'] && srv?.sessionToken) {
                finalHeaders['X-Agy-Session-Token'] = srv.sessionToken;
            }
            const req = http.request({ host: '127.0.0.1', port: addr.port, path: urlPath, method, headers: finalHeaders }, (res) => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
            });
            req.on('error', reject);
            if (body) req.write(body);
            req.end();
        });

        // Missing or wrong session token MUST return 401 Unauthorized, and spoofed gateway header MUST fail closed
        const unauthRes = await httpReq('/api/multi-account/state', 'GET', {}, '', { omitToken: true });
        assert.strictEqual(unauthRes.status, 401, 'Missing X-Agy-Session-Token must return 401');
        const spoofGwRes = await httpReq('/api/turbo/state', 'GET', {
            'X-Agy-Remote-Gateway': '1',
            'X-Agy-Share-Scope': 'server',
        }, '', { omitToken: true });
        assert.ok(spoofGwRes.status === 401 || spoofGwRes.status === 403, 'Spoofed x-agy-remote-gateway + server scope must be blocked');

        // Disallowed origin rejected with 403 and no CORS wildcard
        const evilRes = await httpReq('/api/multi-account/state', 'GET', { Origin: 'https://evil.example' });
        assert.strictEqual(evilRes.status, 403);
        assert.strictEqual(evilRes.headers['access-control-allow-origin'], undefined);

        // Null origin rejected with 403
        const nullRes = await httpReq('/api/multi-account/state', 'GET', { Origin: 'null' });
        assert.strictEqual(nullRes.status, 403);

        // Cross-site fetch without allowed origin rejected with 403
        const crossRes = await httpReq('/api/multi-account/state', 'GET', { 'Sec-Fetch-Site': 'cross-site' });
        assert.strictEqual(crossRes.status, 403);

        // Allowed localhost origin reflects exact origin (never *) and redacts OAuth tokens
        const okRes = await httpReq('/api/multi-account/state', 'GET', { Origin: 'http://127.0.0.1:41234' });
        assert.strictEqual(okRes.status, 200);
        assert.strictEqual(okRes.headers['access-control-allow-origin'], 'http://127.0.0.1:41234');
        const statePayload = JSON.parse(okRes.body);
        const acc = statePayload.accounts.find(a => a.email === 'user1@example.com');
        assert.ok(acc, 'user1@example.com must be returned');
        assert.strictEqual(acc.token, undefined, 'token must be stripped from /api/multi-account/state');
        assert.strictEqual(acc.access_token, undefined, 'access_token must be stripped');
        assert.strictEqual(acc.refresh_token, undefined, 'refresh_token must be stripped');
        assert.strictEqual(acc.id_token, undefined, 'id_token must be stripped');

        // 4. Path traversal blocked on /api/multi-account/remove
        const victimFile = path.join(tmpDir, 'victim.json');
        fs.writeFileSync(victimFile, '{"keep":true}', 'utf8');
        assert.strictEqual(isValidEmailIdentifier('../victim'), false);
        assert.strictEqual(isValidEmailIdentifier('a/b@example.com'), false);
        const rmRes = await httpReq(
            '/api/multi-account/remove',
            'POST',
            { 'Content-Type': 'application/json' },
            JSON.stringify({ email: '../victim' })
        );
        assert.strictEqual(rmRes.status, 400);
        assert.ok(fs.existsSync(victimFile), 'Traversal must never delete files outside ACCOUNTS_DIR');

        // 5. Path traversal blocked on getSessionAudit
        const auditRes = getSessionAudit('../../etc/passwd');
        assert.strictEqual(auditRes.error, 'Invalid cascadeId');

        // 6. Oversized /api/* body rejected with 413
        const hugeBody = 'x'.repeat(1024 * 1024 + 64);
        let bigStatus = 0;
        try {
            const bigRes = await httpReq('/api/experiments', 'POST', { 'Content-Type': 'application/json' }, hugeBody);
            bigStatus = bigRes.status;
        } catch (_) {
            // Connection reset after 413 destroy is acceptable
            bigStatus = 413;
        }
        assert.strictEqual(bigStatus, 413);

        // 7. Flyout XSS escaping, https-only verify_url, and zero Trusted Types bypass
        const flyoutCode = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/ui/flyout.js'), 'utf8');
        assert.ok(!flyoutCode.includes('createPolicy'), 'flyout.js must not create pass-through Trusted Types policies');
        assert.ok(!flyoutCode.includes('.innerHTML'), 'flyout.js must not assign innerHTML');
        const sandbox = { window: {} };
        vm.createContext(sandbox);
        vm.runInContext(flyoutCode, sandbox);
        const xssHtml = sandbox.window.__antigravityBuildFlyout({
            email: 'user1@example.com',
            tier: 'Verify Required',
            license_status: 'verify_required',
            verify_url: 'javascript:alert(1)',
            quotas: [{ family: 'gemini', window: '5h', percent: 50, label: '<img src=x onerror=alert(1)>' }],
        });
        assert.ok(!xssHtml.includes('javascript:alert(1)'), 'javascript: scheme must be blocked in verify_url');
        assert.ok(xssHtml.includes('https://accounts.google.com/ServiceLogin'), 'Invalid verify_url must fall back to https ServiceLogin');

        const bucketXssHtml = sandbox.window.__antigravityBuildFlyout({
            email: 'user1@example.com',
            tier: 'PRO',
            quotas: [{ family: 'gemini', window: '5h', percent: 50, label: '<script>alert(1)</script>' }],
        });
        assert.ok(!bucketXssHtml.includes('<script>alert(1)</script>'), 'Bucket labels must be HTML escaped');

        // 8. multi_account_ui.js must not assign innerHTML or relax CSP to wildcard ports
        const uiCode = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(__dirname, '../bin/lib/patch/multi_account_ui.js'));
        assert.ok(!uiCode.includes('.innerHTML'), 'multi_account_ui.js must not use innerHTML');
        const ideCode = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/antigravity-multi-account-ide.js'), 'utf8');
        assert.ok(!ideCode.includes('127.0.0.1:*'), 'IDE CSP relaxation must not allow wildcard localhost ports');
        assert.ok(
            ideCode.includes('127.0.0.1:41999') || ideCode.includes('127.0.0.1:${ROUTER_PORT}'),
            'IDE CSP should scope strictly to the configured router port'
        );

        // 9. Experiments console-message bridge requires per-window cryptographic token
        const expHookCode = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/experiments/experiments_app_hook.js'), 'utf8');
        assert.ok(expHookCode.includes('randomBytes'), 'experiments_app_hook.js must authenticate console bridge with per-window token');
        assert.ok(expHookCode.includes('BLOCKED_OPEN_EXTS'), 'experiments_app_hook.js must block opening dangerous executable extensions');

        // 10. Direct handleApiRequest check for non-browser empty origin works cleanly
        let st = 0;
        let bd = '';
        const h = handleApiRequest(
            { url: '/api/multi-account/state', method: 'GET', headers: { 'x-agy-session-token': srv.sessionToken } },
            { setHeader: () => {}, writeHead: (c) => { st = c; }, end: (s) => { bd = s; } },
            ''
        );
        assert.strictEqual(h, true);
        assert.strictEqual(st, 200);
        assert.strictEqual(JSON.parse(bd).accounts[0].token, undefined);

        // 11. proxy_discovery.js blocks SSRF endpoints (metadata IP, private RFC1918, cleartext)
        const { probeAntigravityEndpoint } = require('../bin/lib/patch/router/proxy_discovery.js');
        for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/v1', 'https://192.168.1.1/']) {
            const pRes = await probeAntigravityEndpoint(null, { endpointUrl: badUrl, timeoutMs: 300 });
            assert.strictEqual(pRes.ok, false);
            assert.strictEqual(pRes.statusCode, 400);
            assert.strictEqual(pRes.error, 'Forbidden probe endpoint host');
        }

        // 12. turbo_api.js rejects non-HTTPS custom download URLs & invalid versions on /api/turbo/apply
        const turboApi = require('../bin/lib/patch/router/turbo_api.js');
        const callTurbo = (url, method, bodyObj) => new Promise((resolve) => {
            let status = 0;
            let raw = '';
            const reqMock = { url, method, headers: { host: '127.0.0.1:41999', 'x-agy-session-token': srv.sessionToken }, socket: { remoteAddress: '127.0.0.1' } };
            const resMock = {
                setHeader: () => {},
                writeHead: (c) => { status = c; },
                end: (d) => { raw = String(d || ''); resolve({ status, body: JSON.parse(raw || '{}') }); },
            };
            const handled = turboApi.handleTurboApiRequest(reqMock, resMock, JSON.stringify(bodyObj || {}));
            assert.strictEqual(handled, true);
        });
        const badDl = await callTurbo('/api/turbo/apply', 'POST', { target: 'app', mode: 'full', url: 'http://evil.example.org/app.deb' });
        assert.strictEqual(badDl.status, 400);
        assert.match(badDl.body.error, /https/i);
        const badVer = await callTurbo('/api/turbo/apply', 'POST', { target: 'app', mode: 'full', version: '--evil-flag' });
        assert.strictEqual(badVer.status, 400);

        console.log('✓ All Node security hardening tests passed successfully');
    } finally {
        if (srv) srv.close();
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

test('Node security hardening: 0600 tokens, redacted responses, origin guard, and audit isolation', async () => {
    await run();
});
