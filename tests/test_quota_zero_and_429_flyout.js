const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_quota_429_test_'));
process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpDir;
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_TEST = '1';

const { parseGroupsToBuckets, parseModelsToQuotaBuckets } = require('../bin/lib/patch/router/telemetry.js');
const {
    loadAllAccounts,
    sanitizeAccountForClient,
    recordAccountRateLimit,
    clearAccountRateLimit,
} = require('../bin/lib/patch/router/accounts.js');

function createMockFlyoutDom() {
    class MockNode {
        constructor(tag) {
            this.tagName = tag;
            this.className = '';
            this.textContent = '';
            this.attrs = {};
            this.style = { cssText: '' };
            this.children = [];
            this.classList = {
                add: () => {},
                remove: () => {},
                contains: () => false,
            };
        }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        getAttribute(k) { return this.attrs[k]; }
        appendChild(c) { this.children.push(c); return c; }
        replaceChildren(...nodes) { this.children = nodes; }
    }
    function collectText(node) {
        if (!node) return '';
        let out = node.textContent || '';
        for (const c of node.children || []) out += ' ' + collectText(c);
        return out;
    }
    return {
        MockNode,
        collectText,
        document: {
            createElement: (tag) => new MockNode(tag),
            createElementNS: (_ns, tag) => new MockNode(tag),
            createTextNode: (txt) => ({ textContent: String(txt), children: [] }),
        },
    };
}

test('Proto3 omitted remainingFraction zero-quota, store guard, and HTTP 429 flyout behavior', () => {
try {
    // 1. Proto3 omitted remainingFraction in groups with resetTime -> 0%
    const futureIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const groupsBuckets = parseGroupsToBuckets([
        {
            displayName: 'Gemini Models',
            buckets: [
                { window: 'weekly', resetTime: futureIso, description: 'Limit reached, will refresh in 2 hours.' },
            ],
        },
        {
            displayName: 'Claude and GPT',
            buckets: [
                { window: '5h', remainingFraction: 0.75, resetTime: futureIso },
            ],
        },
        {
            displayName: 'Other',
            buckets: [
                { window: '5h' },
            ],
        },
    ]);
    const gBucket = groupsBuckets.find(b => b.family === 'gemini');
    const cBucket = groupsBuckets.find(b => b.family === 'claude');
    const oBucket = groupsBuckets.find(b => b.family === 'other');
    assert.strictEqual(gBucket.fraction, 0, 'Omitted remainingFraction with resetTime must parse as 0');
    assert.strictEqual(gBucket.percent, 0);
    assert.strictEqual(cBucket.percent, 75);
    assert.strictEqual(oBucket.fraction, 1, 'Omitted remainingFraction without resetTime defaults to 1');

    // 2. Proto3 omitted remainingFraction in fetchAvailableModels -> 0% overrides background tab_flash_lite_preview=1
    const modelBuckets = parseModelsToQuotaBuckets({
        'gemini-4-hydrogen-high': {
            displayName: 'Gemini 4 Hydrogen (High)',
            quotaInfo: { resetTime: futureIso },
        },
        'tab_flash_lite_preview': {
            quotaInfo: { remainingFraction: 1 },
        },
        'claude-sonnet-5-5-high': {
            displayName: 'Claude Sonnet 5.5 (High)',
            quotaInfo: { remainingFraction: 0.9, resetTime: futureIso },
        },
    });
    const gmBucket = modelBuckets.find(b => b.family === 'gemini');
    const clBucket = modelBuckets.find(b => b.family === 'claude');
    assert.ok(gmBucket, 'Gemini bucket should be produced when resetTime is present without remainingFraction');
    assert.strictEqual(gmBucket.fraction, 0);
    assert.strictEqual(gmBucket.percent, 0);
    assert.strictEqual(clBucket.percent, 90);

    // 3. Account 429 rate-limit persistence, sanitization, family-scoped clear, and force clear
    const accFile = path.join(tmpDir, 'user1@example.com.json');
    fs.writeFileSync(accFile, JSON.stringify({
        email: 'user1@example.com',
        token: { access_token: 'secret-tok', refresh_token: 'secret-rt' },
        license_status: 'ok',
    }), 'utf8');

    assert.strictEqual(recordAccountRateLimit('user1@example.com', {
        statusCode: 429,
        model: 'gemini-4-hydrogen-high',
        message: 'Exhausted capacity on this endpoint',
        resetTime: futureIso,
        source: 'chat',
    }), true);

    const loaded = loadAllAccounts();
    const rawAcc = loaded['user1@example.com'];
    assert.ok(rawAcc && rawAcc.rate_limit_error, 'rate_limit_error should be attached on loadAllAccounts');
    assert.strictEqual(rawAcc.rate_limit_error.statusCode, 429);
    assert.strictEqual(rawAcc.rate_limit_error.model, 'gemini-4-hydrogen-high');

    const safeAcc = sanitizeAccountForClient(rawAcc);
    assert.strictEqual(safeAcc.token, undefined);
    assert.strictEqual(safeAcc.rate_limit_error.statusCode, 429);

    // Different family chat success should NOT clear Gemini 429
    assert.strictEqual(clearAccountRateLimit('user1@example.com', 'claude-sonnet-5-5-high'), false);
    assert.ok(loadAllAccounts()['user1@example.com'].rate_limit_error);

    // Same family or un-scoped clear removes it
    assert.strictEqual(clearAccountRateLimit('user1@example.com'), true);
    assert.strictEqual(loadAllAccounts()['user1@example.com'].rate_limit_error, undefined);

    // 4. Flyout HTML + DOM rendering for HTTP 429 alert
    const flyoutSrc = fs.readFileSync(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'ui', 'flyout.js'), 'utf8');
    const mockDom = createMockFlyoutDom();
    const sandbox = {
        window: { innerWidth: 1280, innerHeight: 800 },
        document: mockDom.document,
        URL,
        Date,
        Map,
        Set,
        Math,
        Number,
        String,
        Array,
        Object,
    };
    vm.runInNewContext(flyoutSrc, sandbox);
    const accForFlyout = {
        email: 'user1@example.com',
        tier: 'Paid Pro',
        tier_type: 'Paid Pro',
        license_status: 'ok',
        quotas: [
            { family: 'gemini', window: 'weekly', fraction: 0, percent: 0, label: 'Weekly Limit', reset_time: futureIso },
        ],
        rate_limit_error: {
            statusCode: 429,
            model: 'gemini-4-hydrogen-high',
            message: 'Too Many Requests (HTTP 429)',
            resetTime: futureIso,
            at: new Date().toISOString(),
        },
    };
    const htmlOut = sandbox.window.__antigravityBuildFlyout(accForFlyout);
    assert.ok(htmlOut.includes('HTTP 429 Rate Limited'), 'HTML flyout should show 429 header');
    assert.ok(htmlOut.includes('gemini-4-hydrogen-high'), 'HTML flyout should show affected model');
    assert.ok(htmlOut.includes('Switch VPN/TUN node'), 'HTML flyout should suggest VPN/TUN switch + Refresh');
    assert.ok(htmlOut.includes('>0%<'), 'HTML flyout should show 0% quota');

    const flyEl = new mockDom.MockNode('div');
    sandbox.window.__antigravityShowFlyout(flyEl, accForFlyout, null, null);
    const domText = mockDom.collectText(flyEl);
    assert.ok(domText.includes('HTTP 429 Rate Limited'), 'DOM flyout should render 429 notice');
    assert.ok(domText.includes('Switch VPN/TUN node'), 'DOM flyout should render VPN/TUN hint');

    // 5. ui/mount.js quota reconciliation: Proto3 omitted remainingFraction + future resetTime + min bucket per family
    const mountSrc = fs.readFileSync(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'ui', 'mount.js'), 'utf8');
    let subscribedFn = null;
    let storeState = {
        userStatus: {
            cascadeModelConfigData: {
                clientModelConfigs: [
                    {
                        label: 'Gemini 4 Hydrogen (High)',
                        modelOrAlias: { model: 'models/gemini-4-hydrogen-high' },
                        // Proto3 omits remainingFraction when 0, leaving only future resetTime
                        quotaInfo: { resetTime: futureIso },
                    },
                    {
                        label: 'Claude Opus 4.6 (Thinking)',
                        modelOrAlias: { model: 'models/claude-opus-4-6-thinking' },
                        quotaInfo: { remainingFraction: 0.85 },
                    },
                ],
            },
        },
    };
    const dispatchedActions = [];
    const mockStore = {
        getState: () => storeState,
        subscribe: (fn) => {
            subscribedFn = fn;
            return () => { subscribedFn = null; };
        },
        dispatch: (action) => {
            dispatchedActions.push(action);
            if (action && action.type === 'userStatus/setUserStatus' && action.payload) {
                storeState = { ...storeState, userStatus: action.payload };
            }
        },
    };
    const mountSandbox = {
        window: {
            __antigravityStore: mockStore,
            addEventListener: () => {},
            dispatchEvent: () => {},
        },
        document: {
            body: null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
        },
        localStorage: { getItem: () => null },
        CustomEvent: function (type, init) { this.type = type; this.detail = init?.detail; },
        MutationObserver: function () { this.observe = () => {}; },
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        Date,
        Map,
        Set,
        Math,
        Number,
        String,
        Array,
        Object,
        JSON,
    };
    vm.runInNewContext(mountSrc, mountSandbox);

    const healthyAcc = {
        email: 'user2@example.com',
        quotas: [
            { family: 'gemini', window: '5h', fraction: 0.92, percent: 92 },
            { family: 'gemini', window: 'weekly', fraction: 0.75, percent: 75 },
            { family: 'claude', window: '5h', fraction: 0.9, percent: 90 },
        ],
    };

    // 5a. Direct reconcile must pick minimum bucket (0.75 weekly < 0.92 5h) and strip future resetTime even when remainingFraction was Proto3-omitted
    const clonedConfigs = JSON.parse(JSON.stringify(storeState.userStatus.cascadeModelConfigData.clientModelConfigs));
    const reconciled = mountSandbox.window.__antigravityReconcileQuota(clonedConfigs, healthyAcc, []);
    assert.ok(Array.isArray(reconciled) && reconciled.length === 2, 'Reconcile should return updated clientModelConfigs array');
    assert.strictEqual(reconciled[0].quotaInfo.remainingFraction, 0.75, 'Must pick min Gemini family bucket (75% weekly)');
    assert.strictEqual(reconciled[0].quotaInfo.resetTime, undefined, 'Must clear stale future resetTime on healthy account');
    assert.strictEqual(reconciled[1].quotaInfo.remainingFraction, 0.9, 'Must sync Claude quota to 0.9');

    // 5b. Sync store + guard against background userStatus/setUserStatus overwriting active healthy account with 0%
    mountSandbox.window.__antigravitySyncQuotaToStore(healthyAcc);
    assert.strictEqual(storeState.userStatus.cascadeModelConfigData.clientModelConfigs[0].quotaInfo.remainingFraction, 0.75);
    assert.strictEqual(storeState.userStatus.cascadeModelConfigData.clientModelConfigs[0].quotaInfo.resetTime, undefined);
    assert.ok(typeof subscribedFn === 'function', 'ensureUserStatusQuotaGuard should subscribe to Redux store');

    // Simulate background GetUserStatus polling overwriting store with exhausted 0% (is_primary leak)
    storeState = {
        userStatus: {
            cascadeModelConfigData: {
                clientModelConfigs: [
                    {
                        label: 'Gemini 4 Hydrogen (High)',
                        modelOrAlias: { model: 'models/gemini-4-hydrogen-high' },
                        quotaInfo: { remainingFraction: 0, resetTime: futureIso },
                    },
                    {
                        label: 'Claude Opus 4.6 (Thinking)',
                        modelOrAlias: { model: 'models/claude-opus-4-6-thinking' },
                        quotaInfo: { remainingFraction: 0, resetTime: futureIso },
                    },
                ],
            },
        },
    };
    subscribedFn();
    const restoredGemini = storeState.userStatus.cascadeModelConfigData.clientModelConfigs[0];
    const restoredClaude = storeState.userStatus.cascadeModelConfigData.clientModelConfigs[1];
    assert.strictEqual(restoredGemini.quotaInfo.remainingFraction, 0.75, 'Guard must restore healthy Gemini 75% immediately');
    assert.strictEqual(restoredGemini.quotaInfo.resetTime, undefined, 'Guard must strip exhausted resetTime');
    assert.strictEqual(restoredClaude.quotaInfo.remainingFraction, 0.9, 'Guard must restore healthy Claude 90% immediately');
    assert.strictEqual(restoredClaude.quotaInfo.resetTime, undefined, 'Guard must strip exhausted Claude resetTime');

    console.log('✓ All Proto3 zero-quota, store-guard, and HTTP 429 flyout tests passed');
} finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
}
});
