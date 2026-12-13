'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

test('usage_live incremental transcript scanning matches full scan across appends, incomplete EOF lines, router_timings, and truncation', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_perf_usage_'));
    try {
        const usageLive = require('../bin/lib/patch/router/usage_live.js');
        const tPath = path.join(tmpDir, 'transcript.jsonl');
        const rtPath = path.join(tmpDir, 'router_timings.jsonl');

        const line1 = JSON.stringify({
            type: 'planner_response',
            step_index: 1,
            model: 'gemini-3-pro',
            timestamp: '2026-12-03T10:00:00.000Z',
            input_tokens: 1200,
            output_tokens: 300,
            cache_read_tokens: 400,
        }) + '\n';
        fs.writeFileSync(tPath, line1, 'utf8');

        const emptyPricing = { models: {} };
        const cached1 = usageLive.scanTranscriptSummaryCached(tPath, emptyPricing, 0);
        const full1 = usageLive.scanTranscriptSummary(tPath, emptyPricing, 0);
        assert.equal(cached1.totalInput, full1.totalInput);
        assert.equal(cached1.totalOutput, full1.totalOutput);
        assert.equal(cached1.totalCache, full1.totalCache);
        assert.equal(cached1.turns.length, 1);

        // Append a mid-write partial UTF-8 Persian JSON line (split inside multi-byte sequence, no newline yet)
        const line2Obj = {
            type: 'planner_response',
            step_index: 2,
            model: 'gemini-3-pro',
            timestamp: '2026-12-03T10:01:00.000Z',
            text: 'سلام بر تست بهینه سازی چندبایتی فارسی',
            input_tokens: 800,
            output_tokens: 200,
            cache_read_tokens: 100,
        };
        const line2Full = JSON.stringify(line2Obj) + '\n';
        const line2Buf = Buffer.from(line2Full, 'utf8');
        const splitIdx = line2Buf.indexOf(Buffer.from('بهینه', 'utf8')) + 3;
        fs.appendFileSync(tPath, line2Buf.subarray(0, splitIdx));

        const cachedPartial = usageLive.scanTranscriptSummaryCached(tPath, emptyPricing, 0);
        assert.equal(cachedPartial.turns.length, 1, 'Incomplete EOF line must wait until complete newline');

        // Write router_timings entry before/with completing the second turn, then finish the JSON line
        fs.writeFileSync(rtPath, JSON.stringify({
            ts: Date.parse('2026-12-03T10:01:02.000Z'),
            outputTokens: 200,
            inputTokens: 800,
            ttftMs: 420,
            genMs: 1800,
            totalMs: 2220,
        }) + '\n', 'utf8');
        fs.appendFileSync(tPath, line2Buf.subarray(splitIdx));

        const cached2 = usageLive.scanTranscriptSummaryCached(tPath, emptyPricing, 0);
        const full2 = usageLive.scanTranscriptSummary(tPath, emptyPricing, 0);
        assert.equal(cached2.turns.length, 2);
        assert.equal(cached2.totalInput, full2.totalInput);
        assert.equal(cached2.totalOutput, full2.totalOutput);
        assert.equal(cached2.totalCache, full2.totalCache);
        assert.equal(cached2.turns[1].ttftMs, 420);
        assert.equal(cached2.turns[1].genMs, 1800);
        assert.equal(cached2.turns[1].e2eMs, full2.turns[1].e2eMs);

        // Dashboard incremental cache parity
        const dashA = usageLive.scanTranscriptForDashboard(tPath, emptyPricing, 0);
        assert.equal(dashA.totalTurns, 2);
        const dashOutSum = dashA.buckets.reduce((a, b) => a + b.out, 0);
        assert.equal(dashOutSum, 500);

        // Truncate/overwrite file -> cache must reset cleanly instead of using stale offset
        const truncLine = JSON.stringify({
            type: 'planner_response',
            step_index: 0,
            model: 'gemini-3-flash',
            timestamp: '2026-12-03T10:05:00.000Z',
            input_tokens: 100,
            output_tokens: 50,
            cache_read_tokens: 0,
        }) + '\n';
        fs.writeFileSync(tPath, truncLine, 'utf8');
        const cachedTrunc = usageLive.scanTranscriptSummaryCached(tPath, emptyPricing, 0);
        assert.equal(cachedTrunc.turns.length, 1);
        assert.equal(cachedTrunc.totalOutput, 50);

        const dashTrunc = usageLive.scanTranscriptForDashboard(tPath, emptyPricing, 0);
        assert.equal(dashTrunc.totalTurns, 1);
        assert.equal(dashTrunc.buckets.reduce((a, b) => a + b.out, 0), 50);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('router bindings cache hits avoid re-reads, 2MB traffic.log rotates, and accounts skips redundant rewrites', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_perf_router_'));
    const prevEnv = {
        ANTIGRAVITY_ACCOUNTS_DIR: process.env.ANTIGRAVITY_ACCOUNTS_DIR,
        REAL_HOME: process.env.REAL_HOME,
        HOME: process.env.HOME,
        ANTIGRAVITY_TEST: process.env.ANTIGRAVITY_TEST,
    };
    const bindingsPath = require.resolve('../bin/lib/patch/router/bindings.js');
    const accountsPath = require.resolve('../bin/lib/patch/router/accounts.js');
    delete require.cache[bindingsPath];
    delete require.cache[accountsPath];

    try {
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpDir;
        process.env.REAL_HOME = tmpDir;
        process.env.HOME = tmpDir;
        process.env.ANTIGRAVITY_TEST = '1';

        const accFile = path.join(tmpDir, 'user1@example.com.json');
        fs.writeFileSync(accFile, JSON.stringify({
            email: 'user1@example.com',
            is_primary: false,
            license_status: 'ok',
            token: {
                access_token: 'tok-user1',
                refresh_token: 'rt-user1',
                expiry: new Date(Date.now() + 3600 * 1000).toISOString(),
            },
        }, null, 2), 'utf8');
        const fixedTime = new Date(Date.now() - 10_000);
        fs.utimesSync(accFile, fixedTime, fixedTime);
        const beforeMtime = fs.statSync(accFile).mtimeMs;

        const bindings = require('../bin/lib/patch/router/bindings.js');
        const accounts = require('../bin/lib/patch/router/accounts.js');

        // Repeated loadAllAccounts() when nothing changed must NOT rewrite account JSON
        accounts.loadAllAccounts();
        accounts.loadAllAccounts();
        const afterMtime = fs.statSync(accFile).mtimeMs;
        assert.equal(afterMtime, beforeMtime, 'loadAllAccounts should skip disk rewrite when nothing changed');

        // Bindings cache & invalidation
        bindings.setBinding('cas-perf-1', 'user1@example.com', 'gemini-3-pro');
        const b1 = bindings.getBindings();
        const readSpy = t.mock.method(fs, 'readFileSync');
        const b2 = bindings.getBindings();
        const bindingReadsDuringHit = readSpy.mock.calls.filter(c => String(c.arguments[0]).includes('bindings.json')).length;
        readSpy.mock.restore();
        assert.equal(bindingReadsDuringHit, 0, 'Unchanged bindings.json should hit mtime/size cache without reading disk');
        assert.deepEqual(b2, b1);

        bindings.setBinding('cas-perf-1', 'user2@example.com', 'gemini-3-flash');
        const b3 = bindings.getBindings();
        assert.equal(b3['cas-perf-1'].email, 'user2@example.com');

        // Traffic log rotation > 2MB (checked on 1st write and every 50th write)
        fs.writeFileSync(bindings.TRAFFIC_LOG, Buffer.alloc(2 * 1024 * 1024 + 64, 'x'));
        for (let i = 0; i < 50; i++) bindings.logTraffic('rotation_check_' + i);
        assert.ok(fs.existsSync(bindings.TRAFFIC_LOG + '.1'), 'Oversized traffic.log must rotate to .1');
        assert.ok(fs.statSync(bindings.TRAFFIC_LOG).size < 8192, 'Fresh traffic.log after rotation must be small');
    } finally {
        delete require.cache[bindingsPath];
        delete require.cache[accountsPath];
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('hook and UI patches deduplicate subframe injections and avoid rapid DOM intervals', () => {
    const repoRoot = path.resolve(__dirname, '..');
    for (const rel of [
        'bin/lib/patch/rtl/rtl_app_hook.js',
        'bin/lib/patch/rtl/rtl_ide_main.js',
        'bin/lib/patch/experiments/experiments_app_hook.js',
        'bin/lib/patch/experiments/experiments_ide_main.js',
    ]) {
        const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        assert.ok(src.includes('did-frame-navigate'), `${rel} must use did-frame-navigate subframe dedupe`);
        assert.ok(src.includes('webFrameMain'), `${rel} must use webFrameMain.fromId`);
    }

    const suiteUiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(repoRoot, 'bin/lib/patch/experiments/suite_features_ui.js'));
    assert.ok(suiteUiSrc.includes('registerUiAttachCallback'), 'suite_features_ui.js must use shared MutationObserver attach helper');
    assert.ok(!/setInterval\s*\([^,]+,\s*1200\s*\)|setInterval\s*\([^,]+,\s*1500\s*\)/.test(suiteUiSrc), 'Rapid 1200ms/1500ms UI polling intervals must be removed');
    assert.ok(suiteUiSrc.includes('visibilitychange'), 'Telemetry polling must react to visibilitychange');

    const preloadSrc = fs.readFileSync(path.join(repoRoot, 'vendor/antigravity-model-proxy/dist/contextUsagePreload.js'), 'utf8');
    assert.ok(!preloadSrc.includes('characterData: true'), 'contextUsagePreload observer must not trigger on every characterData keystroke');
    assert.ok(preloadSrc.includes('document.hidden'), 'contextUsagePreload must skip work when tab hidden');

    // Zero layout-shift telemetry badges & immediate chat-switch / finished-turn refresh
    assert.ok(suiteUiSrc.includes('html[data-suite-telemetry="1"] [data-testid="agent-response"]'), 'Telemetry CSS must reserve static bottom padding');
    assert.ok(suiteUiSrc.includes('padding-bottom: 22px !important'), 'Reserved bottom padding must prevent reflow shift when badges spawn');
    assert.ok(suiteUiSrc.includes('.suite-turn-telemetry-row') && suiteUiSrc.includes('position: absolute') && suiteUiSrc.includes('bottom: 2px'), 'Turn telemetry badge must sit inside reserved absolute slot with 0px height delta');
    assert.ok(suiteUiSrc.includes('cidCache.get(cid)') && suiteUiSrc.includes('triggerImmediateRefresh(true)'), 'Chat switch and finished turns must refresh immediately instead of waiting 12s idle timer');
    assert.ok(suiteUiSrc.includes('contain: layout style;'), 'Turn telemetry badge must isolate layout/style invalidation');
    assert.ok(suiteUiSrc.includes('stopIdleMonitor()'), 'Stall auto-recover monitor must stop interval when chat is idle');

    // WebContents MaxListeners prevention & single-call consolidated UI injection
    const uiInjectSrc = fs.readFileSync(path.join(repoRoot, 'bin/lib/patch/patch_multi_account_ui_inject.js'), 'utf8');
    assert.ok(uiInjectSrc.includes('__getAgyBundle'), 'patch_multi_account_ui_inject.js must bundle UI scripts into a single cached payload');
    assert.ok(!uiInjectSrc.includes("on('dom-ready', __injectMultiAccountUI)"), 'patch_multi_account_ui_inject.js must inject on did-finish-load to avoid waitTillCanExecuteJavaScript listener buildup');

    for (const rel of [
        'bin/lib/patch/rtl/rtl_app_hook.js',
        'bin/lib/patch/experiments/experiments_app_hook.js',
        'bin/lib/patch/antigravity-multi-account-ide.js',
    ]) {
        const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
        assert.ok(src.includes('setMaxListeners'), `${rel} must raise WebContents max listeners defensively`);
        assert.ok(!src.includes("on('dom-ready'"), `${rel} must prefer did-finish-load over dom-ready for executeJavaScript`);
    }

    // Zero uncapped startup timers or rapid 1.2s/1.5s IDE/Share polling
    const expUiAppSrc = fs.readFileSync(path.join(repoRoot, 'bin/lib/patch/experiments/experiments_ui_app.js'), 'utf8');
    assert.ok(expUiAppSrc.includes('waitAttempts > 120'), 'experiments_ui_app waitTimer must cap attempts');
    const expUiIdeSrc = fs.readFileSync(path.join(repoRoot, 'bin/lib/patch/experiments/experiments_ui_ide.js'), 'utf8');
    assert.ok(!/setInterval\s*\([^,]+,\s*(?:1500|4500)\s*\)/.test(expUiIdeSrc), 'experiments_ui_ide.js must replace rapid 1.5s/4.5s timers');
    const shareGwSrc = fs.readFileSync(path.join(repoRoot, 'bin/lib/patch/router/share_gateway_html.js'), 'utf8');
    assert.ok(!shareGwSrc.includes('setInterval(function(){ enforceRoute(); mountBanner(); }, 1200)'), 'share_gateway.js must not poll guest banner every 1.2s');
});

test('proxy.js summarizes undecryptable models in 1 warning and gates per-request info spam', (t) => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_perf_proxy_'));
    const prevHome = process.env.HOME;
    const prevRealHome = process.env.REAL_HOME;
    const proxyModPath = require.resolve('../vendor/antigravity-model-proxy/dist/proxy.js');
    const logModPath = require.resolve('electron-log', { paths: [path.resolve(__dirname, '../vendor/antigravity-model-proxy')] });
    delete require.cache[proxyModPath];

    const fakeLog = require(logModPath);
    const warns = [];
    const infos = [];
    const wMock = t.mock.method(fakeLog, 'warn', (...a) => warns.push(a.join(' ')));
    const iMock = t.mock.method(fakeLog, 'info', (...a) => infos.push(a.join(' ')));

    try {
        process.env.HOME = tmpHome;
        process.env.REAL_HOME = tmpHome;
        const agyDir = path.join(tmpHome, '.gemini', 'antigravity');
        fs.mkdirSync(agyDir, { recursive: true });
        fs.writeFileSync(path.join(agyDir, '.model-credentials-key'), Buffer.alloc(32, 7));
        fs.writeFileSync(path.join(agyDir, 'custom_models.json'), JSON.stringify({
            models: [1, 2, 3].map((n) => ({
                name: `models/odirect/test/m-${n}`,
                displayName: `Test ${n}`,
                provider: 'openai',
                apiKey: 'local-gcm:AAAAAAAAAAAAAAAAAAAA',
                encrypted: true,
                apiUrl: 'https://example.org/v1',
            })),
        }));

        const proxyMod = require(proxyModPath);
        const first = proxyMod.loadCustomModels();
        const second = proxyMod.loadCustomModels();
        assert.deepEqual(first, []);
        assert.deepEqual(second, []);
        assert.equal(warns.filter((w) => w.includes('custom models')).length, 1, 'Should emit only 1 summarized warning across both loadCustomModels calls');
        assert.equal(infos.length, 0, 'Should emit zero per-model info noise when AGY_PROXY_DEBUG is unset');
    } finally {
        wMock.mock.restore();
        iMock.mock.restore();
        delete require.cache[proxyModPath];
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevRealHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = prevRealHome;
        fs.rmSync(tmpHome, { recursive: true, force: true });
    }
});
