const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_cross_cat_'));
const accountsDir = path.join(tmpRoot, 'accounts');
fs.mkdirSync(accountsDir, { recursive: true });

process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = tmpRoot;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accountsDir;

const { upsertProviderAccount } = require('../bin/lib/patch/router/accounts.js');
const { startMultiAccountRouter, resetModelCatalogCacheForTest } = require('../bin/lib/patch/router/server.js');

const cleanups = [];
after(async () => {
    for (const fn of cleanups.reverse()) {
        try { await fn(); } catch (_) {}
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
});

function makeJwt(claimsObj) {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claimsObj)).toString('base64url');
    return `${h}.${p}.sig`;
}

describe('Cross-provider catalog preservation (M525/M532/M1480/Custom)', () => {
    it('retains Google M525/M532 and Codex M1480 hidden in catalog.models across provider switches without polluting dropdowns', async () => {
        const futureIso = new Date(Date.now() + 3600000).toISOString();
        fs.writeFileSync(path.join(accountsDir, 'paid-google@example.com.json'), JSON.stringify({
            email: 'paid-google@example.com',
            tier: 'Paid Pro',
            tier_type: 'paid_pro',
            license_status: 'ok',
            token: { access_token: 'ya29.paid-google', refresh_token: '1//rt-paid', expiry: futureIso },
            available_models: ['Gemini 4 Hydrogen (High)', 'Gemini 4 Neon (High)'],
            available_model_ids: ['gemini-4-hydrogen-high', 'gemini-4-neon-high'],
        }, null, 2));

        const codexAcc = upsertProviderAccount({
            id: 'codex-switch-test',
            provider: 'codex_oauth',
            label: 'codex-switch@example.com (plus)',
            token: { access_token: makeJwt({ email: 'codex-switch@example.com' }), refresh_token: 'rt_switch', expires_at: Date.now() + 3600000 },
            chatgptAccountId: 'acct_switch_1',
            availableModels: ['gpt-6.3-astra'],
        });

        const customAcc = upsertProviderAccount({
            id: 'custom-ep-test',
            provider: 'custom_endpoint',
            label: 'Custom QA',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKey: 'sk-custom-test',
            availableModels: ['qwen3-coder-plus'],
        });

        resetModelCatalogCacheForTest();

        const upstream = http.createServer((req, res) => {
            if (req.url.includes('fetchAvailableModels')) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    models: {
                        'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', model: 'MODEL_PLACEHOLDER_M525', recommended: true },
                        'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', model: 'MODEL_PLACEHOLDER_M532', recommended: true },
                    },
                    agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-hydrogen-high', 'gemini-4-neon-high'] }] }],
                    groupedModels: { 'gemini-4-hydrogen': { displayName: 'Gemini 4 Hydrogen', supportedThinkingLevels: [] } },
                }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
        });
        await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
        cleanups.push(() => { upstream.closeAllConnections?.(); return new Promise((r) => upstream.close(r)); });

        const srv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            upstreamHost: '127.0.0.1',
            upstreamPort: upstream.address().port,
            upstreamProtocol: 'http:',
        });
        await new Promise((r) => srv.once('listening', r));
        cleanups.push(() => { srv.closeAllConnections?.(); return new Promise((r) => srv.close(r)); });
        const base = `http://127.0.0.1:${srv.address().port}`;

        // 1. Seed Google Paid Pro -> retains Codex & Custom hidden
        const tokHdr = { 'Content-Type': 'application/json', 'X-Agy-Session-Token': srv.sessionToken };
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr,
            body: JSON.stringify({ email: 'paid-google@example.com', target: 'both' }),
        });
        const gRes1 = await fetch(`${base}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const gCat1 = await gRes1.json();
        assert.equal(gCat1.models['gemini-4-hydrogen-high']?.model, 'MODEL_PLACEHOLDER_M525');
        assert.equal(gCat1.models['gemini-4-neon-high']?.model, 'MODEL_PLACEHOLDER_M532');
        assert.equal(gCat1.models['gpt-6.3-astra-high']?.recommended, false);
        assert.equal(gCat1.models['custom-qwen3-coder-plus']?.recommended, false);
        assert.ok(!gCat1.agentModelSorts[0].groups[0].modelIds.includes('gpt-6.3-astra-high'));

        // 2. Switch active to Codex -> retains Google M525, M532 & Custom hidden
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr,
            body: JSON.stringify({ email: codexAcc.email, target: 'both' }),
        });
        const cRes = await fetch(`${base}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const cCat = await cRes.json();
        assert.equal(cCat.models['gpt-6.3-astra-high']?.recommended, true);
        assert.equal(cCat.models['gemini-4-hydrogen-high']?.model, 'MODEL_PLACEHOLDER_M525');
        assert.equal(cCat.models['gemini-4-neon-high']?.model, 'MODEL_PLACEHOLDER_M532');
        assert.equal(cCat.models['gemini-4-hydrogen-high']?.recommended, false);
        assert.equal(cCat.models['gemini-4-neon-high']?.recommended, false);
        assert.equal(cCat.models['custom-qwen3-coder-plus']?.recommended, false);
        assert.ok(!cCat.agentModelSorts[0].groups[0].modelIds.includes('gemini-4-hydrogen-high'));
        assert.ok(!cCat.agentModelSorts[0].groups[0].modelIds.includes('gemini-4-neon-high'));
        assert.equal(cCat.groupedModels['gemini-4-hydrogen'], undefined);

        // 3. Switch to Custom Endpoint -> retains Google M525/M532 & Codex M1480 hidden
        await fetch(`${base}/api/multi-account/set-active`, {
            method: 'POST',
            headers: tokHdr,
            body: JSON.stringify({ email: customAcc.email, target: 'both' }),
        });
        const eRes = await fetch(`${base}/v1internal:fetchAvailableModels`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const eCat = await eRes.json();
        assert.equal(eCat.models['custom-qwen3-coder-plus']?.recommended, true);
        assert.equal(eCat.models['gemini-4-hydrogen-high']?.model, 'MODEL_PLACEHOLDER_M525');
        assert.equal(eCat.models['gemini-4-neon-high']?.model, 'MODEL_PLACEHOLDER_M532');
        assert.equal(eCat.models['gemini-4-hydrogen-high']?.recommended, false);
        assert.ok(eCat.models['gpt-6.3-astra-high']);
        assert.equal(eCat.models['gpt-6.3-astra-high']?.recommended, false);
    });
});
