const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_codex_byok_'));
const accountsDir = path.join(tmpRoot, 'accounts');
const codexDir = path.join(tmpRoot, 'codex');
const proxyDir = path.join(tmpRoot, 'model_proxy');
fs.mkdirSync(accountsDir, { recursive: true });
fs.mkdirSync(codexDir, { recursive: true });
fs.mkdirSync(proxyDir, { recursive: true });

process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = tmpRoot;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accountsDir;
process.env.ANTIGRAVITY_ERROR_LOG_DIR = path.join(tmpRoot, 'logs');
process.env.ANTIGRAVITY_LS_RUNTIME_PATH = path.join(tmpRoot, 'ls_runtime.json');
process.env.ANTIGRAVITY_MODEL_PROXY_DIR = proxyDir;
process.env.CODEX_HOME = codexDir;

const {
    isValidAccountIdentifier,
    upsertProviderAccount,
    upsertObservedNativeAccount,
    markAccountUnhealthy,
    resolveDisplayEmail,
    loadAllAccounts,
    getAccountProvider,
    sanitizeAccountForClient,
    setRouterPolicyConfig,
    getRouterPolicyConfig,
    pickHealthyFallbackAccount,
} = require('../bin/lib/patch/router/accounts.js');
const telemetryMod = require('../bin/lib/patch/router/telemetry.js');
const { startMultiAccountRouter } = require('../bin/lib/patch/router/server.js');
const geminiByok = require('../bin/lib/patch/router/gemini_byok.js');

const codexOAuth = require('../vendor/antigravity-model-proxy/dist/codexOAuth.js');
const codexAccounts = require('../vendor/antigravity-model-proxy/dist/codexAccounts.js');
const codexTranslator = require('../vendor/antigravity-model-proxy/dist/proxy/translators/codex.js');
const providersMod = require('../vendor/antigravity-model-proxy/dist/providers.js');
const schemaValidator = require('../vendor/antigravity-model-proxy/dist/schemaValidator.js');

const cleanups = [];
after(async () => {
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

describe('Codex OAuth, CLI Import, and Responses Translator', () => {
    it('imports JWT claims cleanly from CODEX_HOME/auth.json', () => {
        const fakeIdJwt = makeFakeJwt({
            email: 'user1@example.com',
            'https://api.openai.com/auth': {
                chatgpt_account_id: 'acct_test_123456',
                chatgpt_plan_type: 'pro',
            },
        });
        fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({
            tokens: {
                access_token: fakeIdJwt,
                refresh_token: 'rt_test_refresh',
                id_token: fakeIdJwt,
                account_id: 'acct_test_123456',
            },
        }));

        const imp = codexOAuth.importCodexCliAuth();
        assert.equal(imp.ok, true);
        assert.equal(imp.provider, 'codex_oauth');
        assert.equal(imp.email, 'user1@example.com');
        assert.equal(imp.chatgptAccountId, 'acct_test_123456');
        assert.equal(imp.planType, 'pro');
        assert.equal(imp.id.includes(':'), false);
    });

    it('translates Gemini requests, tool calls, reasoning, and SSE chunks via Codex translator', () => {
        const payload = codexTranslator.mapGeminiToCodex({
            systemInstruction: { parts: [{ text: 'Be concise.' }] },
            generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } },
            tools: [{
                functionDeclarations: [{
                    name: 'read_file',
                    description: 'Read a file',
                    parameters: { type: 'OBJECT', properties: { Path: { type: 'STRING' } } },
                }],
            }],
            contents: [
                { role: 'user', parts: [{ text: 'Check main.go' }] },
                { role: 'model', parts: [{ functionCall: { id: 'call_abc', name: 'read_file', args: { Path: 'main.go' } } }] },
                { role: 'user', parts: [{ functionResponse: { id: 'call_abc', name: 'read_file', response: { content: 'package main' } } }] },
            ],
        }, 'gpt-5.3-codex', 'state_k');

        assert.equal(payload.model, 'gpt-5.3-codex');
        assert.equal(payload.instructions, 'Be concise.');
        assert.equal(payload.reasoning.effort, 'high');
        assert.equal(payload.tools[0].type, 'function');
        assert.equal(payload.tools[0].parameters.type, 'object');
        assert.equal(payload.input[1].type, 'function_call');
        assert.equal(payload.input[2].type, 'function_call_output');
        assert.equal(payload.input[2].call_id, 'call_abc');

        const thoughtChunk = codexTranslator.mapCodexChunkToGemini({
            type: 'response.reasoning_summary_text.delta',
            delta: 'Thinking...',
        }, 's1', 'stream1');
        assert.equal(thoughtChunk.content.parts[0].thought, true);
        assert.equal(thoughtChunk.content.parts[0].text, 'Thinking...');

        const textChunk = codexTranslator.mapCodexChunkToGemini({
            type: 'response.output_text.delta',
            delta: 'Done.',
        }, 's1', 'stream1');
        assert.equal(textChunk.content.parts[0].text, 'Done.');

        codexTranslator.mapCodexChunkToGemini({
            type: 'response.output_item.added',
            item: { type: 'function_call', id: 'fc_1', call_id: 'call_99', name: 'run_command' },
        }, 's1', 'stream1');
        codexTranslator.mapCodexChunkToGemini({
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_1',
            delta: '{"CommandLine":"go test"}',
        }, 's1', 'stream1');
        const fnDone = codexTranslator.mapCodexChunkToGemini({
            type: 'response.output_item.done',
            item: { type: 'function_call', id: 'fc_1', call_id: 'call_99', name: 'run_command' },
        }, 's1', 'stream1');
        assert.equal(fnDone.content.parts[0].functionCall.name, 'run_command');
        assert.equal(fnDone.content.parts[0].functionCall.args.CommandLine, 'go test');

        const doneChunk = codexTranslator.mapCodexChunkToGemini({
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 } },
        }, 's1', 'stream1');
        assert.equal(doneChunk.finishReason, 'STOP');
        assert.equal(doneChunk.usageMetadata.totalTokenCount, 125);
    });

    it('validates codex provider preset, reasoning-grouped catalogs, and gemini non-chat filtering', () => {
        assert.equal(providersMod.resolveApiFormat('codex'), 'codex');
        const check = schemaValidator.validateCustomModel({
            name: 'models/codex-63',
            provider: 'codex',
            apiFormat: 'codex',
            apiUrl: 'https://chatgpt.com/backend-api/codex/responses',
            externalModelName: 'gpt-6.3-astra',
        });
        assert.equal(check.valid, true);
        const cat = codexAccounts.buildCodexModelCatalog();
        assert.ok(cat.models['gpt-6.3-astra-low']);
        assert.ok(cat.models['gpt-6.3-astra-high']);
        assert.ok(cat.models['gpt-6.3-astra-xhigh']);
        assert.equal(cat.models['gpt-6.3-astra-low'].model, 'MODEL_PLACEHOLDER_M1450');
        assert.equal(cat.models['gpt-6.3-astra-low'].thinkingLevel, 1);
        assert.equal(cat.models['gpt-6.3-astra-high'].thinkingLevel, 3);
        assert.equal(cat.models['gpt-6.3-astra-xhigh'].thinkingLevel, 100);
        assert.equal(cat.groupedModels['gpt-6.3-astra'].displayName, 'GPT-6.3-Astra');
        assert.equal(cat.groupedModels['gpt-6.3-astra'].supportedThinkingLevels.length, 4);
        assert.equal(cat.agentModelSorts[0].displayName, 'Recommended');
        assert.ok(cat.agentModelSorts[0].groups[0].modelIds.includes('gpt-6.3-astra-high'));
        assert.deepEqual(codexAccounts.resolveCodexModelSpec('MODEL_PLACEHOLDER_M1453'), { model: 'gpt-6.3-astra', effort: 'xhigh' });
        assert.equal(codexAccounts.resolveCodexModelId('MODEL_PLACEHOLDER_M1450'), 'gpt-6.3-astra');

        // Free vs Plus Codex catalogs must preserve identical deterministic placeholders for shared models
        const freeCodexCat = codexAccounts.buildCodexModelCatalog('codex_oauth', [{ id: 'gpt-6-luna', displayName: 'GPT-6 Luna' }, { id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna' }]);
        assert.equal(freeCodexCat.models['gpt-6-luna-high'].model, cat.models['gpt-6-luna-high'].model);
        assert.equal(freeCodexCat.models['gpt-6.3-astra-high'], undefined);

        const codexReq = codexTranslator.mapGeminiToCodex({
            contents: [{ role: 'user', parts: [{ text: 'solve deeply' }] }],
        }, 'gpt-6.3-astra', 's_effort', { effort: 'xhigh' });
        assert.deepEqual(codexReq.reasoning, { effort: 'xhigh', summary: 'detailed' });
        const codexReqAuto = codexTranslator.mapGeminiToCodex({
            contents: [{ role: 'user', parts: [{ text: 'solve briefly' }] }],
        }, 'gpt-6.3-astra', 's_effort', { effort: 'high', reasoningSummary: 'auto' });
        assert.deepEqual(codexReqAuto.reasoning, { effort: 'high', summary: 'auto' });

        const gemCat = geminiByok.buildModelCatalogFromDeveloperModels([
            { name: 'models/deep-research-preview-04-2026', displayName: 'Deep Research', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash-tts', displayName: 'Flash TTS', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro-image', displayName: 'Pro Image', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
        ]);
        assert.equal(gemCat.models['deep-research-preview-04-2026'], undefined);
        assert.equal(gemCat.models['gemini-2.5-flash-tts'], undefined);
        assert.equal(gemCat.models['gemini-2.5-pro-image'], undefined);
        assert.equal(gemCat.agentModelSorts[0].displayName, 'Recommended');
        assert.equal(gemCat.groupedModels['gemini-4-hydrogen'].displayName, 'Gemini 4 Hydrogen');
        assert.equal(gemCat.groupedModels['gemini-4-hydrogen'].supportedThinkingLevels.length, 4);
        assert.equal(gemCat.models['gemini-4-hydrogen-low'].model, 'MODEL_PLACEHOLDER_M1530');
        assert.equal(gemCat.models['gemini-4-hydrogen-low'].thinkingLevel, 1);
        assert.equal(gemCat.models['gemini-4-hydrogen-xhigh'].model, 'MODEL_PLACEHOLDER_M1533');
        assert.equal(gemCat.models['gemini-4-hydrogen-xhigh'].thinkingLevel, 100);
        assert.equal(gemCat.models['gemini-4-hydrogen-high'].quotaInfo.remainingFraction, 1);
        assert.deepEqual(geminiByok.resolveGeminiByokModelSpec('MODEL_PLACEHOLDER_M1532', { available_models: ['gemini-4-hydrogen', 'gemini-3.5-flash'] }), { slug: 'gemini-4-hydrogen', tier: 'high' });
        assert.equal(geminiByok.mapCloudCodeModelToDevSlug('MODEL_PLACEHOLDER_M1530', { available_models: ['gemini-4-hydrogen', 'gemini-3.5-flash'] }), 'gemini-4-hydrogen');
        assert.equal(geminiByok.mapCloudCodeModelToDevSlug('MODEL_PLACEHOLDER_M18', { available_models: ['gemini-3.5-flash'] }), 'gemini-3.5-flash');
    });
});

describe('Multi-Provider Failover Policy, Native BYOK & Router Integration', () => {
    it('enforces paid key guard and same-provider failover cleanly', () => {
        const g1 = upsertProviderAccount({
            id: 'gemini-key-free1',
            provider: 'gemini_api_key',
            label: 'Free Gemini 1',
            apiKey: 'AQ.test-free-key-1111',
            paidMetered: false,
        });
        const g2Paid = upsertProviderAccount({
            id: 'gemini-key-paid2',
            provider: 'gemini_api_key',
            label: 'Paid Gemini 2',
            apiKey: 'AQ.test-paid-key-2222',
            paidMetered: true,
        });
        const oai = upsertProviderAccount({
            id: 'openai-key-1',
            provider: 'openai_api_key',
            label: 'OpenAI Key',
            apiKey: 'sk-test-openai-3333',
            paidMetered: true,
        });

        assert.ok(g1 && g2Paid && oai);
        assert.equal(isValidAccountIdentifier(g1.email), true);
        assert.equal(getAccountProvider(g1), 'gemini_api_key');

        const redacted = sanitizeAccountForClient(g2Paid);
        assert.equal(redacted.api_key, undefined);
        assert.equal(redacted.key_suffix, '2222');

        const all = loadAllAccounts();
        const gNativeSource = { email: 'native@example.com', provider: 'google_oauth' };
        setRouterPolicyConfig({ allowPaidKeyFailover: false });
        assert.equal(getRouterPolicyConfig().allowPaidKeyFailover, false);
        // Same-provider failover between API keys must still work even when allowPaidKeyFailover=false
        assert.equal(
            pickHealthyFallbackAccount(all, [g1.email], null, 'gemini-4-hydrogen', g1, null, { sourceProvider: 'gemini_api_key', requireSameProvider: true }),
            g2Paid.email
        );
        // Cross-provider failover to a paid key remains blocked when allowPaidKeyFailover=false
        assert.equal(
            pickHealthyFallbackAccount(all, [g1.email], null, 'gemini-4-hydrogen', gNativeSource, null, { sourceProvider: 'google_oauth' }),
            null
        );

        setRouterPolicyConfig({ allowPaidKeyFailover: true });
        assert.equal(
            pickHealthyFallbackAccount(all, [g1.email], null, 'gemini-4-hydrogen', gNativeSource, null, { sourceProvider: 'google_oauth' }),
            g2Paid.email
        );
    });

    it('proxies /gemini-native/* with HTTP 429 multi-key failover and exposes policy + custom-models APIs', async () => {
        // Mock Gemini Developer API backend: key-1 returns 429, key-2 returns 200 SSE
        const seenKeys = [];
        const mockDevApi = http.createServer((req, res) => {
            seenKeys.push(String(req.headers['x-goog-api-key'] || ''));
            if (seenKeys.length === 1) {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 429, message: 'Quota reached for key 1' } }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('data: {"candidates":[{"content":{"parts":[{"text":"Hello from key 2"}]}}]}\n\n');
        });
        await new Promise((r) => mockDevApi.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockDevApi.close(r)));
        process.env.ANTIGRAVITY_GEMINI_API_ORIGIN = `http://127.0.0.1:${mockDevApi.address().port}`;

        setRouterPolicyConfig({ failoverPolicy: 'smart', allowPaidKeyFailover: true, backgroundModelRouting: { mode: 'custom', modelId: 'gpt-5-codex' } });

        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => srv.listen ? srv.once('listening', r) : r());
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        const tokHdr = { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken };

        // Trigger /gemini-native/* streamGenerateContent -> expects transparent failover from key 1111 -> key 2222
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr,
            body: JSON.stringify({ email: 'gemini-key-free1', target: 'both' }),
        });

        const proxyRes = await fetch(`${base}/gemini-native/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'AQ.test-free-key-1111' },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        });
        assert.equal(proxyRes.status, 200);
        const bodyTxt = await proxyRes.text();
        assert.ok(bodyTxt.includes('Hello from key 2'));
        assert.deepEqual(seenKeys, ['AQ.test-free-key-1111', 'AQ.test-paid-key-2222']);

        // Policy endpoint roundtrip
        const polRes = await fetch(`${base}/api/multi-account/failover-policy`, { headers: { 'X-Agy-Session-Token': srv.sessionToken } }).then((r) => r.json());
        assert.equal(polRes.ok, true);
        assert.equal(polRes.allowPaidKeyFailover, true);
        assert.equal(polRes.backgroundModelRouting.modelId, 'gpt-5-codex');

        // Turbo custom-models CRUD endpoint
        const saveCm = await fetch(`${base}/api/turbo/custom-models`, {
            method: 'POST',
            headers: tokHdr,
            body: JSON.stringify({
                model: {
                    name: 'models/codex-test-53',
                    provider: 'codex',
                    apiFormat: 'codex',
                    apiUrl: 'https://chatgpt.com/backend-api/codex/responses',
                    externalModelName: 'gpt-5.3-codex',
                    displayName: 'Codex Test 5.3',
                },
            }),
        }).then((r) => r.json());
        assert.equal(saveCm.ok, true);
        assert.equal(saveCm.models.length, 1);

        const delCm = await fetch(`${base}/api/turbo/custom-models/delete`, {
            method: 'POST',
            headers: tokHdr,
            body: JSON.stringify({ name: 'models/codex-test-53' }),
        }).then((r) => r.json());
        assert.equal(delCm.ok, true);
        assert.equal(delCm.models.length, 0);
    });

    it('guards active streams during native BYOK switch and supports IDE fallback detection', async () => {
        let lsCalls = [];
        const mockLs = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                lsCalls.push({ url: req.url, csrf: req.headers['x-codeium-csrf-token'], body: Buffer.concat(chunks).toString('utf8') });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ configured: false, maskedKey: '' }));
            });
        });
        await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockLs.close(r)));

        const port = mockLs.address().port;
        geminiByok.recordLsRuntimeInfo({ port, csrf: 'csrf-test-123' });

        // Inject protocol http via direct call test & verify stream guard defers restart
        const st = await geminiByok.getNativeGeminiApiKeyStatus({ port, csrf: 'csrf-test-123', protocol: 'http:' });
        assert.equal(st.ok, true);
        assert.equal(st.supported, true);
        assert.equal(st.configured, false);

        const deferRes = await geminiByok.syncNativeByokForSwitch({
            targetAccount: { email: 'gemini-key-free1', provider: 'gemini_api_key', api_key: 'AQ.test-key-x' },
            hasActiveStreams: () => true,
            restartLs: () => { throw new Error('must not restart while active stream'); },
        });
        assert.ok(deferRes.ok);
    });

    it('completes Codex PKCE OAuth via loopback callback and manual paste relay without launching real browser', async () => {
        const fakeJwt = makeFakeJwt({
            email: 'user2@example.org',
            'https://api.openai.com/auth': {
                chatgpt_account_id: 'acct_oauth_888999',
                chatgpt_plan_type: 'plus',
            },
        });
        const seenForms = [];
        const mockTokenSrv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
                seenForms.push(Object.fromEntries(form.entries()));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    access_token: fakeJwt,
                    refresh_token: 'rt_mock_codex_1',
                    id_token: fakeJwt,
                    expires_in: 3600,
                }));
            });
        });
        await new Promise((r) => mockTokenSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockTokenSrv.close(r)));
        cleanups.push(() => codexOAuth.clearRemoteCodexOAuthSessionsForTest());
        const tokenUrl = `http://127.0.0.1:${mockTokenSrv.address().port}/oauth/token`;

        await assert.rejects(
            () => codexOAuth.loginCodexOAuth({ port: 0 }),
            /blocked in test mode/
        );

        let openedUrl = '';
        const sess = await codexOAuth.startRemoteCodexOAuthSession(
            { port: 0, copyUrl: false },
            {
                tokenUrl,
                openExternal: (u) => { openedUrl = u; },
            }
        );
        assert.equal(sess.ok, true);
        assert.ok(sess.sessionId);
        const authU = new URL(openedUrl);
        assert.equal(authU.searchParams.get('client_id'), codexOAuth.CODEX_CLIENT_ID);
        assert.equal(authU.searchParams.get('code_challenge_method'), 'S256');
        const state = authU.searchParams.get('state');
        assert.ok(state);

        // Simulate browser redirect back to loopback /auth/callback
        const cbRes = await fetch(`${sess.redirectUri}?code=codex_auth_code_1&state=${encodeURIComponent(state)}`);
        assert.equal(cbRes.status, 200);
        const st1 = codexOAuth.getRemoteCodexOAuthStatus(sess.sessionId);
        assert.equal(st1.status, 'success');
        assert.equal(st1.account.provider, 'codex_oauth');
        assert.equal(st1.account.chatgptAccountId, 'acct_oauth_888999');
        assert.equal(seenForms[0].grant_type, 'authorization_code');
        assert.ok(seenForms[0].code_verifier);

        // Manual callback paste path + CSRF mismatch rejection
        const sess2 = await codexOAuth.startRemoteCodexOAuthSession(
            { port: 0, remote: true, copyUrl: false },
            { tokenUrl }
        );
        assert.equal(sess2.ok, true);
        const badState = await codexOAuth.completeRemoteCodexOAuthSession(sess2.sessionId, '?code=abc&state=wrong_state', { tokenUrl });
        assert.equal(badState.ok, false);
        const state2 = new URL(sess2.authUrl).searchParams.get('state');
        const okPaste = await codexOAuth.completeRemoteCodexOAuthSession(
            sess2.sessionId,
            `${sess2.redirectUri}?code=codex_auth_code_2&state=${encodeURIComponent(state2)}`,
            { tokenUrl }
        );
        assert.equal(okPaste.ok, true);
        assert.equal(codexOAuth.getRemoteCodexOAuthStatus(sess2.sessionId).status, 'success');
    });

    it('clears auth_failed on native re-login, strips codex- in display_email, and fetches Codex quotas + provider models', async () => {
        // 1. Clean display_email for Codex accounts
        const fakeJwt = makeFakeJwt({
            email: 'devuser@example.com',
            'https://api.openai.com/auth': { chatgpt_account_id: 'acct_disp_1', chatgpt_plan_type: 'plus' },
        });
        const codexSaved = upsertProviderAccount({
            id: 'codex-devuser@example.com',
            provider: 'codex_oauth',
            label: 'devuser@example.com (plus)',
            token: { access_token: fakeJwt, refresh_token: 'rt_disp', expires_at: Date.now() + 3600000 },
            chatgptAccountId: 'acct_disp_1',
            availableModels: ['gpt-5.3-codex'],
        });
        const cliView = sanitizeAccountForClient(codexSaved);
        assert.equal(cliView.display_email, 'devuser@example.com');
        assert.equal(resolveDisplayEmail(codexSaved), 'devuser@example.com');

        // 2. Native login captures new access token and clears stale auth_failed + revoked refresh_token
        const legacyFile = path.join(accountsDir, 'native-heal@example.com.json');
        fs.writeFileSync(legacyFile, JSON.stringify({
            email: 'native-heal@example.com',
            auth_method: 'oauth',
            license_status: 'auth_failed',
            tier: 'Auth Required',
            token: { access_token: 'ya29.old', refresh_token: '1//dead_refresh', expiry: '2020-01-01T00:00:00.000Z' },
        }));
        markAccountUnhealthy('native-heal@example.com', 'auth_failed', 'invalid_grant', undefined, null, { persist: true });
        const healed = upsertObservedNativeAccount({ email: 'native-heal@example.com', name: 'Native User', accessToken: 'ya29.fresh_native_tok' });
        assert.equal(healed.license_status, 'ok');
        assert.equal(healed.auth_method, 'native_session');
        assert.equal(healed.token.refresh_token, undefined);
        assert.ok(Date.parse(healed.token.expiry) > Date.now() + 60000);

        // 3. Codex quota check hits /wham/usage (and never Google OAuth), parsing 5h & weekly buckets
        const resetSec = Math.floor(Date.now() / 1000) + 7200;
        const mockUsageSrv = http.createServer((req, res) => {
            assert.equal(req.headers['chatgpt-account-id'], 'acct_disp_1');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                plan_type: 'plus',
                rate_limit: {
                    primary_window: { used_percent: 25, reset_after_seconds: 7200, reset_at: resetSec },
                    secondary_window: { used_percent: 40, reset_after_seconds: 172800 },
                },
            }));
        });
        await new Promise((r) => mockUsageSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockUsageSrv.close(r)));
        process.env.ANTIGRAVITY_CODEX_USAGE_URL = `http://127.0.0.1:${mockUsageSrv.address().port}/backend-api/wham/usage`;

        const cq = await (async () => {
            try {
                return await telemetryMod.fetchDirectAccountQuotas(codexSaved, true);
            } finally {
                delete process.env.ANTIGRAVITY_CODEX_USAGE_URL;
            }
        })();
        assert.equal(cq.status, 'ok');
        assert.equal(cq.buckets.length, 2);
        assert.equal(cq.buckets[0].family, 'codex_5h');
        assert.equal(cq.buckets[0].percent, 75);
        assert.equal(cq.buckets[1].family, 'codex_7d');
        assert.equal(cq.buckets[1].percent, 60);

        // 4. Remove / Log Out works cleanly for both codex_oauth and gemini_api_key (no @ required)
        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (srv.listen ? srv.once('listening', r) : r()));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        const tokHdr518 = { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken };

        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr518,
            body: JSON.stringify({ email: codexSaved.email, target: 'both' }),
        });
        const rmCodex = await fetch(`${base}/api/multi-account/remove`, {
            method: 'POST',
            headers: tokHdr518,
            body: JSON.stringify({ email: codexSaved.email }),
        }).then((r) => r.json());
        assert.equal(rmCodex.ok, true);
        assert.equal(Boolean(loadAllAccounts()[codexSaved.email]), false);

        const rmGem = await fetch(`${base}/api/multi-account/remove`, {
            method: 'POST',
            headers: tokHdr518,
            body: JSON.stringify({ email: 'gemini-key-free1' }),
        }).then((r) => r.json());
        assert.equal(rmGem.ok, true);
        assert.equal(Boolean(loadAllAccounts()['gemini-key-free1']), false);
    });

    it('serves provider model catalogs on /v1internal:fetchAvailableModels and retries HTTP 400 deprecated Codex slugs', async () => {
        const seenModels = [];
        const mockCodexSrv = http.createServer((req, res) => {
            if (req.url.startsWith('/backend-api/codex/models')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    models: [
                        { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', context_window: 272000 },
                        { slug: 'hidden-internal', display_name: 'Hidden', visibility: 'hide' },
                    ],
                }));
                return;
            }
            if (req.url.startsWith('/backend-api/codex/responses')) {
                let raw = '';
                req.on('data', (c) => { raw += c.toString('utf8'); });
                req.on('end', () => {
                    const body = JSON.parse(raw || '{}');
                    seenModels.push(body.model);
                    if (seenModels.length === 1) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ detail: { code: 'model_not_in_accessible_catalog', message: 'deprecated slug' } }));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Recovered Codex OK' })}\n\n`);
                    res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } } })}\n\n`);
                    res.end();
                });
                return;
            }
            res.writeHead(404).end();
        });
        await new Promise((r) => mockCodexSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockCodexSrv.close(r)));
        const mockPort = mockCodexSrv.address().port;
        process.env.ANTIGRAVITY_CODEX_MODELS_URL = `http://127.0.0.1:${mockPort}/backend-api/codex/models?client_version=1.0.0`;
        process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = `http://127.0.0.1:${mockPort}/backend-api/codex/responses`;

        const fakeJwt = makeFakeJwt({
            email: 'codex-live@example.com',
            'https://api.openai.com/auth': { chatgpt_account_id: 'acct_live_cat', chatgpt_plan_type: 'plus' },
        });
        const codexAcc = upsertProviderAccount({
            id: 'codex-codex-live@example.com',
            provider: 'codex_oauth',
            label: 'codex-live@example.com (plus)',
            token: { access_token: fakeJwt, refresh_token: 'rt_live', expires_at: Date.now() + 3600000 },
            chatgptAccountId: 'acct_live_cat',
        });
        const gemAcc = upsertProviderAccount({
            id: 'gemini-key-cattest',
            provider: 'gemini_api_key',
            label: 'Gemini Key Cat Test',
            apiKey: 'AQ.test-catalog-9999',
            availableModels: ['gemini-2.5-flash'],
        });

        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (srv.listen ? srv.once('listening', r) : r()));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        const tokHdr603 = { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken };

        // Codex active -> /v1internal:fetchAvailableModels serves live catalog
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr603,
            body: JSON.stringify({ email: codexAcc.email, target: 'both' }),
        });
        const codexListRes = await fetch(`${base}/v1internal:fetchAvailableModels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(codexListRes.headers.get('x-agy-provider-catalog'), 'codex_oauth');
        const codexCat = await codexListRes.json();
        assert.ok(codexCat.models['gpt-6.3-astra-low']);
        assert.ok(codexCat.models['gpt-6.3-astra-high']);
        assert.equal(codexCat.models['hidden-internal'], undefined);
        assert.equal(codexCat.agentModelSorts[0].displayName, 'Recommended');

        // Codex stream with custom obsolete slug retries automatically on gpt-6.3-astra after 400
        const streamRes = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'obsolete-custom-slug',
                request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
            }),
        });
        assert.equal(streamRes.status, 200);
        const sseText = await streamRes.text();
        assert.match(sseText, /Recovered Codex OK/);
        assert.deepEqual(seenModels, ['obsolete-custom-slug', 'gpt-6.3-astra']);

        // Gemini Key active -> /v1internal:fetchAvailableModels returns cached Gemini Key catalog immediately
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr603,
            body: JSON.stringify({ email: gemAcc.email, target: 'both' }),
        });
        const gemListRes = await fetch(`${base}/v1internal:fetchAvailableModels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(gemListRes.headers.get('x-agy-provider-catalog'), 'gemini_api_key');
        const gemCat = await gemListRes.json();
        assert.ok(gemCat.models['gemini-2.5-flash-high']);
        assert.ok(gemCat.groupedModels['gemini-2.5-flash']);
        assert.equal(gemCat.agentModelSorts[0].displayName, 'Recommended');
    });

    it('isolates Codex 429 from Google OAuth, heals auth_failed on OAuth save, and swaps 404 Gemini slugs', async () => {
        const oauthMod = require('../bin/lib/patch/router/oauth.js');
        const googlePath = path.join(accountsDir, 'google-healthy@example.com.json');
        fs.writeFileSync(googlePath, JSON.stringify({
            email: 'google-healthy@example.com',
            license_status: 'auth_failed',
            tier: 'Auth Required',
            unhealthy_token_fp: 'deadfp1234',
            token: { access_token: 'ya29.old', refresh_token: '1//revoked_old', expiry: '2020-01-01T00:00:00.000Z' },
        }));
        const healedRes = oauthMod.saveAccountRecordFromTokens({
            access_token: 'ya29.fresh_oauth_ok',
            expires_in: 3600,
            email: 'google-healthy@example.com',
        }, 'cid-test-123', { skipWarmup: true });
        assert.equal(healedRes.ok, true);
        const healedDisk = JSON.parse(fs.readFileSync(googlePath, 'utf8'));
        assert.equal(healedDisk.license_status, 'ok');
        assert.equal(healedDisk.unhealthy_token_fp, undefined);
        assert.equal(healedDisk.token.refresh_token, undefined);

        const codex429Jwt = makeFakeJwt({
            email: 'codex-429@example.com',
            'https://api.openai.com/auth': { chatgpt_account_id: 'acct_429_iso', chatgpt_plan_type: 'plus' },
        });
        const codex429 = upsertProviderAccount({
            id: 'codex-codex-429@example.com',
            provider: 'codex_oauth',
            label: 'codex-429@example.com (plus)',
            token: { access_token: codex429Jwt, refresh_token: 'rt_429', expires_at: Date.now() + 3600000 },
            chatgptAccountId: 'acct_429_iso',
        });

        const gemSeenPaths = [];
        const mockMultiSrv = http.createServer((req, res) => {
            if (req.url.startsWith('/backend-api/codex/responses')) {
                res.writeHead(429, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', resets_in_seconds: 1800 },
                }));
                return;
            }
            if (req.url.includes(':streamGenerateContent')) {
                gemSeenPaths.push(req.url);
                if (gemSeenPaths.length === 1) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 404, message: 'This model models/gemini-2.5-flash is no longer available' } }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Fallback Slug OK' }] }, finishReason: 'STOP' }] })}\n\n`);
                res.end();
                return;
            }
            res.writeHead(404).end();
        });
        await new Promise((r) => mockMultiSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockMultiSrv.close(r)));
        const mp = mockMultiSrv.address().port;
        process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = `http://127.0.0.1:${mp}/backend-api/codex/responses`;
        process.env.ANTIGRAVITY_GEMINI_API_ORIGIN = `http://127.0.0.1:${mp}`;

        const gemFallbackAcc = upsertProviderAccount({
            id: 'gemini-key-slugswap',
            provider: 'gemini_api_key',
            label: 'Slug Swap Key',
            apiKey: 'AQ.test-slugswap-7777',
            availableModels: ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
        });

        setRouterPolicyConfig({ failoverPolicy: 'smart', allowPaidKeyFailover: false });
        try { fs.unlinkSync(path.join(accountsDir, 'codex-codex-live@example.com.json')); } catch (_) {}

        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (srv.listen ? srv.once('listening', r) : r()));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        const tokHdr731 = { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken };

        // Bind chat strictly to Codex; HTTP 429 must stay on Codex (never fail over to google-healthy@example.com)
        const codexCid = '11111111-1111-4111-8111-000000000429';
        await fetch(`${base}/api/multi-account/bind`, {
            method: 'POST',
            headers: tokHdr731,
            body: JSON.stringify({ cascadeId: codexCid, email: codex429.email }),
        });
        const codex429Res = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                cascadeId: codexCid,
                model: 'MODEL_PLACEHOLDER_M1451',
                request: { contents: [{ role: 'user', parts: [{ text: 'test' }] }] },
            }),
        });
        assert.equal(codex429Res.status, 429);
        const stateAfter = await fetch(`${base}/api/multi-account/state`, { headers: { 'X-Agy-Session-Token': srv.sessionToken } }).then((r) => r.json());
        assert.equal(stateAfter.bindings[codexCid]?.email, codex429.email);
        assert.notEqual(stateAfter.bindings[codexCid]?.email, 'google-healthy@example.com');
        const codexStateObj = stateAfter.accounts.find((a) => a.email === codex429.email);
        assert.equal(codexStateObj?.rate_limit_error?.statusCode, 429);
        assert.ok(codexStateObj?.rate_limit_error?.resetTime);

        // Bind Gemini Key & trigger retired slug -> auto-swaps on same key to gemini-3.5-flash-lite
        await fetch(`${base}/api/multi-account/sync-catalog`, {
            method: 'POST',
            headers: tokHdr731,
            body: JSON.stringify({ email: gemFallbackAcc.email }),
        });
        const catAfterSync = await fetch(`${base}/v1internal:fetchAvailableModels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        assert.equal(catAfterSync.headers.get('x-agy-provider-catalog'), 'gemini_api_key');

        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr731,
            body: JSON.stringify({ email: gemFallbackAcc.email, target: 'both' }),
        });
        const gemStreamRes = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gemini-2.5-flash',
                request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
            }),
        });
        assert.equal(gemStreamRes.status, 200);
        const gemSse = await gemStreamRes.text();
        assert.match(gemSse, /Fallback Slug OK/);
        assert.equal(gemSeenPaths.length, 2);
        assert.match(gemSeenPaths[1], /gemini-3\.5-flash-lite/);
    });

    it('sanitizes Gemini BYOK catalog, folds Developer systemInstruction on 400, exposes Codex native quotas, and applies muted UI styling', async () => {
        // 1. Gemini catalog excludes antigravity-preview & omits unsupported supportsAudio proto field
        const gemCat = geminiByok.buildModelCatalogFromDeveloperModels([
            { name: 'models/antigravity-preview-latest', displayName: 'Antigravity Preview', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
        ]);
        assert.equal(gemCat.models['antigravity-preview-latest'], undefined);
        assert.equal(gemCat.models['gemini-4-hydrogen-high'].supportsAudio, undefined);
        assert.equal(gemCat.models['gemini-4-hydrogen-high'].provider, undefined);
        assert.equal(gemCat.models['gemini-4-hydrogen-high'].displayName, 'Gemini 4 Hydrogen (High)');
        assert.equal(gemCat.groupedModels['gemini-4-hydrogen'].displayName, 'Gemini 4 Hydrogen');
        assert.equal(geminiByok.mapCloudCodeModelToDevSlug('gemini-4-hydrogen-tiered-high', {}), 'gemini-4-hydrogen');
        assert.deepEqual(geminiByok.resolveGeminiByokModelSpec('MODEL_PLACEHOLDER_M1533', {}), { slug: 'gemini-4-hydrogen', tier: 'xhigh' });

        // 2. HTTP 400 Developer instruction not enabled -> automatically folds systemInstruction into first user turn & retries
        const seenBodies = [];
        const mockDevSrv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                seenBodies.push(parsed);
                if (seenBodies.length === 1) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 400, message: 'Developer instruction is not enabled for models/gemma-3-27b-it' } }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end('data: {"candidates":[{"content":{"parts":[{"text":"Folded OK"}]}}]}\n\n');
            });
        });
        await new Promise((r) => mockDevSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockDevSrv.close(r)));
        process.env.ANTIGRAVITY_GEMINI_API_ORIGIN = `http://127.0.0.1:${mockDevSrv.address().port}`;

        const gemAcc = upsertProviderAccount({
            id: 'gemini-key-sysfold',
            provider: 'gemini_api_key',
            label: 'SysFold Key',
            apiKey: 'AQ.test-sysfold-8888',
            availableModels: ['gemini-2.5-flash'],
        });
        const accountsMap = { [gemAcc.email]: gemAcc };
        let resolveEnd;
        const endedP = new Promise((r) => { resolveEnd = r; });
        const fakeRes = {
            statusCode: 200,
            headers: {},
            chunks: [],
            writableEnded: false,
            writeHead(code, hdrs) { this.statusCode = code; this.headers = hdrs || {}; },
            write(d) { this.chunks.push(String(d)); },
            end(d) { if (d) this.chunks.push(String(d)); this.writableEnded = true; resolveEnd(); },
        };
        await geminiByok.forwardDeveloperApiGenerate({}, fakeRes, JSON.stringify({
            model: 'gemini-2.5-flash',
            request: {
                systemInstruction: { parts: [{ text: 'Be concise.' }] },
                contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
            },
        }), { account: gemAcc, accountsMap, model: 'gemini-2.5-flash', cascadeId: 'c_fold', isStream: true });
        await endedP;
        assert.equal(fakeRes.statusCode, 200);
        assert.equal(seenBodies.length, 2);
        assert.ok(seenBodies[0].systemInstruction);
        assert.equal(seenBodies[1].systemInstruction, undefined);
        assert.match(seenBodies[1].contents[0].parts[0].text, /\[System Instructions\]/);
        assert.match(fakeRes.chunks.join(''), /Folded OK/);

        // 3. Codex catalog quotaInfo + native RetrieveUserQuotaSummary response + UI selector/styles checks
        const codexCatWithQ = codexAccounts.buildCodexModelCatalog('codex_oauth', null, {
            quotas: [
                { family: 'codex_5h', window: '5h', fraction: 0.9, reset_time: '2099-01-01T00:00:00.000Z' },
                { family: 'codex_7d', window: 'weekly', fraction: 0.75, reset_time: '2099-01-07T00:00:00.000Z' },
            ],
        });
        assert.equal(codexCatWithQ.models['gpt-6.3-astra-high'].quotaInfo.remainingFraction, 0.75);
        assert.equal(codexCatWithQ.models['gpt-6.3-astra-high'].quotaInfo.resetTime, '2099-01-07T00:00:00.000Z');

        const codexQ = upsertProviderAccount({
            id: 'codex-userq@example.com',
            provider: 'codex_oauth',
            label: 'userq@example.com',
            token: { access_token: 'tok-q', refresh_token: 'rt-q', expires_at: Date.now() + 3600000 },
        });
        require('../bin/lib/patch/router/telemetry.js').updateCodexAccountQuotasCache(codexQ.email, [
            { family: 'codex_5h', window: '5h', fraction: 0.9, percent: 90, label: '5-Hour Window', reset_time: '2099-01-01T00:00:00.000Z', description: '' },
            { family: 'codex_7d', window: 'weekly', fraction: 0.8, percent: 80, label: 'Weekly Window', reset_time: '2099-01-07T00:00:00.000Z', description: '' },
        ]);
        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (srv.listen ? srv.once('listening', r) : r()));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken },
            body: JSON.stringify({ email: codexQ.email, target: 'both' }),
        });
        const quotaRpc = await fetch(`${base}/v1internal:retrieveUserQuotaSummary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        }).then((r) => r.json());
        assert.equal(quotaRpc.groups?.[0]?.displayName, 'GPT / Codex Models');
        assert.equal(quotaRpc.groups?.[0]?.buckets?.[0]?.remainingFraction, 0.9);
        assert.equal(quotaRpc.groups?.[0]?.buckets?.[1]?.remainingFraction, 0.8);

        const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(__dirname, '../bin/lib/patch/multi_account_ui.js'));
        assert.equal(uiSrc.includes('agy-acc-avatar-sm'), false);
        assert.equal(uiSrc.includes('agy-view-usage-link'), false);
        assert.equal(uiSrc.includes("text: '✓'"), false);
        const cssSrc = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/ui/styles.css'), 'utf8');
        const badgeRuleBlock = cssSrc.slice(cssSrc.indexOf('.agy-status-badge-sm.tone-warn'), cssSrc.indexOf('.agy-set-prim-btn'));
        assert.equal(badgeRuleBlock.includes('#dc2626'), false);
        assert.equal(badgeRuleBlock.includes('#d97706'), false);
        assert.equal(badgeRuleBlock.includes('#f87171'), false);
        assert.match(badgeRuleBlock, /rgba\(128,\s*128,\s*128/);
    });

    it('parses Codex 24h free windows, injects Gemini BYOK thinkingLevel/budget, exposes BYOK quota summary, and renders flyout health', async () => {
        const telemetry = require('../bin/lib/patch/router/telemetry.js');
        const freeUsage = telemetry.parseCodexBucketsFromUsage({
            rate_limit: {
                primary_window: { used_percent: 4, limit_window_seconds: 86400, reset_after_seconds: 82000 },
                secondary_window: { used_percent: 13, limit_window_seconds: 604800, reset_after_seconds: 400000 },
            },
        });
        assert.equal(freeUsage[0].label, '24-Hour Window');
        assert.equal(freeUsage[0].window_seconds, 86400);
        assert.equal(freeUsage[0].percent, 96);
        assert.equal(freeUsage[1].label, 'Weekly Window');
        assert.equal(freeUsage[1].percent, 87);

        // Gemini BYOK thinking tier injection + BYOK quota RPC
        const seenRequests = [];
        const mockGemSrv = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                seenRequests.push({ url: req.url, payload });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Thinking OK' }] } }] }));
            });
        });
        await new Promise((r) => mockGemSrv.listen(0, '127.0.0.1', r));
        cleanups.push(() => new Promise((r) => mockGemSrv.close(r)));
        process.env.ANTIGRAVITY_GEMINI_API_ORIGIN = `http://127.0.0.1:${mockGemSrv.address().port}`;

        const byokAcc = upsertProviderAccount({
            id: 'gemini-key-quota-ui',
            provider: 'gemini_api_key',
            label: 'BYOK Thinking',
            apiKey: 'AQ.test-byok-quota-9999',
            availableModels: ['gemini-4-hydrogen', 'gemini-2.5-flash'],
        });
        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (srv.listen ? srv.once('listening', r) : r()));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken },
            body: JSON.stringify({ email: byokAcc.email, target: 'both' }),
        });

        const byokQuota = await fetch(`${base}/v1internal:retrieveUserQuotaSummary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        }).then((r) => r.json());
        assert.equal(byokQuota.groups?.[0]?.displayName, 'Gemini Developer API (BYOK)');
        assert.equal(byokQuota.groups?.[0]?.buckets?.[0]?.remainingFraction, 1);

        await fetch(`${base}/v1internal:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'MODEL_PLACEHOLDER_M1530',
                request: { contents: [{ role: 'user', parts: [{ text: 'test low' }] }] },
            }),
        });
        assert.equal(seenRequests[0].payload.generationConfig?.thinkingConfig?.thinkingLevel, 'LOW');

        await fetch(`${base}/v1internal:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: 'gemini-2.5-flash-high',
                request: { contents: [{ role: 'user', parts: [{ text: 'test 2.5 high' }] }] },
            }),
        });
        assert.equal(seenRequests[1].payload.generationConfig?.thinkingConfig?.thinkingBudget, 24576);

        // Flyout HTML exposes Codex plan and Gemini BYOK availability bucket
        const flyoutCode = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/ui/flyout.js'), 'utf8');
        const vm = require('vm');
        const sandbox = { window: {}, document: {}, localStorage: { getItem: () => null }, setTimeout, clearTimeout, Date, Math, Object, Array, String, Number, Boolean, URL };
        sandbox.window = sandbox;
        vm.runInNewContext(flyoutCode, sandbox);
        const codexHtml = sandbox.window.__antigravityBuildFlyout({
            email: 'codex-free@example.com',
            display_email: 'user@example.com',
            provider: 'codex_oauth',
            plan: 'ChatGPT (free)',
            quotas: freeUsage,
        });
        assert.match(codexHtml, /ChatGPT \(free\)/);
        assert.match(codexHtml, /24-Hour Window/);
        const byokHtml = sandbox.window.__antigravityBuildFlyout({
            email: byokAcc.email,
            display_email: 'BYOK Thinking',
            provider: 'gemini_api_key',
            key_suffix: '9999',
        });
        assert.match(byokHtml, /Gemini Developer API \(BYOK\)/);
        assert.match(byokHtml, /API Key Availability/);
    });

    it('keeps Codex quotaInfo when cached, clamps BYOK placeholders <= M1650, guards stale OAuth backfill, and fixes proxy healthcheck timeout', async () => {
        // 1. Gemini BYOK catalog with 30+ models stays strictly <= MODEL_PLACEHOLDER_M1650 and emits defaultAgentModelId
        const bigDevList = [
            'gemma-4-26b-a4b-it', 'gemma-4-31b-it', 'gemini-flash-latest', 'gemini-flash-lite-latest',
            'gemini-pro-latest', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
            'gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools',
            'gemini-3.1-flash-lite-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash',
            'gemini-3.5-flash-lite', 'gemini-omni-flash-preview', 'gemini-omni-1.1-flash',
            'gemini-omni-1.2-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash',
            'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'genie-4',
            'gemini-2.5-pro-preview-01', 'gemini-2.5-flash-preview-02', 'gemini-3.2-pro', 'gemini-3.3-flash',
            'gemini-3.4-pro', 'gemini-3.9-flash',
        ].map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] }));
        const bigCat = geminiByok.buildModelCatalogFromDeveloperModels(bigDevList, { email: 'gemini-key-cap@example.com' });
        const byokEntries = Object.entries(bigCat.models || {});
        assert.ok(byokEntries.length >= 90, `expected >= 90 variants, got ${byokEntries.length}`);
        for (const [k, v] of byokEntries) {
            const mNum = Number(String(v.model || '').match(/^MODEL_PLACEHOLDER_M(\d+)$/)?.[1] || 0);
            assert.ok(mNum >= 1530 && mNum <= 1650, `model ${k} placeholder ${v.model} must stay within M1530..M1650`);
            const spec = geminiByok.resolveGeminiByokModelSpec(v.model, { available_models: ['gemini-3.1-pro-preview-customtools'] });
            assert.ok(spec.slug, `placeholder ${v.model} must resolve back to a dev slug`);
        }
        assert.ok(bigCat.defaultAgentModelId && bigCat.models[bigCat.defaultAgentModelId], 'BYOK catalog must include defaultAgentModelId');

        // 2. Codex catalog keeps quotaInfo when cached quotas already exist + includes defaultAgentModelId
        const codexCatBuilt = codexAccounts.buildCodexModelCatalog('codex_oauth', [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra' }]);
        assert.ok(codexCatBuilt.defaultAgentModelId && codexCatBuilt.models[codexCatBuilt.defaultAgentModelId], 'Codex catalog must include defaultAgentModelId');
        const futureIso = new Date(Date.now() + 7200 * 1000).toISOString();
        const codexCachedAcc = upsertProviderAccount({
            id: 'codex-cached-q@example.com',
            provider: 'codex_oauth',
            label: 'cached-q@example.com (plus)',
            token: { access_token: 'tok-cached-q', refresh_token: 'rt-cached-q', expires_at: Date.now() + 3600000 },
            availableModels: ['gpt-6.3-astra', 'gpt-6-astra'],
        });
        telemetryMod.updateCodexAccountQuotasCache(codexCachedAcc.email, [
            { family: 'codex_5h', window: '5h', fraction: 0.62, percent: 62, reset_time: futureIso },
            { family: 'codex_7d', window: 'weekly', fraction: 0.77, percent: 77, reset_time: futureIso },
        ], { plan: 'ChatGPT (plus)' });
        const srv = startMultiAccountRouter(0, { allowNewInstance: true });
        await new Promise((r) => (srv.listen ? srv.once('listening', r) : r()));
        cleanups.push(() => new Promise((r) => srv.close(r)));
        const base = `http://127.0.0.1:${srv.address().port}`;
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken },
            body: JSON.stringify({ email: codexCachedAcc.email, target: 'both' }),
        });
        const catRes = await fetch(`${base}/v1internal:fetchAvailableModels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        assert.equal(catRes.status, 200);
        assert.equal(catRes.headers.get('x-agy-provider-catalog'), 'codex_oauth');
        const catJson = await catRes.json();
        const firstCodexCfg = Object.values(catJson.models || {})[0];
        assert.ok(firstCodexCfg?.quotaInfo, 'Codex model config must carry quotaInfo even when quotas are cached');
        assert.equal(firstCodexCfg.quotaInfo.remainingFraction, 0.62);

        // 3. Stale jetski-standalone-oauth-token must NOT overwrite fresher consumer account & consumer dead-rt is scrubbed
        const freshEmail = 'fresh-login@example.com';
        const freshAccPath = path.join(accountsDir, `${freshEmail}.json`);
        const freshExpiry = new Date(Date.now() + 3600 * 1000).toISOString();
        fs.writeFileSync(freshAccPath, JSON.stringify({
            email: freshEmail,
            auth_method: 'consumer',
            license_status: 'ok',
            token: { access_token: 'ya29.fresh_tok', expiry: freshExpiry, expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
        }, null, 2));
        const jetskiDir = path.join(tmpRoot, '.gemini');
        fs.mkdirSync(jetskiDir, { recursive: true });
        fs.writeFileSync(path.join(jetskiDir, 'jetski-standalone-oauth-token'), JSON.stringify({
            email: freshEmail,
            auth_method: 'oauth',
            token: { access_token: 'ya29.stale_nov', refresh_token: '1//stale_revoked_rt', expiry_timestamp: Math.floor(Date.now() / 1000) - 86400 * 14 },
        }));
        const loadedFresh = loadAllAccounts()[freshEmail];
        assert.equal(loadedFresh.token.access_token, 'ya29.fresh_tok');
        assert.equal(loadedFresh.token.refresh_token, undefined);

        const consumerBadPath = path.join(accountsDir, 'consumer-bad@example.com.json');
        fs.writeFileSync(consumerBadPath, JSON.stringify({
            email: 'consumer-bad@example.com',
            auth_method: 'consumer',
            license_status: 'auth_failed',
            tier: 'Auth Required',
            token: { access_token: 'ya29.old_consumer', refresh_token: '1//dead_consumer_rt', expiry: '2020-01-01T00:00:00.000Z' },
        }));
        markAccountUnhealthy('consumer-bad@example.com', 'auth_failed', 'invalid_grant', undefined, null, { persist: true });
        const healedConsumer = upsertObservedNativeAccount({ email: 'consumer-bad@example.com', accessToken: 'ya29.new_consumer_tok' });
        assert.equal(healedConsumer.license_status, 'ok');
        assert.equal(healedConsumer.token.refresh_token, undefined);

        // 4. proxy.js / googleUpstream.js isMultiAccountAvailable stays true past 250ms and fetchAvailableModels awaits multi-account router
        const proxyPath = require.resolve('../vendor/antigravity-model-proxy/dist/proxy.js');
        const upstreamPath = require.resolve('../vendor/antigravity-model-proxy/dist/proxy/googleUpstream.js');
        const proxySrc = fs.readFileSync(proxyPath, 'utf8') + '\n' + fs.readFileSync(upstreamPath, 'utf8');
        assert.ok(proxySrc.includes('testRes.resume()') && proxySrc.includes('let settled = false'), 'proxy/googleUpstream.js isMultiAccountAvailable must resume response and guard timeout');
        assert.ok(proxySrc.includes('checkMultiAccountNow().then'), 'proxy.js fetchAvailableModels must await checkMultiAccountNow when not confirmed alive');
        const telSrc = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/router/telemetry.js'), 'utf8');
        assert.ok(!telSrc.includes('[http, https]'), 'telemetry.js must probe https before http to avoid TLS handshake error spam');
    });

    it('sends detailed reasoning summary for Codex and scopes per-account/per-model context limits while isolating global Google contextTarget', async () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-scope-'));
        const origHome = process.env.REAL_HOME;
        const origAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
        process.env.REAL_HOME = tmpHome;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmpHome, '.config', 'antigravity', 'accounts');
        try {
            const { clearAllModuleCaches } = (() => ({ clearAllModuleCaches: () => {
                for (const m of ['../bin/lib/patch/router/context_limits.js', '../bin/lib/patch/router/accounts.js', '../bin/lib/patch/router/bindings.js', '../bin/lib/patch/router/codex_router.js', '../bin/lib/patch/router/custom_endpoint_router.js', '../bin/lib/patch/router/gemini_byok_catalog.js', '../bin/lib/patch/router/usage_live.js', '../bin/lib/patch/router/usage_live_store.js', '../bin/lib/patch/router/api.js', '../bin/lib/patch/router/api_providers.js', '../vendor/antigravity-model-proxy/dist/proxy/translators/codex.js']) {
                    try { delete require.cache[require.resolve(m)]; } catch (_) {}
                }
            }}))();
            clearAllModuleCaches();

            // 1. Codex detailed summary default + HTTP 400 reasoning.summary fallback check
            const codexTr = require('../vendor/antigravity-model-proxy/dist/proxy/translators/codex.js');
            const detailedPayload = codexTr.mapGeminiToCodex(
                { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
                'gpt-6.3-astra',
                'st-1',
                { effort: 'high' }
            );
            assert.deepEqual(detailedPayload.reasoning, { effort: 'high', summary: 'detailed' });
            const sepChunk = codexTr.mapCodexChunkToGemini({ type: 'response.reasoning_summary_text.delta', delta: '**Step 1**' }, 'st-1', 'str-1');
            assert.equal(sepChunk.content.parts[0].text, '**Step 1**');
            const partSep = codexTr.mapCodexChunkToGemini({ type: 'response.reasoning_summary_part.added' }, 'st-1', 'str-1');
            assert.equal(partSep.content.parts[0].text, '\n\n');

            // 2. Scoped context limits: Codex/Gemini Key (per-account), Custom Models (per-endpoint + per-model), Google (global contextTarget)
            const expDir = path.join(tmpHome, '.config', 'antigravity');
            fs.mkdirSync(expDir, { recursive: true });
            fs.writeFileSync(path.join(expDir, 'experiments.json'), JSON.stringify({ flags: {}, config: { contextTarget: 500000 } }));

            const { upsertProviderAccount, loadAllAccounts } = require('../bin/lib/patch/router/accounts.js');
            const { setBinding } = require('../bin/lib/patch/router/bindings.js');
            const { buildCodexCatalogSync } = require('../bin/lib/patch/router/codex_router.js');
            const { buildCustomEndpointCatalog } = require('../bin/lib/patch/router/custom_endpoint_router.js');
            const { buildModelCatalogFromDeveloperModels } = require('../bin/lib/patch/router/gemini_byok_catalog.js');
            const { getActiveCascadeUsage } = require('../bin/lib/patch/router/usage_live.js');

            const codexAcc = upsertProviderAccount({ id: 'codex-user1@example.com', provider: 'codex_oauth', label: 'user1@example.com', contextWindow: 192000, availableModels: ['gpt-6.3-astra'] });
            const gemAcc = upsertProviderAccount({ id: 'gemini-key-work', provider: 'gemini_api_key', label: 'Work Key', apiKey: 'AIzaTestKey123456', contextWindow: 256000, availableModels: ['gemini-2.5-pro'] });
            const epAcc = upsertProviderAccount({
                id: 'custom-gateway',
                provider: 'custom_endpoint',
                label: 'Gateway',
                baseUrl: 'https://api.example.com/v1',
                contextWindow: 160000,
                discoveredModels: [
                    { id: 'model-default', displayName: 'Model Default', enabled: true },
                    { id: 'model-custom', displayName: 'Model Custom', contextWindow: 320000, enabled: true },
                ],
            });
            fs.writeFileSync(path.join(process.env.ANTIGRAVITY_ACCOUNTS_DIR, 'user1@example.com.json'), JSON.stringify({ email: 'user1@example.com', provider: 'google_oauth' }));

            const codexCat = buildCodexCatalogSync('codex_oauth', codexAcc);
            assert.equal(codexCat.models['gpt-6.3-astra-high'].maxTokens, 192000);
            const gemCat = buildModelCatalogFromDeveloperModels([{ name: 'models/gemini-2.5-pro', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent'] }], gemAcc);
            assert.equal(gemCat.models['gemini-2.5-pro-high'].maxTokens, 256000);
            const epCat = buildCustomEndpointCatalog(epAcc);
            assert.equal(epCat.models['custom-model-default'].maxTokens, 160000);
            assert.equal(epCat.models['custom-model-custom'].maxTokens, 320000);

            // Global Google contextTarget=500K applies ONLY to Google OAuth
            const logsGoogle = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'cid-google-ctx', '.system_generated', 'logs');
            const logsCodex = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'cid-codex-ctx', '.system_generated', 'logs');
            fs.mkdirSync(logsGoogle, { recursive: true });
            fs.mkdirSync(logsCodex, { recursive: true });
            fs.writeFileSync(path.join(logsGoogle, 'transcript.jsonl'), JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: 10000, output_tokens: 100 }) + '\n');
            fs.writeFileSync(path.join(logsCodex, 'transcript.jsonl'), JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gpt-6.3-astra-high', input_tokens: 10000, output_tokens: 100 }) + '\n');
            setBinding('cid-google-ctx', 'user1@example.com', 'gemini-4-hydrogen-high');
            setBinding('cid-codex-ctx', 'codex-user1@example.com', 'gpt-6.3-astra-high');

            const uGoogle = getActiveCascadeUsage('cid-google-ctx');
            assert.equal(uGoogle.contextTargetApplicable, true);
            assert.equal(uGoogle.contextTarget, 500000);
            assert.equal(uGoogle.contextLimit, 500000);

            const uCodex = getActiveCascadeUsage('cid-codex-ctx');
            assert.equal(uCodex.contextTargetApplicable, false);
            assert.equal(uCodex.contextTarget, 0);
            assert.equal(uCodex.contextLimit, 192000);

            // Test POST /api/multi-account/provider-context API update
            const { handleApiRequest } = require('../bin/lib/patch/router/api.js');
            const tok1200 = require('../bin/lib/patch/router/api_session.js').getRouterSessionToken();
            const mockRes = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, end(b) { this.body = b; } };
            const handled = handleApiRequest(
                { url: '/api/multi-account/provider-context', method: 'POST', headers: { 'x-agy-session-token': tok1200 } },
                mockRes,
                JSON.stringify({ email: 'gemini-key-work', contextWindow: 128000 })
            );
            assert.equal(handled, true);
            assert.equal(mockRes.statusCode, 200);
            assert.equal(loadAllAccounts()['gemini-key-work'].context_window, 128000);
        } finally {
            try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch (_) {}
            if (origHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = origHome;
            if (origAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = origAccDir;
        }
    });

    it('enables Codex prompt_cache_key with deterministic tool call IDs and detects HIT / MISS / BELOW_MIN status', async () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-cache-test-'));
        const origHome = process.env.REAL_HOME;
        const origAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
        const origCodexUrl = process.env.ANTIGRAVITY_CODEX_RESPONSES_URL;
        process.env.REAL_HOME = tmpHome;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmpHome, '.config', 'antigravity', 'accounts');
        let srv = null;
        try {
            for (const m of [
                '../bin/lib/patch/router/context_limits.js',
                '../bin/lib/patch/router/accounts.js',
                '../bin/lib/patch/router/bindings.js',
                '../bin/lib/patch/router/codex_router.js',
                '../bin/lib/patch/router/usage_live.js',
                '../bin/lib/patch/router/usage_live_store.js',
                '../vendor/antigravity-model-proxy/dist/proxy/translators/codex.js',
            ]) {
                try { delete require.cache[require.resolve(m)]; } catch (_) {}
            }

            const codexTr = require('../vendor/antigravity-model-proxy/dist/proxy/translators/codex.js');
            // 1. Deterministic history tool call IDs + prompt_cache_key across repeated translations
            const geminiHist = {
                contents: [
                    { role: 'user', parts: [{ text: 'Check file' }] },
                    { role: 'model', parts: [{ functionCall: { name: 'view_file', args: { AbsolutePath: '/tmp/a' } } }] },
                    { role: 'user', parts: [{ functionResponse: { name: 'view_file', response: { result: 'ok' } } }] },
                ],
            };
            const p1 = codexTr.mapGeminiToCodex(geminiHist, 'gpt-6.3-astra', 'k-hist', { promptCacheKey: 'agy_cid1_gpt-6.3-astra' });
            const p2 = codexTr.mapGeminiToCodex(geminiHist, 'gpt-6.3-astra', 'k-hist', { promptCacheKey: 'agy_cid1_gpt-6.3-astra' });
            assert.equal(p1.prompt_cache_key, 'agy_cid1_gpt-6.3-astra');
            assert.deepEqual(p1.input, p2.input, 'Repeated Codex translations must produce byte-identical historical call IDs');

            // 2. End-to-end cache HIT, MISS, BELOW_MIN, and HTTP 400 prompt_cache_key fallback via codex_router
            const seenReqs = [];
            let scenario = 'hit';
            srv = http.createServer((req, res) => {
                let body = '';
                req.on('data', (c) => { body += c; });
                req.on('end', () => {
                    const parsed = JSON.parse(body || '{}');
                    seenReqs.push({ headers: req.headers, body: parsed });
                    if (scenario === 'reject_cache_key' && parsed.prompt_cache_key) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: { message: 'Unknown parameter: prompt_cache_key', code: 'unknown_parameter' } }));
                        return;
                    }
                    const usage = scenario === 'hit'
                        ? { input_tokens: 20000, input_tokens_details: { cached_tokens: 16000 }, output_tokens: 250 }
                        : scenario === 'miss'
                            ? { input_tokens: 15000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 120 }
                            : { input_tokens: 400, input_tokens_details: { cached_tokens: 0 }, output_tokens: 40 };
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n\n`);
                    res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage } })}\n\ndata: [DONE]\n\n`);
                    res.end();
                });
            });
            await new Promise((r) => srv.listen(0, '127.0.0.1', r));
            process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = `http://127.0.0.1:${srv.address().port}/responses`;

            const { upsertProviderAccount } = require('../bin/lib/patch/router/accounts.js');
            const { forwardCodexRequest } = require('../bin/lib/patch/router/codex_router.js');
            const { getActiveCascadeUsage } = require('../bin/lib/patch/router/usage_live.js');

            const makeFakeJwt = (claims) => {
                const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
                return `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
            };
            const acc = upsertProviderAccount({
                id: 'codex-cache@example.com',
                provider: 'codex_oauth',
                token: { access_token: makeFakeJwt({ email: 'codex-cache@example.com' }), refresh_token: 'rt-c', expires_at: Date.now() + 3600000 },
            });
            const mkRes = () => {
                let resolveDone;
                const done = new Promise((r) => { resolveDone = r; });
                return {
                    headersSent: false, writableEnded: false, destroyed: false, chunks: [],
                    writeHead() { this.headersSent = true; },
                    write(c) { this.chunks.push(String(c)); return true; },
                    once() {}, removeListener() {},
                    end(c) { if (c) this.chunks.push(String(c)); this.writableEnded = true; resolveDone(); },
                    done,
                };
            };

            const bodyReq = JSON.stringify({ model: 'gpt-6.3-astra', contents: [{ role: 'user', parts: [{ text: 'run' }] }] });
            const r1 = mkRes();
            await forwardCodexRequest({}, r1, bodyReq, { account: acc, accountsMap: { [acc.email]: acc }, model: 'gpt-6.3-astra', cascadeId: 'cid_codex_hit', isStream: true });
            await r1.done;
            assert.equal(seenReqs[0].body.prompt_cache_key, 'agy_cid_codex_hit_gpt-6.3-astra');
            assert.equal(seenReqs[0].headers['session_id'], 'agy_cid_codex_hit_gpt-6.3-astra');
            const hitUsage = getActiveCascadeUsage('cid_codex_hit');
            assert.equal(hitUsage.lastTurnCacheStatus, 'hit');
            assert.equal(hitUsage.lastTurnCacheReadTokens, 16000);
            assert.equal(hitUsage.lastTurnPromptTokens, 20000);
            assert.equal(hitUsage.lastTurnCacheHitPct, 80);

            scenario = 'miss';
            const r2 = mkRes();
            await forwardCodexRequest({}, r2, bodyReq, { account: acc, accountsMap: { [acc.email]: acc }, model: 'gpt-6.3-astra', cascadeId: 'cid_codex_miss', isStream: true });
            await r2.done;
            const missUsage = getActiveCascadeUsage('cid_codex_miss');
            assert.equal(missUsage.lastTurnCacheStatus, 'miss');
            assert.equal(missUsage.lastTurnCacheReadTokens, 0);
            assert.equal(missUsage.lastTurnPromptTokens, 15000);

            scenario = 'below_min';
            const r3 = mkRes();
            await forwardCodexRequest({}, r3, bodyReq, { account: acc, accountsMap: { [acc.email]: acc }, model: 'gpt-6.3-astra', cascadeId: 'cid_codex_short', isStream: true });
            await r3.done;
            assert.equal(getActiveCascadeUsage('cid_codex_short').lastTurnCacheStatus, 'below_min');

            scenario = 'reject_cache_key';
            const r4 = mkRes();
            await forwardCodexRequest({}, r4, bodyReq, { account: acc, accountsMap: { [acc.email]: acc }, model: 'gpt-6.3-astra', cascadeId: 'cid_codex_fallback', isStream: true });
            await r4.done;
            const lastTwo = seenReqs.slice(-2);
            assert.ok(lastTwo[0].body.prompt_cache_key, 'First attempt should include prompt_cache_key');
            assert.equal(lastTwo[1].body.prompt_cache_key, undefined, 'Fallback retry after 400 must omit prompt_cache_key');
        } finally {
            if (srv) await new Promise((r) => srv.close(r)).catch(() => {});
            try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch (_) {}
            if (origHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = origHome;
            if (origAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = origAccDir;
            if (origCodexUrl === undefined) delete process.env.ANTIGRAVITY_CODEX_RESPONSES_URL; else process.env.ANTIGRAVITY_CODEX_RESPONSES_URL = origCodexUrl;
        }
    });

    it('keeps router, telemetry & APIs cleanly decoupled when codex, gemini_key or models addon patches are disabled/uninstalled', async () => {
        const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-decouple-'));
        const origHome = process.env.REAL_HOME;
        const origAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
        const origDisabled = process.env.ANTIGRAVITY_DISABLED_ADDONS;
        process.env.REAL_HOME = tmpHome;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmpHome, '.config', 'antigravity', 'accounts');
        process.env.ANTIGRAVITY_DISABLED_ADDONS = 'codex,gemini_key,models';
        try {
            for (const m of [
                '../bin/lib/patch/router/addon_gate.js',
                '../bin/lib/patch/router/accounts.js',
                '../bin/lib/patch/router/telemetry.js',
                '../bin/lib/patch/router/api.js',
                '../bin/lib/patch/router/api_accounts.js',
                '../bin/lib/patch/router/api_providers.js',
                '../bin/lib/patch/router/turbo_api.js',
                '../bin/lib/patch/router/pricing.js',
            ]) {
                try { delete require.cache[require.resolve(m)]; } catch (_) {}
            }
            const { upsertProviderAccount } = require('../bin/lib/patch/router/accounts.js');
            const telemetry = require('../bin/lib/patch/router/telemetry.js');
            const { handleApiRequest } = require('../bin/lib/patch/router/api.js');

            const codexAcc = upsertProviderAccount({
                id: 'codex-dec@example.com',
                provider: 'codex_oauth',
                token: { access_token: 'tok-x', refresh_token: 'rt-x', expires_at: Date.now() + 3600000 },
            });
            upsertProviderAccount({
                id: 'gemini-key-dec',
                provider: 'gemini_api_key',
                label: 'Dec Key',
                apiKey: 'AIzaDecoupleKey123',
            });
            upsertProviderAccount({
                id: 'custom-dec',
                provider: 'custom_endpoint',
                label: 'Dec Custom',
                baseUrl: 'https://api.example.com/v1',
                discoveredModels: [{ id: 'm1', enabled: true }],
            });
            fs.writeFileSync(path.join(process.env.ANTIGRAVITY_ACCOUNTS_DIR, 'user@example.com.json'), JSON.stringify({
                email: 'user@example.com',
                provider: 'google_oauth',
                token: { access_token: 'g-tok', refresh_token: 'g-rt', expiry: new Date(Date.now() + 3600000).toISOString() },
            }));

            // 1. Telemetry short-circuits without hitting Codex upstream or throwing on missing modules
            const qRes = await telemetry.fetchCodexAccountQuotas(codexAcc, true);
            assert.equal(qRes.status, 'disabled');

            // 2. Codex API routes & set-active reject cleanly with 403 instead of crashing
            const tokDec = require('../bin/lib/patch/router/api_session.js').getRouterSessionToken();
            const tokDecHdr = tokDec ? { 'x-agy-session-token': tokDec } : {};
            for (const route of ['/api/multi-account/codex-login', '/api/multi-account/codex-login-complete', '/api/multi-account/codex-import-cli']) {
                const r = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, end(b) { this.body = b; } };
                handleApiRequest({ url: route, method: 'POST', headers: tokDecHdr }, r, '{}');
                assert.equal(r.statusCode, 403, `${route} must return 403 when codex addon is disabled`);
            }
            for (const disId of ['codex-dec@example.com', 'gemini-key-dec', 'custom-dec']) {
                const saRes = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, end(b) { this.body = b; } };
                handleApiRequest({ url: '/api/multi-account/set-active', method: 'POST', headers: tokDecHdr }, saRes, JSON.stringify({ email: disId }));
                assert.equal(saRes.statusCode, 403, `set-active(${disId}) must reject cleanly when its addon is disabled`);
                assert.equal(JSON.parse(saRes.body).reason, 'addon_disabled');
            }

            // 3. Gemini Key GET returns disabled state cleanly without requiring gemini_byok.js; POST rejects 403
            const gkGet = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, end(b) { this.body = b; } };
            handleApiRequest({ url: '/api/multi-account/native-gemini-key', method: 'GET', headers: tokDecHdr }, gkGet, '');
            assert.equal(gkGet.statusCode, 200);
            assert.equal(JSON.parse(gkGet.body).enabled, false);

            // 4. Custom Models POST rejects 403 when models addon is disabled
            const cmPost = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; }, end(b) { this.body = b; } };
            handleApiRequest({ url: '/api/turbo/custom-models/endpoint', method: 'POST', headers: tokDecHdr }, cmPost, '{}');
            assert.equal(cmPost.statusCode, 403);
        } finally {
            try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch (_) {}
            if (origHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = origHome;
            if (origAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = origAccDir;
            if (origDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED_ADDONS; else process.env.ANTIGRAVITY_DISABLED_ADDONS = origDisabled;
        }
    });
});
