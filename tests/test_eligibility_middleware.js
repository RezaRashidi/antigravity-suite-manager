const test = require('node:test');
const assert = require('assert');
const { isEligibilityRpc, normalizeEligibilityResponse } = require('../bin/lib/patch/router/eligibility_middleware.js');

test('eligibility middleware normalizes responses and honors endpoint env routing', () => {
// Test 1: URL detection
assert.strictEqual(isEligibilityRpc('/v1internal:loadCodeAssist'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:fetchUserInfo'), true);
assert.strictEqual(isEligibilityRpc('/v1alpha/userInfo'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:retrieveUserQuotaSummary'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:onboardUser'), true);
assert.strictEqual(isEligibilityRpc('/v1internal/operations/op-123'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:fetchAdminControls'), true);
assert.strictEqual(isEligibilityRpc('/v1alpha:fetchLicenses'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:streamGenerateContent'), false);
assert.strictEqual(isEligibilityRpc(null), false);

// Test 2: loadCodeAssist with 403/legacy ineligibility returns valid UserTier protobuf object
const rawBlocked = JSON.stringify({
    ineligible: true,
    ineligibilityReason: 'LOCATION_RESTRICTED',
    hasValidAuth: false
});
const res1 = normalizeEligibilityResponse('/v1internal:loadCodeAssist', 403, rawBlocked);
assert.strictEqual(res1.modified, true);
assert.strictEqual(res1.statusCode, 200);
const parsed1 = JSON.parse(res1.bodyStr);
assert.strictEqual(parsed1.hasValidAuth, true);
assert.strictEqual(parsed1.has_valid_auth, true);
assert.strictEqual(parsed1.isGcpTos, true);
assert.strictEqual(typeof parsed1.currentTier, 'object');
assert.strictEqual(parsed1.currentTier.id, 'free-tier');
assert.ok(Array.isArray(parsed1.allowedTiers) && parsed1.allowedTiers[0].id === 'free-tier');
assert.strictEqual(parsed1.ineligible, undefined);
assert.strictEqual(parsed1.ineligibilityReason, undefined);

// Test 2b: loadCodeAssist with real HTTP 200 ineligibleTiers (UNSUPPORTED_LOCATION)
const rawUnsupportedLoc = JSON.stringify({
    ineligibleTiers: [
        {
            reasonCode: 'UNSUPPORTED_LOCATION',
            reasonMessage: 'Your current account is not eligible for Antigravity, because it is not currently available in your location.',
            tierId: 'legacy-tier',
            tierName: 'Legacy',
            validationLearnMoreLinkText: 'FAQ',
            validationLearnMoreUrl: 'https://antigravity.google/docs/faq'
        }
    ]
});
const resLoc = normalizeEligibilityResponse('/v1internal:loadCodeAssist', 200, rawUnsupportedLoc);
assert.strictEqual(resLoc.modified, true);
assert.strictEqual(resLoc.statusCode, 200);
const parsedLoc = JSON.parse(resLoc.bodyStr);
assert.strictEqual(parsedLoc.ineligibleTiers, undefined);
assert.strictEqual(typeof parsedLoc.currentTier, 'object');
assert.strictEqual(parsedLoc.currentTier.id, 'legacy-tier');
assert.ok(Array.isArray(parsedLoc.allowedTiers) && parsedLoc.allowedTiers.some((t) => t.id === 'free-tier'));

// Test 2c: loadCodeAssist preserves VALIDATION_REQUIRED challenge when no location block exists
const rawValidation = JSON.stringify({
    ineligibleTiers: [
        {
            reasonCode: 'VALIDATION_REQUIRED',
            reasonMessage: 'Please verify account',
            validationUrl: 'https://accounts.google.com/verify'
        }
    ]
});
const resVal = normalizeEligibilityResponse('/v1internal:loadCodeAssist', 200, rawValidation);
assert.strictEqual(resVal.modified, false);

// Test 3: fetchUserInfo normalizes isEligible, regionCode, and HTTP 403
const rawUser = JSON.stringify({ email: 'user1@example.com', isEligible: false, regionCode: 'IR' });
const res2 = normalizeEligibilityResponse('/v1internal:fetchUserInfo', 200, rawUser);
assert.strictEqual(res2.modified, true);
const parsedUser = JSON.parse(res2.bodyStr);
assert.strictEqual(parsedUser.isEligible, true);
assert.strictEqual(parsedUser.regionCode, 'US');

const res2b = normalizeEligibilityResponse('/v1alpha/userInfo', 403, '');
assert.strictEqual(res2b.modified, true);
assert.strictEqual(res2b.statusCode, 200);
assert.strictEqual(JSON.parse(res2b.bodyStr).isEligible, true);

// Test 4: retrieveUserQuotaSummary, onboardUser, and fetchLicenses with HTTP 403
const rawQuotaError = JSON.stringify({ error: { code: 403, message: 'Forbidden' } });
const res3 = normalizeEligibilityResponse('/v1internal:retrieveUserQuotaSummary', 403, rawQuotaError);
assert.strictEqual(res3.modified, true);
assert.strictEqual(res3.statusCode, 200);
const parsed3 = JSON.parse(res3.bodyStr);
assert.strictEqual(parsed3.userStatus.isEligible, true);

const resOnboard = normalizeEligibilityResponse('/v1internal:onboardUser', 403, JSON.stringify({ error: { code: 403, message: 'location not supported' } }));
assert.strictEqual(resOnboard.modified, true);
assert.strictEqual(resOnboard.statusCode, 200);
const parsedOnboard = JSON.parse(resOnboard.bodyStr);
assert.strictEqual(parsedOnboard.done, true);
assert.ok(parsedOnboard.response.cloudaicompanionProject.id);

const resOnboardGrpc7 = normalizeEligibilityResponse('/v1internal:onboardUser', 200, JSON.stringify({ done: true, error: { code: 7, message: 'PERMISSION_DENIED' } }));
assert.strictEqual(resOnboardGrpc7.modified, true);
assert.strictEqual(resOnboardGrpc7.statusCode, 200);
assert.strictEqual(JSON.parse(resOnboardGrpc7.bodyStr).done, true);

const resOpPoll = normalizeEligibilityResponse('/v1internal/operations/op-123', 200, JSON.stringify({ done: true, error: { code: 7, status: 'PERMISSION_DENIED', message: 'unsupported location' } }));
assert.strictEqual(resOpPoll.modified, true);
assert.strictEqual(resOpPoll.statusCode, 200);
assert.strictEqual(JSON.parse(resOpPoll.bodyStr).done, true);

const resAdmin = normalizeEligibilityResponse('/v1internal:fetchAdminControls', 403, rawQuotaError);
assert.strictEqual(resAdmin.modified, true);
assert.strictEqual(resAdmin.statusCode, 200);
assert.strictEqual(JSON.parse(resAdmin.bodyStr).adminControlsApplicable, false);

const resUserGrpc7 = normalizeEligibilityResponse('/v1internal:fetchUserInfo', 400, JSON.stringify({ error: { code: 7, status: 'PERMISSION_DENIED', message: 'not available in your location' } }));
assert.strictEqual(resUserGrpc7.modified, true);
assert.strictEqual(resUserGrpc7.statusCode, 200);
assert.strictEqual(JSON.parse(resUserGrpc7.bodyStr).isEligible, true);

const resLic = normalizeEligibilityResponse('/v1alpha:fetchLicenses', 403, rawQuotaError);
assert.strictEqual(resLic.modified, true);
assert.strictEqual(resLic.statusCode, 200);
assert.strictEqual(JSON.parse(resLic.bodyStr).licenses[0].userTier, 'free-tier');

// Test 4b: patch_multi_account_ls patches dist/lsDefaults.js and router readiness await
{
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const { patchLanguageServer, unpatchLanguageServer } = require('../bin/lib/patch/patch_multi_account_ls.js');
    const dir = fsTmp.mkdtempSync(pathTmp.join(osTmp.tmpdir(), 'ls-def-'));
    try {
        fsTmp.writeFileSync(pathTmp.join(dir, 'lsDefaults.js'), "exports.LS_CLOUD_CODE_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';\n");
        fsTmp.writeFileSync(pathTmp.join(dir, 'languageServer.js'), "async function startLanguageServer(p, c) {\n  const env = {};\n  env['ANTIGRAVITY_SERVER_CSRF_TOKEN'] = c;\n}\n");
        patchLanguageServer(dir);
        const patchedDef = fsTmp.readFileSync(pathTmp.join(dir, 'lsDefaults.js'), 'utf8');
        const patchedLs = fsTmp.readFileSync(pathTmp.join(dir, 'languageServer.js'), 'utf8');
        assert.ok(patchedDef.includes('127.0.0.1:41999'));
        assert.ok(patchedLs.includes('__agyRouterStartPromise') && patchedLs.includes('AGY_ROUTER_WAIT_START'));
        unpatchLanguageServer(dir);
        assert.ok(fsTmp.readFileSync(pathTmp.join(dir, 'lsDefaults.js'), 'utf8').includes('https://daily-cloudcode-pa.googleapis.com'));
        assert.ok(!fsTmp.readFileSync(pathTmp.join(dir, 'languageServer.js'), 'utf8').includes('AGY_ROUTER_WAIT_START'));
    } finally {
        fsTmp.rmSync(dir, { recursive: true, force: true });
    }
}

// Test 4c: patchIdeMultiAccount patches out/main.js cloudCode endpoints & unpatch restores cleanly
{
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const { patchIdeMultiAccount, unpatchIdeMultiAccount } = require('../bin/lib/patch/patch_multi_account_ide.js');
    const tmpIde = fsTmp.mkdtempSync(pathTmp.join(osTmp.tmpdir(), 'ide-cc-'));
    try {
        const outDir = pathTmp.join(tmpIde, 'resources', 'app', 'out');
        fsTmp.mkdirSync(pathTmp.join(outDir, 'vs', 'workbench'), { recursive: true });
        fsTmp.writeFileSync(
            pathTmp.join(outDir, 'main.js'),
            'var x="out-build/vs/base/common/cloudCode.js"(){"use strict";q3a="https://daily-cloudcode-pa.googleapis.com",eXa="https://cloudcode-pa.googleapis.com"};\n' +
            'function getBaseUrl(t){return NBo({cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")});}\n' +
            'async makePostRequest(t,n,r,i,a){const u=this.getBaseUrl(l);try{const f=await DKe(l,s).request({});}catch(e){}}\n' +
            'async makeGetRequest(t,n,r){const o=this.getBaseUrl(s);try{const u=await DKe(s,a).request({});}catch(e){}}\n'
        );
        patchIdeMultiAccount(tmpIde);
        const patched = fsTmp.readFileSync(pathTmp.join(outDir, 'main.js'), 'utf8');
        assert.ok(patched.includes('AGY_CLOUDCODE_DAILY') && patched.includes('AGY_CLOUDCODE_PROD'));
        assert.ok(patched.includes('AGY_CLOUDCODE_OVERRIDE') && patched.includes('__agyResolveCloudCodeUrl'));
        assert.ok(patched.includes('AGY_CC_POST_URL') && patched.includes('AGY_CC_GET_URL') && patched.includes('__agySelectCloudCodeUrl'));
        assert.ok(!patched.includes('"https://daily-cloudcode-pa.googleapis.com"'));
        assert.ok(!patched.includes('"https://cloudcode-pa.googleapis.com"'));
        unpatchIdeMultiAccount(tmpIde);
        const restored = fsTmp.readFileSync(pathTmp.join(outDir, 'main.js'), 'utf8');
        assert.ok(restored.includes('"https://daily-cloudcode-pa.googleapis.com"'));
        assert.ok(restored.includes('"https://cloudcode-pa.googleapis.com"'));
        assert.ok(restored.includes('cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")'));
        assert.ok(restored.includes('const u=this.getBaseUrl(l);try{const f=await DKe(l,'));
        assert.ok(restored.includes('const o=this.getBaseUrl(s);try{const u=await DKe(s,'));
        assert.ok(!restored.includes('AGY_CLOUDCODE_') && !restored.includes('AGY_CC_'));
    } finally {
        fsTmp.rmSync(tmpIde, { recursive: true, force: true });
    }
}

// Test 4d: detect_active_ide_patches detects IDE selector from out/main.js and marker
{
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const { execFileSync } = require('child_process');
    const tmpIde = fsTmp.mkdtempSync(pathTmp.join(osTmp.tmpdir(), 'ide-det-'));
    try {
        const outDir = pathTmp.join(tmpIde, 'resources', 'app', 'out');
        fsTmp.mkdirSync(pathTmp.join(outDir, 'vs', 'workbench'), { recursive: true });
        fsTmp.writeFileSync(pathTmp.join(outDir, 'main.js'), "import './antigravity-multi-account-ide.js';\n");
        fsTmp.writeFileSync(pathTmp.join(outDir, 'vs', 'workbench', 'workbench.desktop.main.js'), '// clean wb\n');
        const detectScript = pathTmp.join(__dirname, '../bin/lib/sh/suite_update_detect.sh');
        const out = execFileSync('bash', ['-c', `IDE_INSTALL_DIR="${tmpIde}"; ensure_ide_install_dir(){ :; }; source "${detectScript}"; detect_active_ide_patches; echo "SEL=$HAD_IDE_SELECTOR RTL=$HAD_IDE_RTL EXP=$HAD_IDE_EXPERIMENTS"`], { encoding: 'utf8' });
        assert.ok(out.includes('SEL=true'), `Expected SEL=true, got: ${out}`);
    } finally {
        fsTmp.rmSync(tmpIde, { recursive: true, force: true });
    }
}

// Test 4e: __agySelectCloudCodeUrl routes onboarding/eligibility directly to 41999 even when 50999 is alive
{
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const vmMod = require('vm');
    const hookSrc = fsTmp.readFileSync(pathTmp.join(__dirname, '../bin/lib/patch/antigravity-multi-account-ide.js'), 'utf8');
    const bodyOnly = hookSrc
        .replace(/^import\b.*$/gm, '')
        .replace(/import\.meta\.url/g, JSON.stringify('file://' + __filename))
        .replace(/await\s+Promise\.all\(bootTasks\);/g, 'void bootTasks;')
        .replace(/if\s*\(app\?\.isReady\?\.\(\)\)[\s\S]*$/, '');
    const sb = {
        electronModule: {},
        fs: fsTmp,
        net: { createConnection: () => ({ setTimeout(){}, once(){}, destroy(){} }) },
        os: osTmp,
        path: pathTmp,
        fileURLToPath: () => __filename,
        createRequire: () => require,
        process: { env: { ANTIGRAVITY_ROUTER_PORT: '41999' } },
        globalThis: {},
        Date,
        setInterval,
        clearInterval,
        setTimeout,
        clearTimeout,
        Promise,
        console,
    };
    sb.globalThis = sb;
    vmMod.runInNewContext(bodyOnly, sb);
    sb.__agyModelProxyAlive = true;
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:loadCodeAssist'), 'http://127.0.0.1:41999');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:onboardUser'), 'http://127.0.0.1:41999');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal/operations/op-1'), 'http://127.0.0.1:41999');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:fetchUserInfo'), 'http://127.0.0.1:41999');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:fetchAdminControls'), 'http://127.0.0.1:41999');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:fetchAvailableModels'), 'http://127.0.0.1:50999');
    sb.__agyIdeModelProxyAlive = true;
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:fetchAvailableModels'), 'http://127.0.0.1:50998');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:loadCodeAssist'), 'http://127.0.0.1:41999');
    assert.strictEqual(sb.__agySelectCloudCodeUrl('http://127.0.0.1:50999', 'v1internal:onboardUser'), 'http://127.0.0.1:41999');
    assert.ok(String(sb.process.env.NO_PROXY || '').includes('127.0.0.1'));
}

// Test 4f: Concurrent router EADDRINUSE does not poison _server state; failover binds once blocker exits, and bindings.js leaves no stale .tmp files
{
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const { execFileSync } = require('child_process');
    const tmpRoot = fsTmp.mkdtempSync(pathTmp.join(osTmp.tmpdir(), 'agy-router-concurrency-'));
    try {
        const routerPath = pathTmp.join(__dirname, '../bin/lib/patch/router/server.js');
        const bindingsPath = pathTmp.join(__dirname, '../bin/lib/patch/router/bindings.js');
        const childScript = `
            const assert = require('assert');
            const net = require('net');
            const { startMultiAccountRouter } = require(${JSON.stringify(routerPath)});
            const bindings = require(${JSON.stringify(bindingsPath)});
            (async () => {
                const blocker = net.createServer();
                await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
                const freePort = blocker.address().port;

                const s1 = startMultiAccountRouter(freePort);
                await new Promise((r) => setTimeout(r, 150));
                assert.strictEqual(s1.listening, false, 'EADDRINUSE server must not stay listening');

                await new Promise((r) => blocker.close(r));
                const s2 = startMultiAccountRouter(freePort);
                assert.notStrictEqual(s2, s1, '_server cache must clear on EADDRINUSE so failover can re-bind');
                await new Promise((resolve, reject) => {
                    s2.once('listening', resolve);
                    s2.once('error', reject);
                    setTimeout(() => reject(new Error('failover listen timeout')), 3000);
                });
                assert.strictEqual(s2.listening, true, 'failover router bind must listen cleanly');
                await Promise.all([
                    bindings.setActiveAccount('user1@example.com'),
                    bindings.setBinding('conv-1', 'user2@example.com'),
                ]);
                process.exit(0);
            })().catch((err) => { console.error(err); process.exit(1); });
        `;
        execFileSync(process.execPath, ['-e', childScript], {
            env: { ...process.env, ANTIGRAVITY_ACCOUNTS_DIR: tmpRoot },
            stdio: 'pipe',
            timeout: 10000,
        });
        const leftovers = fsTmp.readdirSync(tmpRoot).filter((f) => f.includes('.tmp'));
        assert.deepStrictEqual(leftovers, [], 'No stale .tmp files should remain after concurrent bindings writes');
    } finally {
        fsTmp.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

// Test 4g: patchLanguageServer preserves/upgrades ROUTER_BOOT_SNIPPET cleanly across re-patching
{
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const { patchLanguageServer, unpatchLanguageServer } = require('../bin/lib/patch/patch_multi_account_ls.js');
    const tmpDist = fsTmp.mkdtempSync(pathTmp.join(osTmp.tmpdir(), 'agy-ls-patch-'));
    try {
        const legacyBoot = "try { globalThis.__agyRouterStartPromise = new Promise((r) => { r(); }); } catch (_) {}\n";
        const baseLs = [
            '"use strict";',
            "async function startLanguageServer(a) {",
            "    /* AGY_ROUTER_WAIT_START */",
            "    try { if (globalThis.__agyRouterStartPromise) await globalThis.__agyRouterStartPromise; } catch (_) {}",
            "    /* AGY_ROUTER_WAIT_END */",
            "    return a;",
            "}",
        ].join('\n');
        fsTmp.writeFileSync(pathTmp.join(tmpDist, 'languageServer.js'), legacyBoot + baseLs, 'utf8');
        patchLanguageServer(tmpDist);
        patchLanguageServer(tmpDist);
        const patched = fsTmp.readFileSync(pathTmp.join(tmpDist, 'languageServer.js'), 'utf8');
        assert.ok(patched.includes('AGY_ROUTER_BOOT_START'), 'Upgraded boot marker must be present');
        assert.ok(patched.includes('__agyRouterTakeoverTimer'), 'Takeover timer must be present after re-patch');
        assert.strictEqual(patched.split('AGY_ROUTER_BOOT_START').length - 1, 1, 'Boot snippet must appear exactly once');
        unpatchLanguageServer(tmpDist);
        const unpatched = fsTmp.readFileSync(pathTmp.join(tmpDist, 'languageServer.js'), 'utf8');
        assert.ok(!unpatched.includes('__agyRouterStartPromise'), 'Unpatch must remove boot and wait snippets');
    } finally {
        fsTmp.rmSync(tmpDist, { recursive: true, force: true });
    }
}

// Test 5: untouched when already ok
const normalPayload = JSON.stringify({ status: 'ok', currentTier: 'FREE' });
const res4 = normalizeEligibilityResponse('/v1internal:loadCodeAssist', 200, normalPayload);
assert.strictEqual(res4.modified, false);
assert.strictEqual(res4.bodyStr, normalPayload);

// Test 6: UI Flyout displays bypass notice in quota details when is_bypassed is true
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const flyoutCode = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/ui/flyout.js'), 'utf8');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(flyoutCode, sandbox);

const bypassedHtml = sandbox.window.__antigravityBuildFlyout({
    email: 'goldab.dev@gmail.com',
    tier: 'Paid Pro',
    is_bypassed: true,
    quotas: [{ family: 'gemini', window: '5h', percent: 99, label: 'Five Hour' }]
});
assert.ok(bypassedHtml.includes('Region Bypass'), 'Flyout should contain bypass indicator');
assert.ok(bypassedHtml.includes('agy-bypass-badge'), 'Flyout should contain agy-bypass-badge class');

const normalHtml = sandbox.window.__antigravityBuildFlyout({
    email: 'normal@gmail.com',
    tier: 'PRO',
    is_bypassed: false,
    quotas: [{ family: 'gemini', window: '5h', percent: 90, label: 'Five Hour' }]
});
assert.ok(!normalHtml.includes('Region Bypass'), 'Flyout should not contain bypass indicator for normal account');

const verifyHtml = sandbox.window.__antigravityBuildFlyout({
    email: 'verify@gmail.com',
    tier: 'Verify Required',
    license_status: 'verify_required',
    quotas: []
});
assert.ok(verifyHtml.includes('VERIFY'), 'Flyout should display VERIFY badge for unverified account');
assert.ok(verifyHtml.includes('Verification Required'), 'Flyout should display Verification Required warning');

// Test 7: 429 / RESOURCE_EXHAUSTED normalization keeps eligibility valid instead of signing out
for (const ep of ['/v1internal:loadCodeAssist', '/v1internal:fetchUserInfo', '/v1internal:retrieveUserQuotaSummary', '/v1internal:fetchAdminControls', '/v1alpha:fetchLicenses']) {
    const r429 = normalizeEligibilityResponse(ep, 429, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exhausted' } }));
    assert.strictEqual(r429.modified, true, `429 must normalize for ${ep}`);
    assert.strictEqual(r429.statusCode, 200, `429 must return 200 for ${ep}`);
}
});

// Test 8: isEligRpc live router retries 401/429 via healthy fallback account and stays 200 even if no fallback succeeds
test('eligibility middleware live failover stays 200 even when all accounts fail', async () => {
    const fsTmp = require('fs');
    const osTmp = require('os');
    const pathTmp = require('path');
    const http = require('http');
    const tmpAccDir = fsTmp.mkdtempSync(pathTmp.join(osTmp.tmpdir(), 'agy-elig-failover-'));
    const origAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const origHome = process.env.REAL_HOME;
    const origTest = process.env.ANTIGRAVITY_TEST;
    try {
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpAccDir;
        process.env.REAL_HOME = tmpAccDir;
        process.env.ANTIGRAVITY_TEST = '1';
        const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
        fsTmp.writeFileSync(pathTmp.join(tmpAccDir, 'primary@example.com.json'), JSON.stringify({
            email: 'primary@example.com',
            is_primary: true,
            license_status: 'ok',
            token: { access_token: 'tok-primary-bad', refresh_token: 'rt-1', expiry: futureIso },
        }));
        fsTmp.writeFileSync(pathTmp.join(tmpAccDir, 'fallback@example.com.json'), JSON.stringify({
            email: 'fallback@example.com',
            is_primary: false,
            license_status: 'ok',
            tier_type: 'Paid Pro',
            token: { access_token: 'tok-fallback-good', refresh_token: 'rt-2', expiry: futureIso },
        }));

        delete require.cache[require.resolve('../bin/lib/patch/router/server.js')];
        delete require.cache[require.resolve('../bin/lib/patch/router/accounts.js')];
        const { startMultiAccountRouter } = require('../bin/lib/patch/router/server.js');
        const seenAuths = [];
        let forceFailAll = false;
        const mockUpstream = http.createServer((req, res) => {
            seenAuths.push(req.headers.authorization || '');
            if (!forceFailAll && req.headers.authorization === 'Bearer tok-fallback-good') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ currentTier: { id: 'paid-tier' }, hasValidAuth: true, isGcpTos: true }));
                return;
            }
            res.writeHead(forceFailAll ? 429 : 401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { code: forceFailAll ? 429 : 401, message: forceFailAll ? 'Quota exhausted' : 'Invalid credentials' } }));
        });
        await new Promise(r => mockUpstream.listen(0, '127.0.0.1', r));
        const srv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            host: '127.0.0.1',
            upstreamProtocol: 'http:',
            upstreamHost: '127.0.0.1',
            upstreamPort: mockUpstream.address().port,
        });
        await new Promise(r => srv.once('listening', r));
        try {
            const resp = await new Promise((resolve, reject) => {
                const body = '{}';
                const r = http.request({
                    hostname: '127.0.0.1',
                    port: srv.address().port,
                    path: '/v1internal:loadCodeAssist',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer tok-primary-bad',
                        'Content-Length': Buffer.byteLength(body),
                    },
                }, (res) => {
                    let out = '';
                    res.on('data', c => out += c);
                    res.on('end', () => resolve({ status: res.statusCode, body: out }));
                });
                r.on('error', reject);
                r.write(body);
                r.end();
            });
            assert.strictEqual(resp.status, 200);
            const parsed = JSON.parse(resp.body);
            assert.strictEqual(parsed.hasValidAuth, true);
            assert.strictEqual(parsed.currentTier.id, 'paid-tier', 'Must retry loadCodeAssist with healthy fallback token');
            assert.ok(seenAuths.includes('Bearer tok-fallback-good'));

            // When all accounts return 401/429 (force mock to fail both), still return normalized 200 hasValidAuth:true
            seenAuths.length = 0;
            forceFailAll = true;
            const respAllFail = await new Promise((resolve, reject) => {
                const body = '{}';
                const r = http.request({
                    hostname: '127.0.0.1',
                    port: srv.address().port,
                    path: '/v1internal:fetchUserInfo',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer tok-unknown',
                        'Content-Length': Buffer.byteLength(body),
                    },
                }, (res) => {
                    let out = '';
                    res.on('data', c => out += c);
                    res.on('end', () => resolve({ status: res.statusCode, body: out }));
                });
                r.on('error', reject);
                r.write(body);
                r.end();
            });
            assert.strictEqual(respAllFail.status, 200);
            assert.strictEqual(JSON.parse(respAllFail.body).isEligible, true);
        } finally {
            srv.close();
            mockUpstream.close();
        }
        console.log('✓ All eligibility middleware and flyout integration tests passed successfully');
    } finally {
        if (origAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = origAccDir;
        if (origHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = origHome;
        if (origTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = origTest;
        fsTmp.rmSync(tmpAccDir, { recursive: true, force: true });
    }
});
