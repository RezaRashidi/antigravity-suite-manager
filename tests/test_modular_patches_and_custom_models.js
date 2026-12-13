const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('Account Selector removes + Codex button and displays neutral Custom pill without quota circles', () => {
    const src = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'));
    assert.equal(src.includes('agy-acc-add-codex'), false, 'Account selector must not expose + Codex button');
    assert.equal(src.includes('+ Codex'), false, 'Account selector must not render + Codex label');
    assert.equal(src.includes("text: 'Custom'"), true, 'Account selector should show Custom badge for custom_endpoint accounts');
    assert.equal(src.includes("prov === 'custom_endpoint'"), true, 'Account selector must detect custom_endpoint provider');
});

test('patch_versions.json and patch_manifest.js enforce selector base prerequisite for codex/gemini_key/models', () => {
    const pv = JSON.parse(fs.readFileSync(path.join(ROOT, 'bin/lib/patch/patch_versions.json'), 'utf8')).patches;
    assert.equal(pv.selector.role, 'base');
    assert.deepEqual(pv.selector.requires, []);
    for (const addon of ['codex', 'gemini_key', 'models']) {
        assert.equal(pv[addon].role, 'addon');
        assert.deepEqual(pv[addon].requires, ['selector']);
    }

    const { loadPatchRegistry, resolveApplyPlan, resolveUnpatchPlan } = require('../bin/lib/patch/patch_manifest');
    const reg = loadPatchRegistry();
    const applyPlan = resolveApplyPlan(reg, [], ['codex']);
    assert.deepEqual(applyPlan.ordered, ['selector', 'codex']);
    assert.deepEqual(applyPlan.autoAdded, ['selector']);

    const unpatchPlan = resolveUnpatchPlan(reg, ['selector', 'codex', 'models'], ['selector']);
    assert.equal(unpatchPlan.ordered[unpatchPlan.ordered.length - 1], 'selector');
    assert.deepEqual(unpatchPlan.cascadeAdded.sort(), ['codex', 'models']);
});

test('custom_endpoint_router builds LS-compatible catalog within M1250..M1449 and bindings/accounts validate custom-* IDs', () => {
    const { buildCustomEndpointCatalog, resolveModelFromCustomEndpoint } = require('../bin/lib/patch/router/custom_endpoint_router');
    const acc = {
        email: 'custom-team-gw',
        provider: 'custom_endpoint',
        label: 'Team Gateway',
        api_format: 'openai',
        discovered_models: [
            { id: 'gpt-4o-mini', displayName: 'GPT-4o Mini', contextWindow: 128000, supportsVision: true, enabled: true },
            { id: 'disabled-model', displayName: 'Disabled', contextWindow: 8192, enabled: false },
        ],
    };
    const cat = buildCustomEndpointCatalog(acc);
    assert.equal(Object.keys(cat.models).length, 1);
    const entry = cat.models['custom-gpt-4o-mini'];
    assert.equal(entry.displayName, 'GPT-4o Mini');
    assert.equal(entry.model, 'MODEL_PLACEHOLDER_M1250');
    assert.equal(cat.agentModelSorts[0].displayName, 'Recommended');
    assert.deepEqual(cat.agentModelSorts[0].groups[0].modelIds, ['custom-gpt-4o-mini']);
    assert.equal(cat.defaultOverrideModelConfig.modelOrAlias.model, 'MODEL_PLACEHOLDER_M1250');
    assert.equal(resolveModelFromCustomEndpoint('MODEL_PLACEHOLDER_M1250', acc).id, 'gpt-4o-mini');

    const { isValidBindingEmail, setCatalogTargetEmail, getCatalogTargetEmail } = require('../bin/lib/patch/router/bindings');
    assert.equal(isValidBindingEmail('custom-odirect'), true);
    setCatalogTargetEmail('custom-odirect', 'app');
    assert.equal(getCatalogTargetEmail('app'), 'custom-odirect');
    setCatalogTargetEmail('', 'app');

    const { isAccountHealthy } = require('../bin/lib/patch/router/accounts');
    assert.equal(isAccountHealthy({ email: 'custom-odirect', provider: 'custom_endpoint', base_url: 'https://ai.odirect.app/v1', license_status: 'ok' }), true);
});

test('auto_updater_ui places Patches & Updates 2nd and includes inline Update & dedicated addon menus', () => {
    const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
    const navMatch = uiSrc.match(/const tabs = \[\s*([\s\S]*?)\];/);
    assert.ok(navMatch, 'tabs array must exist');
    const tabPairs = [...navMatch[1].matchAll(/\['([^']+)',\s*'([^']+)'\]/g)].map((m) => m[1]);
    assert.equal(tabPairs[0], 'control');
    assert.equal(tabPairs[1], 'patches');
    assert.equal(uiSrc.includes('appU.updateAvailable ?'), true);
    assert.equal(uiSrc.includes("triggerApply('full', { target: 'app', force: false })"), true);
    assert.equal(uiSrc.includes("triggerApply('full', { target: 'ide', force: false })"), true);
    assert.equal(uiSrc.includes('+ Add Google Account'), true);
    assert.equal(uiSrc.includes('renderCustomModelsTab'), true);
    assert.equal(uiSrc.includes('renderCodexTab'), true);
    assert.equal(uiSrc.includes('renderGeminiKeyTab'), true);
    assert.equal(uiSrc.includes('renderAddonPatchGuard'), true);
    assert.equal(uiSrc.includes('rebuildStep2List'), true);
    assert.equal(uiSrc.includes('rebuildInlineList'), true);
    assert.equal(uiSrc.includes('data-tb-focus'), true);
    assert.equal(uiSrc.includes("text: isEditingThis ? 'Close Edit' : 'Edit'"), true);
    assert.equal(uiSrc.includes("'data-patch-confirm'"), true);
    assert.equal(uiSrc.includes("'data-cm-inline-edit'"), true);
    assert.equal(uiSrc.includes("'data-cm-delete-confirm'"), true);
});

test('pricing and usage_live accurately attribute Codex, Gemini Key, and Custom Endpoint models & costs', () => {
    const os = require('os');
    const pricing = require('../bin/lib/patch/router/pricing');
    assert.equal(pricing.resolveEffectiveTurnModel({
        rtModel: '',
        transcriptModel: 'gemini-4-hydrogen-high',
        provider: 'codex_oauth',
    }), 'codex-legacy-high');
    assert.equal(pricing.displayModelName('codex-legacy-high'), 'Codex (High)');

    assert.equal(pricing.resolveEffectiveTurnModel({
        rtModel: 'gpt-5.3-codex-high',
        transcriptModel: 'gemini-4-hydrogen-high',
        provider: 'codex_oauth',
    }), 'gpt-5.3-codex-high');
    assert.equal(pricing.displayModelName('gpt-5.3-codex-high'), 'GPT 5.3 Codex (High)');
    assert.equal(pricing.resolveEffectiveTurnModel({
        rtModel: '',
        transcriptModel: 'gemini-4-hydrogen-high',
        provider: 'custom_endpoint',
        customModels: [{ id: 'cx/gpt-6.2-sol' }],
    }), 'cx/gpt-6.2-sol');

    const freeRate = pricing.resolveModelRate('oc/deepseek-v4.1-flash-free');
    assert.equal(freeRate.input, 0);
    assert.equal(freeRate.output, 0);

    const codexRate = pricing.resolveModelRate('gpt-5.3-codex-high');
    assert.ok(codexRate.input > 0 && codexRate.output > 0);

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-test-'));
    const prevHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    try {
        process.env.REAL_HOME = tmpHome;
        const accDir = path.join(tmpHome, '.config', 'antigravity', 'accounts');
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = accDir;
        fs.mkdirSync(accDir, { recursive: true });
        fs.writeFileSync(path.join(accDir, 'codex-user1@example.com.json'), JSON.stringify({
            email: 'codex-user1@example.com',
            provider: 'codex_oauth',
            label: 'user1@example.com',
        }));
        fs.writeFileSync(path.join(accDir, 'bindings.json'), JSON.stringify({
            '11111111-1111-1111-1111-111111111111': { email: 'codex-user1@example.com', model: 'gpt-5.3-codex' },
        }));
        const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', '11111111-1111-1111-1111-111111111111', '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const nowIso = new Date().toISOString();
        const nowMs = Date.now();
        fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
            JSON.stringify({ type: 'USER_INPUT', user_input: 'Test codex usage', timestamp: nowIso }),
            JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 500, timestamp: nowIso }),
        ].join('\n') + '\n');
        fs.writeFileSync(path.join(logsDir, 'router_timings.jsonl'), JSON.stringify({
            ts: nowMs,
            startedAt: nowMs - 2500,
            firstTokenAt: nowMs - 2000,
            firstAnswerAt: nowMs - 1900,
            endedAt: nowMs,
            ttftMs: 500,
            genMs: 2000,
            totalMs: 2500,
            outputTokens: 500,
            account: 'codex-user1@example.com',
            provider: 'codex_oauth',
            model: 'gpt-5.3-codex-high',
        }) + '\n');

        delete require.cache[require.resolve('../bin/lib/patch/router/bindings')];
        delete require.cache[require.resolve('../bin/lib/patch/router/usage_live')];
        const usageLive = require('../bin/lib/patch/router/usage_live');
        const dash = usageLive.getMultiAccountDashboard({ range: 'today' });
        assert.equal(dash.accounts.length, 1);
        assert.equal(dash.accounts[0].email, 'codex-user1@example.com');
        assert.equal(dash.accounts[0].provider, 'codex_oauth');
        assert.equal(dash.accounts[0].models[0].model, 'GPT 5.3 Codex (High)');
        assert.equal(dash.accounts[0].models.some((m) => /Hydrogen/i.test(m.model)), false);
    } finally {
        if (prevHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevHome;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('custom_endpoint telemetry avoids no_token error, flyout renders Custom Endpoint, bypass clears when eligible, and selector preserves addons', async () => {
    const telemetry = require('../bin/lib/patch/router/telemetry');
    const qRes = await telemetry.fetchDirectAccountQuotas({
        email: 'custom-gateway',
        provider: 'custom_endpoint',
        base_url: 'https://api.example.org/v1',
        available_models: ['gpt-4o', 'deepseek-r1'],
    }, true);
    assert.equal(qRes.status, 'ok');
    assert.deepEqual(qRes.buckets, []);

    const lcaClean = telemetry.parseLoadCodeAssistInfo(JSON.stringify({
        currentTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
        cloudaicompanionProject: 'proj-123',
    }), 200);
    assert.equal(lcaClean.hasCurrentTier, true);
    assert.equal(lcaClean.isGeoBlocked, false);

    const flySrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8');
    assert.equal(flySrc.includes('agy-flyout-manage-custom-btn'), true);
    assert.equal(flySrc.includes('Custom Endpoint (${escHtml(det.fmt)})'), true);
    assert.equal(flySrc.includes('if (provType === \'custom_endpoint\')'), true);
    assert.equal(/if \(provType === 'custom_endpoint'\)[\s\S]*?return;\s*\n\s*\} else if \(provType === 'gemini_api_key'\)/.test(flySrc), true);

    const telSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/router/telemetry.js'), 'utf8');
    assert.equal(telSrc.includes('markAccountBypassed(em, false)'), true);

    const injSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/patch_multi_account_ui_inject.js'), 'utf8');
    assert.equal(injSrc.includes("if (fs.existsSync(path.join(distDir, markerFile))) continue;"), true);
});

test('codex and openai translators preserve reasoning_tokens and usage_live records thoughtsTokens without double-counting', () => {
    const os = require('os');
    const codexTx = require('../vendor/antigravity-model-proxy/dist/proxy/translators/codex');
    const mappedCodex = codexTx.mapCodexChunkToGemini({
        type: 'response.completed',
        response: {
            status: 'completed',
            usage: {
                input_tokens: 1200,
                output_tokens: 450,
                total_tokens: 1650,
                input_tokens_details: { cached_tokens: 300 },
                output_tokens_details: { reasoning_tokens: 200 },
            },
        },
    });
    assert.equal(mappedCodex.usageMetadata.promptTokenCount, 1200);
    assert.equal(mappedCodex.usageMetadata.thoughtsTokenCount, 200);
    assert.equal(mappedCodex.usageMetadata.candidatesTokenCount, 250);
    assert.equal(mappedCodex.usageMetadata.cachedContentTokenCount, 300);

    const oaiTx = require('../vendor/antigravity-model-proxy/dist/proxy/translators/openai');
    const mappedOaiChunk = oaiTx.mapOpenAIChunkToGemini({
        choices: [],
        usage: {
            prompt_tokens: 500,
            completion_tokens: 180,
            total_tokens: 680,
            completion_tokens_details: { reasoning_tokens: 120 },
        },
    });
    assert.equal(mappedOaiChunk.usageMetadata.promptTokenCount, 500);
    assert.equal(mappedOaiChunk.usageMetadata.thoughtsTokenCount, 120);
    assert.equal(mappedOaiChunk.usageMetadata.candidatesTokenCount, 60);

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-think-test-'));
    const prevHome = process.env.REAL_HOME;
    try {
        process.env.REAL_HOME = tmpHome;
        const cid = '22222222-2222-2222-2222-222222222222';
        const logsDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        delete require.cache[require.resolve('../bin/lib/patch/router/usage_live')];
        const ul = require('../bin/lib/patch/router/usage_live');
        ul.recordStreamStart(cid, 'gpt-5.3-codex', { account: 'codex-user1@example.com', provider: 'codex_oauth', model: 'gpt-5.3-codex' });
        ul.recordStreamUsageChunk(cid, JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Thinking deeply...', thought: true }] } }] }), 'gpt-5.3-codex');
        ul.recordStreamUsageChunk(cid, JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Answer' }] } }], usageMetadata: mappedCodex.usageMetadata }), 'gpt-5.3-codex');
        ul.recordStreamEnd(cid, { account: 'codex-user1@example.com', provider: 'codex_oauth', model: 'gpt-5.3-codex' });
        const rtLines = fs.readFileSync(path.join(logsDir, 'router_timings.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(rtLines[0].thoughtsTokens, 200);
        assert.equal(rtLines[0].candidatesTokens, 250);
        assert.equal(rtLines[0].outputTokens, 450);

        fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), [
            JSON.stringify({ type: 'USER_INPUT', user_input: 'Think test', timestamp: new Date().toISOString() }),
            JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gpt-5.3-codex', input_tokens: 1200, cache_read_tokens: 300, output_tokens: 450, timestamp: new Date().toISOString() }),
        ].join('\n') + '\n');
        const aud = ul.getSessionAudit(cid);
        assert.equal(aud.summary.thoughtsTokens, 200);
        assert.equal(aud.turns[0].thoughtsTokens, 200);
        const active = ul.getActiveCascadeUsage(cid);
        assert.equal(active.totalThoughtsTokens, 200);
        assert.equal(active.turnsList[0].thoughtsTokens, 200);
    } finally {
        if (prevHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevHome;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('classifyUtilityRequest and resolveBackgroundRoute support Google Free-first and per-provider overrides across Codex, Custom, and Gemini Key', () => {
    const srv = require('../bin/lib/patch/router/server');
    const titlePayload = JSON.stringify({
        model: 'MODEL_PLACEHOLDER_M1250',
        contents: [{ role: 'user', parts: [{ text: 'Generate a concise title for this conversation based on the user prompt: fix bug' }] }],
    });
    assert.equal(srv.classifyUtilityRequest('MODEL_PLACEHOLDER_M1250', titlePayload), true);
    const agyNativeTitlePayload = JSON.stringify({
        model: 'gpt-6.3-astra-high',
        systemInstruction: {
            parts: [{ text: 'You are a conversation title generator. Respond with ONLY a short conversation title (3-5 words, title-cased, no prefix) describing the USER intent.' }],
        },
        contents: [{ role: 'user', parts: [{ text: 'سلام فکر کن یه داستان خنده دار بنوی' + ' x'.repeat(20000) }] }],
    });
    assert.equal(srv.classifyUtilityRequest('gpt-6.3-astra-high', agyNativeTitlePayload), true);
    const codingPayload = JSON.stringify({
        model: 'MODEL_PLACEHOLDER_M1250',
        tools: [{ functionDeclarations: [{ name: 'run_command' }] }],
        contents: [{ role: 'user', parts: [{ text: 'Generate a concise title script' }] }],
    });
    assert.equal(srv.classifyUtilityRequest('MODEL_PLACEHOLDER_M1250', codingPayload), false);

    const accountsSnapshot = {
        'free@example.com': { email: 'free@example.com', provider: 'google_oauth', tier_type: 'Free', license_status: 'ok' },
        'pro@example.com': { email: 'pro@example.com', provider: 'google_oauth', tier_type: 'Paid Pro', license_status: 'ok' },
        'codex-user1@example.com': { email: 'codex-user1@example.com', provider: 'codex_oauth', license_status: 'ok', token: { access_token: 'tok-1' } },
        'custom-gw': { email: 'custom-gw', provider: 'custom_endpoint', base_url: 'https://api.example.org/v1', license_status: 'ok' },
        'gemini-key-test': { email: 'gemini-key-test', provider: 'gemini_api_key', api_key: 'AIza-test', license_status: 'ok' },
    };

    const gRoute = srv.resolveBackgroundRoute({
        requestedModel: 'MODEL_PLACEHOLDER_M1250',
        bodyStr: titlePayload,
        activeAccount: accountsSnapshot['custom-gw'],
        accountsSnapshot,
        policy: { backgroundModelRouting: { mode: 'google', byProvider: {} } },
    });
    assert.equal(gRoute.account.email, 'free@example.com');
    assert.equal(gRoute.model, 'gemini-2.5-flash-lite');

    // Per-Custom-Provider independent routing (byAccount overrides byProvider/default)
    const customGw2 = { email: 'custom-gw-2', provider: 'custom_endpoint', base_url: 'https://api2.example.org/v1', license_status: 'ok' };
    const snapWithTwoCustom = { ...accountsSnapshot, 'custom-gw-2': customGw2 };
    const polPerProvider = {
        backgroundModelRouting: {
            mode: 'google',
            byProvider: { codex_oauth: { mode: 'custom', accountId: 'custom-gw', modelId: 'oc/hy4-flash-free' } },
            byAccount: {
                'custom-gw': { mode: 'custom', accountId: 'custom-gw', modelId: 'gw1-small' },
                'custom-gw-2': { mode: 'active' },
            },
        },
    };
    const gw1Route = srv.resolveBackgroundRoute({
        requestedModel: 'MODEL_PLACEHOLDER_M1250',
        bodyStr: titlePayload,
        activeAccount: accountsSnapshot['custom-gw'],
        accountsSnapshot: snapWithTwoCustom,
        policy: polPerProvider,
    });
    assert.equal(gw1Route.account.email, 'custom-gw');
    assert.equal(gw1Route.model, 'gw1-small');
    const gw2Route = srv.resolveBackgroundRoute({
        requestedModel: 'MODEL_PLACEHOLDER_M1250',
        bodyStr: titlePayload,
        activeAccount: customGw2,
        accountsSnapshot: snapWithTwoCustom,
        policy: polPerProvider,
    });
    assert.equal(gw2Route, null);

    const ovRoute = srv.resolveBackgroundRoute({
        requestedModel: 'gemini-3.5-flash-lite',
        bodyStr: '{}',
        activeAccount: accountsSnapshot['codex-user1@example.com'],
        accountsSnapshot,
        policy: {
            backgroundModelRouting: {
                mode: 'google',
                byProvider: {
                    codex_oauth: { mode: 'custom', accountId: 'custom-gw', modelId: 'oc/hy4-flash-free' },
                },
            },
        },
    });
    assert.equal(ovRoute.account.email, 'custom-gw');
    assert.equal(ovRoute.provider, 'custom_endpoint');
    assert.equal(ovRoute.model, 'oc/hy4-flash-free');

    const byokActive = srv.resolveBackgroundRoute({
        requestedModel: 'gemini-3.5-flash-lite',
        bodyStr: '{}',
        activeAccount: accountsSnapshot['gemini-key-test'],
        accountsSnapshot,
        policy: {
            backgroundModelRouting: {
                mode: 'google',
                byProvider: { gemini_api_key: { mode: 'active' } },
            },
        },
    });
    assert.equal(byokActive, null);

    // Explicit Gemini modelId in google mode overrides internal gemini-2.5-flash-lite, while non-gemini slug falls back safely
    const gExplicit = srv.resolveBackgroundRoute({
        requestedModel: 'gemini-2.5-flash-lite',
        bodyStr: titlePayload,
        activeAccount: accountsSnapshot['codex-user1@example.com'],
        accountsSnapshot,
        policy: {
            backgroundModelRouting: {
                mode: 'google',
                byProvider: { codex_oauth: { mode: 'google', modelId: 'gemini-3.1-flash-lite' } },
            },
        },
    });
    assert.equal(gExplicit.model, 'gemini-3.1-flash-lite');

    const gSafeFallback = srv.resolveBackgroundRoute({
        requestedModel: 'MODEL_PLACEHOLDER_M1250',
        bodyStr: titlePayload,
        activeAccount: accountsSnapshot['codex-user1@example.com'],
        accountsSnapshot,
        policy: {
            backgroundModelRouting: {
                mode: 'google',
                byProvider: { codex_oauth: { mode: 'google', modelId: 'gpt-5-mini' } },
            },
        },
    });
    assert.equal(gSafeFallback.model, 'gemini-2.5-flash-lite');
});
