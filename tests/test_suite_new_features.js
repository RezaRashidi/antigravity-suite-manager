'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.ANTIGRAVITY_TEST = '1';

const ROOT = path.resolve(__dirname, '..');

test('patch_manifest records, upgrades, and removes App and IDE patch versions', () => {
    const pm = require(path.join(ROOT, 'bin/lib/patch/patch_manifest.js'));
    const reg = pm.loadPatchRegistry();
    assert.ok(reg.selector && reg.rtl && reg.auto_updater, 'Registry should include core and auto_updater patches');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_manifest_'));
    try {
        const outDir = path.join(tmp, 'ide', 'resources', 'app', 'out');
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'main.js'), '// main\n', 'utf8');

        assert.strictEqual(pm.isTargetPatchCurrent('ide', path.join(tmp, 'ide'), 'auto_updater'), false);
        pm.recordPatchApplied('ide', outDir, 'auto_updater');
        assert.strictEqual(pm.isTargetPatchCurrent('ide', path.join(tmp, 'ide'), 'auto_updater'), true);

        // Simulate older installed version -> must report outdated (not current)
        pm.recordPatchApplied('ide', outDir, 'auto_updater', { version: '0.1.0' });
        assert.strictEqual(pm.isTargetPatchCurrent('ide', path.join(tmp, 'ide'), 'auto_updater'), false);
        const insp = pm.inspectIdeInstallPatches(path.join(tmp, 'ide'));
        assert.strictEqual(insp.auto_updater.status, 'outdated');

        pm.removePatchRecorded('ide', outDir, 'auto_updater');
        const inspAfter = pm.inspectIdeInstallPatches(path.join(tmp, 'ide'));
        assert.strictEqual(inspAfter.auto_updater.status, 'inactive');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('oauth copyUrl login returns authUrl locally without launching real browser and copies clipboard when mocked', async () => {
    const oauth = require(path.join(ROOT, 'bin/lib/patch/router/oauth.js'));
    const { handleApiRequest } = require(path.join(ROOT, 'bin/lib/patch/router/api.js'));

    let copiedInput = null;
    let openedArgs = null;
    const sessOut = await oauth.startRemoteOAuthSession({
        remote: false,
        openBrowser: true,
        copyToClipboard: true,
        spawnSyncFn: (cmd, args, opts) => {
            copiedInput = opts.input;
            return { status: 0 };
        },
        spawnFn: (cmd, args) => {
            openedArgs = { cmd, args };
            return { unref: () => {} };
        },
    });
    assert.strictEqual(sessOut.ok, true);
    assert.strictEqual(sessOut.remote, false);
    assert.strictEqual(sessOut.clipboardCopied, true);
    assert.ok(sessOut.authUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
    const parsedState = new URL(sessOut.authUrl).searchParams.get('state') || '';
    assert.match(parsedState, /^[0-9a-f]{48}$/, 'OAuth state must be strictly hex (no trailing underscore for chat links)');
    assert.strictEqual(copiedInput, sessOut.authUrl);
    assert.ok(openedArgs && openedArgs.args[0] === sessOut.authUrl);

    let code = 0;
    let body = '';
    const waitDone = new Promise((resolve) => {
        const res = {
            setHeader: () => {},
            writeHead: (c) => { code = c; },
            end: (d) => { body = d; resolve(); },
        };
        const handled = handleApiRequest(
            { url: '/api/multi-account/login', method: 'POST', headers: {} },
            res,
            JSON.stringify({ remote: false, copyUrl: true }),
        );
        assert.strictEqual(handled, true);
    });
    await waitDone;
    assert.strictEqual(code, 200);
    const parsed = JSON.parse(body);
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.remote, false);
    assert.ok(parsed.authUrl && parsed.sessionId);
    oauth.clearRemoteOAuthSessionsForTest();
});

test('patch_auto_updater patches/unpatches App & IDE and complies with ESM out/ audit', async () => {
    const {
        patchAppAutoUpdater,
        unpatchAppAutoUpdater,
        patchIdeAutoUpdater,
        unpatchIdeAutoUpdater,
    } = require(path.join(ROOT, 'bin/lib/patch/patch_auto_updater.js'));
    const pm = require(path.join(ROOT, 'bin/lib/patch/patch_manifest.js'));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_updater_patch_'));
    try {
        // App test
        const appDist = path.join(tmp, 'app', 'dist');
        fs.mkdirSync(appDist, { recursive: true });
        fs.writeFileSync(path.join(appDist, 'utils.js'), 'async function openWin(win, url) {\n    await win.loadURL(url);\n}\n', 'utf8');

        patchAppAutoUpdater(path.join(tmp, 'app'));
        assert.ok(fs.readFileSync(path.join(appDist, 'utils.js'), 'utf8').includes('ANTIGRAVITY_SUITE_AUTO_UPDATER_START'));
        assert.ok(fs.existsSync(path.join(appDist, 'ui', 'auto_updater_ui.js')));
        assert.ok(fs.existsSync(path.join(appDist, 'router', 'updater.js')));
        assert.strictEqual(pm.readManifest('app', appDist).patches.auto_updater.version, pm.getPatchVersion('auto_updater'));

        // Idempotent second run
        patchAppAutoUpdater(path.join(tmp, 'app'));
        const startMatches = fs.readFileSync(path.join(appDist, 'utils.js'), 'utf8').match(/ANTIGRAVITY_SUITE_AUTO_UPDATER_START/g) || [];
        assert.strictEqual(startMatches.length, 1);

        unpatchAppAutoUpdater(path.join(tmp, 'app'));
        assert.ok(!fs.readFileSync(path.join(appDist, 'utils.js'), 'utf8').includes('ANTIGRAVITY_SUITE_AUTO_UPDATER_START'));
        assert.ok(!fs.existsSync(path.join(appDist, 'antigravity_auto_updater_patch.marker')));

        // IDE test + ESM check
        const ideDir = path.join(tmp, 'ide');
        const ideOut = path.join(ideDir, 'resources', 'app', 'out');
        fs.mkdirSync(ideOut, { recursive: true });
        fs.writeFileSync(path.join(ideDir, 'resources', 'app', 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
        fs.writeFileSync(path.join(ideDir, 'resources', 'app', 'product.json'), JSON.stringify({ ideVersion: '2.10.0' }), 'utf8');
        fs.writeFileSync(path.join(ideOut, 'main.js'), '// ide main\n', 'utf8');

        patchIdeAutoUpdater(ideDir);
        assert.ok(fs.readFileSync(path.join(ideOut, 'main.js'), 'utf8').includes("import './antigravity-auto-updater-main.js'"));
        assert.strictEqual(pm.isTargetPatchCurrent('ide', ideDir, 'auto_updater'), true);

        // Verify browser script in out/ has zero bare require() or bare module.exports
        const uiTxt = fs.readFileSync(path.join(ideOut, 'auto_updater_ui.js'), 'utf8');
        const strippedUi = uiTxt.replace(/if\s*\(\s*typeof\s+module\s*!==\s*['"]undefined['"]\s*&&\s*module\.exports\s*\)\s*\{\s*module\.exports\s*=[^}]*\}/g, '');
        assert.ok(!/\brequire\s*\(/.test(strippedUi));
        assert.ok(!/\bmodule\.exports\b/.test(strippedUi));

        unpatchIdeAutoUpdater(ideDir);
        assert.ok(!fs.readFileSync(path.join(ideOut, 'main.js'), 'utf8').includes('antigravity-auto-updater-main.js'));
        assert.strictEqual(pm.isTargetPatchCurrent('ide', ideDir, 'auto_updater'), false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('updater backend checks release feed, detects outdated patches, blocks remote guests, and spawns detached update', async () => {
    const updater = require(path.join(ROOT, 'bin/lib/patch/router/updater.js'));
    const { handleApiRequest } = require(path.join(ROOT, 'bin/lib/patch/router/api.js'));
    const pm = require(path.join(ROOT, 'bin/lib/patch/patch_manifest.js'));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_updater_api_'));
    const origCache = process.env.ANTIGRAVITY_CACHE_DIR;
    process.env.ANTIGRAVITY_CACHE_DIR = path.join(tmp, 'cache');
    try {
        const ideDir = path.join(tmp, 'ide');
        const ideOut = path.join(ideDir, 'resources', 'app', 'out');
        fs.mkdirSync(ideOut, { recursive: true });
        fs.writeFileSync(path.join(ideDir, 'resources', 'app', 'product.json'), JSON.stringify({ ideVersion: '2.9.0' }), 'utf8');
        pm.recordPatchApplied('ide', ideOut, 'selector', { version: '1.0.0' });

        updater.clearUpdaterCacheForTest();
        const chk = await updater.checkForUpdates({
            target: 'ide',
            installDir: ideDir,
            force: true,
            fetchTextFn: async () => '<a href="https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/stable/2.10.0-123/linux-x64/Antigravity%20IDE.tar.gz">dl</a>',
        });
        assert.strictEqual(chk.updateAvailable, true);
        assert.strictEqual(chk.currentVersion, '2.9.0');
        assert.strictEqual(chk.latestVersion, '2.10.0');
        assert.strictEqual(chk.patchUpdateAvailable, true);
        assert.ok(chk.outdatedPatches.some((p) => p.id === 'selector'));

        // Spawn mock test
        let spawned = null;
        const trig = updater.triggerDetachedUpdate({
            target: 'ide',
            mode: 'full',
            installDir: ideDir,
            spawnFn: (cmd, args) => {
                spawned = { cmd, args };
                return { unref: () => {} };
            },
        });
        assert.strictEqual(trig.ok, true);
        assert.ok(spawned && spawned.args[0].endsWith('run_detached_update.sh'));
        assert.strictEqual(spawned.args[1], 'ide');
        assert.strictEqual(spawned.args[2], 'full');

        // API remote client must be rejected with 403
        let stCode = 0;
        let outBody = '';
        handleApiRequest(
            { url: '/api/updater/check?target=ide', method: 'GET', headers: { 'x-agy-remote-client': '1' }, socket: { remoteAddress: '127.0.0.1' } },
            { setHeader: () => {}, writeHead: (c) => { stCode = c; }, end: (b) => { outBody = b; } },
            '',
        );
        assert.strictEqual(stCode, 403);
        assert.strictEqual(JSON.parse(outBody).ok, false);
    } finally {
        if (origCache === undefined) delete process.env.ANTIGRAVITY_CACHE_DIR;
        else process.env.ANTIGRAVITY_CACHE_DIR = origCache;
        updater.clearUpdaterCacheForTest();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('multi_account_ui and auto_updater_ui stay in English without non-English UI text', () => {
    const updaterUi = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
    const maUi = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'));
    assert.ok(maUi.includes('Login link copied to clipboard'));
    assert.ok(!/[\u0600-\u06FF]/.test(updaterUi), 'auto_updater_ui.js must stay purely English');
    assert.ok(!/[\u0600-\u06FF]/.test(maUi), 'multi_account_ui.js must stay purely English');
});

test('oauth HTTP callback persists account using ANTIGRAVITY_ACCOUNTS_DIR without ensureAccountsDir TypeError', async () => {
    const http = require('http');
    const tmpAccDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_oauth_acc_'));
    const origEnvDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpAccDir;

    // Clear router caches so bindings.js picks up ANTIGRAVITY_ACCOUNTS_DIR cleanly
    for (const k of Object.keys(require.cache)) {
        if (k.includes(`${path.sep}bin${path.sep}lib${path.sep}patch${path.sep}router${path.sep}`)) {
            delete require.cache[k];
        }
    }
    const oauth = require(path.join(ROOT, 'bin/lib/patch/router/oauth.js'));

    const tokenSrv = http.createServer((req, res) => {
        const payload = Buffer.from(JSON.stringify({ email: 'user1@example.com', name: 'User One', sub: 'sub-1' })).toString('base64url');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            access_token: 'mock-access-token',
            refresh_token: 'mock-refresh-token',
            expires_in: 3600,
            id_token: `eyJhbGciOiJub25lIn0.${payload}.sig`,
        }));
    });
    await new Promise((resolve) => tokenSrv.listen(0, '127.0.0.1', resolve));

    try {
        // Also verify parseOAuthCallbackInput does not treat ?state=... without code as a code
        const parsedNoCode = oauth.parseOAuthCallbackInput('?state=abc123');
        assert.strictEqual(parsedNoCode.code, '');
        assert.strictEqual(parsedNoCode.state, 'abc123');
        assert.strictEqual(parsedNoCode.hasStateParam, true);

        const sess = await oauth.startRemoteOAuthSession({
            remote: false,
            openBrowser: false,
            copyToClipboard: false,
            tokenEndpointUrl: `http://127.0.0.1:${tokenSrv.address().port}/token`,
            skipWarmup: false,
        });
        const state = new URL(sess.authUrl).searchParams.get('state');
        const cbResp = await fetch(`${sess.redirectUri}?state=${state}&iss=https://accounts.google.com&code=4/mockAuthCode_123&scope=email%20profile&authuser=0&prompt=consent`);
        const cbText = await cbResp.text();
        assert.strictEqual(cbResp.status, 200, `Expected 200 Connected, got ${cbResp.status}: ${cbText}`);
        assert.ok(cbText.includes('user1@example.com'));

        const savedPath = path.join(tmpAccDir, 'user1@example.com.json');
        assert.ok(fs.existsSync(savedPath), 'Account JSON must be saved in ACCOUNTS_DIR without throwing ensureAccountsDir TypeError');
        const savedJson = JSON.parse(fs.readFileSync(savedPath, 'utf8'));
        assert.strictEqual(savedJson.email, 'user1@example.com');
        assert.strictEqual(savedJson.token.access_token, 'mock-access-token');
    } finally {
        oauth.clearRemoteOAuthSessionsForTest();
        tokenSrv.close();
        if (origEnvDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR;
        else process.env.ANTIGRAVITY_ACCOUNTS_DIR = origEnvDir;
        for (const k of Object.keys(require.cache)) {
            if (k.includes(`${path.sep}bin${path.sep}lib${path.sep}patch${path.sep}router${path.sep}`)) {
                delete require.cache[k];
            }
        }
        fs.rmSync(tmpAccDir, { recursive: true, force: true });
    }
});

test('Free starter accounts with 403 #3501 on retrieveUserQuotaSummary recover via fetchAvailableModels and become usable Free accounts', async () => {
    const https = require('https');
    const { EventEmitter } = require('events');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_free_quota_'));
    const origAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const origHome = process.env.REAL_HOME;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpDir;
    process.env.REAL_HOME = tmpDir;

    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    const staleFreeFile = path.join(tmpDir, 'free-user@example.com.json');
    fs.writeFileSync(staleFreeFile, JSON.stringify({
        email: 'free-user@example.com',
        is_primary: false,
        tier: 'No License',
        plan: 'Unknown',
        license_status: 'no_license',
        license_message: 'Subscription Required',
        unhealthy_at: new Date().toISOString(),
        unhealthy_until: futureIso,
        token: { access_token: 'tok-free-1', refresh_token: 'rt-free-1', expiry: futureIso },
    }, null, 2));

    for (const k of Object.keys(require.cache)) {
        if (k.includes(`${path.sep}bin${path.sep}lib${path.sep}patch${path.sep}`)) {
            delete require.cache[k];
        }
    }

    const origHttpsRequest = https.request;
    let mockMode = 'free_ok';
    let httpsHitCount = 0;
    let oauthAttempt = 0;
    https.request = (opts, cb) => {
        httpsHitCount += 1;
        const req = new EventEmitter();
        let reqBody = '';
        req.write = (ch) => { reqBody += String(ch || ''); };
        req.end = () => {
            const res = new EventEmitter();
            res.setEncoding = () => {};
            let code = 200;
            let bodyObj = {};
            const reqHost = String(opts.hostname || opts.host || '');
            const reqPath = String(opts.path || '');
            if (reqHost.includes('oauth2.googleapis.com')) {
                oauthAttempt += 1;
                if (mockMode === 'oauth_transient_then_401') {
                    if (reqBody.includes('1071006060591')) {
                        process.nextTick(() => {
                            req.emit('error', new Error('socket hang up'));
                        });
                        return;
                    }
                    code = 401;
                    bodyObj = { error: 'unauthorized_client', error_description: 'Unauthorized' };
                } else {
                    code = 200;
                    bodyObj = { access_token: `tok-refreshed-${oauthAttempt}`, expires_in: 3600 };
                }
            } else if (reqPath.includes('retrieveUserQuotaSummary')) {
                if (mockMode === 'quota_401_then_200') {
                    const authHdr = String(opts.headers?.Authorization || '');
                    if (authHdr.includes('tok-refreshed-')) {
                        code = 200;
                        bodyObj = { groups: [{ displayName: 'Gemini Pro', buckets: [{ window: '5h', remainingFraction: 0.92 }] }] };
                    } else {
                        code = 401;
                        bodyObj = { error: { code: 401, status: 'UNAUTHENTICATED' } };
                    }
                } else if (mockMode === 'quota_200_with_lca_verify') {
                    code = 200;
                    bodyObj = { groups: [{ displayName: 'Gemini Pro', buckets: [{ window: '5h', remainingFraction: 0.85 }] }] };
                } else {
                    code = 403;
                    bodyObj = mockMode === 'verify'
                        ? { error: { code: 403, message: 'Verify your account to continue.', details: [{ metadata: { validation_url: 'https://accounts.google.com/verify' } }] } }
                        : { error: { code: 403, message: 'You do not have a valid license of this product. (#3501)', status: 'PERMISSION_DENIED' } };
                }
            } else if (reqPath.includes('loadCodeAssist')) {
                if (mockMode === 'lca_network_error') {
                    process.nextTick(() => {
                        req.emit('error', new Error('network timeout'));
                    });
                    return;
                }
                code = 200;
                if (mockMode === 'lca_verify' || mockMode === 'quota_200_with_lca_verify') {
                    bodyObj = {
                        ineligibleTiers: [{
                            reasonCode: 'VALIDATION_REQUIRED',
                            reasonMessage: 'Your current account is not eligible for Antigravity. Verify your account to continue.',
                            validationErrorMessage: 'Verify your account to continue.',
                            validationUrl: 'https://accounts.google.com/v3/signin/continue?plt=mock123',
                        }],
                    };
                } else if (mockMode === 'geo_ineligible') {
                    bodyObj = {
                        ineligibleTiers: [{
                            reasonCode: 'UNSUPPORTED_LOCATION',
                            reasonMessage: 'Your current account is not eligible for Antigravity, because it is not currently available in your location.',
                            tierId: 'free-tier',
                        }],
                        paidTier: {
                            id: 'free-tier',
                            name: 'Antigravity Starter Quota',
                            upgradeSubscriptionText: 'This account is ineligible for higher rate limits through a Google AI plan at this time.',
                            upgradeSubscriptionUri: 'https://antigravity.google/docs/faq#why-am-i-ineligible-for-a-google-one-ai-plan',
                        },
                    };
                } else {
                    bodyObj = { currentTier: { id: 'free-tier', name: 'Antigravity' } };
                }
            } else if (reqPath.includes('fetchAvailableModels')) {
                if (mockMode === 'empty_models') {
                    code = 200;
                    bodyObj = { models: {} };
                } else {
                    code = 200;
                    bodyObj = {
                        models: {
                            'gemini-4-hydrogen-high': {
                                displayName: 'Gemini 4 Hydrogen (High)',
                                quotaInfo: { remainingFraction: 0.87, resetTime: '2026-12-15T12:00:00Z' },
                            },
                            'gemini-3-flash': {
                                displayName: 'Gemini 3 Flash',
                                quotaInfo: { remainingFraction: 0.87, resetTime: '2026-12-15T12:00:00Z' },
                            },
                            'tab_flash_lite_preview': {
                                quotaInfo: { remainingFraction: 1 },
                            },
                            'gemini-4-carbon-disabled': {
                                displayName: 'Gemini 4 Carbon',
                                disabled: true,
                                tagTitle: 'Paid Pro',
                                tagDescription: 'Available on paid Google AI Pro and Ultra plans.',
                            },
                        },
                    };
                }
            }
            res.statusCode = code;
            process.nextTick(() => {
                cb(res);
                res.emit('data', JSON.stringify(bodyObj));
                res.emit('end');
            });
        };
        return req;
    };

    try {
        const telemetry = require(path.join(ROOT, 'bin/lib/patch/router/telemetry.js'));
        const { isAccountHealthy, loadAllAccounts } = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        const router = require(path.join(ROOT, 'bin/lib/patch/multi_account_router.js'));

        // 1. parseModelsToQuotaBuckets uses primary model fraction (87%), ignoring tab_* 100%
        const buckets = telemetry.parseModelsToQuotaBuckets({
            'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 0.87, resetTime: '2026-12-15T12:00:00Z' } },
            'tab_flash_lite_preview': { quotaInfo: { remainingFraction: 1 } },
        });
        assert.strictEqual(buckets.length, 1);
        assert.strictEqual(buckets[0].family, 'gemini');
        assert.strictEqual(buckets[0].percent, 87);

        // 2. refreshQuotasAsync recovers stale no_license Free account into healthy FREE account
        await router.refreshQuotasAsync(true, 'free-user@example.com');
        const reloaded = loadAllAccounts()['free-user@example.com'];
        assert.strictEqual(reloaded.license_status, 'ok');
        assert.strictEqual(reloaded.tier_type, 'Free');
        assert.strictEqual(reloaded.tier, 'FREE');
        assert.strictEqual(reloaded.plan, 'Free');
        assert.strictEqual(isAccountHealthy(reloaded), true);
        assert.strictEqual(reloaded.quotas[0].percent, 87);

        // 3. Truly empty-models account with 403 #3501 stays no_license
        mockMode = 'empty_models';
        const emptyRes = await telemetry.fetchDirectAccountQuotas({
            email: 'empty-user@example.com',
            token: { access_token: 'tok-empty', refresh_token: 'rt-empty', expiry: futureIso },
        }, true);
        assert.strictEqual(emptyRes.status, 'no_license');

        // 4. verify_required 403 is never overridden by fetchAvailableModels
        mockMode = 'verify';
        const verRes = await telemetry.fetchDirectAccountQuotas({
            email: 'ver-user@example.com',
            token: { access_token: 'tok-ver', refresh_token: 'rt-ver', expiry: futureIso },
        }, true);
        assert.strictEqual(verRes.status, 'verify_required');

        // 5. Region-restricted UNSUPPORTED_LOCATION + Google AI plan ineligible notice
        const geoFile = path.join(tmpDir, 'geo-user@example.com.json');
        fs.writeFileSync(geoFile, JSON.stringify({
            email: 'geo-user@example.com',
            is_primary: false,
            license_status: 'no_license',
            token: { access_token: 'tok-geo', refresh_token: 'rt-geo', expiry: futureIso },
        }, null, 2));
        mockMode = 'geo_ineligible';
        await router.refreshQuotasAsync(true, 'geo-user@example.com');
        const geoAcc = loadAllAccounts()['geo-user@example.com'];
        assert.strictEqual(geoAcc.license_status, 'ok');
        assert.strictEqual(geoAcc.tier, 'FREE');
        assert.strictEqual(geoAcc.is_bypassed, true, 'UNSUPPORTED_LOCATION must auto-enable Region Bypass');
        assert.ok(geoAcc.plan_notice.includes('ineligible for higher rate limits'));
        assert.ok(geoAcc.plan_notice_url.includes('why-am-i-ineligible'));

        // Verify flyout.js renders plan notice, Learn more link, and Region Bypass badge
        const vm = require('vm');
        const winCtx = { window: {}, URL };
        winCtx.window = winCtx;
        vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8'), winCtx);
        const flyHtml = winCtx.__antigravityBuildFlyout(geoAcc);
        assert.ok(flyHtml.includes('Region Bypass'));
        assert.ok(flyHtml.includes('Google AI Plan Ineligible'));
        assert.ok(flyHtml.includes('This account is ineligible for higher rate limits through a Google AI plan at this time.'));
        assert.ok(flyHtml.includes('why-am-i-ineligible'));

        // 6. loadCodeAssist VALIDATION_REQUIRED is detected on hover/quota refresh even if fetchAvailableModels returns 200
        const verLcaFile = path.join(tmpDir, 'lca-verify@example.com.json');
        fs.writeFileSync(verLcaFile, JSON.stringify({
            email: 'lca-verify@example.com',
            is_primary: false,
            license_status: 'ok',
            token: { access_token: 'tok-lca-v', refresh_token: 'rt-lca-v', expiry: futureIso },
        }, null, 2));
        mockMode = 'lca_verify';
        await router.refreshQuotasAsync(true, 'lca-verify@example.com');
        const lcaVerAcc = loadAllAccounts()['lca-verify@example.com'];
        assert.strictEqual(lcaVerAcc.license_status, 'verify_required');
        assert.strictEqual(lcaVerAcc.tier, 'Verify Required');
        assert.strictEqual(lcaVerAcc.verify_url, 'https://accounts.google.com/v3/signin/continue?plt=mock123');
        assert.strictEqual(isAccountHealthy(lcaVerAcc), false);

        const verFlyHtml = winCtx.__antigravityBuildFlyout({ ...lcaVerAcc, _isUpdating: true });
        assert.ok(verFlyHtml.includes('agy-spin-icon'));
        assert.ok(verFlyHtml.includes('<svg ') && verFlyHtml.includes('M480-160q-134 0-227-93'), 'Flyout refresh icon must use browser-style SVG');
        assert.ok(!verFlyHtml.includes('Updating status & quota...'), 'Spinner should render cleanly without noisy updating text');
        assert.ok(verFlyHtml.includes('Verify Account ↗'));
        assert.ok(verFlyHtml.includes('https://accounts.google.com/v3/signin/continue?plt=mock123'));
        assert.ok(verFlyHtml.includes('agy-flyout-copy-email'), 'Flyout must include icon-only Copy Email button');
        assert.ok(verFlyHtml.includes('agy-flyout-refresh-btn'), 'Flyout must include icon-only Refresh button');
        assert.ok(!verFlyHtml.includes('>Copy Email<'), 'Copy email button must be icon-only without words');

        const maUiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'));
        const flyoutSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8');
        const vpnSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/vpn_banner.js'), 'utf8');
        const stylesCss = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
        assert.ok(stylesCss.includes('@keyframes agy-spin') && stylesCss.includes('.agy-spin-icon') && stylesCss.includes('.agy-refresh-icon'));
        assert.ok(stylesCss.includes('.agy-flyout-refresh-btn') && stylesCss.includes('.agy-flyout-copy-email'));
        assert.ok(maUiSrc.includes('agy-spin-icon') && maUiSrc.includes('buildRefreshSvgEl') && maUiSrc.includes('HOVER_REFRESH_COOLDOWN_MS = 30 * 1000'));
        assert.ok(!maUiSrc.includes('agy-item-refresh-btn') && !maUiSrc.includes("id: 'agy-acc-ref'"), 'Refresh button must live inside Account Details flyout, not account rows or footer');
        assert.ok(maUiSrc.includes('agy-flyout-refresh-btn'), 'Flyout click handler must trigger per-account refresh');
        assert.ok(maUiSrc.includes('agy-flyout-copy-email'), 'Flyout click handler must copy account email');
        assert.strictEqual(/[\u0600-\u06FF]/.test(maUiSrc + flyoutSrc + vpnSrc), false, 'Account & proxy UI files must remain strictly English');
        assert.ok(maUiSrc.includes("params.push('force=1')"));

        // 7. Non-forced refresh within 30s skips network per-account; forced refresh runs immediately; global __all__ does not block distinct unrefreshed account hover
        await router.refreshQuotasAsync(false, null);
        const hitsAfterAll = httpsHitCount;
        await router.refreshQuotasAsync(false, 'lca-verify@example.com');
        assert.strictEqual(httpsHitCount, hitsAfterAll, 'Non-forced hover refresh within 30s must be throttled for same account');
        const hitsBeforeForce = httpsHitCount;
        await router.refreshQuotasAsync(true, 'lca-verify@example.com');
        assert.ok(httpsHitCount > hitsBeforeForce, 'Forced refresh (button click) must hit upstream immediately');

        // 7b. OAuth 401 unauthorized_client on fallback client after network glitch must NOT trigger false invalid_grant/auth_failed
        const oauthMod = require(path.join(ROOT, 'bin/lib/patch/router/oauth.js'));
        mockMode = 'oauth_transient_then_401';
        const raceAcc = {
            email: 'oauth-race@example.com',
            client_id: '1071006060591-tm.apps.googleusercontent.com',
            license_status: 'ok',
            token: { access_token: 'tok-stale', refresh_token: 'rt-race-123', expiry: new Date(Date.now() - 60000).toISOString() },
        };
        const oauthRes = await oauthMod.refreshGoogleToken(raceAcc, true);
        assert.strictEqual(oauthRes, 'tok-stale', 'Transient preferred failure + fallback 401 unauthorized_client must keep token instead of returning null');
        assert.notStrictEqual(raceAcc._oauthError, 'invalid_grant', 'Must NEVER misclassify unauthorized_client as invalid_grant');

        // 7c. HTTP 401 on retrieveUserQuotaSummary retries after forced OAuth refresh instead of immediately marking auth_failed
        mockMode = 'quota_401_then_200';
        const staleQuotaAcc = {
            email: 'stale-401@example.com',
            client_id: '1071006060591-tm.apps.googleusercontent.com',
            license_status: 'ok',
            token: { access_token: 'tok-expired-early', refresh_token: 'rt-401-ok', expiry: futureIso },
        };
        const q401Res = await telemetry.fetchDirectAccountQuotas(staleQuotaAcc, true);
        assert.strictEqual(q401Res.status, 'ok', 'HTTP 401 with working refresh_token must recover via forced OAuth refresh');
        assert.strictEqual(q401Res.buckets[0].percent, 92);

        // 7d. HTTP 200 OK from retrieveUserQuotaSummary must NOT be overwritten to verify_required by loadCodeAssist ineligibleTiers
        mockMode = 'quota_200_with_lca_verify';
        const okVsLca = await telemetry.fetchDirectAccountQuotas({
            email: 'ok-200@example.com',
            license_status: 'ok',
            token: { access_token: 'tok-ok-200', refresh_token: 'rt-ok-200', expiry: futureIso },
        }, true);
        assert.strictEqual(okVsLca.status, 'ok', 'Working 200 retrieveUserQuotaSummary account must NOT be wiped to verify_required');
        assert.strictEqual(okVsLca.buckets[0].percent, 85);

        // 7e. loadCodeAssist network timeout/null must NOT flip verify_required account to ok/FREE even if fetchAvailableModels returns models
        mockMode = 'lca_network_error';
        const lcaNullKeep = await telemetry.fetchDirectAccountQuotas({
            email: 'lca-verify@example.com',
            license_status: 'verify_required',
            license_message: 'Verify your account to continue.',
            verify_url: 'https://accounts.google.com/v3/signin/continue?plt=mock123',
            token: { access_token: 'tok-lca-v', refresh_token: 'rt-lca-v', expiry: futureIso },
        }, true);
        assert.strictEqual(lcaNullKeep.status, 'verify_required', 'loadCodeAssist timeout/null must preserve verify_required status');
        assert.strictEqual(loadAllAccounts()['lca-verify@example.com'].license_status, 'verify_required', 'verify_required must remain persisted on disk when loadCodeAssist fails');

        // 7f. Default verify_required / auth_failed must NOT set unhealthy_until or auto-clear blindly in isAccountHealthy()
        const accountsMod = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        accountsMod.markAccountUnhealthy('lca-verify@example.com', 'verify_required', 'Verify required');
        const verifyDiskAfterDefaultMark = JSON.parse(fs.readFileSync(verLcaFile, 'utf8'));
        assert.strictEqual(verifyDiskAfterDefaultMark.unhealthy_until, undefined, 'Persistent verify_required must not set auto-expiry timestamp');
        assert.strictEqual(isAccountHealthy(verifyDiskAfterDefaultMark), false);

        // 7g. VALIDATION_REQUIRED without validationUrl must NEVER be treated as geo-block by eligibility middleware
        const eligMod = require(path.join(ROOT, 'bin/lib/patch/router/eligibility_middleware.js'));
        assert.strictEqual(
            eligMod.isGeoOrRegionBlockedTier({ reasonCode: 'VALIDATION_REQUIRED', reasonMessage: 'Account is not eligible until verified', validationUrl: '' }),
            false,
            'VALIDATION_REQUIRED without validationUrl must never mask as Region Bypass'
        );

        // 7h. loadAllAccountsWithQuotasSync reflects disk verify_required updates onto _quotaCache AND single-account refresh does not clobber sibling cache entry
        mockMode = 'free_ok';
        await router.refreshQuotasAsync(true, 'free-user@example.com');
        const otherCacheEntry = telemetry._quotaCache.accounts.find((a) => a.email === 'free-user@example.com');
        assert.ok(otherCacheEntry);
        otherCacheEntry.plan = 'Marker Sibling Plan';
        await router.refreshQuotasAsync(true, 'geo-user@example.com');
        const siblingAfterSingleRefresh = telemetry._quotaCache.accounts.find((a) => a.email === 'free-user@example.com');
        assert.strictEqual(siblingAfterSingleRefresh?.plan, 'Marker Sibling Plan', 'Single-account refresh must merge only target into _quotaCache without clobbering sibling');
        // Mutate free-user on disk to verify_required and ensure loadAllAccountsWithQuotasSync propagates it into _quotaCache
        accountsMod.markAccountUnhealthy('free-user@example.com', 'verify_required', 'Needs verification', undefined, loadAllAccounts()['free-user@example.com'], { persist: true, verifyUrl: 'https://accounts.google.com/v3/signin/disk-sync' });
        const syncedList = router.loadAllAccountsWithQuotasSync();
        const syncedFree = syncedList.find((a) => a.email === 'free-user@example.com');
        assert.strictEqual(syncedFree?.license_status, 'verify_required', 'loadAllAccountsWithQuotasSync must reflect disk verify_required immediately');
        assert.strictEqual(syncedFree?.verify_url, 'https://accounts.google.com/v3/signin/disk-sync');
        assert.strictEqual(syncedFree?.quotas?.length, 0);

        // 8. Model catalog cache must NOT leak exhausted quotaInfo (remainingFraction: 0) across accounts
        const serverMod = require(path.join(ROOT, 'bin/lib/patch/router/server.js'));
        serverMod.updateModelCatalogCache({
            'claude-opus-5-5-high': {
                displayName: 'Claude Opus 5.5 (High)',
                recommended: true,
                quotaInfo: { remainingFraction: 0, resetTime: '2099-12-08T19:26:25Z' },
            },
        });
        const mergedOther = JSON.parse(serverMod.mergeModelCatalogResponse(JSON.stringify({
            models: {
                'gemini-3-flash': { displayName: 'Gemini 3 Flash', recommended: true, quotaInfo: { remainingFraction: 1 } },
            },
        }), { isPaidAccount: true, isFallback: true }));
        assert.ok(mergedOther.models['claude-opus-5-5-high'], 'Missing model metadata should still be restored');
        assert.strictEqual(mergedOther.models['claude-opus-5-5-high'].quotaInfo, undefined, 'Cached catalog entry must strip exhausted per-account quotaInfo');

        // 8b. Paid Pro accounts expose canonical Orchestrator (MODEL_PLACEHOLDER_M667) + roles without resurrecting dead legacy variants
        serverMod.updateModelCatalogCache({
            'gemini-pro-orchestrator-neon': { displayName: 'Orchestrator (Neon)', recommended: true },
        }, null, { skipLegacyOrchestrator: true });
        const paidLiveWithOrch = JSON.parse(serverMod.mergeModelCatalogResponse(JSON.stringify({
            models: {
                'gemini-4-neon-high': { displayName: 'Gemini 4 Neon', recommended: true },
                'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', recommended: true },
            },
            agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-hydrogen-high'] }] }],
        }), { isPaidAccount: true, isFallback: false }));
        assert.ok(paidLiveWithOrch.models['gemini-pro-orchestrator'], 'Paid Pro catalog must expose canonical gemini-pro-orchestrator');
        assert.strictEqual(paidLiveWithOrch.models['gemini-pro-orchestrator'].model, 'MODEL_PLACEHOLDER_M667');
        assert.ok(paidLiveWithOrch.agentModelSorts[0].groups[0].modelIds.includes('gemini-pro-orchestrator'), 'Recommended sort must include gemini-pro-orchestrator for Orchestrator dropdown item');
        assert.strictEqual(paidLiveWithOrch.models['gemini-pro-orchestrator-neon'], undefined, 'Dead legacy orchestrator variant must stay excluded');
        const expCat = require(path.join(ROOT, 'bin/lib/patch/experiments_catalog.js'));
        assert.strictEqual(expCat.getDefaultFlags()['enable-orchestrator-model-selection'], true, 'Orchestrator model selection flag must default to enabled');
        const expRouterMod = require(path.join(ROOT, 'bin/lib/patch/router/experiments.js'));
        const mergedExp = JSON.parse(expRouterMod.mergeRpcExperimentsResponse('{}', '/v1internal:listExperiments'));
        assert.strictEqual(mergedExp.flags.find((f) => f.name === 'enable-orchestrator-model-selection')?.boolValue, true);
        assert.ok(mergedExp.flags.find((f) => f.name === 'orchestrator-model-roles')?.stringValue?.includes('gemini-4-neon'), 'listExperiments must guarantee orchestrator-model-roles');

        // 9. Switching accounts on Hub clears stale remainingFraction: 0 in Redux userStatus & selects non-exhausted fallback
        const dispatches = [];
        let quotaSummaryCalled = 0;
        let cloudGetModelsCalled = 0;
        const futureSec = BigInt(Math.floor((Date.now() + 3600 * 1000) / 1000));
        const staleStatus = {
            email: 'user1@example.com',
            cascadeModelConfigData: {
                clientModelConfigs: [
                    { label: 'Claude Opus 5.5 (High)', modelOrAlias: { choice: { case: 'model', value: 'claude-opus-5-5-high' } }, quotaInfo: { remainingFraction: 0, resetTime: { seconds: futureSec, nanos: 0 } } },
                    { label: 'Gemini 3.1 Pro (High)', modelOrAlias: { choice: { case: 'model', value: 'gemini-3-1-pro-high' } }, quotaInfo: { remainingFraction: 0, resetTime: { seconds: futureSec, nanos: 0 } } },
                    { label: 'Gemini 3 Flash', modelOrAlias: { choice: { case: 'model', value: 'gemini-3-flash' } }, quotaInfo: { remainingFraction: 1 } },
                ],
            },
        };
        const fakeStore = {
            getState: () => ({ userStatus: staleStatus }),
            dispatch: (action) => dispatches.push(action),
        };
        const fakeClient = {
            getUserStatus: async () => ({ userStatus: JSON.parse(JSON.stringify(staleStatus, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))) }),
            retrieveUserQuotaSummary: async () => { quotaSummaryCalled++; return { groups: [] }; },
        };
        const fakeCloudCode = {
            getAvailableModels: async () => { cloudGetModelsCalled++; return { models: {} }; },
            loadCodeAssist: async () => ({}),
        };
        const listeners = {};
        let clickedItem = null;
        const mountWin = {
            __APP_CONFIG__: { csrfToken: '' },
            __AGY_ROUTER_HOST__: 'http://127.0.0.1:41999',
            addEventListener: (ev, fn) => { listeners[ev] = fn; },
            dispatchEvent: () => {},
            location: { href: 'http://127.0.0.1:35141/' },
        };
        mountWin.window = mountWin;
        const fakeDoc = {
            readyState: 'complete',
            activeElement: null,
            body: { firstElementChild: { __reactFiber$test: { memoizedProps: { store: fakeStore, value: fakeClient }, child: { memoizedProps: { value: fakeCloudCode } } } } },
            getElementById: () => mountWin.document.body,
            querySelector: () => null,
            querySelectorAll: (sel) => {
                if (sel === '[data-testid="model-selector-trigger"]') {
                    return [{ textContent: 'Claude Opus 5.5 (High)', closest: () => null, click: () => {} }];
                }
                if (sel.includes('menuitem')) {
                    return [
                        { textContent: 'Claude Opus 5.5 (High)', click: () => { clickedItem = 'Claude Opus 5.5 (High)'; } },
                        { textContent: 'Gemini 3 Flash', click: () => { clickedItem = 'Gemini 3 Flash'; } },
                    ];
                }
                return [];
            },
            addEventListener: () => {},
            dispatchEvent: () => {},
        };
        mountWin.document = fakeDoc;
        const mountCtx = {
            window: mountWin,
            document: fakeDoc,
            CustomEvent: function (t, o) { this.type = t; this.detail = o?.detail; },
            KeyboardEvent: function (t, o) { this.type = t; this.key = o?.key; },
            fetch: async () => ({ ok: true, json: async () => ({}) }),
            console,
            setTimeout,
            clearTimeout,
            BigInt,
        };
        vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/mount.js'), 'utf8'), mountCtx);

        // Switch to healthy Account B (Claude 100%, Gemini Pro 87%)
        await mountWin.__antigravityRefreshModels({
            email: 'user2@example.com',
            cascadeId: 'cid-switch-1',
            account: {
                email: 'user2@example.com',
                license_status: 'ok',
                quotas: [
                    { family: 'claude', label: 'Claude', percent: 100 },
                    { family: 'gemini', label: 'Gemini Pro', percent: 87 },
                ],
            },
        });
        assert.ok(quotaSummaryCalled >= 1, 'retrieveUserQuotaSummary({ forceRefresh: true }) must run on account switch');
        assert.ok(cloudGetModelsCalled >= 1, 'cloudCodeService.getAvailableModels() must run when present on fiber');
        assert.ok(dispatches.some(a => a.type === 'modelQuotaApi/resetApiState'), 'RTK Query modelQuotaApi cache must reset on switch');
        const userStatusAction = dispatches.find(a => a.type === 'userStatus/setUserStatus');
        assert.ok(userStatusAction, 'Must dispatch userStatus/setUserStatus with reconciled quotas');
        const updatedCfgs = userStatusAction.payload.cascadeModelConfigData.clientModelConfigs;
        assert.strictEqual(updatedCfgs[0].quotaInfo.remainingFraction, 1, 'Claude 0% must clear to 100% for healthy Account B');
        assert.strictEqual(updatedCfgs[0].quotaInfo.resetTime, undefined, 'Stale resetTime must be cleared once fraction > 0');
        assert.strictEqual(updatedCfgs[1].quotaInfo.remainingFraction, 0.87, 'Gemini Pro must reflect Account B 87%');

        // Switch to Account C where Claude IS exhausted (0%) while Gemini Flash is 100%, then verify __antigravitySelectModel avoids exhausted Claude
        const futureIsoTomorrow = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
        const exhaustedConfigs = mountWin.__antigravityReconcileQuota(staleStatus.cascadeModelConfigData.clientModelConfigs, {
            email: 'user3@example.com',
            license_status: 'ok',
            quotas: [
                { family: 'claude', label: 'Claude', percent: 0, reset_time: futureIsoTomorrow },
                { family: 'gemini', label: 'Gemini Flash', percent: 100 },
            ],
        });
        assert.strictEqual(exhaustedConfigs[0].quotaInfo.remainingFraction, 0, 'Genuinely exhausted Claude on target account stays 0%');
        assert.strictEqual(exhaustedConfigs[2].quotaInfo.remainingFraction, 1);
        const pickedFallback = await mountWin.__antigravitySelectModel('Claude Opus 5.5 (High)', exhaustedConfigs);
        assert.strictEqual(clickedItem, 'Gemini 3 Flash', '__antigravitySelectModel must fall back from exhausted model to available Flash');
        assert.ok(pickedFallback);
    } finally {
        https.request = origHttpsRequest;
        if (origAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR;
        else process.env.ANTIGRAVITY_ACCOUNTS_DIR = origAccDir;
        if (origHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = origHome;
        for (const k of Object.keys(require.cache)) {
            if (k.includes(`${path.sep}bin${path.sep}lib${path.sep}patch${path.sep}`)) {
                delete require.cache[k];
            }
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
