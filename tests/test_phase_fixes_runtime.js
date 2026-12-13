const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_phase_fixes_'));
const accountsDir = path.join(tmpRoot, 'accounts');
const brainDir = path.join(tmpRoot, '.gemini', 'antigravity', 'brain');
const logsRoot = path.join(tmpRoot, '.config', 'antigravity', 'logs');
const cacheDir = path.join(tmpRoot, '.cache', 'antigravity-suite');
fs.mkdirSync(accountsDir, { recursive: true });
fs.mkdirSync(brainDir, { recursive: true });
fs.mkdirSync(logsRoot, { recursive: true });
fs.mkdirSync(cacheDir, { recursive: true });

process.env.ANTIGRAVITY_TEST = '1';
process.env.ANTIGRAVITY_NO_PRICE_FETCH = '1';
process.env.REAL_HOME = tmpRoot;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accountsDir;
process.env.ANTIGRAVITY_ERROR_LOG_DIR = logsRoot;
process.env.ANTIGRAVITY_CACHE_DIR = cacheDir;

const accountsMod = require('../bin/lib/patch/router/accounts.js');
const bindingsMod = require('../bin/lib/patch/router/bindings.js');
const codexRouter = require('../bin/lib/patch/router/codex_router.js');
const customEndpointRouter = require('../bin/lib/patch/router/custom_endpoint_router.js');
const pricingMod = require('../bin/lib/patch/router/pricing.js');
const usageLive = require('../bin/lib/patch/router/usage_live.js');
const telemetryMod = require('../bin/lib/patch/router/telemetry.js');
const addonGate = require('../bin/lib/patch/router/addon_gate.js');
const serverMod = require('../bin/lib/patch/router/server.js');
const codexTranslator = require('../vendor/antigravity-model-proxy/dist/proxy/translators/codex.js');

const cleanups = [];
after(async () => {
    delete process.env.ANTIGRAVITY_CODEX_RESPONSES_URL;
    delete process.env.ANTIGRAVITY_CODEX_USAGE_URL;
    delete process.env.ANTIGRAVITY_FORCE_ADDON_CHECK;
    for (const fn of cleanups) {
        try { await fn(); } catch (_) {}
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
});

function makeFakeJwt(claimsObj) {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claimsObj)).toString('base64url');
    return `${h}.${p}.sig`;
}

function makeFakeRes() {
    const ev = new EventEmitter();
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    return Object.assign(ev, {
        statusCode: 200,
        headers: {},
        chunks: [],
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        done,
        writeHead(code, hdrs) {
            this.statusCode = code;
            this.headers = hdrs || {};
            this.headersSent = true;
        },
        write(d) {
            this.chunks.push(String(d));
            return true;
        },
        end(d) {
            if (d) this.chunks.push(String(d));
            this.writableEnded = true;
            resolveDone();
        },
    });
}

describe('Phase 0-2 Runtime Fixes Verification', () => {
    it('codex translator handles response.failed and codex_router streams UTF-8 without fake STOP', async () => {
        const mappedFail = codexTranslator.mapCodexChunkToGemini({
            type: 'response.failed',
            response: { error: { code: 'server_error', message: 'Upstream burst failed' } },
        }, 'k1', 's1', {});
        assert.equal(mappedFail._failed, true);
        assert.match(mappedFail.error.message, /Upstream burst failed/);

        let mode = 'utf8_fail';
        const upSrv = http.createServer((req, res) => {
            if (mode === 'utf8_fail') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                // Split multi-byte Farsi string "سلام" (0xd8 0xb3 0xd9 0x84 0xd8 0xa7 0xd9 0x85) mid-codepoint!
                const prefix = Buffer.from('data: {"type":"response.output_text.delta","delta":"', 'utf8');
                const farsi = Buffer.from('سلام', 'utf8');
                const suffix = Buffer.from('"}\n\n', 'utf8');
                const fullFirst = Buffer.concat([prefix, farsi, suffix]);
                const splitPos = prefix.length + 1;
                res.write(fullFirst.subarray(0, splitPos));
                setTimeout(() => {
                    res.write(fullFirst.subarray(splitPos));
                    res.write('data: {"type":"response.failed","response":{"error":{"message":"Stream aborted"}}}\n\ndata: [DONE]\n\n');
                    res.end();
                }, 15);
                return;
            }
            if (mode === 'http500') {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Internal backend crash' } }));
                return;
            }
        });
        await new Promise((r) => upSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => upSrv.close(r)));
        process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = `http://127.0.0.1:${upSrv.address().port}/responses`;

        const cAcc = accountsMod.upsertProviderAccount({
            id: 'codex-phase0@example.com',
            provider: 'codex_oauth',
            token: {
                access_token: makeFakeJwt({ email: 'codex-phase0@example.com' }),
                refresh_token: 'rt-codex-phase0',
                expires_at: Date.now() + 3600000,
            },
        });
        const accountsMap = { [cAcc.email]: cAcc };

        const fakeRes = makeFakeRes();
        await codexRouter.forwardCodexRequest({}, fakeRes, JSON.stringify({
            model: 'gpt-5.3-codex',
            contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        }), { account: cAcc, accountsMap, model: 'gpt-5.3-codex', cascadeId: 'c_codex_fail', isStream: true });
        await fakeRes.done;

        const joined = fakeRes.chunks.join('');
        assert.match(joined, /سلام/);
        assert.match(joined, /"Stream aborted"/);
        assert.doesNotMatch(joined, /"finishReason":"STOP"/);
        const liveUsage = usageLive.getActiveCascadeUsage('c_codex_fail');
        assert.equal(liveUsage.lastAbortReason, 'response_failed');

        mode = 'http500';
        const failRes = makeFakeRes();
        await codexRouter.forwardCodexRequest({}, failRes, JSON.stringify({
            model: 'gpt-5.3-codex',
            contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        }), { account: cAcc, accountsMap, model: 'gpt-5.3-codex', cascadeId: 'c_codex_500', isStream: true });
        const uh = accountsMod._unhealthyAccounts.get(cAcc.email.toLowerCase());
        assert.ok(uh && uh.reason, 'expected unhealthy entry recorded on HTTP 500');
        assert.match(String(uh.message || ''), /Internal backend crash/);
    });

    it('codex_router avoids fake STOP on empty/SSE-error 200 streams, logs error, and fails over before headers', async () => {
        const errEvt = codexTranslator.mapCodexChunkToGemini({
            type: 'error',
            error: { code: 'stream_failed', message: 'Upstream SSE error payload' },
        }, 'k-err', 's-err', {});
        assert.equal(errEvt._failed, true);
        assert.equal(errEvt.error.code, 'stream_failed');

        const failedComp = codexTranslator.mapCodexChunkToGemini({
            type: 'response.completed',
            response: { status: 'failed', error: { code: 'model_busy', message: 'Completed as failed' } },
        }, 'k-comp', 's-comp', {});
        assert.equal(failedComp._failed, true);
        assert.equal(failedComp.error.code, 'model_busy');

        let scenario = 'sse_error_then_failover';
        let reqCount = 0;
        const srv = http.createServer((req, res) => {
            reqCount += 1;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (scenario === 'sse_error_then_failover' && reqCount === 1) {
                res.write(`data: ${JSON.stringify({ type: 'error', error: { code: 'upstream_err', message: 'Empty burst error' } })}\n\ndata: [DONE]\n\n`);
                res.end();
                return;
            }
            if (scenario === 'empty_single') {
                res.write(`data: ${JSON.stringify({ type: 'response.created', response: { status: 'in_progress' } })}\n\ndata: [DONE]\n\n`);
                res.end();
                return;
            }
            res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Recovered OK' })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 20, output_tokens: 5 } } })}\n\ndata: [DONE]\n\n`);
            res.end();
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = `http://127.0.0.1:${srv.address().port}/responses`;

        const a1 = accountsMod.upsertProviderAccount({
            id: 'codex-empty-a@example.com',
            provider: 'codex_oauth',
            token: { access_token: makeFakeJwt({ email: 'codex-empty-a@example.com' }), refresh_token: 'rt-ea', expires_at: Date.now() + 3600000 },
        });
        const a2 = accountsMod.upsertProviderAccount({
            id: 'codex-empty-b@example.com',
            provider: 'codex_oauth',
            token: { access_token: makeFakeJwt({ email: 'codex-empty-b@example.com' }), refresh_token: 'rt-eb', expires_at: Date.now() + 3600000 },
        });
        const rFailover = makeFakeRes();
        await codexRouter.forwardCodexRequest({}, rFailover, JSON.stringify({
            model: 'gpt-6-luna-xhigh',
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        }), {
            account: a1,
            accountsMap: { [a1.email]: a1, [a2.email]: a2 },
            model: 'gpt-6-luna-xhigh',
            cascadeId: 'c_codex_sse_failover',
            isStream: true,
        });
        await rFailover.done;
        assert.equal(reqCount, 2, 'Should fail over silently before committing 200 headers');
        assert.equal(rFailover.statusCode, 200);
        assert.match(rFailover.chunks.join(''), /Recovered OK/);

        scenario = 'empty_single';
        const solo = accountsMod.upsertProviderAccount({
            id: 'codex-empty-solo@example.com',
            provider: 'codex_oauth',
            token: { access_token: makeFakeJwt({ email: 'codex-empty-solo@example.com' }), refresh_token: 'rt-es', expires_at: Date.now() + 3600000 },
        });
        const rEmpty = makeFakeRes();
        await codexRouter.forwardCodexRequest({}, rEmpty, JSON.stringify({
            model: 'gpt-6-luna-xhigh',
            contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        }), {
            account: solo,
            accountsMap: { [solo.email]: solo },
            model: 'gpt-6-luna-xhigh',
            cascadeId: 'c_codex_empty_solo',
            isStream: true,
        });
        await rEmpty.done;
        assert.equal(rEmpty.statusCode, 502, 'Empty upstream 200 stream with no backup must return 502 instead of fake STOP');
        assert.doesNotMatch(rEmpty.chunks.join(''), /"finishReason":"STOP"/);
    });

    it('isolates isUtility failover from mutating active account and chat binding', async () => {
        let sawAuths = [];
        const codexMock = http.createServer((req, res) => {
            sawAuths.push(req.headers.authorization || '');
            if (sawAuths.length === 1) {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'rate limit hit', resets_in_seconds: 60 } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'Title Chat' }] }], usage: { input_tokens: 10, output_tokens: 2 } }));
        });
        await new Promise((r) => codexMock.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => codexMock.close(r)));
        process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = `http://127.0.0.1:${codexMock.address().port}/responses`;

        const a1 = accountsMod.upsertProviderAccount({
            id: 'codex-util-1@example.com',
            provider: 'codex_oauth',
            token: {
                access_token: makeFakeJwt({ email: 'codex-util-1@example.com' }),
                refresh_token: 'rt-u1',
                expires_at: Date.now() + 3600000,
            },
        });
        const a2 = accountsMod.upsertProviderAccount({
            id: 'codex-util-2@example.com',
            provider: 'codex_oauth',
            token: {
                access_token: makeFakeJwt({ email: 'codex-util-2@example.com' }),
                refresh_token: 'rt-u2',
                expires_at: Date.now() + 3600000,
            },
        });
        bindingsMod.setActiveAccount(a1.email);
        bindingsMod.setBinding('chat-util-keep', a1.email);

        const resUtil = makeFakeRes();
        await codexRouter.forwardCodexRequest({}, resUtil, JSON.stringify({
            model: 'gpt-6-luna',
            contents: [{ role: 'user', parts: [{ text: 'Summarize into title' }] }],
        }), {
            account: a1,
            accountsMap: { [a1.email]: a1, [a2.email]: a2 },
            model: 'gpt-6-luna',
            cascadeId: 'chat-util-keep',
            isStream: false,
            isUtility: true,
        });
        assert.equal(resUtil.statusCode, 200);
        assert.equal(sawAuths.length, 2);
        assert.equal(bindingsMod.getActiveAccountEmail(), a1.email);
        const curBind = bindingsMod.getBindings()['chat-util-keep'];
        assert.equal(curBind?.email || curBind, a1.email);

        // Tightened utility detector anchors to start and rejects long/casual chats
        const utilBodyObj = {
            request: { contents: [{ role: 'user', parts: [{ text: 'Generate a concise title for the following conversation:' }] }] },
        };
        assert.equal(serverMod.classifyUtilityRequest('', JSON.stringify(utilBodyObj), utilBodyObj), true);
        const longChatObj = {
            request: {
                contents: [
                    { role: 'user', parts: [{ text: 'first' }] },
                    { role: 'model', parts: [{ text: 'second' }] },
                    { role: 'user', parts: [{ text: 'Please generate a concise title later in long thread' }] },
                ],
            },
        };
        assert.equal(serverMod.classifyUtilityRequest('', JSON.stringify(longChatObj), longChatObj), false);
    });

    it('disambiguates custom_endpoint uiKey collisions and rejects invalid/out-of-range models', async () => {
        const cmAcc = {
            email: 'custom-col',
            label: 'Collision Lab',
            provider: 'custom_endpoint',
            api_format: 'openai',
            base_url: 'http://127.0.0.1:1/v1',
            api_key: 'sk-test',
            discovered_models: [
                { id: 'org/alpha', displayName: 'Alpha Slash', enabled: true },
                { id: 'org-alpha', displayName: 'Alpha Dash', enabled: true },
                { id: 'disabled-mod', displayName: 'Disabled', enabled: false },
            ],
        };
        const cat = customEndpointRouter.buildCustomEndpointCatalog(cmAcc);
        const keys = Object.keys(cat.models);
        assert.equal(keys.length, 2);
        assert.equal(keys[0], 'custom-org-alpha');
        assert.equal(keys[1], 'custom-org-alpha--2');

        assert.equal(customEndpointRouter.resolveModelFromCustomEndpoint('custom-org-alpha', cmAcc).id, 'org/alpha');
        assert.equal(customEndpointRouter.resolveModelFromCustomEndpoint('custom-org-alpha--2', cmAcc).id, 'org-alpha');
        assert.equal(customEndpointRouter.resolveModelFromCustomEndpoint('MODEL_PLACEHOLDER_M99999', cmAcc), null);
        assert.equal(customEndpointRouter.resolveModelFromCustomEndpoint('nonexistent-model', cmAcc), null);

        const badRes = makeFakeRes();
        await customEndpointRouter.forwardCustomEndpointRequest({}, badRes, JSON.stringify({ model: 'nonexistent-model' }), {
            account: cmAcc,
            model: 'nonexistent-model',
            isStream: false,
        });
        assert.equal(badRes.statusCode, 400);
        const errPayload = JSON.parse(badRes.chunks.join(''));
        assert.match(errPayload.error.message, /org\/alpha/);
    });

    it('respects ANTIGRAVITY_FORCE_ADDON_CHECK=1 and pricing + usage_live fixes', () => {
        process.env.ANTIGRAVITY_FORCE_ADDON_CHECK = '1';
        assert.equal(addonGate.isAddonPatchEnabled('codex'), false);
        assert.equal(addonGate.isAddonPatchEnabled('models'), false);
        delete process.env.ANTIGRAVITY_FORCE_ADDON_CHECK;

        // Pricing fixes: explicit 128000 context preserved, haiku priority over claude/sonnet, mtime cache invalidation
        const extracted = pricingMod.extractModelsDevRates({
            openai: {
                models: {
                    'gpt-custom-128k': { name: 'GPT 128k', cost: { input: 1.5, output: 6 }, limit: { context: 128000 } },
                },
            },
        });
        assert.equal(extracted['gpt-custom-128k'].context_limit, 128000);
        const haikuRate = pricingMod.resolveModelRate('claude-haiku-4-5', { models: {} });
        const sonnetRate = pricingMod.resolveModelRate('claude-sonnet-4-6', { models: {} });
        assert.ok(haikuRate.input < sonnetRate.input);

        const pFile = pricingMod.getCacheFile();
        fs.writeFileSync(pFile, JSON.stringify({ fetchedAt: Date.now(), models: { 'm-cache-a': { input: 1, output: 2, cache_read: 0.1, context_limit: 50000 } } }));
        const c1 = pricingMod.readCachedPrices();
        assert.equal(c1.rawModels['m-cache-a'].context_limit, 50000);
        fs.writeFileSync(pFile, JSON.stringify({ fetchedAt: Date.now() + 10, models: { 'm-cache-a': { input: 1, output: 2, cache_read: 0.1, context_limit: 64000 } } }));
        const nowTouch = new Date(Date.now() + 5000);
        fs.utimesSync(pFile, nowTouch, nowTouch);
        const c2 = pricingMod.readCachedPrices();
        assert.equal(c2.rawModels['m-cache-a'].context_limit, 64000);

        // Usage live split token parser: OpenAI completion_tokens not double counted, Anthropic adds cache_read
        usageLive.recordStreamStart('cid-oai', 'gpt-5.3-codex', { provider: 'codex_oauth' });
        usageLive.recordStreamUsageChunk('cid-oai', JSON.stringify({
            usage: { prompt_tokens: 300, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 40 } },
        }), 'gpt-5.3-codex', { provider: 'codex_oauth' });
        usageLive.recordStreamEnd('cid-oai');
        assert.equal(usageLive.getActiveCascadeUsage('cid-oai').liveOutputTokens, 100);

        usageLive.recordStreamStart('cid-ant', 'claude-sonnet-4-6', { provider: 'custom_endpoint' });
        usageLive.recordStreamUsageChunk('cid-ant', JSON.stringify({
            usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 25 },
        }), 'claude-sonnet-4-6', { provider: 'custom_endpoint' });
        usageLive.recordStreamEnd('cid-ant');
        assert.equal(usageLive.getActiveCascadeUsage('cid-ant').currentContextTokens, 600);
        assert.equal(usageLive.getActiveCascadeUsage('cid-ant').liveOutputTokens, 25);

        // Scan transcript + delayed router_timings.jsonl backfill
        const cid = 'test-backfill-01';
        const txLogDir = path.join(brainDir, cid, '.system_generated', 'logs');
        fs.mkdirSync(txLogDir, { recursive: true });
        const tPath = path.join(txLogDir, 'transcript.jsonl');
        const ts0 = '2026-12-12T10:00:00.000Z';
        fs.writeFileSync(tPath, JSON.stringify({
            role: 'planner_response',
            timestamp: ts0,
            thoughts_tokens: 18,
            output_tokens: 0,
            input_tokens: 120,
            model: 'MODEL_PLACEHOLDER_M26',
        }) + '\n');
        const sumBefore = usageLive.scanTranscriptSummaryCached(tPath, cid, pricingMod.readCachedPrices(), {});
        assert.ok(sumBefore.turns.length >= 1);
        assert.notEqual(sumBefore.lastModel, 'gpt-6.3-astra');

        fs.writeFileSync(path.join(txLogDir, 'router_timings.jsonl'), JSON.stringify({
            ts: Date.parse(ts0) + 200,
            outputTokens: 0,
            provider: 'codex_oauth',
            model: 'gpt-6.3-astra',
            tokPerSec: 42.5,
        }) + '\n');
        const rtTouch = new Date(Date.now() + 2000);
        fs.utimesSync(path.join(txLogDir, 'router_timings.jsonl'), rtTouch, rtTouch);
        const sumAfter = usageLive.scanTranscriptSummaryCached(tPath, cid, pricingMod.readCachedPrices(), {});
        assert.equal(sumAfter.lastModel, 'gpt-6.3-astra');
        assert.equal(sumAfter.turns[0].model, 'GPT 6.3 Astra');
    });

    it('telemetry marks auth_failed on HTTP 401/403 even with cached buckets', async () => {
        const srv = http.createServer((req, res) => {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ detail: 'Unauthorized' }));
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        process.env.ANTIGRAVITY_CODEX_USAGE_URL = `http://127.0.0.1:${srv.address().port}/usage`;

        const cAcc = accountsMod.upsertProviderAccount({
            id: 'codex-401@example.com',
            provider: 'codex_oauth',
            token: {
                access_token: makeFakeJwt({ email: 'codex-401@example.com' }),
                refresh_token: '',
                expires_at: Date.now() + 3600000,
            },
            quotas: [{ family: 'codex_5h', window: '5h', fraction: 0.9 }],
        });
        const qRes = await telemetryMod.fetchCodexAccountQuotas(cAcc, true);
        assert.equal(qRes.status, 'auth_failed');
        assert.equal(accountsMod._unhealthyAccounts.get(cAcc.email.toLowerCase())?.reason, 'auth_failed');
        assert.equal(accountsMod.loadAllAccounts()[cAcc.email.toLowerCase()].license_status, 'auth_failed');
    });

    it('executes auto_updater_ui.js in VM DOM harness for utility rules, Escape close, and reload manual preservation', async () => {
        class FakeEl {
            constructor(tag) {
                this.tagName = String(tag || 'div').toUpperCase();
                this.children = [];
                this.parentNode = null;
                this.attributes = {};
                this.style = {};
                this.listeners = {};
                this._className = '';
                this._id = '';
                this._textContent = '';
                this.value = '';
                this.checked = false;
                this.disabled = false;
                this.scrollTop = 0;
                this.ownerDocument = null;
            }
            get id() { return this._id; }
            set id(v) { this._id = String(v || ''); }
            get className() { return this._className; }
            set className(v) { this._className = String(v || ''); }
            get textContent() {
                if (this.children.length === 0) return this._textContent;
                return this._textContent + this.children.map((c) => c.textContent).join('');
            }
            set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
            get isConnected() { return Boolean(this.parentNode || this.tagName === 'BODY'); }
            get classList() {
                const self = this;
                return {
                    toggle(cls, force) {
                        const set = new Set(self._className.split(/\s+/).filter(Boolean));
                        const has = set.has(cls);
                        const want = force === undefined ? !has : Boolean(force);
                        if (want) set.add(cls); else set.delete(cls);
                        self._className = [...set].join(' ');
                    },
                    add(cls) { this.toggle(cls, true); },
                    remove(cls) { this.toggle(cls, false); },
                };
            }
            setAttribute(k, v) {
                if (k === 'id') this.id = v;
                else if (k === 'class') this.className = v;
                else this.attributes[k] = String(v);
            }
            getAttribute(k) {
                if (k === 'id') return this.id;
                return this.attributes[k] ?? null;
            }
            appendChild(ch) {
                if (!ch) return ch;
                ch.parentNode = this;
                ch.ownerDocument = this.ownerDocument;
                this.children.push(ch);
                return ch;
            }
            append(...nodes) {
                for (const n of nodes) {
                    if (typeof n === 'string') this._textContent += n;
                    else if (n) this.appendChild(n);
                }
            }
            replaceChildren(...nodes) {
                this.children = [];
                for (const n of nodes) {
                    if (typeof n === 'string') this._textContent += n;
                    else if (n) this.appendChild(n);
                }
            }
            remove() {
                if (this.parentNode) {
                    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
                    this.parentNode = null;
                }
            }
            contains(el) {
                let cur = el;
                while (cur) { if (cur === this) return true; cur = cur.parentNode; }
                return false;
            }
            focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
            addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
            removeEventListener(type, fn) {
                if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
            }
            dispatchEvent(ev) {
                for (const fn of (this.listeners[ev.type] || [])) fn(ev);
            }
            click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); }
            _walk(pred, acc = []) {
                for (const ch of this.children) {
                    if (pred(ch)) acc.push(ch);
                    ch._walk(pred, acc);
                }
                return acc;
            }
            querySelectorAll(sel) {
                return sel.split(',').map((s) => s.trim()).flatMap((part) => {
                    if (part.startsWith('.')) return this._walk((e) => e.className.split(/\s+/).includes(part.slice(1)));
                    if (part.startsWith('#')) return this._walk((e) => e.id === part.slice(1));
                    const attrMatch = part.match(/^\[([^=]+)="([^"]+)"\]$/);
                    if (attrMatch) return this._walk((e) => e.getAttribute(attrMatch[1]) === attrMatch[2]);
                    return this._walk((e) => e.tagName.toLowerCase() === part.toLowerCase());
                });
            }
            querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        }

        const docHead = new FakeEl('head');
        const docBody = new FakeEl('body');
        const docRoot = new FakeEl('html');
        docRoot.appendChild(docHead);
        docRoot.appendChild(docBody);
        const doc = {
            readyState: 'complete',
            hidden: false,
            head: docHead,
            body: docBody,
            documentElement: docRoot,
            activeElement: docBody,
            listeners: {},
            createElement(tag) { const el = new FakeEl(tag); el.ownerDocument = doc; return el; },
            createTextNode(txt) { const el = new FakeEl('#text'); el._textContent = String(txt ?? ''); el.ownerDocument = doc; return el; },
            getElementById(id) { return docRoot._walk((e) => e.id === id)[0] || null; },
            querySelector(sel) { return docRoot.querySelector(sel); },
            querySelectorAll(sel) { return docRoot.querySelectorAll(sel); },
            addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
            removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); },
        };
        docHead.ownerDocument = doc;
        docBody.ownerDocument = doc;
        docRoot.ownerDocument = doc;

        let savedPolicyState = { mode: 'active', accountId: '', modelId: '', byAccount: {} };
        const winListeners = {};
        const dispatchedEvents = [];
        const fetchCalls = [];
        const fakeFetch = async (url, init = {}) => {
            const u = String(url);
            fetchCalls.push({ url: u, method: init.method || 'GET', body: init.body || '' });
            const jsonResp = (obj) => ({ ok: true, status: 200, async json() { return obj; }, async text() { return JSON.stringify(obj); } });
            if (u.includes('/api/turbo/check')) return jsonResp({ ok: true, target: 'app', currentVersion: '2.39.0', latestVersion: '2.39.0' });
            if (u.includes('/api/turbo/state')) return jsonResp({
                ok: true,
                patches: {
                    app: [
                        { id: 'selector', label: 'Multi-Account & Router', installed: true, latestVersion: '3.8.5', installedVersion: '3.8.5', supportedOnCurrentOS: true },
                        { id: 'codex', label: 'OpenAI Codex', installed: true, latestVersion: '1.0.8', installedVersion: '1.0.8', supportedOnCurrentOS: true, hasData: true, dataLabel: 'Codex & OpenAI API key accounts' },
                        { id: 'models', label: 'Custom Models', installed: true, latestVersion: '2.0.9', installedVersion: '2.0.9', supportedOnCurrentOS: true },
                    ],
                    ide: [],
                },
            });
            if (u.includes('/api/turbo/custom-models')) {
                return jsonResp({
                    ok: true,
                    endpoints: [{
                        email: 'custom-vm',
                        label: 'VM Endpoint',
                        provider: 'custom_endpoint',
                        provider_preset: 'openai',
                        base_url: 'https://api.example.org/v1',
                        api_format: 'openai',
                        discovered_models: [
                            { id: 'manual-keep', displayName: 'Manual Keep', enabled: true, manual: true, _manual: true },
                        ],
                    }],
                    models: [],
                });
            }
            if (u.includes('/api/multi-account/state')) return jsonResp({ ok: true, accounts: [{ email: 'codex-vm@example.com', provider: 'codex_oauth', label: 'Codex VM', available_models: ['gpt-6-luna'] }], policy: { backgroundModelRouting: savedPolicyState } });
            if (u.includes('/api/multi-account/failover-policy') && init.method === 'POST') {
                const payload = JSON.parse(init.body || '{}');
                savedPolicyState = payload.backgroundModelRouting || savedPolicyState;
                return jsonResp({ ok: true, backgroundModelRouting: savedPolicyState });
            }
            if (u.includes('/api/multi-account/custom-models/reload')) {
                return jsonResp({
                    ok: true,
                    endpoints: [{
                        id: 'custom-vm',
                        name: 'VM Endpoint',
                        base_url: 'https://api.example.org/v1',
                        api_format: 'openai',
                        discovered_models: [
                            { id: 'remote-model-1', displayName: 'Remote 1', enabled: true },
                            { id: 'manual-keep', displayName: 'Manual Keep', enabled: true, manual: true, _manual: true },
                        ],
                    }],
                });
            }
            if (u.includes('/api/multi-account/custom-models')) {
                return jsonResp({
                    ok: true,
                    endpoints: [{
                        id: 'custom-vm',
                        name: 'VM Endpoint',
                        base_url: 'https://api.example.org/v1',
                        api_format: 'openai',
                        discovered_models: [
                            { id: 'manual-keep', displayName: 'Manual Keep', enabled: true, manual: true, _manual: true },
                        ],
                    }],
                });
            }
            if (u.includes('/api/multi-account/usage/audit')) return jsonResp({ ok: true, events: [], logs: [] });
            return jsonResp({ ok: true });
        };

        class FakeCustomEvent {
            constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
        }
        const sandbox = {
            window: null,
            document: doc,
            location: { href: 'http://127.0.0.1/', protocol: 'http:', hostname: '127.0.0.1' },
            fetch: fakeFetch,
            CustomEvent: FakeCustomEvent,
            KeyboardEvent: FakeCustomEvent,
            CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
            setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
            clearTimeout,
            setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; },
            clearInterval,
            MutationObserver: undefined,
            navigator: { clipboard: { writeText: async () => {} } },
            console,
            URL,
            Date,
            Math,
            JSON,
            Promise,
            Set,
            Array,
            Object,
            String,
            Number,
            Boolean,
            RegExp,
            Error,
            parseInt,
            parseFloat,
            encodeURIComponent,
            decodeURIComponent,
        };
        sandbox.window = sandbox;
        sandbox.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
        sandbox.removeEventListener = (t, fn) => { winListeners[t] = (winListeners[t] || []).filter((f) => f !== fn); };
        sandbox.dispatchEvent = (ev) => {
            dispatchedEvents.push(ev);
            for (const fn of (winListeners[ev.type] || [])) fn(ev);
        };

        const uiCode = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'ui', 'auto_updater_ui.js'));
        vm.runInNewContext(uiCode, sandbox, { filename: 'auto_updater_ui.js' });
        assert.equal(typeof sandbox.__antigravityOpenUpdaterModal, 'function');

        // Open Codex tab and test Escape key closing modal cleanly
        sandbox.dispatchEvent(new FakeCustomEvent('antigravity:open-turbo-tab', { detail: { tab: 'codex' } }));
        await new Promise((r) => setTimeout(r, 30));
        assert.ok(doc.getElementById('suite-turbo-modal-backdrop'));

        // Switch Codex utility rule dropdown -> serialized persist writes custom mode cleanly
        const selectNode = doc.getElementById('suite-turbo-modal-body').querySelectorAll('select');
        const utilModeSel = selectNode.find((s) => s.children.some((o) => (o.attributes?.value === 'google' || o.value === 'google')));
        assert.ok(utilModeSel, 'utility mode select should render inside Codex tab');
        utilModeSel.value = 'google';
        utilModeSel.dispatchEvent({ type: 'change', target: utilModeSel });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(savedPolicyState.byProvider.codex_oauth.mode, 'google');
        utilModeSel.value = 'active';
        utilModeSel.dispatchEvent({ type: 'change', target: utilModeSel });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(savedPolicyState.byProvider.codex_oauth.mode, 'active');
        assert.equal(savedPolicyState.byProvider.codex_oauth.accountId, '');
        assert.equal(savedPolicyState.byProvider.codex_oauth.modelId, '');

        // Switch to Patches & Updates tab and verify inline confirm inside matching patch row
        sandbox.dispatchEvent(new FakeCustomEvent('antigravity:open-turbo-tab', { detail: { tab: 'patches' } }));
        await new Promise((r) => setTimeout(r, 30));
        const modalBody = doc.getElementById('suite-turbo-modal-body');
        const codexRow = modalBody.querySelectorAll('[data-patch-row="codex"]')[0];
        assert.ok(codexRow, 'Expected data-patch-row for codex');
        const findSwitch = codexRow.querySelectorAll('button').find((b) => b.attributes?.role === 'switch');
        assert.ok(findSwitch, 'Expected patch toggle switch inside codex row');
        findSwitch.dispatchEvent({ type: 'click', target: findSwitch });
        await new Promise((r) => setTimeout(r, 20));
        const codexRowAfter = modalBody.querySelectorAll('[data-patch-row="codex"]')[0];
        const inlineConfirm = codexRowAfter.querySelectorAll('[data-patch-confirm="codex"]')[0];
        assert.ok(inlineConfirm, 'Unpatch confirmation box must render inline inside the matching patch row');
        const keepDefBtn = inlineConfirm.querySelectorAll('button').find((b) => String(b.textContent).includes('Keep Data & Unpatch (Default)'));
        const purgeBtn = inlineConfirm.querySelectorAll('button').find((b) => String(b.textContent).includes('Unpatch & Delete Data'));
        assert.ok(keepDefBtn, 'Default unpatch button must keep user data');
        assert.ok(purgeBtn, 'Data-bearing patch must offer Unpatch & Delete Data button');
        keepDefBtn.dispatchEvent({ type: 'click', target: keepDefBtn });
        await new Promise((r) => setTimeout(r, 30));
        const unpatchCall = fetchCalls.find((c) => c.url.includes('/api/turbo/patch-single') && c.body.includes('"unpatch"'));
        assert.ok(unpatchCall, 'Clicking default keep button must call /api/turbo/patch-single');
        assert.equal(JSON.parse(unpatchCall.body).purgeData, false);

        // Switch to Custom Models tab and verify inline Edit + inline Delete confirm without scroll jump
        sandbox.dispatchEvent(new FakeCustomEvent('antigravity:open-turbo-tab', { detail: { tab: 'models' } }));
        await new Promise((r) => setTimeout(r, 40));
        modalBody.scrollTop = 320;
        const epEditBtn = modalBody.querySelectorAll('button').find((b) => String(b.textContent) === 'Edit');
        assert.ok(epEditBtn, 'Expected Edit button inside Custom Models endpoint card');
        epEditBtn.dispatchEvent({ type: 'click', target: epEditBtn });
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(modalBody.scrollTop, 320, 'Clicking Edit must keep scroll position instead of jumping to top');
        const inlineEditBox = modalBody.querySelectorAll('[data-cm-inline-edit="custom-vm"]')[0];
        assert.ok(inlineEditBox, 'Edit form must render inline inside the target provider card');
        const topEditorCard = modalBody.querySelectorAll('#tb-cm-editor-card')[0];
        assert.equal(topEditorCard.querySelectorAll('[data-cm-inline-edit="custom-vm"]').length, 0, 'Top card must stay reserved for new providers');
        const epDelBtn = modalBody.querySelectorAll('button').find((b) => String(b.textContent) === 'Delete');
        assert.ok(epDelBtn, 'Expected Delete button inside Custom Models endpoint card');
        epDelBtn.dispatchEvent({ type: 'click', target: epDelBtn });
        await new Promise((r) => setTimeout(r, 20));
        const inlineDelConfirm = modalBody.querySelectorAll('[data-cm-delete-confirm="custom-vm"]')[0];
        assert.ok(inlineDelConfirm, 'Delete confirmation must render inline inside the target provider card');

        // Escape closes modal and unregisters listener
        const escapeListenersBefore = (winListeners.keydown || []).length;
        assert.ok(escapeListenersBefore >= 1);
        sandbox.dispatchEvent({ type: 'keydown', key: 'Escape' });
        assert.equal(doc.getElementById('suite-turbo-modal-backdrop'), null);
        assert.equal((winListeners.keydown || []).length, 0);
    });

    it('mount.js retries stale Google catalog until custom_endpoint catalog matches', async () => {
        const winListeners = {};
        const dispatchedActions = [];
        let getUserStatusCalls = 0;
        const fakeRoot = {
            __reactFiber$test: {
                memoizedProps: {
                    store: {
                        getState: () => ({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Hydrogen' }] } } }),
                        dispatch: (act) => dispatchedActions.push(act),
                    },
                    client: {
                        getUserStatus: async () => {
                            getUserStatusCalls++;
                            if (getUserStatusCalls === 1) {
                                return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Gemini 4 Hydrogen', modelOrAlias: { model: 'gemini-4-hydrogen' } }] } } };
                            }
                            return { userStatus: { cascadeModelConfigData: { clientModelConfigs: [{ label: 'Custom Alpha', modelOrAlias: { model: 'custom-alpha' } }], groupedModels: { alpha: {} } } } };
                        },
                        getAvailableModels: async () => ({}),
                        loadCodeAssist: async () => ({}),
                    },
                },
            },
        };
        const fakeDoc = {
            readyState: 'complete',
            body: fakeRoot,
            getElementById: (id) => (id === 'root' ? fakeRoot : null),
            querySelector: (s) => (s.includes('#root') ? fakeRoot : null),
            querySelectorAll: () => [],
            addEventListener: () => {},
            removeEventListener: () => {},
        };
        const mountSandbox = {
            window: null,
            document: fakeDoc,
            localStorage: { getItem: () => '{}', setItem: () => {}, removeItem: () => {} },
            fetch: async () => ({ ok: true, json: async () => ({}) }),
            CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
            MutationObserver: undefined,
            setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
            clearTimeout,
            setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; },
            clearInterval,
            console,
            Promise,
            Set,
            Array,
            Object,
            String,
            Number,
            Boolean,
            Date,
            JSON,
        };
        mountSandbox.window = mountSandbox;
        mountSandbox.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
        mountSandbox.dispatchEvent = (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); };

        const mountCode = fs.readFileSync(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'ui', 'mount.js'), 'utf8');
        vm.runInNewContext(mountCode, mountSandbox, { filename: 'mount.js' });

        mountSandbox.dispatchEvent({
            type: 'antigravity:account-switched',
            detail: {
                email: 'custom-col',
                account: {
                    email: 'custom-col',
                    discovered_models: [{ id: 'custom-alpha', displayName: 'Custom Alpha', enabled: true }],
                },
            },
        });
        await new Promise((r) => setTimeout(r, 420));
        assert.ok(getUserStatusCalls >= 2, `expected retry after stale Google catalog, got calls=${getUserStatusCalls}`);
    });

    it('codexTranslator.mapGeminiToolsToCodex coerces protobuf numeric schema types (3 -> integer)', () => {
        const tools = [{
            functionDeclarations: [{
                name: 'read_file',
                description: 'Read file lines',
                parameters: {
                    type: 6,
                    properties: {
                        Path: { type: 1 },
                        StartLine: { type: 3 },
                        EndLine: { type: 'TYPE_INTEGER' },
                        ByteOffset: { type: 3 },
                        Flags: { type: 5, items: { type: 4 } },
                        Nested: { type: 0, properties: { Weight: { type: 'INT64' } } },
                        NullableCount: { type: [3, 7] },
                    },
                },
            }],
        }];
        const mapped = codexTranslator.mapGeminiToolsToCodex(tools);
        assert.equal(mapped.length, 1);
        const p = mapped[0].parameters;
        assert.equal(p.type, 'object');
        assert.equal(p.properties.Path.type, 'string');
        assert.equal(p.properties.StartLine.type, 'integer');
        assert.equal(p.properties.EndLine.type, 'integer');
        assert.equal(p.properties.ByteOffset.type, 'integer');
        assert.equal(p.properties.Flags.type, 'array');
        assert.equal(p.properties.Flags.items.type, 'boolean');
        assert.equal(p.properties.Nested.type, 'object');
        assert.equal(p.properties.Nested.properties.Weight.type, 'integer');
        assert.deepEqual(p.properties.NullableCount.type, ['integer', 'null']);
    });

    it('mount.js filters recommended:false cross-provider models and retries stale catalog for Codex Free', async () => {
        const winListeners = {};
        const dispatchedActions = [];
        let getUserStatusCalls = 0;
        let lsForceRefreshCalls = 0;
        const fakeRoot = {
            __reactFiber$test: {
                memoizedProps: {
                    store: {
                        getState: () => ({ userStatus: { cascadeModelConfigData: { clientModelConfigs: [] } } }),
                        dispatch: (act) => dispatchedActions.push(act),
                    },
                    client: {
                        getUserStatus: async () => {
                            getUserStatusCalls++;
                            if (getUserStatusCalls === 1) {
                                // Stale Codex Plus catalog (still has recommended: true on gpt-6.3-astra)
                                return {
                                    userStatus: {
                                        cascadeModelConfigData: {
                                            clientModelConfigs: [
                                                { label: 'GPT-6.3-Astra (High)', modelOrAlias: { model: 'gpt-6.3-astra-high' }, recommended: true },
                                                { label: 'GPT-6-Luna (High)', modelOrAlias: { model: 'gpt-6-luna-high' }, recommended: true },
                                            ],
                                            groupedModels: { 'gpt-6.3-astra': {}, 'gpt-6-luna': {} },
                                        },
                                    },
                                };
                            }
                            // Fresh Codex Free catalog returned with injected recommended:false hidden models
                            return {
                                userStatus: {
                                    cascadeModelConfigData: {
                                        clientModelConfigs: [
                                            { label: 'GPT-6-Luna (High)', modelOrAlias: { model: 'gpt-6-luna-high' }, recommended: true },
                                            { label: 'GPT-5.6-Luna (High)', modelOrAlias: { model: 'gpt-5.6-luna-high' }, recommended: true },
                                            { label: 'GPT-6.3-Astra (High)', modelOrAlias: { model: 'gpt-6.3-astra-high' }, recommended: false },
                                            { label: 'Gemini 4 Hydrogen (High)', modelOrAlias: { model: 'gemini-4-hydrogen-high' }, recommended: false },
                                        ],
                                        groupedModels: { 'gpt-6-luna': {}, 'gpt-5.6-luna': {} },
                                    },
                                },
                            };
                        },
                        getAvailableModels: async () => ({}),
                        loadCodeAssist: async () => ({}),
                    },
                },
            },
        };
        const fakeDoc = {
            readyState: 'complete',
            body: fakeRoot,
            getElementById: (id) => (id === 'root' ? fakeRoot : null),
            querySelector: (s) => (s.includes('#root') ? fakeRoot : null),
            querySelectorAll: () => [],
            addEventListener: () => {},
            removeEventListener: () => {},
        };
        const mountSandbox = {
            window: null,
            document: fakeDoc,
            __APP_CONFIG__: { csrfToken: 'csrf-test' },
            localStorage: { getItem: () => '{}', setItem: () => {}, removeItem: () => {} },
            fetch: async (u) => {
                if (String(u).includes('GetAvailableModels')) lsForceRefreshCalls++;
                return { ok: true, json: async () => ({}) };
            },
            CustomEvent: class { constructor(t, i = {}) { this.type = t; this.detail = i.detail; } },
            MutationObserver: undefined,
            setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
            clearTimeout,
            setInterval: (fn, ms) => { const t = setInterval(fn, ms); if (t.unref) t.unref(); return t; },
            clearInterval,
            console, Promise, Set, Array, Object, String, Number, Boolean, Date, JSON,
        };
        mountSandbox.window = mountSandbox;
        mountSandbox.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
        mountSandbox.dispatchEvent = (ev) => { for (const fn of (winListeners[ev.type] || [])) fn(ev); };

        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'ui', 'mount.js'), 'utf8'), mountSandbox, { filename: 'mount.js' });
        await mountSandbox.__antigravityRefreshModels({
            email: 'codex-free@example.com',
            lsRefreshInFlight: true,
            account: {
                email: 'codex-free@example.com',
                provider: 'codex_oauth',
                license_status: 'ok',
                available_models: ['gpt-6-luna', 'gpt-5.6-luna'],
            },
        });
        assert.ok(getUserStatusCalls >= 2, `expected retry on stale codex-plus catalog, got calls=${getUserStatusCalls}`);
        assert.ok(lsForceRefreshCalls >= 1, 'retry loop must force LS GetAvailableModels even when lsRefreshInFlight was true');
        const userStatusAct = [...dispatchedActions].reverse().find((a) => a.type === 'userStatus/setUserStatus');
        assert.ok(userStatusAct, 'expected userStatus/setUserStatus dispatch');
        const labels = userStatusAct.payload.cascadeModelConfigData.clientModelConfigs.map((c) => c.label);
        assert.deepEqual(labels, ['GPT-6-Luna (High)', 'GPT-5.6-Luna (High)']);
    });

    it('pollRouterEvents triggers antigravity:account-switched and model restoration on failover event', async () => {
        const winListeners = {};
        const dispatchedEvents = [];
        const restoreCalls = [];
        const lifecycleCode = fs.readFileSync(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'ui', 'multi_account_parts', '03_events_and_lifecycle.js'), 'utf8');
        let evPollCalls = 0;
        const ctx = {
            window: null,
            document: { hidden: false, addEventListener: () => {}, getElementById: () => null, querySelector: () => null },
            history: {},
            state: {
                accounts: [
                    { email: 'codex-plus@example.com', provider: 'codex_oauth' },
                    { email: 'codex-free@example.com', provider: 'codex_oauth', available_models: ['gpt-6-luna', 'gpt-5.6-luna'] },
                ],
                bindings: { 'cid-failover': { email: 'codex-plus@example.com', model: 'GPT-6.3-Astra (High)' } },
                active_default: 'codex-plus@example.com',
            },
            cascadeId: 'cid-failover',
            rTimer: null,
            lastDragEndTs: 0,
            isRestoring: false,
            bootLockedEmail: null,
            lastActiveEmail: 'codex-plus@example.com',
            lastSavedModels: {},
            isDraftId: () => false,
            isTypingEl: () => false,
            apiH: () => 'http://127.0.0.1:41999',
            getActive: () => ({ email: 'codex-plus@example.com' }),
            render: () => {},
            showPromptSwitchNotice: () => {},
            toast: () => {},
            fetchState: async () => {},
            handleChatModelRestoration: async (cid) => { restoreCalls.push(cid); },
            CustomEvent: class { constructor(t, o = {}) { this.type = t; this.detail = o.detail; } },
            fetch: async (url) => {
                if (String(url).includes('/api/multi-account/events')) {
                    evPollCalls++;
                    if (evPollCalls === 1) {
                        return { ok: true, json: async () => ({ ok: true, seq: 10, events: [] }) };
                    }
                    return {
                        ok: true,
                        json: async () => ({
                            ok: true,
                            seq: 11,
                            events: [{
                                type: 'failover',
                                fromAccount: 'codex-plus@example.com',
                                toAccount: 'codex-free@example.com',
                                cascadeId: 'cid-failover',
                                statusCode: 502,
                                reason: 'invalid_function_parameters',
                            }],
                        }),
                    };
                }
                return { ok: true, json: async () => ({}) };
            },
            setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t; },
            clearTimeout,
            setInterval: (fn, ms) => { const t = setInterval(fn, 600000); if (t.unref) t.unref(); return t; },
            clearInterval,
            console, Date, Array, Object, String, Number, Boolean, Promise,
        };
        ctx.window = ctx;
        ctx.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
        ctx.dispatchEvent = (ev) => {
            dispatchedEvents.push(ev);
            for (const fn of (winListeners[ev.type] || [])) fn(ev);
        };
        vm.runInNewContext(lifecycleCode, ctx, { filename: '03_events_and_lifecycle.js' });
        await ctx.pollRouterEvents();
        await ctx.pollRouterEvents();
        await new Promise((r) => setTimeout(r, 180));
        const swEv = dispatchedEvents.find((e) => e.type === 'antigravity:account-switched');
        assert.ok(swEv, 'failover event must dispatch antigravity:account-switched');
        assert.equal(swEv.detail.email, 'codex-free@example.com');
        assert.equal(swEv.detail.reason, 'failover');
        assert.equal(swEv.detail.force, true);
        assert.equal(ctx.__antigravityActiveAccount?.email, 'codex-free@example.com');
        assert.deepEqual(restoreCalls, ['cid-failover']);
    });

    it('custom_endpoint apiFormat responses calls /v1/responses without Codex headers and translates SSE & JSON', async () => {
        const { modelListUrl } = require('../vendor/antigravity-model-proxy/dist/modelManagement.js');
        assert.equal(
            modelListUrl('https://api.example.org/v1/responses', 'responses', 'custom'),
            'https://api.example.org/v1/models'
        );

        const seenRequests = [];
        const upstream = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                seenRequests.push({
                    url: req.url,
                    headers: { ...req.headers },
                    body,
                });
                if (body.stream === false) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        id: 'resp_nonstream_1',
                        status: 'completed',
                        output_text: 'Non-streaming clause summary.',
                    }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
                res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Force majeure ' })}\n\n`);
                res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'excuses performance.' })}\n\n`);
                res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } } })}\n\n`);
                res.end('data: [DONE]\n\n');
            });
        });
        await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
        cleanups.push(() => { upstream.closeAllConnections?.(); return new Promise((r) => upstream.close(r)); });

        const epPort = upstream.address().port;
        const epAcc = {
            email: 'custom-responses-qa',
            label: 'Responses QA',
            provider: 'custom_endpoint',
            provider_preset: 'openai-responses',
            api_format: 'responses',
            base_url: `http://127.0.0.1:${epPort}/v1/responses`,
            api_url: `http://127.0.0.1:${epPort}/v1/responses`,
            api_key: 'sk-test-responses-only',
            discovered_models: [{ id: 'qa-savant-1.4', displayName: 'qa-savant-1.4', enabled: true }],
            available_models: ['qa-savant-1.4'],
        };

        const runForward = (isStream) => new Promise((resolve) => {
            const outChunks = [];
            let statusCode = 200;
            const resMock = new EventEmitter();
            resMock.headersSent = false;
            resMock.writableEnded = false;
            resMock.destroyed = false;
            resMock.writableNeedDrain = false;
            resMock.writeHead = (code) => { statusCode = code; resMock.headersSent = true; };
            resMock.write = (c) => { outChunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : String(c)); return true; };
            resMock.end = (c) => {
                if (c) resMock.write(c);
                resMock.writableEnded = true;
                resolve({ status: statusCode, body: outChunks.join('') });
            };
            void customEndpointRouter.forwardCustomEndpointRequest({}, resMock, JSON.stringify({
                model: 'qa-savant-1.4',
                request: { contents: [{ role: 'user', parts: [{ text: 'Explain force majeure.' }] }] },
            }), { account: epAcc, model: 'qa-savant-1.4', isStream, cascadeId: 'cid-resp-1' });
        });

        const streamRes = await runForward(true);
        assert.equal(streamRes.status, 200);
        assert.ok(streamRes.body.includes('Force majeure '));
        assert.ok(streamRes.body.includes('excuses performance.'));
        assert.equal(seenRequests[0].url, '/v1/responses');
        assert.equal(seenRequests[0].headers.authorization, 'Bearer sk-test-responses-only');
        assert.equal(seenRequests[0].headers.originator, undefined);
        assert.equal(seenRequests[0].headers['chatgpt-account-id'], undefined);
        assert.equal(seenRequests[0].body.model, 'qa-savant-1.4');
        assert.equal(seenRequests[0].body.store, false);
        assert.equal(seenRequests[0].body.stream, true);
        assert.equal(seenRequests[0].body.parallel_tool_calls, undefined);

        const nonStreamRes = await runForward(false);
        assert.equal(nonStreamRes.status, 200);
        const parsedNonStream = JSON.parse(nonStreamRes.body);
        assert.equal(parsedNonStream.response?.candidates?.[0]?.content?.parts?.[0]?.text, 'Non-streaming clause summary.');
    });
});
