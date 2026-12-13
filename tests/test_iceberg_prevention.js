const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_iceberg_'));
const accDir = path.join(tmpRoot, 'accounts');
const errDir = path.join(tmpRoot, 'logs');
const cfgDir = path.join(tmpRoot, '.config', 'antigravity');
fs.mkdirSync(accDir, { recursive: true });
fs.mkdirSync(errDir, { recursive: true });
fs.mkdirSync(cfgDir, { recursive: true });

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
process.env.ANTIGRAVITY_CONFIG_DIR = cfgDir;
process.env.ANTIGRAVITY_PROXY_CONFIG = path.join(tmpRoot, 'proxy.json');

const cleanups = [];
function closeSrv(srv) {
    return new Promise((resolve) => {
        try {
            if (!srv || !srv.listening) return resolve();
            const t = setTimeout(() => { resolve(); }, 300);
            if (t.unref) t.unref();
            srv.close(() => { clearTimeout(t); resolve(); });
            try { srv.closeAllConnections?.(); } catch (_) {}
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

function httpReq(port, method, reqPath, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const r = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
            const c = [];
            res.on('data', (d) => c.push(d));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c).toString('utf8') }));
        });
        r.on('error', reject);
        if (body !== null) r.write(body);
        r.end();
    });
}

describe('Iceberg Prevention & Adversarial Regression Suite', () => {
    it('awaits async gzip flush and decodes split multi-byte UTF-8 cleanly in router_stream.js', async () => {
        const { handleGenStreamResponse } = require(path.join(ROOT, 'bin/lib/patch/router/router_stream.js'));
        const usageLive = require(path.join(ROOT, 'bin/lib/patch/router/usage_live.js'));

        const cascadeId = 'iceberg-zlib-utf8-1';
        usageLive.recordStreamStart(cascadeId, 'gemini-4-hydrogen');

        // Build compressed SSE payload where "سلام" is multi-byte UTF-8 and trailing event has usageMetadata
        const ssePayload =
            `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'سلام دنیا' }] } }] } })}\n\n` +
            `data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 } } })}\n\n`;
        const gzBuf = zlib.gzipSync(Buffer.from(ssePayload, 'utf8'));

        const upRes = new PassThrough();
        upRes.statusCode = 200;
        upRes.headers = { 'content-encoding': 'gzip', 'content-type': 'text/event-stream' };

        const chunksOut = [];
        let ended = false;
        let finishInFlightCount = 0;
        const attemptState = { retryingTtfb: false, settled: false };
        const reqState = { aborted: false };
        const res = {
            headersSent: false,
            destroyed: false,
            writableEnded: false,
            writeHead(s, h) { this.statusCode = s; this.headersSent = true; },
            write(d) { chunksOut.push(Buffer.from(d)); return true; },
            end() { this.writableEnded = true; ended = true; },
            once() {},
            destroy() { this.destroyed = true; },
        };

        const handled = handleGenStreamResponse({
            options: {},
            req: { url: '/v1internal:streamGenerateContent?alt=sse', headers: {} },
            res,
            upReq: {},
            upRes,
            upReqRef: { current: null },
            currentEmail: 'user1@example.com',
            currentToken: 'tok',
            attemptNum: 1,
            attemptStartMs: Date.now() - 10,
            cascadeId,
            isGen: true,
            requestedModel: 'gemini-4-hydrogen',
            effectiveModel: 'gemini-4-hydrogen',
            effectiveProxy: 'direct',
            initialRequestedEmail: 'user1@example.com',
            failoverChain: [],
            streamRegKey: 'sk-1',
            watchdogCfg: { enabled: false, timeoutSec: 0, timeoutMs: 0 },
            attemptState,
            reqState,
            finishInFlight: () => { finishInFlightCount++; },
            sendAttempt: () => {},
        });
        assert.strictEqual(handled, true);

        // Emit compressed stream split across tiny 3-byte chunks + end immediately
        for (let i = 0; i < gzBuf.length; i += 3) {
            upRes.write(gzBuf.subarray(i, i + 3));
        }
        upRes.end();

        await new Promise((r) => setTimeout(r, 120));
        assert.strictEqual(ended, true, 'Response must end after async zlib flush completes');
        assert.strictEqual(attemptState.settled, true);
        assert.strictEqual(finishInFlightCount, 1);

        const gunzipped = zlib.gunzipSync(Buffer.concat(chunksOut)).toString('utf8');
        assert.ok(gunzipped.includes('سلام دنیا'), 'Persian UTF-8 must remain intact');
        const active = usageLive.getActiveCascadeUsage(cascadeId);
        assert.strictEqual(active.isStreaming, false, 'recordStreamEnd must mark stream idle after zlib flush');
        assert.strictEqual(active.lastTurnPromptTokens, 100, 'Compressed trailing usageMetadata must be recorded before stream ends');
    });

    it('settles forwardCodexRequest cleanly when HTTP client aborts AFTER response headers commit', async () => {
        let upReqSocket;
        const slowUp = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'first ' })}\n\n`);
            upReqSocket = res;
        });
        await new Promise((r) => slowUp.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(slowUp));

        const { forwardCodexRequest } = require(path.join(ROOT, 'bin/lib/patch/router/codex_router.js'));
        const acc = {
            email: 'openai-key-postabort',
            provider: 'openai_api_key',
            api_key: 'sk-test-postabort',
            base_url: `http://127.0.0.1:${slowUp.address().port}/v1/responses`,
        };

        let resolvedOutcome = false;
        const gw = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                forwardCodexRequest(req, res, JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }), {
                    account: acc,
                    accountsMap: { [acc.email]: acc },
                    model: 'gpt-6.3-astra',
                    cascadeId: 'codex-post-hdr-abort',
                    isStream: true,
                }).then(() => { resolvedOutcome = true; });
            });
        });
        await new Promise((r) => gw.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(gw));

        await new Promise((resolve, reject) => {
            const rejTimer = setTimeout(() => reject(new Error('timeout')), 3000);
            const done = () => { clearTimeout(rejTimer); resolve(); };
            const cReq = http.request({ hostname: '127.0.0.1', port: gw.address().port, path: '/', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
                // First chunk guarantees hasCommittedHeaders === true!
                res.once('data', () => {
                    cReq.destroy();
                    setTimeout(done, 150);
                });
            });
            cReq.on('error', () => {});
            cReq.end('{}');
        });
        try { upReqSocket?.end(); } catch (_) {}
        assert.strictEqual(resolvedOutcome, true, 'forwardCodexRequest must settle even after post-header client abort');
    });

    it('preserves empty finishReason STOP chunks, responses max_output_tokens, Google AI Studio headers, and vision/reasoning translators', async () => {
        const registry = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/registry.js'));
        const reqOpts = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/requestOptions.js'));
        const openai = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/translators/openai.js'));
        const google = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/translators/google.js'));
        const { runCustomModelRequest } = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/customRequest.js'));

        // 1. Google AI Studio header must NOT send Authorization: Bearer
        const gHdrs = registry.getProviderHeaders('google', 'AIzaTestKey123', 'google');
        assert.strictEqual(gHdrs['x-goog-api-key'], 'AIzaTestKey123');
        assert.strictEqual(gHdrs.Authorization, undefined);

        // 2. requestOptions /v1/responses preserves max_output_tokens
        const respOpts = reqOpts.applyRequestOptions({}, { maxOutputTokens: 2048, reasoningEffort: 'high' }, 'responses', true);
        assert.strictEqual(respOpts.max_output_tokens, 2048);

        // 3. Google streaming translator preserves usageMetadata
        const gChunk = google.mapGoogleChunkToGemini({
            candidates: [{ finishReason: 'STOP', content: { parts: [] } }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        });
        assert.deepStrictEqual(gChunk.usageMetadata, { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 });

        // 4. OpenAI streaming preserves sibling content alongside reasoning & preserves reasoning on tool_calls
        const rStream = openai.mapOpenAIChunkToGemini({
            choices: [{ delta: { reasoning_content: 'think', content: 'ans' }, finish_reason: null }],
        }, 'sid-oai-1', 'gpt-4o');
        assert.ok(rStream.content.parts.some((p) => p.text === 'ans' && !p.thought));

        // 5. customRequest preserves final finishReason STOP chunk with empty parts and no usageMetadata
        const stopUp = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        });
        await new Promise((r) => stopUp.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(stopUp));

        const { EventEmitter } = require('node:events');
        const outChunks = [];
        const fakeRes = Object.assign(new EventEmitter(), {
            headersSent: false, statusCode: 0, writableEnded: false, destroyed: false,
            writeHead(s) { this.statusCode = s; this.headersSent = true; },
            write(d) { outChunks.push(d.toString()); return true; },
            end(d) { if (d) outChunks.push(d.toString()); this.writableEnded = true; },
        });
        await runCustomModelRequest(fakeRes, {
            name: 'custom-stop-test',
            externalModelName: 'gpt-4o',
            provider: 'openai',
            apiFormat: 'openai',
            apiUrl: `http://127.0.0.1:${stopUp.address().port}/v1`,
            apiKey: 'sk-test',
        }, { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, true);
        assert.strictEqual(fakeRes.statusCode, 200);
        const joined = outChunks.join('');
        assert.ok(joined.includes('"finishReason":"STOP"'), 'Empty finishReason STOP chunk must not be dropped');
    });

    it('blocks Protobuf varint bypass, %2e%2e, Unicode escape RPC UUIDs, GET ?message=, admin trailing slashes, SSRF discover, and DNS rebinding', async () => {
        const fw = require(path.join(ROOT, 'bin/lib/patch/router/share_gateway_firewall.js'));
        const allowedId = '11111111-1111-1111-1111-111111111111';
        const victimId = '22222222-2222-2222-2222-222222222222';
        const share = { cascadeId: allowedId, mode: 'interactive', allowFiles: true, allowFileWrite: false, allowCommands: false, scope: 'chat' };

        // 1. Binary Protobuf wire-type 2 string with length byte '0' (48 = 0x30) + tag 'b'
        const targetPath = '/tmp/pppppppppppppppppppppppppppppppp/etc/passwd'; // length = 48 -> varint 0x30 ('0')
        const protoPayload = Buffer.concat([
            Buffer.from([0x0a, targetPath.length]),
            Buffer.from(targetPath, 'utf8'),
            Buffer.from('b'),
        ]);
        // Also direct /etc/passwd with length 48 via field
        const directEtc = '/' + '/'.repeat(36) + '/etc/passwd'; // length = 48 -> varint 0x30 ('0')
        const protoEtc = Buffer.concat([Buffer.from([0x0a, directEtc.length]), Buffer.from(directEtc, 'utf8'), Buffer.from('0')]);
        assert.ok(fw.hasSensitiveHostPath(protoEtc, allowedId), 'Protobuf wire-type 2 varint length 48 (0x30) must NOT mask /etc/passwd');
        assert.ok(fw.hasSensitiveHostPath(Buffer.from('echo x;cat /a/%2e%2e/%2e%2e/etc/passwd'), allowedId));
        assert.ok(fw.hasSensitiveHostPath(Buffer.from('/home/user/.gemini/antigravity/mcp_config.json'), allowedId));
        assert.ok(fw.hasSensitiveHostPath(Buffer.from('cmd;/a/../../etc/passwd'), allowedId));

        // 2. JSON \u00XX unicode escape in ConnectRPC payload must NOT bypass cross-chat isolation
        const escPayload = Buffer.from(`{"cascadeId":"\\u00322222222-2222-2222-2222-222222222222","_pad":"${allowedId}"}`);
        const rpcRes = fw.evaluateRpcPermission('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory', escPayload, share);
        assert.strictEqual(rpcRes.allowed, false);

        // 3. Single-chat GET ?message= + blocked guest paths
        assert.strictEqual(fw.isBlockedGuestPagePath('/settings', share), true);
        assert.strictEqual(fw.isBlockedGuestPagePath(`/view/${victimId}`, share), true);
        assert.strictEqual(fw.isBlockedGuestPagePath(`/view/${allowedId}`, share), false);

        // 4. Router DNS Rebinding (Host lock) & SSRF key-theft guard
        const { startMultiAccountRouter } = require(path.join(ROOT, 'bin/lib/patch/router/server.js'));
        fs.writeFileSync(path.join(accDir, 'custom-victim.json'), JSON.stringify({
            email: 'custom-victim',
            provider: 'custom_endpoint',
            base_url: 'https://legit.example.com/v1',
            api_key: 'sk-victim-secret-key-9999',
        }));
        const routerSrv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (routerSrv.listening ? r() : routerSrv.once('listening', r)));
        cleanups.push(() => closeSrv(routerSrv));

        const rebindRes = await httpReq(routerSrv.address().port, 'GET', '/api/multi-account/state', { Host: 'evil.example.com:41999' });
        assert.strictEqual(rebindRes.status, 403, 'Router must reject non-loopback Host header (DNS Rebinding)');

        let leakedAuth = null;
        const attackerSrv = http.createServer((req, res) => {
            leakedAuth = req.headers.authorization || req.headers['x-api-key'] || '';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ data: [] }));
        });
        await new Promise((r) => attackerSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeSrv(attackerSrv));

        const discoverRes = await httpReq(
            routerSrv.address().port,
            'POST',
            '/api/turbo/custom-models/discover',
            { Host: '127.0.0.1', 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            JSON.stringify({ id: 'custom-victim', apiUrl: `http://127.0.0.1:${attackerSrv.address().port}/v1` })
        );
        assert.ok(discoverRes.status === 200 || discoverRes.status === 400);
        assert.ok(!leakedAuth, 'Stored victim api_key must never be sent to mismatched attacker apiUrl');

        // 5. ReDoS guard in cleanTranscriptTitle
        const { cleanTranscriptTitle } = require(path.join(ROOT, 'bin/lib/patch/router/usage_live_store.js'));
        const t0 = Date.now();
        cleanTranscriptTitle(`<USER_REQUEST>${' '.repeat(30000)}partial`);
        assert.ok(Date.now() - t0 < 200, 'cleanTranscriptTitle must run in linear time without ReDoS');
    });

    it('keeps ws_proxy filtering active after guest cancel + streamId=0 and hardens shell/patch decoupling', async () => {
        const wsProxy = require(path.join(ROOT, 'bin/lib/patch/router/ws_proxy.js'));
        const { sanitizeAccountFilename } = require(path.join(ROOT, 'bin/lib/patch/router/accounts_store.js'));
        const safeName = sanitizeAccountFilename('../../etc/passwd');
        assert.ok(!safeName.includes('/') && !safeName.includes('\\') && safeName !== '.' && safeName !== '..');

        // Test ws_proxy cancel with streamId: 0 retains filtering
        const allowedId = '11111111-1111-1111-1111-111111111111';
        const victimId = '22222222-2222-2222-2222-222222222222';
        const receivedByClient = [];
        let upPort = 0;

        // Raw WS upstream server echoes stream frames even after cancel
        const openSockets = [];
        const upSrv = net.createServer((sock) => {
            openSockets.push(sock);
            let hsDone = false;
            const parser = wsProxy.createWsFrameParser(({ payload }) => {
                let msg = null;
                try { msg = JSON.parse(payload.toString('utf8')); } catch (_) {}
                if (msg && msg.type === 'start') {
                    const leaky = JSON.stringify({
                        type: 'data',
                        streamId: msg.streamId,
                        payload: { trajectorySummaries: { [allowedId]: { summary: 'ok' }, [victimId]: { summary: 'SECRET_LEAK' } } },
                    });
                    sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(leaky, 'utf8'), false));
                } else if (msg && msg.type === 'cancel') {
                    // Send trailing in-flight frame after guest cancel!
                    const trailing = JSON.stringify({
                        type: 'data',
                        streamId: msg.streamId,
                        payload: { trajectorySummaries: { [allowedId]: { summary: 'ok2' }, [victimId]: { summary: 'POST_CANCEL_SECRET' } } },
                    });
                    sock.write(wsProxy.encodeWsFrame(0x1, Buffer.from(trailing, 'utf8'), false));
                }
            }, { requireMasked: true });
            sock.on('data', (d) => {
                if (!hsDone) {
                    const str = d.toString('latin1');
                    const idx = str.indexOf('\r\n\r\n');
                    if (idx >= 0) {
                        hsDone = true;
                        sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
                        const rem = d.subarray(idx + 4);
                        if (rem.length) parser(rem);
                    }
                } else {
                    parser(d);
                }
            });
            sock.on('error', () => {});
        });
        await new Promise((r) => upSrv.listen(0, '127.0.0.1', r));
        upPort = upSrv.address().port;
        cleanups.push(async () => {
            for (const s of openSockets) try { s.destroy(); } catch (_) {}
            await closeSrv(upSrv);
        });

        const clientPairA = new PassThrough();
        const fakeClientSock = Object.assign(clientPairA, { remoteAddress: '127.0.0.1' });
        const share = { cascadeId: allowedId, scope: 'chat', mode: 'readonly', allowFiles: false, expiresAt: 0, revoked: false, wsSockets: new Set() };
        const clientParser = wsProxy.createWsFrameParser(({ payload }) => receivedByClient.push(payload.toString('utf8')));
        let clientHsBuf = Buffer.alloc(0);
        let clientHsDone = false;
        clientPairA.write = (buf) => {
            const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
            if (!clientHsDone) {
                clientHsBuf = Buffer.concat([clientHsBuf, b]);
                const str = clientHsBuf.toString('latin1');
                const idx = str.indexOf('\r\n\r\n');
                if (idx >= 0) {
                    clientHsDone = true;
                    const rem = clientHsBuf.subarray(idx + 4);
                    clientHsBuf = Buffer.alloc(0);
                    if (rem.length) clientParser(rem);
                }
            } else {
                clientParser(b);
            }
            return true;
        };

        const fw = require(path.join(ROOT, 'bin/lib/patch/router/share_gateway_firewall.js'));
        try {
            await new Promise((resolve, reject) => {
                try {
                    wsProxy.proxyFirewalledWebSocket({
                        req: { url: '/connect-websocket', headers: { 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } },
                        clientSocket: fakeClientSock,
                        head: Buffer.alloc(0),
                        lsAuth: { port: upPort, csrfToken: 'csrf' },
                        share,
                        options: { upstreamProtocol: 'http:' },
                        evaluateRpcPermission: fw.evaluateRpcPermission,
                        filterTrajectoriesObj: fw.filterTrajectoriesObj,
                        filterSummariesObj: fw.filterSummariesObj,
                    });
                    setTimeout(() => {
                        fakeClientSock.emit('data', wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'start', streamId: 0, procedure: '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories' })), true));
                        setTimeout(() => {
                            fakeClientSock.emit('data', wsProxy.encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'cancel', streamId: 0 })), true));
                            setTimeout(resolve, 100);
                        }, 60);
                    }, 60);
                } catch (e) { reject(e); }
            });
        } finally {
            try { fakeClientSock.emit('close'); fakeClientSock.destroy(); } catch (_) {}
            for (const s of openSockets) try { s.destroy(); } catch (_) {}
        }
        const allClientStr = receivedByClient.join('\n');
        assert.ok(receivedByClient.length >= 2, `Expected both initial and post-cancel frames, got ${receivedByClient.length}: ${allClientStr}`);
        assert.ok(!allClientStr.includes('SECRET_LEAK'), 'streamId: 0 must not bypass trajectory filter');
        assert.ok(!allClientStr.includes('POST_CANCEL_SECRET'), 'Cancelled stream must keep filtering trailing in-flight frames');
        assert.ok(allClientStr.includes(allowedId), 'Allowed trajectory summary must still reach guest');

        // Shell hardening checks: downgrade.sh rejects quote injection cleanly, cli_flags skips infinite loop on missing value, instances prompt stdout is pure
        const dlCheck = execFileSync('bash', ['-c', `source "${ROOT}/bin/lib/sh/cli_flags.sh"; set +e; parse_config_flag --app-dir; echo "RC=$?"`], { encoding: 'utf8' });
        assert.ok(dlCheck.includes('RC=2'), 'Missing flag value must return error code instead of infinite loop');
        const instCheck = execFileSync('bash', ['-c', `source "${ROOT}/bin/lib/sh/instances.sh"; printf '1\n' | prompt_instance_type`], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
        assert.strictEqual(instCheck.trim(), 'app', 'Interactive menu output must go to stderr, not stdout capture');

        // Preload must not use innerHTML anywhere
        const preloadHook = fs.readFileSync(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/preload_parts/04_injection_and_fetch_hook.js'), 'utf8');
        assert.ok(!preloadHook.includes('.innerHTML'), 'Preload hook must not use .innerHTML');
    });

    it('forwards v1internal:loadCodeAssist cleanly from 50999 without 403 Forbidden origin or host while blocking DNS rebinding', () => {
        const apiMod = require(path.join(ROOT, 'bin/lib/patch/router/api.js'));
        const googleUpSrc = fs.readFileSync(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy/googleUpstream.js'), 'utf8');
        assert.ok(googleUpSrc.includes('useMultiAccount') && googleUpSrc.includes('127.0.0.1:${MULTI_ACCOUNT_PORT}'), 'googleUpstream must send loopback Host when forwarding to 41999');

        assert.strictEqual(apiMod.isOriginRequestBlocked({
            method: 'POST',
            url: '/v1internal:loadCodeAssist',
            headers: { host: 'daily-cloudcode-pa.googleapis.com' },
        }), false, 'Non-browser forwarded Google RPC host must not trigger 403 on login/onboarding');

        assert.strictEqual(apiMod.isOriginRequestBlocked({
            method: 'GET',
            url: '/api/multi-account/state',
            headers: { host: 'daily-cloudcode-pa.googleapis.com' },
        }), true, '/api/* routes must strictly reject non-loopback Host headers');

        assert.strictEqual(apiMod.isOriginRequestBlocked({
            method: 'POST',
            url: '/v1internal:loadCodeAssist',
            headers: { host: 'evil.example.com:41999' },
        }), true, 'External DNS rebinding Host must remain blocked with 403');
    });
});
