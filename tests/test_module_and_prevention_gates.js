const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_prevent_'));
const accDir = path.join(tmpRoot, 'accounts');
const errDir = path.join(tmpRoot, 'logs');
fs.mkdirSync(accDir, { recursive: true });
fs.mkdirSync(errDir, { recursive: true });

const prevEnv = {
    ANTIGRAVITY_TEST: process.env.ANTIGRAVITY_TEST,
    REAL_HOME: process.env.REAL_HOME,
    HOME: process.env.HOME,
    ANTIGRAVITY_ACCOUNTS_DIR: process.env.ANTIGRAVITY_ACCOUNTS_DIR,
    ANTIGRAVITY_ERROR_LOG_DIR: process.env.ANTIGRAVITY_ERROR_LOG_DIR,
    ANTIGRAVITY_CONFIG_DIR: process.env.ANTIGRAVITY_CONFIG_DIR,
    ANTIGRAVITY_PROXY_CONFIG: process.env.ANTIGRAVITY_PROXY_CONFIG,
};

process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = tmpRoot;
process.env.HOME = tmpRoot;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accDir;
process.env.ANTIGRAVITY_ERROR_LOG_DIR = errDir;
process.env.ANTIGRAVITY_CONFIG_DIR = path.join(tmpRoot, '.config', 'antigravity');
process.env.ANTIGRAVITY_PROXY_CONFIG = path.join(tmpRoot, 'proxy.json');

const cleanups = [];
function closeSrv(srv) {
    return new Promise((resolve) => {
        try {
            if (!srv || !srv.listening) return resolve();
            try { srv.closeAllConnections?.(); } catch (_) {}
            srv.close(() => resolve());
        } catch (_) { resolve(); }
    });
}

after(async () => {
    for (const fn of cleanups.reverse()) {
        try { await fn(); } catch (_) {}
    }
    for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function walkJsFiles(dir, out = []) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === '__mocks__') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkJsFiles(full, out);
        else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
    }
    return out;
}

describe('Permanent Prevention & Regression Gates', () => {
    it('validates JS syntax, router destructured imports, exported call sites, and deploy.mjs closure', () => {
        for (const baseDir of [path.join(ROOT, 'bin/lib/patch'), path.join(ROOT, 'vendor/antigravity-model-proxy/dist')]) {
            for (const f of walkJsFiles(baseDir)) {
                const src = fs.readFileSync(f, 'utf8').replace(/^#!.*\n/, '');
                if (/^\s*import\s+(?:[\w*{]|\()/m.test(src)) {
                    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: src, stdio: 'pipe' });
                } else {
                    new vm.Script(src, { filename: f });
                }
            }
        }

        const routerDir = path.join(ROOT, 'bin/lib/patch/router');
        const exportsByFile = {};
        for (const f of fs.readdirSync(routerDir).filter((x) => x.endsWith('.js'))) {
            const mod = require(path.join(routerDir, f));
            if (mod && typeof mod === 'object') exportsByFile[f] = Object.keys(mod);
        }
        const allExports = new Set(Object.values(exportsByFile).flat());

        for (const f of fs.readdirSync(routerDir).filter((x) => x.endsWith('.js'))) {
            const full = path.join(routerDir, f);
            const src = fs.readFileSync(full, 'utf8');
            const reqRe = /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\(\s*['"](\.\/[^'"]+)['"]\s*\)(?!\s*\.)/g;
            let m;
            while ((m = reqRe.exec(src))) {
                const target = path.resolve(routerDir, m[2]);
                const mod = require(target);
                const names = m[1].split(',').map((s) => s.trim().split(':')[0].trim()).filter(Boolean);
                for (const name of names) {
                    assert.ok(name in mod, `Missing export ${name} in ${m[2]} imported by ${f}`);
                }
            }
            for (const sym of allExports) {
                if (sym.length < 6) continue;
                const callRe = new RegExp(`(?<![.\\w$])${sym}\\s*\\(`, 'g');
                if (!callRe.test(src)) continue;
                const declRe = new RegExp(`(?:function\\s+${sym}\\b|\\bget\\s+${sym}\\s*\\(|\\b${sym}\\s*=|\\((?:[^)]*,\\s*)?${sym}\\b|(?:const|let|var)\\s*\\{[^}]*\\b${sym}\\b[^}]*\\}|(?:const|let|var)\\s+${sym}\\b)`);
                assert.ok(declRe.test(src), `Router module ${f} calls ${sym}() without importing or declaring it`);
            }
        }

        // Verify vendor/antigravity-model-proxy/scripts/deploy.mjs REQUIRED_BUILD_FILES covers transitive require graph
        const proxyDist = path.join(ROOT, 'vendor/antigravity-model-proxy/dist');
        const deploySrc = fs.readFileSync(path.join(ROOT, 'vendor/antigravity-model-proxy/scripts/deploy.mjs'), 'utf8');
        const arrMatch = deploySrc.match(/REQUIRED_BUILD_FILES\s*=\s*\[([\s\S]*?)\]/);
        assert.ok(arrMatch);
        const reqSet = new Set([...arrMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]));
        const seen = new Set();
        const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
        const walkReq = (rel) => {
            let full = path.join(proxyDist, rel);
            if (!isFile(full)) {
                if (isFile(full + '.js')) { rel += '.js'; full += '.js'; }
                else if (isFile(path.join(full, 'index.js'))) { rel = path.posix.join(rel, 'index.js'); full = path.join(full, 'index.js'); }
            }
            if (seen.has(rel)) return;
            assert.ok(isFile(full), `Missing transitive file in proxy dist: ${rel}`);
            seen.add(rel);
            const src = fs.readFileSync(full, 'utf8');
            const rRe = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
            let rm;
            while ((rm = rRe.exec(src))) {
                const sub = path.posix.normalize(path.posix.join(path.posix.dirname(rel), rm[1]));
                if (!sub.startsWith('..')) walkReq(sub);
            }
        };
        for (const entry of ['proxy.js', 'customPreload.js', 'desktop.js', 'customIpc.js']) walkReq(entry);
        for (const dep of seen) {
            assert.ok(reqSet.has(dep), `deploy.mjs REQUIRED_BUILD_FILES missing transitive dep: ${dep}`);
        }
    });

    it('allows same-provider failover between paid API keys even when allowPaidFailover=false', () => {
        const { isFailoverProviderCompatible } = require(path.join(ROOT, 'bin/lib/patch/router/accounts_health.js'));
        const paidGem = { email: 'gemini-key-2', provider: 'gemini_api_key', api_key: 'AIzaTest2', paid_metered: true };
        const paidOai = { email: 'openai-key-2', provider: 'openai_api_key', api_key: 'sk-test2', paid_metered: true };
        assert.strictEqual(isFailoverProviderCompatible('gemini_api_key', paidGem, false), true);
        assert.strictEqual(isFailoverProviderCompatible('openai_api_key', paidOai, false), true);
        assert.strictEqual(isFailoverProviderCompatible('google_oauth', paidGem, false), false);
        assert.strictEqual(isFailoverProviderCompatible('google_oauth', paidGem, true), true);
    });

    it('routes Google 429 failover to gemini_api_key with getProxyAgent without ReferenceError', async () => {
        const devMock = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    candidates: [{ content: { role: 'model', parts: [{ text: 'from-byok' }] }, finishReason: 'STOP' }],
                }));
            });
        });
        await new Promise((r) => devMock.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(devMock));

        const googleMock = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'capacity exhausted' } }));
            });
        });
        await new Promise((r) => googleMock.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(googleMock));

        const future = new Date(Date.now() + 3600000).toISOString();
        fs.writeFileSync(path.join(accDir, 'user1@example.com.json'), JSON.stringify({
            email: 'user1@example.com',
            tier_type: 'Paid',
            token: { access_token: 'ya29.test1', refresh_token: '1//rt1', expiry: future },
        }));
        fs.writeFileSync(path.join(accDir, 'gemini-key-failover.json'), JSON.stringify({
            email: 'gemini-key-failover',
            provider: 'gemini_api_key',
            api_key: 'AIzaSyFakeKey1234567890',
            base_url: `http://127.0.0.1:${devMock.address().port}`,
            paid_metered: true,
        }));

        const { setActiveAccount } = require(path.join(ROOT, 'bin/lib/patch/router/bindings.js'));
        const { setRouterPolicyConfig } = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        setRouterPolicyConfig({ allowPaidKeyFailover: true });
        setActiveAccount('user1@example.com');

        const { startMultiAccountRouter } = require(path.join(ROOT, 'bin/lib/patch/router/server.js'));
        const srv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            upstreamHost: '127.0.0.1',
            upstreamPort: googleMock.address().port,
            upstreamProtocol: 'http:',
        });
        await new Promise((r) => (srv.listening ? r() : srv.once('listening', r)));
        cleanups.push(() => closeSrv(srv));

        const out = await new Promise((resolve, reject) => {
            const r = http.request({
                hostname: '127.0.0.1',
                port: srv.address().port,
                path: '/v1internal:generateContent',
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            }, (res) => {
                const c = [];
                res.on('data', (d) => c.push(d));
                res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8') }));
            });
            r.on('error', reject);
            r.end(JSON.stringify({ cascadeId: 'fo-byok-1', model: 'gemini-4-hydrogen' }));
        });
        assert.strictEqual(out.status, 200);
        assert.ok(out.body.includes('from-byok'));
    });

    it('cancels upstream Codex/Gemini streams via res.once("close") and handles Codex exhaustion cleanly', async () => {
        let upstreamDestroyed = false;
        let resolveUpstreamClosed;
        const upstreamClosed = new Promise((r) => { resolveUpstreamClosed = r; });
        let upstreamSocket;
        const slowUp = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hello ' })}\n\n`);
            upstreamSocket = res;
            const markClosed = () => { upstreamDestroyed = true; resolveUpstreamClosed(); };
            req.on('close', markClosed);
            res.on('close', markClosed);
        });
        await new Promise((r) => slowUp.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(slowUp));

        const { forwardCodexRequest } = require(path.join(ROOT, 'bin/lib/patch/router/codex_router.js'));
        const { bufferStream } = require(path.join(ROOT, 'bin/lib/patch/router/gemini_byok_catalog.js'));

        // Real HTTP server wrapping forwardCodexRequest so req ends BEFORE forwardCodexRequest awaits upstream
        const codexAcc = {
            email: 'openai-key-test@example.com',
            provider: 'openai_api_key',
            api_key: 'sk-test-codex-abort',
            base_url: `http://127.0.0.1:${slowUp.address().port}/v1/responses`,
        };
        const gw = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                void forwardCodexRequest(req, res, Buffer.concat(chunks).toString('utf8'), {
                    account: { ...codexAcc },
                    accountsMap: { 'openai-key-test@example.com': { ...codexAcc } },
                    model: 'gpt-6.3-astra',
                    cascadeId: 'abort-codex-1',
                    isStream: true,
                });
            });
        });
        await new Promise((r) => gw.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(gw));

        await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: gw.address().port,
                path: '/',
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            }, (res) => {
                res.once('data', () => {
                    req.destroy();
                    Promise.race([upstreamClosed, new Promise((r) => setTimeout(r, 1000))]).then(resolve);
                });
            });
            req.on('error', () => {});
            req.end(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }));
            setTimeout(() => reject(new Error('timed out waiting for chunk')), 3000);
        });
        try { upstreamSocket?.end(); } catch (_) {}
        assert.strictEqual(upstreamDestroyed, true, 'Upstream Codex stream must abort when HTTP client closes response');

        // Also assert bufferStream decodes gzip streams cleanly
        const { PassThrough } = require('node:stream');
        const gzStream = new PassThrough();
        gzStream.headers = { 'content-encoding': 'gzip' };
        const bufProm = bufferStream(gzStream);
        gzStream.end(zlib.gzipSync(Buffer.from('{"error":"gzip-ok"}', 'utf8')));
        assert.strictEqual(await bufProm, '{"error":"gzip-ok"}');

        // Exhaustion with 429 must not throw ReferenceError on provider/targetModel
        const rateUp = http.createServer((req, res) => {
            req.resume();
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        });
        await new Promise((r) => rateUp.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(rateUp));
        const fakeRes = { headersSent: false, writableEnded: false, statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, write(d) { this.body += d; }, end(d) { if (d) this.body += d; this.writableEnded = true; }, once() {} };
        await forwardCodexRequest(null, fakeRes, JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }), {
            account: { ...codexAcc, email: 'openai-key-2', base_url: `http://127.0.0.1:${rateUp.address().port}/v1/responses` },
            accountsMap: { 'openai-key-2': { ...codexAcc, email: 'openai-key-2', base_url: `http://127.0.0.1:${rateUp.address().port}/v1/responses` } },
            model: 'gpt-6.3-astra',
            cascadeId: 'exhaust-codex-1',
            isStream: false,
        });
        assert.strictEqual(fakeRes.statusCode, 429);
    });

    it('enforces Share firewall .. normalization, OAuth state, redaction, and WS upgrade socket safety', async () => {
        const { hasSensitiveHostPath } = require(path.join(ROOT, 'bin/lib/patch/router/share_gateway_firewall.js'));
        const allowedId = '11111111-1111-1111-1111-111111111111';
        const otherId = '22222222-2222-2222-2222-222222222222';
        assert.ok(hasSensitiveHostPath(Buffer.from(`/tmp/../.ssh/id_rsa`), allowedId));
        assert.ok(hasSensitiveHostPath(Buffer.from(`.gemini/antigravity/brain/${allowedId}/../../accounts/x.json`), allowedId));
        assert.ok(hasSensitiveHostPath(Buffer.from(`.gemini/antigravity/brain/${allowedId}/../${otherId}/notes.md`), allowedId));

        const { getEffectiveClientIp, normalizeLoginNextPath, recordServerLoginFailure, checkServerLoginRateLimit } = require(path.join(ROOT, 'bin/lib/patch/router/share_gateway_security.js'));
        const { gwState } = require(path.join(ROOT, 'bin/lib/patch/router/share_gateway_store.js'));
        gwState.serverConfig.trustProxy = true;
        const ip = getEffectiveClientIp({ headers: { 'x-real-ip': '9.9.9.9', 'x-forwarded-for': '198.51.100.42' } }, { remoteAddress: '127.0.0.1' });
        assert.strictEqual(ip, '198.51.100.42');
        assert.strictEqual(normalizeLoginNextPath('/chat\r\nSet-Cookie: evil=1'), '/');

        for (let i = 0; i < 9; i++) recordServerLoginFailure('203.0.113.10', 'owner');
        for (let i = 0; i < 2010; i++) recordServerLoginFailure(`192.0.2.${i}`, 'spray');
        assert.strictEqual(checkServerLoginRateLimit('203.0.113.10', 'owner'), true, 'Overflow pruning must not wipe active lockouts');

        const { sanitizeAccountForClient } = require(path.join(ROOT, 'bin/lib/patch/router/accounts_store.js'));
        const sanAcc = sanitizeAccountForClient({ email: 'custom-1', provider: 'custom_endpoint', custom_headers: { Authorization: 'Bearer topsecret', 'X-Org': 'team1' } });
        assert.strictEqual(sanAcc.custom_headers.Authorization, '***');

        const { sanitizeErrorText } = require(path.join(ROOT, 'bin/lib/patch/router/error_logger.js'));
        const red = sanitizeErrorText('/v1beta/models:generate?key=AIzaSecretValue1234567890 sk-live-secret123');
        assert.ok(!red.includes('AIzaSecretValue') && !red.includes('sk-live-secret123'));

        const oauth = require(path.join(ROOT, 'bin/lib/patch/router/oauth.js'));
        const parsedNoState = oauth.parseOAuthCallbackInput('?code=4/0fakeCode');
        const sess = { status: 'pending', expectedState: 'expected123', expiresAt: Date.now() + 60000, redirectUri: 'http://127.0.0.1:9999' };
        const csrfOut = await oauth.finishRemoteOAuthExchange(sess, parsedNoState);
        assert.strictEqual(csrfOut.ok, false);
        assert.ok(csrfOut.error.includes('CSRF'));

        const { parseIsoMs: uParseIso } = require(path.join(ROOT, 'bin/lib/patch/router/usage_live_store.js'));
        const { parseIsoMs: aParseIso } = require(path.join(ROOT, 'bin/lib/patch/router/audit.js'));
        assert.strictEqual(uParseIso(1700000000123), 1700000000123);
        assert.strictEqual(aParseIso('1700000000123'), 1700000000123);
    });

    it('validates schemaValidator responses/max, registry URL trim, fixParamTypes keywords, safe file URIs, and protobuf bounds', async () => {
        const { validateCustomModel } = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/schemaValidator.js'));
        const okModel = validateCustomModel({ name: 'models/custom-r1', provider: 'openai', apiUrl: 'https://api.example.com/v1/responses/', apiFormat: 'responses', reasoningEffort: 'max', apiKey: 'sk-1' });
        assert.strictEqual(okModel.valid, true, okModel.error);

        const registry = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/registry.js'));
        const codexTrans = registry.getTranslator('openai', 'responses');
        assert.strictEqual(registry.getProviderUrl('https://api.example.com/v1/responses/', 'gpt-5', true, codexTrans), 'https://api.example.com/v1/responses');

        const { fixParamTypes, readSafeLocalFileUri } = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/translators/utils.js'));
        const toolSchema = {
            type: 'OBJECT',
            properties: {
                minLength: { type: 'INTEGER' },
                maxLength: { type: 'INTEGER' },
                minimum: { type: 'NUMBER' },
                maximum: { type: 'NUMBER' },
            },
        };
        fixParamTypes(toolSchema);
        assert.ok(toolSchema.properties.minLength && toolSchema.properties.maxLength && toolSchema.properties.minimum && toolSchema.properties.maximum);
        assert.strictEqual(toolSchema.properties.minLength.type, 'integer');

        const gemSecretDir = path.join(tmpRoot, '.gemini', 'antigravity');
        fs.mkdirSync(gemSecretDir, { recursive: true });
        const credFile = path.join(gemSecretDir, 'custom_models.json');
        fs.writeFileSync(credFile, '{"secret":1}');
        assert.throws(() => readSafeLocalFileUri('file://' + credFile), /blocked/);

        const { parseProto, readVarint } = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/protobufCatalog.js'));
        assert.strictEqual(readVarint(Buffer.alloc(0), 0).truncated, true);
        // Truncated wireType=2 length claiming 9999 bytes must return promptly without OOM/loop
        const evilProto = Buffer.from([0x0a, 0xe7, 0x4d, 0x08, 0x01]);
        const fields = parseProto(evilProto, 0, 99999);
        assert.ok(Array.isArray(fields));

        // Direct customRequest regression: retry 400 stream_options when maxRetries=0 + ignore _failed/usageMetadata early 200
        const { runCustomModelRequest } = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/customRequest.js'));
        let calls = 0;
        const mockUpstream = http.createServer((req, res) => {
            const b = [];
            req.on('data', (c) => b.push(c));
            req.on('end', () => {
                calls++;
                const parsed = JSON.parse(Buffer.concat(b).toString('utf8'));
                if (calls === 1) {
                    assert.ok(parsed.stream_options);
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'stream_options include_usage unsupported' } }));
                    return;
                }
                assert.strictEqual(parsed.stream_options, undefined);
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'retried-ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
            });
        });
        await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(mockUpstream));

        const capRes = {
            headersSent: false, writableEnded: false, destroyed: false, statusCode: 0, chunks: '',
            setHeader() {},
            writeHead(s) { this.statusCode = s; this.headersSent = true; },
            write(d) { this.chunks += d; return true; },
            end(d) { if (d) this.chunks += d; this.writableEnded = true; },
            once() {}, removeListener() {}, on() {},
        };
        await runCustomModelRequest(capRes, {
            name: 'custom-oai-retry',
            externalModelName: 'gpt-4o',
            provider: 'openai',
            apiFormat: 'openai',
            apiUrl: `http://127.0.0.1:${mockUpstream.address().port}/v1`,
            apiKey: 'sk-test',
            maxRetries: 0,
        }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, true);
        assert.strictEqual(capRes.statusCode, 200);
        assert.ok(capRes.chunks.includes('retried-ok'));
    });

    it('keeps unpatchUiInjection decoupled from Share/Updater files and prevents duplicate bash functions', () => {
        const fakeDist = path.join(tmpRoot, 'fake_app_dist');
        fs.mkdirSync(path.join(fakeDist, 'ui'), { recursive: true });
        fs.mkdirSync(path.join(fakeDist, 'router'), { recursive: true });
        fs.writeFileSync(path.join(fakeDist, 'utils.js'), '// base\n');
        fs.writeFileSync(path.join(fakeDist, 'ui', 'share_ui.js'), '// share\n');
        fs.writeFileSync(path.join(fakeDist, 'ui', 'auto_updater_ui.js'), '// updater\n');
        fs.writeFileSync(path.join(fakeDist, 'router', 'updater.js'), '// updater router\n');
        fs.writeFileSync(path.join(fakeDist, 'router', 'share_gateway.js'), '// share router\n');

        const { patchUiInjection, unpatchUiInjection } = require(path.join(ROOT, 'bin/lib/patch/patch_multi_account_ui_inject.js'));
        patchUiInjection(fakeDist);
        assert.ok(fs.existsSync(path.join(fakeDist, 'ui', 'share_ui.js')), 'patchUiInjection must keep share_ui.js');
        assert.ok(fs.existsSync(path.join(fakeDist, 'ui', 'auto_updater_ui.js')), 'patchUiInjection must keep auto_updater_ui.js');
        unpatchUiInjection(fakeDist);
        assert.ok(fs.existsSync(path.join(fakeDist, 'ui', 'share_ui.js')), 'unpatchUiInjection must preserve share_ui.js');
        assert.ok(fs.existsSync(path.join(fakeDist, 'router', 'updater.js')), 'unpatchUiInjection must preserve updater.js');
        assert.ok(fs.existsSync(path.join(fakeDist, 'router', 'share_gateway.js')), 'unpatchUiInjection must preserve share_gateway.js');

        const ideHookSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/antigravity-multi-account-ide.js'), 'utf8');
        assert.ok(!ideHookSrc.includes('antigravity-rtl-client.js'), 'IDE multi-account hook must not inject legacy RTL client');

        const modalRevokeSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/02_modal_lists_history.js'), 'utf8');
        assert.ok(modalRevokeSrc.includes('...m.latestData.counts'));

        // Verify zero duplicate bash function definitions in bin/lib/sh/*.sh
        const shDir = path.join(ROOT, 'bin/lib/sh');
        const seenFns = new Map();
        for (const f of fs.readdirSync(shDir).filter((x) => x.endsWith('.sh'))) {
            const lines = fs.readFileSync(path.join(shDir, f), 'utf8').split('\n');
            for (const line of lines) {
                const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{/);
                if (!m) continue;
                const fn = m[1];
                assert.ok(!seenFns.has(fn), `Duplicate bash function ${fn} defined in ${seenFns.get(fn)} and ${f}`);
                seenFns.set(fn, f);
            }
        }

        // Verify --app-dir= and --ide-dir= parsing after subcommand
        const shOut = execFileSync('bash', ['-c', `
            source "${ROOT}/bin/lib/sh/cli_flags.sh"
            source "${ROOT}/bin/lib/sh/cli_parse.sh"
            parse_cli_args update app --app-dir=/tmp/my-app --ide-dir=/tmp/my-ide
            echo "APP=$APP_INSTALL_DIR IDE=$IDE_INSTALL_DIR"
        `], { encoding: 'utf8' });
        assert.ok(shOut.includes('APP=/tmp/my-app IDE=/tmp/my-ide'));

        // Verify .github/workflows/*.yml has no duplicate top-level YAML keys or duplicate job keys
        const wfDir = path.join(ROOT, '.github', 'workflows');
        if (fs.existsSync(wfDir)) {
            for (const f of fs.readdirSync(wfDir).filter((x) => /\.ya?ml$/i.test(x))) {
                const lines = fs.readFileSync(path.join(wfDir, f), 'utf8').split('\n');
                const topKeys = new Set();
                const jobKeys = new Set();
                let inJobs = false;
                for (const line of lines) {
                    if (/^\s*(?:#|$)/.test(line)) continue;
                    const top = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(?:#.*)?$/);
                    if (top && !/^\s/.test(line)) {
                        assert.ok(!topKeys.has(top[1]), `Duplicate top-level YAML key "${top[1]}" in ${f}`);
                        topKeys.add(top[1]);
                        inJobs = top[1] === 'jobs';
                        continue;
                    }
                    if (inJobs) {
                        const job = line.match(/^  ([A-Za-z_][A-Za-z0-9_-]*):\s*(?:#.*)?$/);
                        if (job) {
                            assert.ok(!jobKeys.has(job[1]), `Duplicate job key "${job[1]}" in ${f}`);
                            jobKeys.add(job[1]);
                        }
                    }
                }
            }
        }

        // Regression lock: keep total .includes( occurrences across tests/test_*.js strictly <= 540
        // (down from 625 baseline; prefer JSDOM DOM checks and behavioral execution over source string assertions).
        const testFiles = fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.startsWith('test_') && f.endsWith('.js'));
        let totalIncludesCalls = 0;
        for (const tf of testFiles) {
            const content = fs.readFileSync(path.join(ROOT, 'tests', tf), 'utf8');
            totalIncludesCalls += (content.match(/\.includes\(/g) || []).length;
        }
        assert.ok(
            totalIncludesCalls <= 540,
            `Shallow .includes( test assertions grew to ${totalIncludesCalls} (max allowed 540); write behavioral/JSDOM tests instead`
        );

        // Security lint parity across ALL UI scripts (not just runtime-ts): forbid innerHTML/outerHTML/eval/new Function/spawnSync
        const uiDirs = [
            path.join(ROOT, 'bin/lib/patch/ui'),
            path.join(ROOT, 'bin/lib/patch/rtl'),
            path.join(ROOT, 'bin/lib/patch/experiments/suite_features_parts'),
        ];
        const uiSingleFiles = [
            path.join(ROOT, 'bin/lib/patch/experiments/experiments_ui_app.js'),
            path.join(ROOT, 'bin/lib/patch/experiments/experiments_ui_ide.js'),
            path.join(ROOT, 'bin/lib/patch/experiments/response_exporter.js'),
        ];
        const uiScripts = [
            ...uiDirs.flatMap((d) => walkJsFiles(d)),
            ...uiSingleFiles.filter((f) => fs.existsSync(f)),
        ];
        const bannedUi = [/\.innerHTML\s*[+=]/, /\.outerHTML\s*[+=]/, /\beval\s*\(/, /\bnew\s+Function\s*\(/, /\bspawnSync\s*\(/];
        for (const f of uiScripts) {
            const code = fs.readFileSync(f, 'utf8');
            for (const re of bannedUi) {
                assert.ok(!re.test(code), `Forbidden unsafe UI pattern ${re} found in ${path.relative(ROOT, f)}`);
            }
        }
    });
});
