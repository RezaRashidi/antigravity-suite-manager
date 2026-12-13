'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const catalog = require(path.join(ROOT, 'bin/lib/patch/experiments_catalog.js'));
const expRouter = require(path.join(ROOT, 'bin/lib/patch/router/experiments.js'));
const pricing = require(path.join(ROOT, 'bin/lib/patch/router/pricing.js'));
const mainPatcher = require(path.join(ROOT, 'bin/lib/patch/experiments/main_js_patcher.js'));
const { patchAppExperiments, unpatchAppExperiments, patchIdeExperiments, unpatchIdeExperiments } = require(path.join(ROOT, 'bin/lib/patch/patch_experiments.js'));
const { patchAppConversationForking, unpatchAppConversationForking, patchIdeConversationForking, unpatchIdeConversationForking } = require(path.join(ROOT, 'bin/lib/patch/patch_conversation_forking.js'));
const { patchAppOpenIde, unpatchAppOpenIde } = require(path.join(ROOT, 'bin/lib/patch/patch_open_ide.js'));
const { patchAppContextCost, unpatchAppContextCost, patchIdeContextCost, unpatchIdeContextCost } = require(path.join(ROOT, 'bin/lib/patch/patch_context_cost.js'));

test('experiment catalog excludes unsafe or natively-active overrides and merges customFlagOverrides without clobbering', () => {
    const ids = new Set(catalog.EXPERIMENT_CATALOG.map((x) => x.id));
    for (const required of [
        'enable-input-draft-persistence',
        'configure-artifact-width',
        'enable-enhanced-file-viewer',
        'enable-open-with',
        'enable-conversation-groups',
        'enable-open-in-ide-button',
        'enable-compact-layout',
        'enable-fulltext-search',
        'enable-file-context-menu',
        'enable-clean-copy-and-save',
        'enable-speed-telemetry',
        'enable-resource-manager',
        'enable-cost-accumulator',
        'enable-context-usage-indicator',
        'enable-conversation-forking',
    ]) {
        assert.ok(ids.has(required), `missing expected catalog flag ${required}`);
    }
    assert.ok(!ids.has('enable-review'));
    assert.ok(!ids.has('enable-deepagent'));
    assert.ok(!ids.has('enable-subagent-dropdown-models'));
    assert.ok(!ids.has('guidelinesOverride'));
    assert.ok(!ids.has('enable-agy-hub-cua-macos'));

    const existing = { 'user-custom-flag': true, 'enable-battle-mode': true };
    const merged = catalog.mergeCustomFlagOverrides(existing, {
        flags: { 'enable-resource-manager': false, 'enable-conversation-forking': false },
        config: { artifactWidth: 'wide' },
    });
    assert.strictEqual(merged['user-custom-flag'], true);
    assert.strictEqual(merged['enable-battle-mode'], undefined);
    assert.strictEqual(merged['enable-resource-manager'], false);
    assert.strictEqual(merged['enable-conversation-forking'], false);
    assert.strictEqual(merged['enable-input-draft-persistence'], true);
});

test('mergeRpcExperimentsResponse handles listExperiments flags and fetchConfig experimentConfig arrays', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-test-'));
    const origHome = process.env.REAL_HOME;
    process.env.REAL_HOME = tmpHome;
    try {
        expRouter.writeExperimentsPatch({
            flags: { 'enable-resource-manager': true, 'enable-context-usage-indicator': false, 'enable-cost-accumulator': true },
            config: { artifactWidth: 'full', sidebarChatLimit: 20, contextTarget: 500000 },
        });
        const expPub = expRouter.getPublicExperimentsPayload();
        assert.strictEqual(expPub.config.sidebarChatLimit, 20);
        assert.strictEqual(expPub.config.contextTarget, 500000);
        const listRes = JSON.parse(expRouter.mergeRpcExperimentsResponse(JSON.stringify({
            experimentIds: ['1'],
            flags: [{ name: 'enable-context-usage-indicator', boolValue: true }],
        })));
        const ctxEntry = listRes.flags.find((f) => f.name === 'enable-context-usage-indicator');
        const resEntry = listRes.flags.find((f) => f.name === 'enable-resource-manager');
        assert.strictEqual(ctxEntry.boolValue, false);
        assert.strictEqual(resEntry.boolValue, true);

        const emptyList = JSON.parse(expRouter.mergeRpcExperimentsResponse('{}', '/v1internal:listExperiments'));
        assert.strictEqual(emptyList.flags.find((f) => f.name === 'enable-cost-accumulator').boolValue, true);
        assert.strictEqual(emptyList.flags.find((f) => f.name === 'enable-context-usage-indicator').boolValue, false);
        assert.strictEqual(emptyList.flags.find((f) => f.name === 'enable-fork-at-historical-step').boolValue, true);

        const cfgRes = JSON.parse(expRouter.mergeRpcExperimentsResponse(JSON.stringify({
            experimentConfig: { experimentFlags: [] },
        }), '/v1alpha:fetchConfig'));
        const costEntry = cfgRes.experimentConfig.experimentFlags.find((f) => f.name === 'enable-cost-accumulator');
        assert.strictEqual(costEntry.boolValue, true);
    } finally {
        if (origHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = origHome;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('main_js_patcher injects native Context Indicator and reprices costSummary accurately', () => {
    const fakeMain =
        'const F={useState:()=>[],useEffect:()=>{},useRef:()=>({}),createElement:()=>{},Component:class{}};F.createElement("div");' +
        '(0,F.useState)(0),(0,F.useState)(1),(0,F.useState)(2),(0,F.useState)(3),(0,F.useState)(4),(0,F.useState)(5),' +
        '(0,F.useState)(6),(0,F.useState)(7),(0,F.useState)(8),(0,F.useState)(9),(0,F.useState)(10),(0,F.useState)(11),' +
        '(0,F.useState)(12),(0,F.useState)(13),(0,F.useState)(14),(0,F.useState)(15),(0,F.useState)(16),(0,F.useState)(17),' +
        '(0,F.useState)(18),(0,F.useState)(19),(0,F.useState)(20);' +
        'const mO=(e,t)=>{var r=[],{optimisticState:n,trueState:i}=h(e,t);return r};' +
        'const s={contextUsageIndicator:void 0,x:1};' +
        'function applyCost(b,c){b.costSummary!==void 0&&(c.costSummary=b.costSummary)}';

    const det = mainPatcher.detectNames(fakeMain);
    assert.strictEqual(det.ok, true);
    assert.strictEqual(det.react, 'F');
    assert.strictEqual(det.stateHook, 'mO');

    const res = mainPatcher.patchMainJs(fakeMain, {
        enableIndicator: true,
        priceTable: { 'gemini-4-hydrogen': [2.0, 12.0, 0.2] },
    });
    assert.strictEqual(res.report.indicator.ok, true);
    assert.strictEqual(res.report.costs.ok, true);
    assert.ok(res.source.includes('contextUsageIndicator:{Indicator:'));
    assert.ok(!res.source.includes('contextUsageIndicator:void 0,'));

    // Verify circular dollar icon replacement in both App and IDE styles
    const appIcon = 'F.createElement("circle",{cx:"12",cy:"12",r:"10"}),F.createElement("path",{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"}),F.createElement("path",{d:"M12 18V6"})';
    const ideIcon = 'd("circle",{cx:"12",cy:"12",r:"10"}),d("path",{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"}),d("path",{d:"M12 18V6"})';
    const rAppIcon = mainPatcher.replaceCostDollarIcon(appIcon);
    const rIdeIcon = mainPatcher.replaceCostDollarIcon(ideIcon);
    assert.strictEqual(rAppIcon.count, 1);
    assert.strictEqual(rIdeIcon.count, 1);
    assert.ok(!rAppIcon.source.includes('"circle"'));
    assert.ok(rAppIcon.source.includes('F.createElement("path",{d:"M4 20h16"})'));
    assert.ok(rIdeIcon.source.includes('d("path",{d:"M12 16V6"})'));

    // Execute generated cost repricer directly against a zero-priced costSummary
    const repriceFn = new Function(`${res.source}; const out={}; applyCost({costSummary:{total:{turn:{pricing:{modelName:"Gemini 4 Hydrogen (High)",inputPricePerMillionTokens:0,outputPricePerMillionTokens:0,cacheReadPricePerMillionTokens:0},estimatedCostUsd:0,input:{tokens:1000000},cacheRead:{tokens:0},output:{tokens:500000}}}}}, out); return out.costSummary;`)();
    assert.strictEqual(repriceFn.total.turn.estimatedCostUsd, 8.0);
    assert.strictEqual(repriceFn.total.turn.pricing.inputPricePerMillionTokens, 2.0);
});

test('experiments, fork, open_ide, and context_cost patch and unpatch independently on App and IDE', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-exp-'));
    try {
        // Synthetic App unpacked dir including preload, ideInstall constants, and --dev_mode
        const appDir = path.join(tmp, 'app');
        const distDir = path.join(appDir, 'dist');
        fs.mkdirSync(path.join(distDir, 'ideInstall'), { recursive: true });
        const origUtils = 'async function load(win, url) {\n    await win.loadURL(url);\n}\n';
        const origLs = "async function startLanguageServer(port, csrf, options = {}) {\n    const args = [\n            '--enable_sidecars',\n            '--dev_mode',\n    ];\n    const loginShellEnv = await shellEnvReads.take();\n    const env = {};\n    env['ANTIGRAVITY_SERVER_CSRF_TOKEN'] = csrf;\n}\n";
        const origPreload = "console.log('orig preload');\n";
        const origConst = "function p() { switch(process.platform) { case 'linux': return '/x'; } }\n";
        fs.writeFileSync(path.join(distDir, 'utils.js'), origUtils);
        fs.writeFileSync(path.join(distDir, 'languageServer.js'), origLs);
        fs.writeFileSync(path.join(distDir, 'preload.js'), origPreload);
        fs.writeFileSync(path.join(distDir, 'ideInstall', 'constants.js'), origConst);

        // Apply each separated App patch independently
        patchAppExperiments(appDir);
        patchAppConversationForking(appDir);
        patchAppOpenIde(appDir);
        patchAppContextCost(appDir);

        assert.ok(fs.readFileSync(path.join(distDir, 'utils.js'), 'utf8').includes('experiments_app_hook.js'));
        assert.ok(fs.readFileSync(path.join(distDir, 'languageServer.js'), 'utf8').includes('dev_ui_server.js'));
        assert.ok(!fs.readFileSync(path.join(distDir, 'languageServer.js'), 'utf8').includes("'--dev_mode'"));
        const patchedPreload = fs.readFileSync(path.join(distDir, 'preload.js'), 'utf8');
        assert.ok(patchedPreload.includes('FORK_EXP_PRELOAD_START'));
        assert.ok(patchedPreload.includes('OPEN_IDE_PRELOAD_START'));
        assert.ok(patchedPreload.includes('enable-open-in-ide-button'));
        assert.ok(fs.readFileSync(path.join(distDir, 'ideInstall', 'constants.js'), 'utf8').includes('OPEN_IDE_CONST_START'));

        // Idempotent second calls
        patchAppExperiments(appDir);
        patchAppConversationForking(appDir);
        patchAppOpenIde(appDir);
        patchAppContextCost(appDir);
        assert.strictEqual(fs.readFileSync(path.join(distDir, 'utils.js'), 'utf8').split('ANTIGRAVITY_SUITE_EXPERIMENTS_START').length - 1, 1);
        assert.strictEqual(fs.readFileSync(path.join(distDir, 'preload.js'), 'utf8').split('OPEN_IDE_PRELOAD_START').length - 1, 1);

        // Unpatching experiments alone keeps fork, open_ide & context_cost intact
        unpatchAppExperiments(appDir);
        assert.strictEqual(fs.readFileSync(path.join(distDir, 'utils.js'), 'utf8'), origUtils);
        assert.ok(fs.readFileSync(path.join(distDir, 'languageServer.js'), 'utf8').includes('dev_ui_server.js'));
        assert.ok(fs.readFileSync(path.join(distDir, 'preload.js'), 'utf8').includes('FORK_EXP_PRELOAD_START'));
        assert.ok(fs.readFileSync(path.join(distDir, 'preload.js'), 'utf8').includes('OPEN_IDE_PRELOAD_START'));
        patchAppExperiments(appDir);

        // Verify v2.38+ Promise.all([shellEnvReads.take(), ...]) layout also injects SUITE_DEV_UI_START
        const modernLs = "async function startLanguageServer(port, csrf, options = {}) {\n    const [loginShellEnv] = await Promise.all([shellEnvReads.take()]);\n    const env = {};\n    env['ANTIGRAVITY_SERVER_CSRF_TOKEN'] = csrf;\n}\n";
        fs.writeFileSync(path.join(distDir, 'languageServer.js'), modernLs);
        patchAppContextCost(appDir);
        const patchedModernLs = fs.readFileSync(path.join(distDir, 'languageServer.js'), 'utf8');
        assert.ok(patchedModernLs.includes('SUITE_DEV_UI_START') && patchedModernLs.includes('SUITE_DEV_UI_ENV_START'), 'v2.38+ languageServer.js must inject both DEV_UI hooks');
        // Restore origLs before unpatch check
        fs.writeFileSync(path.join(distDir, 'languageServer.js'), origLs);
        patchAppConversationForking(appDir);
        patchAppContextCost(appDir);

        unpatchAppOpenIde(appDir);
        unpatchAppConversationForking(appDir);
        unpatchAppContextCost(appDir);
        unpatchAppExperiments(appDir);
        assert.strictEqual(fs.readFileSync(path.join(distDir, 'utils.js'), 'utf8'), origUtils);
        assert.strictEqual(fs.readFileSync(path.join(distDir, 'preload.js'), 'utf8'), origPreload);
        assert.strictEqual(fs.readFileSync(path.join(distDir, 'ideInstall', 'constants.js'), 'utf8'), origConst);
        assert.ok(!fs.readFileSync(path.join(distDir, 'languageServer.js'), 'utf8').includes('dev_ui_server.js'));
        assert.ok(!fs.existsSync(path.join(distDir, 'experiments')));
        assert.ok(!fs.existsSync(path.join(distDir, 'antigravity_fork_patch.marker')));
        assert.ok(!fs.existsSync(path.join(distDir, 'antigravity_open_ide_patch.marker')));
        assert.ok(!fs.existsSync(path.join(distDir, 'antigravity_context_cost_patch.marker')));

        // Synthetic IDE dir including workbench & conversationForking
        const ideDir = path.join(tmp, 'ide');
        const outDir = path.join(ideDir, 'resources/app/out');
        fs.mkdirSync(path.join(outDir, 'jetskiAgent'), { recursive: true });
        fs.mkdirSync(path.join(outDir, 'vs/workbench'), { recursive: true });
        const origIdeMain = 'const f=cfg.get("conversationForking")?.enabled??!1;\n';
        const origJetski = 't.costSummary!==void 0&&(r.costSummary=t.costSummary);const k=cfg.get("conversationForking")?.enabled??!1;\n';
        const origWb = 'const w=cfg.get("conversationForking")?.enabled??!1;\n';
        fs.writeFileSync(path.join(outDir, 'main.js'), origIdeMain);
        fs.writeFileSync(path.join(outDir, 'jetskiAgent/main.js'), origJetski);
        fs.writeFileSync(path.join(outDir, 'vs/workbench/workbench.desktop.main.js'), origWb);

        patchIdeExperiments(ideDir);
        patchIdeConversationForking(ideDir);
        patchIdeContextCost(ideDir);
        assert.ok(fs.readFileSync(path.join(outDir, 'main.js'), 'utf8').includes('antigravity-experiments-main.js'));
        assert.ok(fs.readFileSync(path.join(outDir, 'main.js'), 'utf8').includes('/*FORK_EXP*/!0'));
        assert.ok(fs.readFileSync(path.join(outDir, 'vs/workbench/workbench.desktop.main.js'), 'utf8').includes('/*FORK_EXP*/!0'));
        assert.ok(!fs.readFileSync(path.join(outDir, 'jetskiAgent/main.js'), 'utf8').includes('r.costSummary=t.costSummary)'));

        unpatchIdeContextCost(ideDir);
        unpatchIdeConversationForking(ideDir);
        unpatchIdeExperiments(ideDir);
        assert.strictEqual(fs.readFileSync(path.join(outDir, 'main.js'), 'utf8'), origIdeMain);
        assert.strictEqual(fs.readFileSync(path.join(outDir, 'jetskiAgent/main.js'), 'utf8'), origJetski);
        assert.strictEqual(fs.readFileSync(path.join(outDir, 'vs/workbench/workbench.desktop.main.js'), 'utf8'), origWb);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('pricing normalizeModelKey handles Antigravity codenames and Vertex suffixes', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'price-test-'));
    const origHome = process.env.REAL_HOME;
    process.env.REAL_HOME = tmpHome;
    try {
        assert.strictEqual(pricing.normalizeModelKey('gemini-4-hydrogen-high'), 'gemini-4-hydrogen');
        assert.strictEqual(pricing.normalizeModelKey('MODEL_VERTEX_CLAUDE_SONNET_4_5'), 'claude-sonnet-4-5');
        const rate = pricing.resolveModelRate('gemini-4-neon-xhigh');
        assert.strictEqual(rate.input, 2.0);
        assert.strictEqual(rate.output, 12.0);
    } finally {
        if (origHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = origHome;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('sidebar limit, context target patches, multi-account dashboard and fulltext search work', () => {
    const sampleLs = 'M=l[O.id]??!0;I=Math.max(0,5-O.pinnedIds.length);var z=aa?6:30,T=X.items.length>z,(Y?X.items.slice(0,z):X.items);checkpointConfig:r?ic(K.CheckpointConfigSchema,{contextWindow:r}):void 0';
    const sb = mainPatcher.patchSidebarChatLimit(sampleLs);
    assert.strictEqual(sb.count, 2);
    assert.ok(sb.source.includes('__SUITE_SIDEBAR_LIMIT'));
    const ct = mainPatcher.patchContextTarget(sb.source);
    assert.strictEqual(ct.count, 1);
    assert.ok(ct.source.includes('maxTokenLimit:Number(globalThis.__SUITE_CONTEXT_TARGET)'));

    const ideSrc = 'checkpointConfig:h!==void 0?Be(H3r,{maxTokenLimit:h}):void 0';
    const ctIde = mainPatcher.patchContextTarget(ideSrc);
    assert.strictEqual(ctIde.count, 1);
    assert.ok(ctIde.source.includes('__SUITE_CONTEXT_TARGET'));

    const san = catalog.sanitizeExperimentsPayload({ config: { sidebarChatLimit: -1, contextTarget: 500000 } });
    assert.strictEqual(san.config.sidebarChatLimit, -1);
    assert.strictEqual(san.config.contextTarget, 500000);
    const sanLow = catalog.sanitizeExperimentsPayload({ config: { contextTarget: 128000 } });
    assert.strictEqual(sanLow.config.contextTarget, 128000);
    assert.strictEqual(catalog.sanitizeExperimentsPayload(null).config.contextTarget, 0);

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-live-test-'));
    const origHome = process.env.REAL_HOME;
    process.env.REAL_HOME = tmpHome;
    try {
        const accDir = path.join(tmpHome, '.config', 'antigravity', 'accounts');
        fs.mkdirSync(accDir, { recursive: true });
        fs.writeFileSync(path.join(accDir, 'bindings.json'), JSON.stringify({
            '11111111-1111-1111-1111-111111111111': { email: 'user1@example.com' },
            '22222222-2222-2222-2222-222222222222': { email: 'user2@example.com' },
        }));
        const b1 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', '11111111-1111-1111-1111-111111111111', '.system_generated', 'logs');
        const b2 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', '22222222-2222-2222-2222-222222222222', '.system_generated', 'logs');
        fs.mkdirSync(b1, { recursive: true });
        fs.mkdirSync(b2, { recursive: true });
        const nowIso = new Date().toISOString();
        const t1Iso = new Date(Date.now() - 60000).toISOString();
        fs.writeFileSync(path.join(b1, 'transcript.jsonl'), [
            JSON.stringify({ role: 'user', user_input: 'debug nginx upstream', timestamp: t1Iso }),
            JSON.stringify({ step_index: 1, model: 'claude-sonnet-4-6', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500, timestamp: t1Iso }),
            JSON.stringify({ step_index: 2, model: 'claude-sonnet-4-6', input_tokens: 8000, cache_read_tokens: 2000, output_tokens: 400, timestamp: nowIso }),
        ].join('\n'));
        fs.writeFileSync(path.join(b2, 'transcript.jsonl'), [
            JSON.stringify({ role: 'user', user_input: 'deploy redis cluster', timestamp: nowIso }),
            JSON.stringify({ step_index: 1, model: 'gemini-4-hydrogen', input_tokens: 5000, cache_read_tokens: 5000, output_tokens: 1000, timestamp: nowIso }),
        ].join('\n'));

        const usageLive = require(path.join(ROOT, 'bin/lib/patch/router/usage_live.js'));
        usageLive.recordStreamStart('11111111-1111-1111-1111-111111111111', 'claude-sonnet-4-6');
        usageLive.recordStreamUsageChunk('11111111-1111-1111-1111-111111111111', '{"candidatesTokenCount":120,"promptTokenCount":5000,"cachedContentTokenCount":4000}', 'claude-sonnet-4-6');
        usageLive.recordStreamEnd('11111111-1111-1111-1111-111111111111');

        const active = usageLive.getActiveCascadeUsage('11111111-1111-1111-1111-111111111111');
        assert.strictEqual(active.accountEmail, 'user1@example.com');
        assert.strictEqual(active.cacheAnomalies.length, 1);
        assert.ok(active.ttftMs > 0);

        const dashAll = usageLive.getMultiAccountDashboard({ range: 'all', account: 'all' });
        assert.strictEqual(dashAll.accounts.length, 2);
        assert.strictEqual(dashAll.totals.anomalies, 1);
        const dashOne = usageLive.getMultiAccountDashboard({ range: 'all', account: 'user2@example.com' });
        assert.strictEqual(dashOne.totals.sessions, 1);

        const searchRes = usageLive.searchAllTranscripts('nginx upstream', 10);
        assert.strictEqual(searchRes.results.length, 1);
        assert.strictEqual(searchRes.results[0].accountEmail, 'user1@example.com');

        // Verify per-turn speed subtracts code/tool execution wait cleanly & pairs router_timings
        const b3Id = '33333333-3333-3333-3333-333333333333';
        const b3 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', b3Id, '.system_generated', 'logs');
        fs.mkdirSync(b3, { recursive: true });
        const baseTs = Date.now() - 100000;
        const iso = (offsetMs) => new Date(baseTs + offsetMs).toISOString();
        fs.writeFileSync(path.join(b3, 'transcript.jsonl'), [
            JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: iso(0), content: 'run tests' }),
            JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1000), model: 'gemini-4-hydrogen-high', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 500 }),
            JSON.stringify({ step_index: 3, type: 'GENERIC', created_at: iso(6000), content: `Created At: ${iso(6000)}\nCompleted At: ${iso(46000)}\nCommand exited 0` }),
            JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: iso(46000), model: 'gemini-4-hydrogen-high', input_tokens: 1200, cache_read_tokens: 9500, output_tokens: 400 }),
        ].join('\n'));
        fs.writeFileSync(path.join(b3, 'router_timings.jsonl'), JSON.stringify({
            ts: baseTs + 50000,
            startedAt: baseTs + 46000,
            endedAt: baseTs + 50000,
            genMs: 4000,
            outputTokens: 400,
            tokPerSec: 100,
        }) + '\n');

        const active3 = usageLive.getActiveCascadeUsage(b3Id);
        assert.strictEqual(active3.turnsList.length, 1);
        const turn0 = active3.turnsList[0];
        assert.strictEqual(turn0.userStepIndex, 1);
        assert.strictEqual(turn0.outputTokens, 900);
        // Pure genMs = 5000ms (step 2 -> step 3 start) + 4000ms (router_timings step 4) = 9000ms -> 900 / 9 = 100 t/s (NOT 49s!)
        assert.strictEqual(turn0.genMs, 9000);
        assert.strictEqual(turn0.tokPerSec, 100);
        assert.ok(turn0.toolWaitMs >= 39000);

        // Verify CHECKPOINT compaction rows do not pollute turnsList or trigger fake cache drop alerts
        const b4Id = '44444444-4444-4444-4444-444444444444';
        const b4 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', b4Id, '.system_generated', 'logs');
        fs.mkdirSync(b4, { recursive: true });
        fs.writeFileSync(path.join(b4, 'transcript.jsonl'), [
            JSON.stringify({ step_index: 10, type: 'USER_INPUT', created_at: iso(0), user_input: '/compact' }),
            JSON.stringify({ step_index: 11, type: 'CHECKPOINT', created_at: iso(1000), input_tokens: 3000, cache_read_tokens: 482000, output_tokens: 3900 }),
            JSON.stringify({ step_index: 12, type: 'USER_INPUT', created_at: iso(2000), user_input: 'hello after compact' }),
            JSON.stringify({ step_index: 13, type: 'PLANNER_RESPONSE', created_at: iso(3000), model: 'gemini-4-hydrogen-high', input_tokens: 35000, cache_read_tokens: 0, output_tokens: 300 }),
        ].join('\n'));
        const active4 = usageLive.getActiveCascadeUsage(b4Id);
        assert.strictEqual(active4.turnsList.length, 1);
        assert.strictEqual(active4.turnsList[0].userStepIndex, 12);
        assert.strictEqual(active4.turnsList[0].outputTokens, 300);
        assert.strictEqual(active4.cacheAnomalies.length, 0);

        // Verify corrupt burst timings (>600 tok/s) are ignored and buffered bursts do not emit impossible tok/s
        fs.appendFileSync(path.join(b3, 'router_timings.jsonl'), JSON.stringify({
            ts: baseTs + 55000,
            startedAt: baseTs + 54950,
            endedAt: baseTs + 55000,
            genMs: 100,
            outputTokens: 471,
            tokPerSec: 4710,
        }) + '\n');
        const b3AfterCorrupt = usageLive.getActiveCascadeUsage(b3Id);
        assert.ok(b3AfterCorrupt.avgTokPerSec <= 600);

        // Verify recordStreamStart resets output so previous stream tokens never bleed into next stream
        usageLive.recordStreamStart(b4Id, 'gemini-4-hydrogen-high');
        usageLive.recordStreamUsageChunk(b4Id, '{"promptTokenCount":5000,"candidatesTokenCount":300}', 'gemini-4-hydrogen-high');
        usageLive.recordStreamStart(b4Id, 'gemini-4-hydrogen-high');
        usageLive.recordStreamUsageChunk(b4Id, '{"promptTokenCount":5100}', 'gemini-4-hydrogen-high');
        usageLive.recordStreamEnd(b4Id);
        assert.ok(!fs.existsSync(path.join(b4, 'router_timings.jsonl')), 'empty second stream must not write stale output tokens');

        const pricingMod = pricing;
        assert.strictEqual(pricingMod.resolvePlaceholderModel('model_placeholder_m525'), 'gemini-4-hydrogen-high');
        assert.strictEqual(pricingMod.displayModelName('model_placeholder_m525'), 'Gemini 4 Hydrogen (High)');
        assert.strictEqual(pricingMod.displayModelName('model_placeholder_m537'), 'Orchestrator');
        const neonPlaceholderRate = pricingMod.resolveModelRate('model_placeholder_m532');
        assert.strictEqual(neonPlaceholderRate.input, 2.0);
        assert.strictEqual(neonPlaceholderRate.output, 12.0);

        // Priority 1: Decode vs E2E speed, TTFT P50 median, and MAD outlier quarantine (>=5 qualified samples)
        const b5Id = '55555555-5555-5555-5555-555555555555';
        const b5 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', b5Id, '.system_generated', 'logs');
        fs.mkdirSync(b5, { recursive: true });
        const b5Rows = [];
        const b5Timings = [];
        const sub5Id = '66666666-6666-6666-6666-666666666666';
        const sub5Dir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', b5Id, '.system_generated', 'subagents');
        fs.mkdirSync(sub5Dir, { recursive: true });
        fs.writeFileSync(path.join(sub5Dir, `${sub5Id}.json`), JSON.stringify({ role: 'Researcher', state: 'DONE' }));
        const b6 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', sub5Id, '.system_generated', 'logs');
        fs.mkdirSync(b6, { recursive: true });
        fs.writeFileSync(path.join(b6, 'transcript.jsonl'), [
            JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: iso(0), user_input: 'swarm child' }),
            JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1000), model: 'model_placeholder_m525', input_tokens: 500, cache_read_tokens: 1500, output_tokens: 150 }),
        ].join('\n'));

        const sampleSpecs = [
            { out: 200, genMs: 2000, ttftMs: 1000 }, // 100 dec
            { out: 210, genMs: 2000, ttftMs: 2000 }, // 105 dec
            { out: 190, genMs: 2000, ttftMs: 3000 }, // 95 dec (median TTFT among these)
            { out: 200, genMs: 2000, ttftMs: 4000 }, // 100 dec
            { out: 200, genMs: 2000, ttftMs: 5000 }, // 100 dec
            { out: 1100, genMs: 2000, ttftMs: 500 }, // 550 dec -> MAD outlier (should be quarantined!)
            { out: 15, genMs: 500, ttftMs: 500 },   // short-window (<1s & <30 out -> quarantined!)
        ];
        sampleSpecs.forEach((sp, idx) => {
            const st = baseTs + idx * 10000;
            const stepU = idx * 2 + 1;
            const stepP = idx * 2 + 2;
            const toolCalls = idx === 0 ? [
                { name: 'read_file', args: { Path: '/home/dev/projects/myapp/skills/surgical-patch/SKILL.md', StartLine: 1, EndLine: 50 } },
                { name: 'read_file', args: { Path: '/home/dev/projects/myapp/src/app.js', StartLine: 1, EndLine: 40 } },
                { name: 'read_file', args: { Path: '/home/dev/projects/myapp/src/app.js', StartLine: 41, EndLine: 80 } },
                { name: 'edit_file', args: { Path: '/home/dev/projects/myapp/src/app.js' } },
                { name: 'run_command', args: { CommandLine: 'npm test', Cwd: '/home/dev/projects/myapp' } },
            ] : undefined;
            b5Rows.push(JSON.stringify({ step_index: stepU, type: 'USER_INPUT', created_at: new Date(st).toISOString(), user_input: `turn ${idx}` }));
            b5Rows.push(JSON.stringify({
                step_index: stepP,
                type: 'PLANNER_RESPONSE',
                created_at: new Date(st + 100).toISOString(),
                model: 'model_placeholder_m525',
                input_tokens: 1000,
                cache_read_tokens: 9000,
                output_tokens: sp.out,
                ...(toolCalls ? { tool_calls: toolCalls } : {}),
            }));
            if (idx === 0) {
                b5Rows.push(JSON.stringify({
                    step_index: stepP + 100,
                    type: 'RUN_COMMAND',
                    created_at: new Date(st + 100).toISOString(),
                    exit_code: 0,
                    content: `Created At: ${new Date(st + 100).toISOString()}\nCompleted At: ${new Date(st + 1600).toISOString()}\nCommand exited with code 0`,
                }));
            }
            b5Timings.push(JSON.stringify({
                ts: st + 100 + sp.ttftMs + sp.genMs,
                startedAt: st + 100,
                firstTokenAt: st + 100 + sp.ttftMs,
                endedAt: st + 100 + sp.ttftMs + sp.genMs,
                ttftMs: sp.ttftMs,
                genMs: sp.genMs,
                totalMs: sp.ttftMs + sp.genMs,
                outputTokens: sp.out,
                tokPerSec: Math.round((sp.out / (sp.genMs / 1000)) * 10) / 10,
            }));
        });
        fs.writeFileSync(path.join(b5, 'transcript.jsonl'), b5Rows.join('\n'));
        fs.writeFileSync(path.join(b5, 'router_timings.jsonl'), b5Timings.join('\n') + '\n');

        const active5 = usageLive.getActiveCascadeUsage(b5Id);
        assert.strictEqual(active5.displayModel, 'Gemini 4 Hydrogen (High)');
        assert.strictEqual(active5.decodeTokPerSec, 100, 'MAD outlier (550 t/s) and short-window must be quarantined');
        assert.ok(active5.e2eTokPerSec > 0 && active5.e2eTokPerSec < active5.decodeTokPerSec, 'E2E rate includes TTFT overhead');
        assert.strictEqual(active5.ttftMedianMs, 2000, 'P50 TTFT median matches sorted middle element');
        assert.strictEqual(active5.quarantinedCount, 2);

        // Priority 2: Session Audit extraction (reads, repeated reads, edits, commands, tools, skills)
        const audit5 = usageLive.getSessionAudit(b5Id);
        assert.strictEqual(audit5.summary.uniqueFilesRead, 2);
        assert.strictEqual(audit5.summary.repeatedReadsCount, 1);
        assert.strictEqual(audit5.repeatedFileReads[0].filePath, '/home/dev/projects/myapp/src/app.js');
        assert.strictEqual(audit5.repeatedFileReads[0].count, 2);
        assert.strictEqual(audit5.summary.filesEditedCount, 1);
        assert.strictEqual(audit5.summary.commandsCount, 1);
        assert.strictEqual(audit5.commands[0].exitCode, 0);
        assert.strictEqual(audit5.commands[0].durationMs, 1500);
        assert.ok(audit5.skills.some((s) => s.name === 'surgical-patch'));
        assert.ok(audit5.projects.some((p) => p.name === 'myapp'));

        // Priority 3: Dashboard stacked daily series, Orchestrator vs Swarm split, and Tool/Skill rankings
        const dashV2 = usageLive.getMultiAccountDashboard({ range: 'all', account: 'all' });
        assert.ok(Array.isArray(dashV2.dailySeries) && dashV2.dailySeries.length >= 1);
        assert.ok(dashV2.orchestratorVsSwarm.main.sessions >= 1);
        assert.ok(dashV2.orchestratorVsSwarm.swarm.sessions >= 1);
        assert.ok(dashV2.models.some((m) => m.model === 'Gemini 4 Hydrogen (High)'));
        assert.ok(dashV2.topTools.some((t) => t.name === 'read_file' && t.count >= 3));
        assert.ok(dashV2.topSkills.some((s) => s.name === 'surgical-patch'));

        // Verify clean conversation titles from <USER_REQUEST> tags & conversation_summaries.db
        const b7Id = '77777777-7777-7777-7777-777777777777';
        const b7 = path.join(tmpHome, '.gemini', 'antigravity', 'brain', b7Id, '.system_generated', 'logs');
        fs.mkdirSync(b7, { recursive: true });
        fs.writeFileSync(path.join(b7, 'transcript.jsonl'), [
            JSON.stringify({
                step_index: 1,
                type: 'USER_INPUT',
                created_at: iso(0),
                content: '<CONTEXT_SUMMARY>old summary</CONTEXT_SUMMARY>\n<USER_REQUEST>\nFix nginx proxy timeouts cleanly\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
            }),
            JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: iso(1000), model: 'gemini-4-hydrogen-high', input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 200 }),
        ].join('\n'));
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(path.join(tmpHome, '.gemini', 'antigravity', 'conversation_summaries.db'));
        db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)');
        db.prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)').run(b5Id, 'Official DB Chat Title');
        db.close();

        const dashTitles = usageLive.getMultiAccountDashboard({ range: 'all', account: 'all' });
        const s5 = dashTitles.recentSessions.find((s) => s.cascadeId === b5Id);
        const s7 = dashTitles.recentSessions.find((s) => s.cascadeId === b7Id);
        assert.strictEqual(s5.title, 'Official DB Chat Title');
        assert.strictEqual(s7.title, 'Fix nginx proxy timeouts cleanly');
        assert.strictEqual(usageLive.getSessionAudit(b5Id).title, 'Official DB Chat Title');
        assert.strictEqual(usageLive.getSessionAudit(b7Id).title, 'Fix nginx proxy timeouts cleanly');

        const featCode = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/experiments/suite_features_ui.js'));
        const turnMetaSlice = featCode.slice(featCode.indexOf('function updateTurnMeta'));
        assert.ok(!turnMetaSlice.includes('fmtUsd(t.costUsd)'));
        assert.ok(turnMetaSlice.includes('turnsByUserStep'));
        assert.ok(featCode.includes('Compact Chat'));
        assert.ok(featCode.includes('Context Size'));
        assert.ok(featCode.includes('Session Audit'));
        assert.ok(featCode.includes('Insights'));
        assert.ok(featCode.includes('renderStackedDailySvg'));
        assert.ok(featCode.includes("modal.addEventListener('click', (e) => { e.stopPropagation(); })"));
        assert.ok(featCode.includes('#78350f') && featCode.includes('#fde68a'));
    } finally {
        if (origHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = origHome;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});

test('replaceCostDollarIcon and restoreCostDollarIcon handle bundler variants and tuple arrays', () => {
    const variants = [
        // Standard App newline formatting
        'F.createElement("circle",{cx:"12",cy:"12",r:"10"}),F.createElement("path",\n{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"}),F.createElement("path",{d:"M12 18V6"})',
        // React jsx-runtime with single quotes, numeric attrs, and key args
        `r.jsx('circle',{key:'c',cx:12,cy:12,r:10},'0'),r.jsx('path',{d:'M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8'},'1'),r.jsx('path',{d:'M12 18V6'},'2')`,
        // Mixed jsx/createElement children inside jsxs container
        'e.jsx("circle",{cx:12,cy:"12",r:10}),e.createElement("path",{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"}),e.jsx("path",{d:"M12 18V6"})',
        // Lucide icon tuple definition array
        'const C=v("circle-dollar-sign",[["circle",{cx:"12",cy:"12",r:"10",key:"1"}],["path",{d:"M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8",key:"2"}],["path",{d:"M12 18V6",key:"3"}]]);',
    ];

    for (const sample of variants) {
        const replaced = mainPatcher.replaceCostDollarIcon(sample);
        assert.strictEqual(replaced.count, 1, `Expected replaceCostDollarIcon to match: ${sample}`);
        assert.ok(!replaced.source.includes('M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8'));
        assert.ok(replaced.source.includes('M4 20h16'));
        assert.ok(replaced.source.includes('M17 16v-8'));

        const restored = mainPatcher.restoreCostDollarIcon(replaced.source);
        assert.strictEqual(restored.count, 1, `Expected restoreCostDollarIcon to restore: ${replaced.source}`);
        assert.ok(restored.source.includes('M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8'));
        assert.ok(!restored.source.includes('M4 20h16'));
    }
});

test('suite_features_ui DOM cost icon guard replaces unpatched native dollar SVG without innerHTML', () => {
    const featCode = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/experiments/suite_features_ui.js'));
    const sandbox = { window: null, globalThis: {} };
    sandbox.window = sandbox;
    new Function('window', 'globalThis', featCode)(sandbox.window, sandbox.globalThis);
    const feats = sandbox.__antigravitySuiteFeatures;
    assert.ok(feats && typeof feats.swapCostDollarIconsInDom === 'function');

    function makeNode(tag, attrs = {}, children = []) {
        const node = {
            tagName: tag,
            attrs: Object.assign({}, attrs),
            children: [],
            get firstChild() { return this.children[0] || null; },
            getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? String(this.attrs[k]) : null; },
            setAttribute(k, v) { this.attrs[k] = String(v); },
            appendChild(c) { this.children.push(c); return c; },
            removeChild(c) {
                const i = this.children.indexOf(c);
                if (i >= 0) this.children.splice(i, 1);
            },
            querySelector(sel) {
                const list = this.querySelectorAll(sel);
                return list[0] || null;
            },
            querySelectorAll(sel) {
                const mAttr = sel.match(/^([a-z]+)\[d="([^"]+)"\]$/i);
                const out = [];
                const walk = (n) => {
                    for (const ch of n.children) {
                        if (mAttr) {
                            if (ch.tagName === mAttr[1] && ch.getAttribute('d') === mAttr[2]) out.push(ch);
                        } else if (ch.tagName === sel) {
                            out.push(ch);
                        }
                        walk(ch);
                    }
                };
                walk(this);
                return out;
            },
        };
        for (const c of children) node.appendChild(c);
        return node;
    }

    const svgDollar = makeNode('svg', { viewBox: '0 0 24 24', class: 'h-4 w-4' }, [
        makeNode('circle', { cx: '12', cy: '12', r: '10' }),
        makeNode('path', { d: 'M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8' }),
        makeNode('path', { d: 'M12 18V6' }),
    ]);
    const svgAlreadyPatched = makeNode('svg', { viewBox: '0 0 24 24' }, [
        makeNode('path', { d: 'M4 20h16' }),
    ]);

    const mockDoc = {
        createElementNS(_ns, tag) { return makeNode(tag); },
        querySelectorAll(sel) {
            if (sel.includes('Cost summary')) return [svgDollar, svgAlreadyPatched];
            return [];
        },
    };

    const swapped = feats.swapCostDollarIconsInDom(mockDoc);
    assert.strictEqual(swapped, 1);
    assert.strictEqual(svgDollar.getAttribute('data-suite-cost-icon'), 'bar-chart');
    assert.deepStrictEqual(svgDollar.children.map((c) => c.getAttribute('d')), [
        'M4 20h16', 'M7 16v-5', 'M12 16V6', 'M17 16v-8',
    ]);
    assert.strictEqual(svgAlreadyPatched.getAttribute('data-suite-cost-icon'), 'bar-chart');
    assert.strictEqual(feats.swapCostDollarIconsInDom(mockDoc), 0);
});

test('patchDefaultNoProject defaults new conversations to outside-of-project when standalone or no workspace', () => {
    const sample = [
        'var hOc=({workspaceUri:w})=>w?{kind:"project",projectId:"ide-proj"}:null;',
        'var Yye=({goToNewConversation:a,selectPseudoProject:b,projects:c,ideWorkspaceUri:d,enablePseudoProject:f,projectId:g})=>{(c=hOc({enablePseudoProject:f,workspaceUri:d,projects:c}))?c.kind==="project"?a(c.projectId):b(c.workspaceUri):a(g)};',
        'const N_b=(a,b,c,d,f,g)=>c?c:f&&g?"outside-of-project":b&&(a=a.find(h=>h.kind!=="standalone"&&h.conversationIds.includes(b)))?a.id:d?"outside-of-project":void 0;',
        'var Kpc=["newWorkspace","noProject","lastWorkspace"];function Npc(a){return Kpc.includes(a)?a:"newWorkspace"}\nfunction Opc(a){return a}function Ppc(){return Qk("newConversationDefault",Opc,Npc,"newWorkspace")}',
    ].join('\n');

    const res = mainPatcher.patchDefaultNoProject(sample);
    assert.strictEqual(res.count, 3, 'All 3 new-chat project default anchors must patch cleanly');

    let openedProject = null;
    const fn = new Function('Qk', `${res.source}; return { Yye, N_b, Ppc };`);
    const { Yye, N_b, Ppc } = fn((_k, _o, norm, fallback) => norm(fallback));

    // Standalone App: no ideWorkspaceUri -> opens outside-of-project even if previous projectId was "proj-1"
    Yye({ goToNewConversation: (p) => { openedProject = p; }, selectPseudoProject: () => {}, projects: [], ideWorkspaceUri: undefined, enablePseudoProject: false, projectId: 'proj-1' });
    assert.strictEqual(openedProject, 'outside-of-project');

    // IDE with active workspace folder keeps IDE project
    Yye({ goToNewConversation: (p) => { openedProject = p; }, selectPseudoProject: () => {}, projects: [], ideWorkspaceUri: 'file:///ws', enablePseudoProject: false, projectId: 'proj-1' });
    assert.strictEqual(openedProject, 'ide-proj');

    // Empty workspace Hub initial route defaults to outside-of-project even when last chat belonged to proj-1
    const projects = [{ kind: 'project', id: 'proj-1', conversationIds: ['conv-1'] }];
    assert.strictEqual(N_b(projects, 'conv-1', undefined, true, false, true), 'outside-of-project');
    // Explicit ?project=proj-1 URL selection is preserved
    assert.strictEqual(N_b(projects, 'conv-1', 'proj-1', true, false, true), 'proj-1');
    // Persistent default falls back to noProject
    assert.strictEqual(Ppc(), 'noProject');
});

test('patchDefaultNoProject supports 2.39.0 App (openNewConversation, p4b, x$c) and IDE (K$r)', () => {
    const sample239 = [
        'var cQe={openNewConversation:({goToNewConversation:a,turnOnMagicWorkspace:b,projectId:c,newConversationDefault:d})=>{d==="noProject"?a("outside-of-project"):d==="lastWorkspace"&&c&&c!=="outside-of-project"?a(c):(a(c),b())}};',
        'function o4b(){return null;}',
        'function p4b(a,b,{enableStandaloneConversations:c,strictWorkspaceRouting:d,isWorkspaceEmpty:f,conversationLocations:g},h){return b?b:d&&f?"outside-of-project":(a=o4b(a,g,h))?a:c?"outside-of-project":void 0}',
        'var K$r=(e,t,r,n,i,a)=>{if(r)return r;if(i&&a)return Bi(ac);if(t){let o=e.find(s=>s.kind!=="standalone"&&s.conversationIds.includes(t));if(o)return Bi(o.id)}return n?Bi(ac):void 0};',
        'function x$c(b,c,d,f,a,g){if(b&&!g.current)if(g.current=!0,c)c==="outside-of-project"?a(ht(!1)):a(kt(c));else switch(f){case "newWorkspace":a(ht(!0));break;case "noProject":a(ht(!1));d("outside-of-project");break;case "lastWorkspace":a(ht(!1))}}',
        'function initStorage(k,h){k.get("new-convo-magic-workspace-selected")==="true"?h(ht(!0)):(k=k.get("new-convo-last-selected-project"))&&h(kt(k));}',
    ].join('\n');

    const res = mainPatcher.patchDefaultNoProject(sample239);
    assert.strictEqual(res.count, 5, 'All 5 2.39.0 App+IDE No-Project anchors must match');

    const opened = [];
    let magicState = null;
    let selectedProj = null;
    const Bi = (x) => `BI:${x}`;
    const ac = 'outside-of-project';
    const ht = (v) => ({ type: 'magic', v });
    const kt = (v) => ({ type: 'proj', v });
    const fn = new Function('Bi', 'ac', 'ht', 'kt', `${res.source}; return { cQe, p4b, K$r, x$c, initStorage };`);
    const mod = fn(Bi, ac, ht, kt);

    mod.cQe.openNewConversation({
        goToNewConversation: (p) => opened.push(p),
        turnOnMagicWorkspace: () => { magicState = true; },
        projectId: 'proj-old',
        newConversationDefault: 'newWorkspace',
    });
    assert.deepStrictEqual(opened, ['outside-of-project']);
    assert.strictEqual(magicState, null);

    assert.strictEqual(
        mod.p4b(null, undefined, { enableStandaloneConversations: true, strictWorkspaceRouting: false, isWorkspaceEmpty: true, conversationLocations: {} }, null),
        'outside-of-project'
    );
    assert.strictEqual(
        mod.K$r([{ kind: 'project', id: 'p1', conversationIds: ['c1'] }], 'c1', undefined, true, false, true),
        'BI:outside-of-project'
    );

    const actions = [];
    const routes = [];
    mod.x$c(true, '', (r) => routes.push(r), 'newWorkspace', (act) => actions.push(act), { current: false });
    assert.deepStrictEqual(actions, [{ type: 'magic', v: false }]);
    assert.deepStrictEqual(routes, ['outside-of-project']);

    const storageActs = [];
    mod.initStorage(new Map([['new-convo-magic-workspace-selected', 'true']]), (act) => storageActs.push(act));
    assert.deepStrictEqual(storageActs, [{ type: 'magic', v: false }]);
});

test('patchNoGoogleSignIn bypasses SIGN_OUT and SET_INELIGIBLE in 2.39.0 auth bootstrap', () => {
    const sampleAuth = [
        'function Xub(b){return {};}',
        'function jvb(a,b){a._authActor.send({type:"AUTH_SUCCESS",tokenInfo:{accessToken:""},scopes:[],isGcpTos:b.isGcpTos??!1,project:b.projectId??"",location:b.location??"",...Xub(b),isUnified:!!b.unified})}',
        'function pH(a,b,c){a._authActor.send({type:"SIGN_OUT"});}',
        'function qH(a,b){a._authActor.send(b);}',
        'function rH(a,c,k,r,t,hasTok){let q=a._authState.state;q==="uninitialized"&&(a.startupAuth.hasToken=c.hasToken?"yes":"no");try{if(hasTok){if(!k)throw new Error("429");}else q!=="signedOut"&&q!=="validatingLogin"&&q!=="loginError"&&pH(a,{trigger:"validate_no_token"},!1)}catch(e){r&&t?jvb(a,t):(a.startupAuth.fallback=r?"transient_fallback":"error_fallback",a._authActor.send({type:"SIGN_OUT"}))}}',
        'async function kvb(a,b,c,d){var h=a._authState.state;if(h!=="validatingLogin"&&h!=="signedOut"){var k=b?.failureDetails?.case;(h=h==="uninitialized")&&k!=="licenseRequired"&&k!=="projectRequired"?a._authActor.send({type:"SIGN_OUT"}):g(await f(lvb(a,{trigger:"validate_invalid",failureCase:k},b,h?{callOptions:d,projectId:c.projectId,location:c.location}:void 0)))}}',
        'async function lvb(a,b,c,d){let m=c?.failureDetails;var h=c?.uiMessage||"Authentication failed";if(m?.case==="projectRequired")qH(a,{type:"SET_ERROR",message:h});else m?.case==="ineligible"||m?.case==="verificationRequired"?qH(a,{type:"SET_INELIGIBLE",message:h,verificationUrl:m.value.verificationUrl||void 0},b):m?.case==="tosViolation"?\nqH(a,{type:"SET_INELIGIBLE",appealUrl:m.value.appealUrl||void 0,appealLinkText:m.value.appealLinkText||"Submit Appeal",message:h},b):m?.case==="generalError"?qH(a,{type:"SET_ERROR",message:h},b):pH(a,b,!1)}',
    ].join('\n');

    const res = mainPatcher.patchNoGoogleSignIn(sampleAuth);
    assert.strictEqual(res.count, 4, 'All 4 auth sign-out anchors must match');

    const events = [];
    const f = (x) => x;
    const g = (x) => x;
    const makeActorHost = () => ({
        _authState: { state: 'uninitialized' },
        startupAuth: {},
        _authActor: { send: (ev) => events.push(ev) },
    });
    const mod = new Function('f', 'g', `${res.source}; return { rH, kvb, lvb };`)(f, g);

    // 1. validate_no_token -> AUTH_SUCCESS
    events.length = 0;
    mod.rH(makeActorHost(), { hasToken: false, projectId: '' }, false, false, null, false);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'AUTH_SUCCESS');

    // 2. rH catch (429 / startup error fallback) -> AUTH_SUCCESS
    events.length = 0;
    mod.rH(makeActorHost(), { hasToken: true, projectId: '' }, false, false, null, true);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'AUTH_SUCCESS');

    // 3. kvb uninitialized failure -> AUTH_SUCCESS
    events.length = 0;
    return Promise.all([
        mod.kvb(makeActorHost(), { failureDetails: { case: 'generalError' } }, { projectId: 'p1', location: 'us' }, {}),
        mod.lvb(makeActorHost(), { trigger: 'validate_invalid' }, { failureDetails: { case: 'verificationRequired', value: { verificationUrl: 'https://example.org' } } }, {}),
    ]).then(() => {
        assert.strictEqual(events.length, 2);
        assert.ok(events.every(ev => ev.type === 'AUTH_SUCCESS'), `Expected only AUTH_SUCCESS, got ${JSON.stringify(events)}`);
    });
});

test('mountFileContextMenu opens context menu on chat [data-testid="artifact-card"] via React Fiber uri', () => {
    const featCode = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/experiments/suite_features_ui.js'));
    const winListeners = {};
    const docListeners = {};
    const bodyChildren = [];
    const actionsTriggered = [];
    const fakeBody = {
        appendChild(n) { bodyChildren.push(n); n.parentElement = fakeBody; return n; },
    };
    const fakeDocument = {
        body: fakeBody,
        documentElement: fakeBody,
        addEventListener(ev, fn) { docListeners[ev] = fn; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        createElement(tag) {
            return {
                tagName: tag.toUpperCase(),
                style: {},
                children: [],
                attrs: {},
                listeners: {},
                setAttribute(k, v) { this.attrs[k] = String(v); },
                getAttribute(k) { return this.attrs[k] ?? null; },
                appendChild(c) { this.children.push(c); return c; },
                addEventListener(ev, fn) { this.listeners[ev] = fn; },
                contains(n) { return this === n || this.children.includes(n); },
                remove() {
                    const idx = bodyChildren.indexOf(this);
                    if (idx >= 0) bodyChildren.splice(idx, 1);
                },
                offsetWidth: 200,
                offsetHeight: 120,
            };
        },
    };
    const sandbox = {
        window: null,
        globalThis: {},
        document: fakeDocument,
        navigator: { clipboard: { writeText() {} } },
        HTMLElement: Object,
        Node: Object,
        MutationObserver: class { observe() {} disconnect() {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
    };
    sandbox.window = sandbox;
    sandbox.window.innerWidth = 1280;
    sandbox.window.innerHeight = 800;
    sandbox.window.addEventListener = (ev, fn) => { winListeners[ev] = fn; };
    new Function('window', 'globalThis', 'document', 'navigator', 'MutationObserver', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', featCode)(
        sandbox.window, sandbox.globalThis, fakeDocument, sandbox.navigator, sandbox.MutationObserver, setTimeout, clearTimeout, setInterval, clearInterval
    );

    const feats = sandbox.__antigravitySuiteFeatures;
    assert.ok(feats && typeof feats.mountFileContextMenu === 'function');
    feats.mountFileContextMenu(() => true, (act, p) => actionsTriggered.push({ act, p }));
    assert.ok(typeof winListeners.contextmenu === 'function', 'contextmenu listener must be registered');

    const artifactCardEl = {
        __reactFiber$test: {
            memoizedProps: {},
            return: {
                memoizedProps: { uri: 'file:///home/user/.gemini/antigravity/brain/cid1/prod_to_preprod_migration_plan.md' },
                return: null,
            },
        },
        getAttribute() { return null; },
        matches(sel) { return sel.includes('artifact-card'); },
        closest(sel) { return (sel.includes('artifact-card') || sel.includes('.artifact-card')) ? artifactCardEl : null; },
        querySelector() { return null; },
    };
    const innerTextSpan = {
        getAttribute() { return null; },
        closest(sel) {
            if (sel === 'button') return null;
            return artifactCardEl.closest(sel);
        },
    };
    let prevented = false;
    winListeners.contextmenu({
        target: innerTextSpan,
        clientX: 300,
        clientY: 220,
        preventDefault() { prevented = true; },
        stopPropagation() {},
    });

    assert.strictEqual(prevented, true, 'Right-click on chat artifact card must intercept contextmenu');
    const menu = bodyChildren.find((n) => n.attrs['data-suite-file-menu'] === '1');
    assert.ok(menu, 'Context menu must open for chat artifact card');
    const labels = menu.children.map((b) => b.textContent);
    assert.ok(labels.some((l) => l.includes('Attach to Chat (@prod_to_preprod_migration_plan.md)')));
    assert.ok(labels.includes('Reveal in Folder') && labels.includes('Open Externally'));

    const revealBtn = menu.children.find((b) => b.textContent === 'Reveal in Folder');
    revealBtn.listeners.click();
    assert.deepStrictEqual(actionsTriggered, [{ act: 'reveal', p: '/home/user/.gemini/antigravity/brain/cid1/prod_to_preprod_migration_plan.md' }]);
});
