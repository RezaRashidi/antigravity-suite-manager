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
    const updaterUi = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'), 'utf8');
    const maUi = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'), 'utf8');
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
