const assert = require('assert');
const { isEligibilityRpc, normalizeEligibilityResponse } = require('../bin/lib/patch/router/eligibility_middleware.js');

// Test 1: URL detection
assert.strictEqual(isEligibilityRpc('/v1internal:loadCodeAssist'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:fetchUserInfo'), true);
assert.strictEqual(isEligibilityRpc('/v1alpha/userInfo'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:retrieveUserQuotaSummary'), true);
assert.strictEqual(isEligibilityRpc('/v1internal:onboardUser'), true);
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

const resAdmin = normalizeEligibilityResponse('/v1internal:fetchAdminControls', 403, rawQuotaError);
assert.strictEqual(resAdmin.modified, true);
assert.strictEqual(resAdmin.statusCode, 200);
assert.strictEqual(JSON.parse(resAdmin.bodyStr).adminControlsApplicable, false);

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
            'function getBaseUrl(t){return NBo({cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")});}\n'
        );
        patchIdeMultiAccount(tmpIde);
        const patched = fsTmp.readFileSync(pathTmp.join(outDir, 'main.js'), 'utf8');
        assert.ok(patched.includes('AGY_CLOUDCODE_DAILY') && patched.includes('AGY_CLOUDCODE_PROD'));
        assert.ok(patched.includes('AGY_CLOUDCODE_OVERRIDE') && patched.includes('__agyResolveCloudCodeUrl'));
        assert.ok(!patched.includes('"https://daily-cloudcode-pa.googleapis.com"'));
        assert.ok(!patched.includes('"https://cloudcode-pa.googleapis.com"'));
        unpatchIdeMultiAccount(tmpIde);
        const restored = fsTmp.readFileSync(pathTmp.join(outDir, 'main.js'), 'utf8');
        assert.ok(restored.includes('"https://daily-cloudcode-pa.googleapis.com"'));
        assert.ok(restored.includes('"https://cloudcode-pa.googleapis.com"'));
        assert.ok(restored.includes('cloudCodeUrlOverride:this._configurationService.getValue("jetski.cloudCodeUrl")'));
        assert.ok(!restored.includes('AGY_CLOUDCODE_'));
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

console.log('✓ All eligibility middleware and flyout integration tests passed successfully');
