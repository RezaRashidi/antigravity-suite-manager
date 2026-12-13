// Test suite for Dynamic Authentic User-Agent and Router GZIP/Stall Resilience
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_argon_ua_'));
process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmpDir, 'accounts');
fs.mkdirSync(process.env.ANTIGRAVITY_ACCOUNTS_DIR, { recursive: true });

const { getAuthenticUserAgent, getInstalledVersion } = require('../bin/lib/patch/router/ua.js');
const { resetProxyAgent } = require('../bin/lib/patch/router/proxy_agent.js');
const { startMultiAccountRouter } = require('../bin/lib/patch/router/server.js');
const { upsertProviderAccount } = require('../bin/lib/patch/router/accounts.js');
const { setActiveAccount } = require('../bin/lib/patch/router/bindings.js');

test('dynamic authentic UA formatting and router GZIP decompression hold', async () => {
    try {
        // Test 1: User-Agent Format
        const ver = getInstalledVersion();
        assert.ok(ver && ver.length >= 3, `Expected valid version string, got: ${ver}`);
        const ua = getAuthenticUserAgent();
        assert.ok(ua.startsWith('antigravity/hub/'), `UA must start with antigravity/hub/, got: ${ua}`);
        assert.ok(ua.includes('os_type='), `UA must include os_type, got: ${ua}`);
        assert.ok(ua.includes('arch='), `UA must include arch, got: ${ua}`);

        // Test 2: End-to-end Router GZIP Decompression on /v1internal:loadCodeAssist
        const acc = upsertProviderAccount({
            id: 'argon-user@example.com',
            provider: 'google_oauth',
            token: {
                access_token: 'ya29.argon-test-tok',
                refresh_token: '1//argon-refresh',
                expires_at: Math.floor((Date.now() + 3600000) / 1000),
            },
        });
        setActiveAccount(acc.email);

        const rawMock = JSON.stringify({
            ineligible: true,
            ineligibilityReason: 'LOCATION_UNSUPPORTED',
            currentTier: 'TEAMS_TIER_PRO',
        });
        const gzipped = zlib.gzipSync(Buffer.from(rawMock, 'utf8'));

        const upSrv = http.createServer((req, res) => {
            res.writeHead(200, {
                'Content-Type': 'application/json',
                'Content-Encoding': 'gzip',
                'Content-Length': gzipped.length,
            });
            res.end(gzipped);
        });
        await new Promise((r) => upSrv.listen(0, '127.0.0.1', r));
        const routerSrv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            host: '127.0.0.1',
            upstreamProtocol: 'http:',
            upstreamHost: '127.0.0.1',
            upstreamPort: upSrv.address().port,
        });
        await new Promise((r) => routerSrv.once('listening', r));

        try {
            const resp = await new Promise((resolve, reject) => {
                const req = http.request({
                    host: '127.0.0.1',
                    port: routerSrv.address().port,
                    path: '/v1internal:loadCodeAssist',
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
                }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('error', reject);
                req.end('{}');
            });
            assert.strictEqual(resp.status, 200);
            assert.strictEqual(resp.headers['content-encoding'], undefined, 'normalized response must strip compressed content-encoding');
            const parsedNorm = JSON.parse(resp.body);
            assert.strictEqual(parsedNorm.hasValidAuth, true);
            assert.strictEqual(parsedNorm.ineligible, undefined);
        } finally {
            await new Promise((r) => routerSrv.close(r));
            await new Promise((r) => upSrv.close(r));
        }

        // Test 3: resetProxyAgent safety
        resetProxyAgent();
        console.log('✓ All Router Argon & UA live HTTP tests passed!');
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
});
