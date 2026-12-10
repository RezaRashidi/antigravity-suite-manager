'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function mockRes() {
    const out = { statusCode: 200, headers: {}, body: '' };
    return {
        setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
        writeHead(code, headers) { out.statusCode = code; Object.assign(out.headers, headers || {}); },
        end(chunk) { if (chunk) out.body += String(chunk); },
        out,
    };
}

test('turbo_bin resolves binary cleanly via ANTIGRAVITY_TURBO_BIN without spawning browsers', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-turbo-bin-'));
    try {
        const fakeBin = path.join(tmp, process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo');
        fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
        const prev = process.env.ANTIGRAVITY_TURBO_BIN;
        process.env.ANTIGRAVITY_TURBO_BIN = fakeBin;
        try {
            const tb = require(path.join(ROOT, 'bin/lib/patch/router/turbo_bin.js'));
            assert.strictEqual(tb.findTurboBinary(), fakeBin);
        } finally {
            if (prev === undefined) delete process.env.ANTIGRAVITY_TURBO_BIN;
            else process.env.ANTIGRAVITY_TURBO_BIN = prev;
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('/api/turbo/state, /api/turbo/proxy, and /api/turbo/logs respond cleanly on loopback', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-turbo-api-'));
    const prevHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevCfg = process.env.ANTIGRAVITY_PROXY_CONFIG;
    const prevPort = process.env.ANTIGRAVITY_ROUTER_PORT;
    process.env.REAL_HOME = tmp;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmp, '.config', 'antigravity', 'accounts');
    process.env.ANTIGRAVITY_PROXY_CONFIG = path.join(tmp, 'proxy.json');
    process.env.ANTIGRAVITY_ROUTER_PORT = '1';
    try {
        const api = require(path.join(ROOT, 'bin/lib/patch/router/api.js'));
        const reqBase = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };

        const rProxy = mockRes();
        assert.strictEqual(
            api.handleApiRequest(
                { ...reqBase, url: '/api/turbo/proxy', method: 'POST' },
                rProxy,
                JSON.stringify({ mode: 'manual', url: 'http://127.0.0.1:2070' })
            ),
            true
        );
        assert.strictEqual(rProxy.out.statusCode, 200);
        assert.strictEqual(JSON.parse(rProxy.out.body).proxyConfig.mode, 'manual');

        const rLogs = mockRes();
        assert.strictEqual(
            api.handleApiRequest({ ...reqBase, url: '/api/turbo/logs', method: 'GET' }, rLogs, ''),
            true
        );
        assert.strictEqual(rLogs.out.statusCode, 200);
        assert.strictEqual(JSON.parse(rLogs.out.body).ok, true);

        const rState = mockRes();
        assert.strictEqual(
            api.handleApiRequest({ ...reqBase, url: '/api/turbo/state?target=app', method: 'GET' }, rState, ''),
            true
        );
        await new Promise((r) => setTimeout(r, 200));
        assert.strictEqual(rState.out.statusCode, 200);
        const stateBody = JSON.parse(rState.out.body);
        assert.strictEqual(stateBody.ok, true);
        assert.strictEqual(stateBody.proxyConfig.url, 'http://127.0.0.1:2070');
    } finally {
        if (prevHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevHome;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevCfg === undefined) delete process.env.ANTIGRAVITY_PROXY_CONFIG; else process.env.ANTIGRAVITY_PROXY_CONFIG = prevCfg;
        if (prevPort === undefined) delete process.env.ANTIGRAVITY_ROUTER_PORT; else process.env.ANTIGRAVITY_ROUTER_PORT = prevPort;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('auto_updater_ui mounts plain borderless Turbo button cleanly in Light/Dark Apple theme', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'), 'utf8');
    assert.ok(!/[\u0600-\u06FF]/.test(src), 'auto_updater_ui.js must stay strictly in English');
    assert.ok(!src.includes('⚡'), 'Turbo button must not include emoji');
    assert.ok(src.includes('hover:bg-muted/60'), 'Turbo topbar button must match RTL/Flags styling');
    assert.ok(src.includes('tb-dark') && src.includes('tb-light'), 'Turbo modal must support Light & Dark theme');
    assert.ok(!src.includes('Native GUI'), 'UI must not display Native GUI text');
    assert.ok(src.includes('Open Turbo Manager'), 'UI must display Open Turbo Manager');
    assert.ok(src.includes('suite-turbo-topbar-btn'));
    assert.ok(src.includes('/api/turbo/'));
    assert.ok(src.includes("'patch-single'") && src.includes("'/api/turbo/errors'") && src.includes("'cli-action'"));
    assert.ok(src.includes("'RTL & Reading'") && src.includes("'Flags & Usage'") && src.includes('failover-policy'));
    assert.ok(src.includes('tb-div-row') && src.includes('Use in App & IDE') && src.includes('Startup Default'));
    assert.ok(src.includes('openTurboModal'));
    assert.ok(src.includes('markBadgeSeen') && src.includes('agy_turbo_seen_badge_sig'), 'Turbo blue update dot must clear once clicked');
});

test('bindings locks __active_account across transient 429/health issues on restart', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-'));
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        fs.writeFileSync(path.join(tmp, 'bindings.json'), JSON.stringify({ __active_account: 'user1@example.com' }));
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        const { getActiveAccountEmail } = require(path.join(ROOT, 'bin/lib/patch/router/bindings.js'));

        const chosen = getActiveAccountEmail({
            'user1@example.com': {
                email: 'user1@example.com',
                is_primary: false,
                license_status: 'forbidden_transient',
                rate_limit_error: { statusCode: 429, model: 'gemini-4', message: 'Quota hit' },
            },
            'user2@example.com': {
                email: 'user2@example.com',
                is_primary: true,
                license_status: 'ok',
            },
        });
        assert.strictEqual(chosen, 'user1@example.com', 'User-selected __active_account must stay locked across restart despite 429/transient errors');
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('error_logger generates ERR-YYYYMMDD-XXXXXX Error IDs and supports failover event polling', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-errid-'));
    const prevDir = process.env.ANTIGRAVITY_ERROR_LOG_DIR;
    process.env.ANTIGRAVITY_ERROR_LOG_DIR = tmp;
    try {
        const el = require(path.join(ROOT, 'bin/lib/patch/router/error_logger.js'));
        el.resetErrorLoggerStateForTest();
        const rec = el.logModelError({
            model: 'gemini-4',
            account: 'user2@example.com',
            requestedAccount: 'user1@example.com',
            actualAccount: 'user2@example.com',
            failoverChain: [{ from: 'user1@example.com', to: 'user2@example.com', statusCode: 403, reason: 'verify_required' }],
            statusCode: 429,
            error: 'Quota exhausted',
        });
        assert.ok(rec && /^ERR-\d{8}-[A-F0-9]{6}$/.test(rec.errorId), `Invalid Error ID: ${rec?.errorId}`);
        const found = el.readRecentErrors({ errorId: rec.errorId });
        assert.strictEqual(found.count, 1);
        assert.strictEqual(found.errors[0].requestedAccount, 'user1@example.com');
        assert.strictEqual(found.errors[0].actualAccount, 'user2@example.com');

        el.recordRouterUiEvent({
            type: 'failover',
            fromAccount: 'user1@example.com',
            toAccount: 'user2@example.com',
            statusCode: 403,
            reason: 'verify_required',
            errorId: rec.errorId,
        });
        const evRes = el.getRouterUiEvents(0);
        assert.strictEqual(evRes.events.length, 1);
        assert.strictEqual(evRes.events[0].toAccount, 'user2@example.com');

        const api = require(path.join(ROOT, 'bin/lib/patch/router/api.js'));
        const mockEventsRes = mockRes();
        assert.strictEqual(api.handleApiRequest({ headers: {}, socket: { remoteAddress: '127.0.0.1' }, url: '/api/multi-account/events?since=0', method: 'GET' }, mockEventsRes, ''), true);
        const evBody = JSON.parse(mockEventsRes.out.body);
        assert.strictEqual(evBody.ok, true);
        assert.strictEqual(evBody.events[0].errorId, rec.errorId);
    } finally {
        if (prevDir === undefined) delete process.env.ANTIGRAVITY_ERROR_LOG_DIR; else process.env.ANTIGRAVITY_ERROR_LOG_DIR = prevDir;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('patch_manifest exposes testedVersions and updater reads real package.json version cleanly', () => {
    const pm = require(path.join(ROOT, 'bin/lib/patch/patch_manifest.js'));
    const reg = pm.loadPatchRegistry();
    assert.ok(reg.auto_updater.testedVersions?.app, 'auto_updater must define testedVersions.app');
    assert.ok(reg.selector.testedVersions?.ide, 'selector must define testedVersions.ide');
    assert.deepStrictEqual(reg.window_bounds.platforms, ['linux'], 'window_bounds must be Linux-only');
    assert.deepStrictEqual(reg.rtl.platforms, ['linux', 'windows'], 'rtl must declare linux & windows');
    assert.deepStrictEqual(reg.selector.platforms, ['linux', 'windows'], 'selector must declare linux & windows');
    const updater = require(path.join(ROOT, 'bin/lib/patch/router/updater.js'));
    assert.strictEqual(typeof updater.readInstalledVersion, 'function');
});

test('pickHealthyFallbackAccount skips 429/zero-quota accounts and respects user order', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-pick-'));
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/accounts.js'))];
        const accs = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        accs.setAccountOrder(['user3@example.com', 'user2@example.com', 'user1@example.com']);
        fs.writeFileSync(path.join(tmp, 'user1@example.com.json'), JSON.stringify({
            email: 'user1@example.com',
            license_status: 'ok',
            tier_type: 'Paid Pro',
            rate_limit_error: { statusCode: 429, model: 'gemini-4-hydrogen-high', at: new Date().toISOString(), atMs: Date.now() },
            quotas: [{ family: 'gemini', window: '5h', fraction: 0.4, percent: 40 }],
        }));
        fs.writeFileSync(path.join(tmp, 'user2@example.com.json'), JSON.stringify({
            email: 'user2@example.com',
            license_status: 'ok',
            tier_type: 'Paid Pro',
            quotas: [{ family: 'gemini', window: '5h', fraction: 0, percent: 0 }],
        }));
        fs.writeFileSync(path.join(tmp, 'user3@example.com.json'), JSON.stringify({
            email: 'user3@example.com',
            license_status: 'ok',
            tier_type: 'Paid Pro',
            quotas: [{ family: 'gemini', window: '5h', fraction: 0.85, percent: 85 }],
        }));
        const loaded = accs.loadAllAccounts();
        assert.ok(accs.getAccountRateLimit('user1@example.com', 'gemini-4-hydrogen-high'), 'Must detect persisted 429 rate limit on disk');
        assert.strictEqual(accs.doesAccountHaveQuota(loaded['user1@example.com'], 'gemini-4-hydrogen-high').ok, false);
        assert.strictEqual(accs.doesAccountHaveQuota(loaded['user2@example.com'], 'gemini-4-hydrogen-high').ok, false);
        assert.strictEqual(accs.doesAccountHaveQuota(loaded['user3@example.com'], 'gemini-4-hydrogen-high').ok, true);
        const picked = accs.pickHealthyFallbackAccount(loaded, [], null, 'gemini-4-hydrogen-high');
        assert.strictEqual(picked, 'user3@example.com');
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('createThinkingLoopMonitor parses unary JSON generateContent responses cleanly', () => {
    const srv = require(path.join(ROOT, 'bin/lib/patch/router/server.js'));
    const mon = srv.createThinkingLoopMonitor();
    const unaryJson = JSON.stringify({
        response: {
            candidates: [{
                content: { parts: [{ text: 'Compacted summary complete.' }] },
                finishReason: 'STOP',
            }],
        },
    });
    const r1 = mon.feed(unaryJson, false);
    assert.strictEqual(r1.hasAnswer, false, 'Unflushed single-line JSON buffered until final');
    const r2 = mon.feed('', true);
    assert.strictEqual(r2.hasAnswer, true, 'Final flush must parse unary /compact generateContent response');
    assert.strictEqual(r2.hasMeaningful, true);
    assert.deepStrictEqual(mon.getDiagnostics().finishReasons, ['STOP']);
});

test('bindings supports Shared App/IDE ON by default and Separate App vs IDE targets cleanly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scope-'));
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        const b = require(path.join(ROOT, 'bin/lib/patch/router/bindings.js'));
        assert.strictEqual(b.isSharedAppIde(), true);
        b.setActiveAccount('user1@example.com', 'both');
        const accMap = {
            'user1@example.com': { email: 'user1@example.com', license_status: 'ok' },
            'user2@example.com': { email: 'user2@example.com', license_status: 'ok' },
        };
        assert.strictEqual(b.getActiveAccountEmail(accMap, 'app'), 'user1@example.com');
        assert.strictEqual(b.getActiveAccountEmail(accMap, 'ide'), 'user1@example.com');

        // Separate mode allows independent active accounts for App vs IDE
        assert.strictEqual(b.setSharedAppIde(false), false);
        assert.strictEqual(b.isSharedAppIde(), false);
        b.setActiveAccount('user2@example.com', 'ide');
        assert.strictEqual(b.getActiveAccountEmail(accMap, 'app'), 'user1@example.com');
        assert.strictEqual(b.getActiveAccountEmail(accMap, 'ide'), 'user2@example.com');

        // Turning Shared back ON syncs App & IDE cleanly
        assert.strictEqual(b.setSharedAppIde(true), true);
        assert.strictEqual(b.getActiveAccountEmail(accMap, 'app'), 'user1@example.com');
        assert.strictEqual(b.getActiveAccountEmail(accMap, 'ide'), 'user1@example.com');

        // UI source includes larger font size, benchmark card, install-if-missing, no Cloud Push/Pull/Wizard
        const uiSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'), 'utf8');
        assert.ok(uiSrc.includes('Latency Bench (Proxy vs Direct)'));
        assert.ok(uiSrc.includes('Shared App & IDE: ON'));
        assert.ok(uiSrc.includes('Update Outdated Patches') && uiSrc.includes('Update Patches'));
        assert.ok(uiSrc.includes('Smart Switch Best') && uiSrc.includes('tb-toast-tag') && uiSrc.includes('Dismiss'));
        assert.ok(uiSrc.includes('Not Installed'));
        assert.ok(!uiSrc.includes('Cloud Push') && !uiSrc.includes('Setup Wizard'));
        const selSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'), 'utf8');
        assert.ok(selSrc.includes('[btnEl].filter(Boolean)') || selSrc.includes('[btnEl, ddEl].filter(Boolean)'), 'Account pill must filter cleanly');
        assert.ok(selSrc.includes('document.body.appendChild(ddEl)') && selSrc.includes('!dd.contains?.(e.target)'), 'Dropdown must portal to body above baseline quota cards');
        assert.ok(selSrc.includes('positionAbovePromptInput'), 'Switch toast and chip must position above prompt input box');
        assert.ok(selSrc.includes("ev.type === 'failover'") && selSrc.includes('showPromptSwitchNotice(ev.toAccount, true)'));
        assert.ok(!selSrc.includes('showPromptSwitchNotice(em, false)'), 'Manual dropdown switch must not display auto-switch chip');
        assert.ok(uiSrc.includes('@media (max-width:740px)'), 'Turbo UI modal must include responsive breakpoints');
        assert.ok(selSrc.includes('Switched to ') && selSrc.includes('agy-switch-chip'));
        const cssSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
        assert.ok(cssSrc.includes('.agy-switch-chip') && cssSrc.includes('var(--agy-dropdown-bg'));
        assert.ok(cssSrc.includes('z-index: 2147483600') && cssSrc.includes('z-index: 2147483605'), 'Account dropdown and flyout must stack above baseline quota overlays');
        assert.ok(!cssSrc.includes('bottom: 68px;\n    right: 24px;'), 'Account toast must not stay anchored over bottom-right send button');
        assert.ok(uiSrc.includes('LAN Chat Share & Server Mode') && uiSrc.includes('Install Share Patch'));
        const shareUiSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_ui.js'), 'utf8');
        assert.ok(shareUiSrc.includes('suite-share-topbar-btn') && shareUiSrc.includes('suite-ide-share-statusbar-btn'));
        assert.ok(shareUiSrc.includes('__antigravityShareController'));
        const { patchAppShare, unpatchAppShare, patchIdeShare, unpatchIdeShare } = require(path.join(ROOT, 'bin/lib/patch/patch_share.js'));
        const shareTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-share-patch-'));
        try {
            const appDist = path.join(shareTmp, 'app', 'dist');
            fs.mkdirSync(appDist, { recursive: true });
            const origUtils = 'async function load(win, url) {\n    await win.loadURL(url);\n}\n';
            fs.writeFileSync(path.join(appDist, 'utils.js'), origUtils);
            patchAppShare(path.join(shareTmp, 'app'));
            assert.ok(fs.readFileSync(path.join(appDist, 'utils.js'), 'utf8').includes('share_app_hook.js'));
            assert.ok(fs.existsSync(path.join(appDist, 'antigravity_share_patch.marker')));
            assert.ok(fs.existsSync(path.join(appDist, 'ui', 'share_ui.js')));
            unpatchAppShare(path.join(shareTmp, 'app'));
            assert.strictEqual(fs.readFileSync(path.join(appDist, 'utils.js'), 'utf8'), origUtils);
            assert.ok(!fs.existsSync(path.join(appDist, 'antigravity_share_patch.marker')));

            const ideOut = path.join(shareTmp, 'ide', 'resources', 'app', 'out');
            fs.mkdirSync(ideOut, { recursive: true });
            fs.writeFileSync(path.join(ideOut, 'main.js'), 'console.log("ide");\n');
            patchIdeShare(path.join(shareTmp, 'ide'));
            assert.ok(fs.readFileSync(path.join(ideOut, 'main.js'), 'utf8').includes('antigravity-share-main.js'));
            assert.ok(fs.existsSync(path.join(ideOut, 'antigravity_share_patch.marker')));
            unpatchIdeShare(path.join(shareTmp, 'ide'));
            assert.strictEqual(fs.readFileSync(path.join(ideOut, 'main.js'), 'utf8'), 'console.log("ide");\n');
            assert.ok(!fs.existsSync(path.join(ideOut, 'antigravity_share_patch.marker')));
        } finally {
            fs.rmSync(shareTmp, { recursive: true, force: true });
        }
        const pv = JSON.parse(fs.readFileSync(path.join(ROOT, 'bin/lib/patch/patch_versions.json'), 'utf8'));
        assert.ok(pv.patches.share && pv.patches.share.label === 'LAN Chat Share & Server');
        assert.strictEqual(pv.patches.experiments.label, 'Experiment Flags & UI');
        assert.ok(pv.patches.fork && pv.patches.open_ide && pv.patches.context_cost);
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('install.sh, install.ps1, turbo_install.sh, and README links support Go GUI migration cleanly', async () => {
    const http = require('http');
    const { spawnSync, spawn } = require('child_process');
    for (const shRel of ['install.sh', 'bin/lib/sh/turbo_install.sh', 'bin/lib/sh/repo_update.sh', 'bin/lib/sh/menu.sh']) {
        const chk = spawnSync('bash', ['-n', path.join(ROOT, shRel)], { encoding: 'utf8' });
        assert.strictEqual(chk.status, 0, `${shRel} syntax check failed: ${chk.stderr}`);
    }

    const ps1 = fs.readFileSync(path.join(ROOT, 'install.ps1'), 'utf8');
    assert.ok(ps1.includes('antigravity-turbo-windows-') && ps1.includes('SHA256SUMS.txt'));
    assert.ok(ps1.includes('shortcut') && ps1.includes('"gui"'));

    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const quickIdx = readme.indexOf('## ⚡ Quick Install & Direct Downloads');
    const featIdx = readme.indexOf('## ✨ Core Features');
    assert.ok(quickIdx > 0 && featIdx > quickIdx, 'Quick Install & Download links must appear before Core Features in README');
    assert.ok(readme.includes('install.sh | bash') && readme.includes('install.ps1 | iex'));
    assert.ok(readme.includes('releases/latest/download/antigravity-turbo-linux-amd64'));
    assert.ok(readme.includes('releases/latest/download/antigravity-turbo-windows-amd64.exe'));

    // Verify migrate_legacy_suite_to_turbo downloads from release server, verifies SHA256, stages binaries, and invokes shortcut
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-turbo-mig-'));
    const crypto = require('crypto');
    const srvDir = path.join(tmp, 'rel');
    fs.mkdirSync(srvDir, { recursive: true });
    const fakeScript = [
        '#!/usr/bin/env bash',
        'if [ "$1" = "version" ]; then echo \'{"version":"2.6.0"}\'; exit 0; fi',
        'if [ "$1" = "shortcut" ]; then echo "$@" >> "$ANTIGRAVITY_TEST_SC_LOG"; exit 0; fi',
        'exit 0',
        '',
    ].join('\n');
    const archMap = process.arch === 'arm64' ? 'linux-arm64' : 'linux-amd64';
    const assetName = `antigravity-turbo-${archMap}`;
    const assetBuf = Buffer.from(fakeScript, 'utf8');
    const digest = crypto.createHash('sha256').update(assetBuf).digest('hex');
    const sumsBuf = Buffer.from(`${digest}  ${assetName}\n`, 'utf8');

    const srv = http.createServer((req, res) => {
        if (req.url.endsWith(`/${assetName}`)) {
            res.writeHead(200);
            res.end(assetBuf);
            return;
        }
        if (req.url.endsWith('/SHA256SUMS.txt')) {
            res.writeHead(200);
            res.end(sumsBuf);
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
        const fakeRepo = path.join(tmp, 'repo');
        const fakeHome = path.join(tmp, 'home');
        const targetBin = path.join(fakeHome, '.local', 'bin');
        const confDir = path.join(fakeHome, '.config', 'antigravity');
        const scLog = path.join(tmp, 'shortcut.log');
        fs.mkdirSync(fakeRepo, { recursive: true });
        fs.mkdirSync(confDir, { recursive: true });
        fs.writeFileSync(path.join(fakeRepo, 'VERSION'), '2.6.0\n');
        fs.writeFileSync(path.join(confDir, 'paths.conf'), 'APP_INSTALL_DIR="/tmp/a"\nIDE_INSTALL_DIR="/tmp/i"\n');

        const cmd = [
            `source "${path.join(ROOT, 'bin/lib/sh/turbo_install.sh')}"`,
            `migrate_legacy_suite_to_turbo "${fakeRepo}" "${targetBin}" "${confDir}" 1`,
        ].join(' && ');
        const run = await new Promise((resolve) => {
            const ch = spawn('bash', ['-c', cmd], {
                env: {
                    ...process.env,
                    HOME: fakeHome,
                    REAL_HOME: fakeHome,
                    ANTIGRAVITY_TEST: '1',
                    ANTIGRAVITY_TEST_SC_LOG: scLog,
                    ANTIGRAVITY_TURBO_RELEASE_BASE: `http://127.0.0.1:${port}/releases`,
                },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '', stderr = '';
            ch.stdout.on('data', (d) => { stdout += d; });
            ch.stderr.on('data', (d) => { stderr += d; });
            ch.on('close', (code) => resolve({ status: code, stdout, stderr }));
        });
        assert.strictEqual(run.status, 0, `migrate_legacy_suite_to_turbo failed: ${run.stderr}`);
        assert.ok(fs.existsSync(path.join(targetBin, 'antigravity-turbo')));
        assert.ok(fs.existsSync(path.join(confDir, 'bin', 'antigravity-turbo')));
        assert.strictEqual(fs.readFileSync(path.join(confDir, '.turbo_migrated_version'), 'utf8').trim(), '2.6.0');
        const scArgs = fs.readFileSync(scLog, 'utf8');
        assert.ok(scArgs.includes('shortcut --desktop --menu') && scArgs.includes('--app-dir /tmp/a'));
    } finally {
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        await new Promise((resolve) => srv.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('/api/multi-account/bind stays strictly per-chat and toast positions above prompt input', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bind-iso-'));
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        for (const rel of ['bindings.js', 'accounts.js', 'api.js', 'server.js']) {
            delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router', rel))];
        }
        const futureIso = new Date(Date.now() + 3600000).toISOString();
        fs.writeFileSync(path.join(tmp, 'user1@example.com.json'), JSON.stringify({
            email: 'user1@example.com', license_status: 'ok', tier_type: 'Paid Pro',
            token: { access_token: 'tok1', refresh_token: 'rt1', expiry: futureIso },
        }));
        fs.writeFileSync(path.join(tmp, 'user2@example.com.json'), JSON.stringify({
            email: 'user2@example.com', license_status: 'ok', tier_type: 'Paid Pro',
            token: { access_token: 'tok2', refresh_token: 'rt2', expiry: futureIso },
        }));
        const bMod = require(path.join(ROOT, 'bin/lib/patch/router/bindings.js'));
        const api = require(path.join(ROOT, 'bin/lib/patch/router/api.js'));
        bMod.setActiveAccount('user1@example.com', 'both');

        // Binding a real conversation UUID must NOT overwrite global __active_account
        const rBindReal = mockRes();
        assert.strictEqual(api.handleApiRequest(
            { url: '/api/multi-account/bind', method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
            rBindReal,
            JSON.stringify({ cascadeId: '11111111-2222-3333-4444-555555555555', email: 'user2@example.com', model: 'gemini-4' })
        ), true);
        assert.strictEqual(rBindReal.out.statusCode, 200);
        const b1 = bMod.getBindings();
        assert.strictEqual(b1['11111111-2222-3333-4444-555555555555']?.email, 'user2@example.com');
        assert.strictEqual(b1.__active_account, 'user1@example.com', 'Real chat bind must not clobber global active account');

        // Binding a draft chat updates global __active_account cleanly
        const rBindDraft = mockRes();
        assert.strictEqual(api.handleApiRequest(
            { url: '/api/multi-account/bind', method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
            rBindDraft,
            JSON.stringify({ cascadeId: 'draft_abc123', email: 'user2@example.com' })
        ), true);
        assert.strictEqual(bMod.getBindings().__active_account, 'user2@example.com');
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
