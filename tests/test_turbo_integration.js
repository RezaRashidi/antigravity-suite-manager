'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function mockRes() {
    const out = { statusCode: 200, headers: {}, body: '' };
    let resolveEnd;
    const done = new Promise((resolve) => { resolveEnd = resolve; });
    return {
        setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
        writeHead(code, headers) { out.statusCode = code; Object.assign(out.headers, headers || {}); },
        end(chunk) {
            if (chunk) out.body += String(chunk);
            resolveEnd(out);
        },
        done,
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
        await Promise.race([
            rState.done,
            new Promise((_, rej) => setTimeout(() => rej(new Error('/api/turbo/state timed out')), 4000)),
        ]);
        assert.strictEqual(rState.out.statusCode, 200);
        const stateBody = JSON.parse(rState.out.body);
        assert.strictEqual(stateBody.ok, true);
        assert.strictEqual(stateBody.proxyConfig.url, 'http://127.0.0.1:2070');

        // Remote patch_versions.json check must detect newer remote patch versions even when local manifest == local registry
        const upd = require(path.join(ROOT, 'bin/lib/patch/router/updater.js'));
        const remoteAppDir = path.join(tmp, 'remote-app');
        fs.mkdirSync(path.join(remoteAppDir, 'resources'), { recursive: true });
        fs.writeFileSync(path.join(remoteAppDir, 'resources', 'suite_patches.json'), JSON.stringify({
            schema: 1,
            target: 'app',
            patches: { selector: { version: '3.5.0', label: 'Multi-Account & Router' } },
        }));
        const checkOut = await upd.checkForUpdates({
            target: 'app',
            installDir: remoteAppDir,
            force: true,
            fetchTextFn: async (u) => {
                if (u.includes('patch_versions.json')) {
                    return JSON.stringify({ patches: { selector: { version: '9.9.9', label: 'Multi-Account & Router', targets: ['app', 'ide'] } } });
                }
                return '';
            },
        });
        assert.strictEqual(checkOut.patchUpdateAvailable, true);
        assert.ok(checkOut.outdatedPatches.some((p) => p.id === 'selector' && p.latestVersion === '9.9.9'));
    } finally {
        if (prevHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevHome;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevCfg === undefined) delete process.env.ANTIGRAVITY_PROXY_CONFIG; else process.env.ANTIGRAVITY_PROXY_CONFIG = prevCfg;
        if (prevPort === undefined) delete process.env.ANTIGRAVITY_ROUTER_PORT; else process.env.ANTIGRAVITY_ROUTER_PORT = prevPort;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('auto_updater_ui mounts plain borderless Turbo button cleanly and drives real JSDOM modal interactions', async () => {
    const { JSDOM } = require(path.resolve(__dirname, '../runtime-ts/node_modules/jsdom'));
    const src = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
    assert.ok(!/[\u0600-\u06FF]/.test(src), 'auto_updater_ui.js must stay strictly in English');

    const dom = new JSDOM('<!doctype html><html><body class="dark"><div id="topbar"><div id="rtl-topbar-wrapper"></div></div></body></html>', {
        url: 'http://127.0.0.1:41999/',
    });
    const { window } = dom;
    const { document } = window;
    const apiCalls = [];
    const fetchStub = async (url, opts) => {
        apiCalls.push({ url: String(url), method: opts?.method || 'GET' });
        if (String(url).includes('/api/turbo/state')) {
            return {
                ok: true,
                json: async () => ({
                    ok: true,
                    selfCheck: { currentVersion: '4.0.0', latestVersion: '4.0.1', updateAvailable: true },
                    updaters: { app: { installed: true, version: '2.40.0', updateAvailable: true, latestVersion: '4.0.1' }, ide: { installed: false } },
                    proxyConfig: { mode: 'direct', url: '' },
                    failoverPolicy: 'smart',
                    accounts: [{ email: 'user1@example.com', is_primary: true }],
                    sharedAppIde: true,
                }),
            };
        }
        if (String(url).includes('/api/turbo/errors')) return { ok: true, json: async () => ({ ok: true, records: [] }) };
        return { ok: true, json: async () => ({ ok: true, config: {}, logs: [] }) };
    };
    const vm = require('node:vm');
    const ctx = vm.createContext({
        window, document, globalThis: window, location: window.location, localStorage: window.localStorage, navigator: window.navigator,
        fetch: fetchStub, CustomEvent: window.CustomEvent, Event: window.Event, MutationObserver: window.MutationObserver,
        setTimeout: window.setTimeout.bind(window), clearTimeout: window.clearTimeout.bind(window),
        setInterval: () => 0, clearInterval: () => {},
        console,
    });
    try {
        vm.runInContext(src, ctx);
        await new Promise((r) => setTimeout(r, 25));

        const btn = document.getElementById('suite-turbo-topbar-btn');
        assert.ok(btn, 'Turbo topbar button must mount into DOM');
        assert.ok(!/⚡|Native GUI/.test(btn.textContent));
        assert.match(btn.className, /hover:bg-muted\/60/);

        // Clicking button clears update badge signature and opens dark-themed modal
        btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 25));
        assert.ok(window.localStorage.getItem('agy_turbo_seen_badge_sig'), 'Clicking Turbo button must persist badge signature');
        const sheet = document.getElementById('suite-turbo-modal-sheet');
        assert.ok(sheet && sheet.classList.contains('tb-dark'), 'Turbo modal must open with tb-dark theme');

        // Verify key tabs render interactively
        const tabs = Array.from(sheet.querySelectorAll('.tb-nav-btn')).map((b) => b.textContent);
        assert.ok(tabs.indexOf('RTL & Reading') >= 0 && tabs.indexOf('Flags & Usage') >= 0);
        const rtlTabBtn = Array.from(sheet.querySelectorAll('.tb-nav-btn')).find((b) => b.textContent === 'RTL & Reading');
        rtlTabBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        assert.ok(apiCalls.some((c) => /\/api\/turbo\/state/.test(c.url)));
        assert.ok(!/Cloud Push|Setup Wizard/.test(sheet.textContent));
    } finally {
        dom.window.close();
    }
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

        // Verify multi-account UI & Share UI compile cleanly as valid scripts and mount topbar controls in JSDOM
        const { JSDOM } = require(path.resolve(__dirname, '../runtime-ts/node_modules/jsdom'));
        const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
        const selSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'));
        const cssSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
        const shareUiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/share_ui.js'));
        assert.match(uiSrc, /@media\s*\(max-width:\s*740px\)/);
        assert.match(cssSrc, /z-index:\s*2147483600/);
        assert.match(cssSrc, /z-index:\s*2147483605/);
        assert.match(cssSrc, /\.agy-switch-chip\s*\{/);
        assert.ok(!/agy-acc-email-sub/.test(selSrc), 'Account selector rows must stay single-line');

        const sDom = new JSDOM('<!doctype html><html><body><div id="hdr"><div id="suite-turbo-topbar-wrapper"></div></div></body></html>', { url: 'http://127.0.0.1:41999/' });
        const sCtx = require('node:vm').createContext({
            window: sDom.window, document: sDom.window.document, globalThis: sDom.window, location: sDom.window.location,
            localStorage: sDom.window.localStorage, navigator: sDom.window.navigator,
            CustomEvent: sDom.window.CustomEvent, Event: sDom.window.Event, MutationObserver: sDom.window.MutationObserver,
            fetch: async () => ({ ok: true, json: async () => ({ ok: true, shares: [], counts: {} }) }),
            setTimeout: sDom.window.setTimeout.bind(sDom.window), clearTimeout: sDom.window.clearTimeout.bind(sDom.window),
            setInterval: () => 0, clearInterval: () => {}, console,
        });
        try {
            require('node:vm').runInContext(shareUiSrc, sCtx);
            assert.ok(sDom.window.document.getElementById('suite-share-topbar-btn') && sDom.window.__antigravityShareController);
        } finally {
            sDom.window.close();
        }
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
    const prevLsRuntime = process.env.ANTIGRAVITY_LS_RUNTIME_PATH;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    process.env.ANTIGRAVITY_LS_RUNTIME_PATH = path.join(tmp, 'ls_runtime.json');
    try {
        for (const rel of ['bindings.js', 'accounts.js', 'api.js', 'server.js', 'gemini_byok.js']) {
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

        // Explicit user click (rememberDefault: true) with separate App/IDE updates App default without changing IDE default
        bMod.setSharedAppIde(false);
        bMod.setActiveAccount('user1@example.com', 'both');
        const rBindRem = mockRes();
        assert.strictEqual(api.handleApiRequest(
            { url: '/api/multi-account/bind', method: 'POST', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
            rBindRem,
            JSON.stringify({ cascadeId: '99999999-aaaa-bbbb-cccc-111111111111', email: 'user2@example.com', rememberDefault: true })
        ), true);
        assert.strictEqual(rBindRem.out.statusCode, 200);
        const remBody = JSON.parse(rBindRem.out.body);
        assert.strictEqual(remBody.active_default, 'user2@example.com');
        const b2 = bMod.getBindings();
        assert.strictEqual(b2.__active_app_account, 'user2@example.com');
        assert.strictEqual(b2.__active_ide_account, 'user1@example.com');
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        if (prevLsRuntime === undefined) delete process.env.ANTIGRAVITY_LS_RUNTIME_PATH; else process.env.ANTIGRAVITY_LS_RUNTIME_PATH = prevLsRuntime;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('selector preserves bound chat on boot, renders gray Paid Pro badge only, and exposes header refresh button', async () => {
    const vm = require('node:vm');
    const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'));
    const cssSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');

    assert.match(cssSrc, /\.agy-tier-badge-sm[\s\S]*border:\s*none/);
    assert.match(cssSrc, /\.agy-status-badge-sm[\s\S]*border:\s*none/);
    assert.match(cssSrc, /\.agy-acc-header-refresh-btn/);
    assert.match(cssSrc, /\.agy-usage-flyout-header\s*>\s*div:first-child\s*\{[\s\S]*min-width:\s*0/);

    let currentCid = 'default';
    const elementsById = new Map();
    const fetchCalls = [];

    function makeEl(tag) {
        const el = {
            tagName: tag.toUpperCase(),
            children: [],
            childElementCount: 0,
            dataset: {},
            attrs: {},
            listeners: {},
            style: { cssText: '' },
            classList: {
                set: new Set(),
                add(...c) { c.forEach(x => this.set.add(x)); el.className = [...this.set].join(' '); },
                remove(...c) { c.forEach(x => this.set.delete(x)); el.className = [...this.set].join(' '); },
                toggle(c, f) { const on = f !== undefined ? !!f : !this.set.has(c); if (on) this.set.add(c); else this.set.delete(c); el.className = [...this.set].join(' '); return on; },
                contains(c) { return this.set.has(c); },
            },
            set id(v) { this._id = v; if (v) elementsById.set(v, this); },
            get id() { return this._id || ''; },
            set className(v) { this._cls = String(v || ''); this.classList.set = new Set(this._cls.split(/\s+/).filter(Boolean)); },
            get className() { return this._cls || ''; },
            appendChild(c) { if (c && typeof c === 'object') { c.parentElement = this; this.children.push(c); this.childElementCount = this.children.length; } return c; },
            replaceChildren(...nodes) { this.children = []; for (const n of nodes) this.appendChild(n); this.childElementCount = this.children.length; },
            setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
            getAttribute(k) { return this.attrs[k] ?? null; },
            addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
            remove() { if (this._id) elementsById.delete(this._id); this.parentElement = null; },
            replaceWith(next) { next.parentElement = this.parentElement; if (next.id) elementsById.set(next.id, next); },
            closest() { return null; },
            getBoundingClientRect() { return { left: 100, right: 200, top: 300, bottom: 324, width: 100, height: 24 }; },
            querySelector(sel) {
                const walk = (node) => {
                    for (const ch of (node.children || [])) {
                        if (sel.startsWith('#') && ch.id === sel.slice(1)) return ch;
                        if (sel.startsWith('.') && ch.classList?.contains(sel.slice(1))) return ch;
                        const found = walk(ch);
                        if (found) return found;
                    }
                    return null;
                };
                return walk(this);
            },
            querySelectorAll(sel) {
                const res = [];
                const walk = (node) => {
                    for (const ch of (node.children || [])) {
                        if (sel.startsWith('.') && ch.classList?.contains(sel.slice(1))) res.push(ch);
                        walk(ch);
                    }
                };
                walk(this);
                return res;
            },
        };
        return el;
    }

    const composerTarget = makeEl('div');
    const bodyEl = makeEl('body');
    const doc = {
        body: bodyEl,
        hidden: false,
        hasFocus: () => true,
        contains: () => true,
        getElementById: (id) => elementsById.get(id) || null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (t) => makeEl(t),
        createElementNS: (_ns, t) => makeEl(t),
        createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
        addEventListener() {},
        removeEventListener() {},
    };
    const statePayload = {
        accounts: [
            { email: 'user1@example.com', tier_type: 'Paid Pro', license_status: 'ok', is_bypassed: true },
            { email: 'user2@example.com', tier_type: 'Free', license_status: 'ok' },
            { email: 'user3@example.com', tier_type: 'Free Pro', license_status: 'verify_required' },
        ],
        bindings: {
            default: { cascade_id: 'default', email: 'user1@example.com' },
            'chat-bound-restart': { email: 'user2@example.com', model: 'gemini-4' },
            __active_account: 'user1@example.com',
        },
        active_default: 'user1@example.com',
    };
    const sandbox = {
        window: null,
        document: doc,
        navigator: { clipboard: { writeText: async () => {} } },
        localStorage: { getItem: () => null, setItem: () => {} },
        history: {},
        location: { protocol: 'http:', hostname: '127.0.0.1' },
        innerWidth: 1200,
        innerHeight: 800,
        fetch: async (url, opts) => {
            fetchCalls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
            return { ok: true, json: async () => statePayload };
        },
        CustomEvent: class { constructor(t, d) { this.type = t; this.detail = d?.detail; } },
        MutationObserver: class { observe() {} },
        AbortController: class { abort() {} },
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval() {},
        console,
        JSON,
    };
    sandbox.window = sandbox;
    sandbox.window.addEventListener = () => {};
    sandbox.window.removeEventListener = () => {};
    sandbox.window.dispatchEvent = () => {};
    sandbox.window.__AGY_INITIAL_STATE__ = JSON.parse(JSON.stringify(statePayload));
    sandbox.window.__antigravityFindTarget = () => ({ target: composerTarget, insertAfter: null, floating: false });
    sandbox.window.__antigravityDetectCascadeId = () => currentCid;
    sandbox.window.__antigravityGetSelectedModel = () => 'gemini-4';

    vm.runInNewContext(uiSrc, sandbox);
    await new Promise(r => setTimeout(r, 40));

    // Switch from initial "default" to already-bound UUID chat (boot hydration) -> must keep user2@example.com!
    currentCid = 'chat-bound-restart';
    sandbox.window.__antigravityRenderSelector();
    await new Promise(r => setTimeout(r, 120));

    const pill = elementsById.get('antigravity-account-pill');
    assert.strictEqual(pill.dataset.email, 'user2@example.com', 'Boot hydration must keep chat bound account instead of switching back to active_default');

    // Tier badges: Paid Pro only, Free and Free Pro omitted
    const dd = elementsById.get('agy-acc-dd');
    const items = dd.querySelectorAll('.agy-acc-item');
    assert.strictEqual(items.length, 3);
    const tier0 = items[0].querySelector('.agy-tier-badge-sm');
    const tier1 = items[1].querySelector('.agy-tier-badge-sm');
    const tier2 = items[2].querySelector('.agy-tier-badge-sm');
    assert.ok(tier0 && tier0.textContent === 'Paid Pro', 'Paid Pro account must show Paid Pro badge');
    assert.strictEqual(tier1, null, 'Free account must not render tier badge');
    assert.strictEqual(tier2, null, 'Free Pro account must not render tier badge');

    // Bypass and status badges use borderless .agy-status-badge-sm classes (no inline borders)
    const status0 = items[0].querySelector('.agy-status-badge-sm');
    assert.ok(status0 && status0.textContent === 'Bypass', 'Bypass account must use .agy-status-badge-sm');
    assert.strictEqual(status0.style.cssText, '', 'Status badge must not inject inline borders');
    const status2 = items[2].querySelector('.agy-status-badge-sm');
    assert.ok(status2 && status2.textContent === 'VERIFY', 'Verify badge must use .agy-status-badge-sm');
    assert.strictEqual(status2.style.cssText, '', 'Verify badge must not inject inline borders');

    // Header icon-only refresh button exists and triggers live force refresh
    const refreshBtn = elementsById.get('agy-acc-refresh-all');
    assert.ok(refreshBtn, 'Account selector header must expose icon-only #agy-acc-refresh-all button');
    assert.ok(Array.isArray(refreshBtn.listeners.click) && refreshBtn.listeners.click.length > 0);
    await refreshBtn.listeners.click[0]({ stopPropagation() {}, preventDefault() {} });
    assert.ok(
        fetchCalls.some(c => c.url.includes('/api/multi-account/state?refresh=1&wait=1&force=1')),
        'Clicking #agy-acc-refresh-all must trigger live refresh'
    );
});

test('bindings strips stale default entries and never persists default as chat binding', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bind-clean-'));
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        fs.writeFileSync(path.join(tmp, 'bindings.json'), JSON.stringify({
            default: { cascade_id: 'default', email: 'user1@example.com' },
            'chat-keep': { cascade_id: 'chat-keep', email: 'user2@example.com' },
            __active_account: 'user2@example.com',
        }));
        const bMod = require(path.join(ROOT, 'bin/lib/patch/router/bindings.js'));
        assert.strictEqual(bMod.getBindings().default, undefined, 'getBindings must omit stale default key');
        bMod.setBinding('default', 'user1@example.com');
        bMod.setBinding('chat-keep', 'user2@example.com', 'gemini-4');
        const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'bindings.json'), 'utf8'));
        assert.strictEqual(saved.default, undefined, 'setBinding must strip default key from disk');
        assert.strictEqual(saved['chat-keep']?.email, 'user2@example.com');
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('auto_updater_ui highlights outdated patches clearly and supports per-patch update action', () => {
    const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
    const apiSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/router/turbo_api.js'), 'utf8');
    assert.ok(uiSrc.includes('.tb-badge.warn'));
    assert.ok(uiSrc.includes('OUTDATED v${p.installedVersion} -> v${p.latestVersion}'));
    assert.ok(uiSrc.includes("action: 'update'"));
    assert.ok(uiSrc.includes('Update Outdated (${outdatedVisible.length})'));
    assert.ok(apiSrc.includes("rawAct === 'update'"));
});

test('usage_live computes per-account models, combined totals, daily bar accounts/models, and Turbo closes before opening Usage', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-usage-breakdown-'));
    const fakeHome = path.join(tmp, 'home');
    const brainDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain');
    const accDir = path.join(fakeHome, '.config', 'antigravity', 'accounts');
    fs.mkdirSync(accDir, { recursive: true });
    const prevHome = process.env.REAL_HOME;
    const prevHomeEnv = process.env.HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.REAL_HOME = fakeHome;
    process.env.HOME = fakeHome;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = accDir;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const yestDt = new Date(nowMs);
        yestDt.setDate(yestDt.getDate() - 1);
        yestDt.setHours(14, 15, 0, 0);
        const yestIso = yestDt.toISOString();
        const oldIso = new Date(nowMs - 5 * 86400000).toISOString();

        fs.writeFileSync(path.join(accDir, 'bindings.json'), JSON.stringify({
            '1111aaaa-1111-1111-1111-111111111111': { email: 'user1@example.com' },
            '2222bbbb-2222-2222-2222-222222222222': { email: 'user2@example.com' },
            '3333cccc-3333-3333-3333-333333333333': { email: 'user3@example.com' },
            '4444dddd-4444-4444-4444-444444444444': { email: 'zero@example.com' },
        }));
        const mkTx = (cid, model, inp, cache, out, tsIso = nowIso) => {
            const p = path.join(brainDir, cid, '.system_generated', 'logs');
            fs.mkdirSync(p, { recursive: true });
            fs.writeFileSync(path.join(p, 'transcript.jsonl'), JSON.stringify({
                type: 'planner_response',
                model,
                step_index: 1,
                timestamp: tsIso,
                input_tokens: inp,
                cache_read_tokens: cache,
                output_tokens: out,
            }) + '\n');
        };
        mkTx('1111aaaa-1111-1111-1111-111111111111', 'models/gemini-4-hydrogen-high', 1000, 2000, 500, nowIso);
        mkTx('2222bbbb-2222-2222-2222-222222222222', 'models/gemini-4-hydrogen-high', 500, 1000, 200, nowIso);
        mkTx('3333cccc-3333-3333-3333-333333333333', 'models/gemini-4-hydrogen-low', 200, 300, 100, yestIso);
        mkTx('4444dddd-4444-4444-4444-444444444444', 'models/gemini-4-hydrogen-high', 400, 500, 100, oldIso);

        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/usage_live.js'))];
        const ul = require(path.join(ROOT, 'bin/lib/patch/router/usage_live.js'));
        const dash = ul.getMultiAccountDashboard({ range: 'today', account: 'user1@example.com' });

        // Combined across ALL accounts stays populated even when filtered to user1 (today only)
        assert.strictEqual(dash.timelineMode, 'hourly');
        assert.strictEqual(dash.allAccountsTotals.totalTokens, 5200);
        assert.strictEqual(dash.allModels.length, 1);
        assert.strictEqual(dash.allModels[0].totalTokens, 5200);

        // Zero-usage accounts today (user3 used yesterday, zero@ used 5d ago) are filtered out of By Account
        const acc1 = dash.accounts.find(a => a.email === 'user1@example.com');
        const acc2 = dash.accounts.find(a => a.email === 'user2@example.com');
        assert.strictEqual(acc1.totalTokens, 3500);
        assert.strictEqual(acc1.models[0].totalTokens, 3500);
        assert.strictEqual(acc2.totalTokens, 1700);
        assert.strictEqual(acc2.models[0].totalTokens, 1700);
        assert.strictEqual(dash.accounts.find(a => a.email === 'user3@example.com'), undefined);
        assert.strictEqual(dash.accounts.find(a => a.email === 'zero@example.com'), undefined);

        // Adaptive hourly timeline bar carries per-account, per-model, and modelAccountMatrix breakdown
        const activeBar = dash.timelineSeries.find(b => b.totalTokens > 0);
        assert.ok(activeBar && /^\d{2}:00$/.test(activeBar.label));
        assert.strictEqual(activeBar.accounts['user1@example.com'].totalTokens, 3500);
        assert.strictEqual(Object.values(activeBar.modelsTokens)[0], 3500);
        assert.ok(Array.isArray(activeBar.modelAccountMatrix) && activeBar.modelAccountMatrix.length === 1);
        assert.strictEqual(activeBar.modelAccountMatrix[0].account, 'user1@example.com');
        assert.strictEqual(activeBar.modelAccountMatrix[0].totalTokens, 3500);

        // Yesterday & Last 48h & Custom ranges work cleanly with adaptive hourly/daily modes
        const dashYest = ul.getMultiAccountDashboard({ range: 'yesterday', account: 'all' });
        assert.strictEqual(dashYest.timelineMode, 'hourly');
        assert.strictEqual(dashYest.totals.totalTokens, 600);
        assert.strictEqual(dashYest.accounts.length, 1);
        assert.strictEqual(dashYest.accounts[0].email, 'user3@example.com');
        const yBar = dashYest.timelineSeries.find(b => b.totalTokens > 0);
        assert.ok(yBar && yBar.label === '14:00' && yBar.modelAccountMatrix[0].account === 'user3@example.com');

        const dash48h = ul.getMultiAccountDashboard({ range: '48h', account: 'all' });
        assert.strictEqual(dash48h.timelineMode, 'hourly');
        assert.strictEqual(dash48h.totals.totalTokens, 5800);

        const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
        const yDateStr = `${yestDt.getFullYear()}-${pad2(yestDt.getMonth() + 1)}-${pad2(yestDt.getDate())}`;
        const tDateObj = new Date(nowMs);
        const tDateStr = `${tDateObj.getFullYear()}-${pad2(tDateObj.getMonth() + 1)}-${pad2(tDateObj.getDate())}`;
        const dashCustShort = ul.getMultiAccountDashboard({ range: 'custom', from: yDateStr, to: tDateStr, account: 'all' });
        assert.strictEqual(dashCustShort.timelineMode, 'hourly');
        assert.strictEqual(dashCustShort.totals.totalTokens, 5800);

        const oldDtObj = new Date(nowMs - 6 * 86400000);
        const oldDateStr = `${oldDtObj.getFullYear()}-${pad2(oldDtObj.getMonth() + 1)}-${pad2(oldDtObj.getDate())}`;
        const dashCustLong = ul.getMultiAccountDashboard({ range: 'custom', from: oldDateStr, to: tDateStr, account: 'all' });
        assert.strictEqual(dashCustLong.timelineMode, 'daily');
        assert.strictEqual(dashCustLong.totals.totalTokens, 6800);

        // UI checks: Quota Pace & 53-week Heatmap removed; custom range & adaptive timeline present
        const updUi = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
        const featUi = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/experiments/suite_features_ui.js'));
        assert.ok(updUi.includes("Today's Usage & Tokens"));
        assert.ok(updUi.includes('closeTurboAndOpenUsage'));
        assert.ok(updUi.includes('Open Full Usage') && !updUi.includes('Open Full Usage & Heatmap'));
        assert.ok(updUi.indexOf("Today's Usage & Tokens") < updUi.indexOf('LAN Chat Share & Server Mode'), 'Usage card must be 2nd in Control Center before Share card');
        assert.ok(featUi.includes('z-index:2147483500'));
        assert.ok(featUi.includes('suite-chart-detail-box'));
        assert.ok(featUi.includes('if (hasUsageInBar)'));
        assert.ok(featUi.includes("hitRect.addEventListener('mouseenter'") && featUi.includes("hitRect.addEventListener('click'"));
        assert.ok(featUi.includes("'Yesterday'") && featUi.includes("'Last 48h'") && featUi.includes("'Custom'"));
        assert.ok(!featUi.includes('Live Quota Pace'));
        assert.ok(!featUi.includes('53-Week Token & Spend Heatmap'));
        assert.ok(!featUi.includes('renderHeatmapSvg'));
    } finally {
        if (prevHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevHome;
        if (prevHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = prevHomeEnv;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('sticky failover binding, agy-fast audit parsing, cache drop separation, and lower optional context caps', () => {
    const serverSrc = [
        fs.readFileSync(path.join(ROOT, 'bin/lib/patch/router/server.js'), 'utf8'),
        fs.readFileSync(path.join(ROOT, 'bin/lib/patch/router/router_failover.js'), 'utf8'),
    ].join('\n');
    assert.ok(serverSrc.includes('persistFailoverBinding(boundEmail)'));
    assert.ok(serverSrc.includes('setBinding(cascadeId, nextEmail)'));

    const auditMod = require(path.join(ROOT, 'bin/lib/patch/router/audit.js'));
    const ulMod = require(path.join(ROOT, 'bin/lib/patch/router/usage_live.js'));

    // Verify audit parses agy-fast batched reads and run_checks commands
    const txLines = [
        JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-10T10:00:00.000Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 1000,
            cache_read_tokens: 9000, // 90%
            output_tokens: 200,
            tool_calls: [
                { name: 'mcp_agy-fast_fast_read_slices', arguments: { lineRanges: ['src/app.js:1-40'] } },
                { name: 'mcp_agy-fast_fast_quick_outline', arguments: { paths: ['src/util.js'] } },
                { name: 'mcp_agy-fast_fast_run_checks', arguments: { commands: [{ command: 'npm test' }, { command: 'go test ./...' }] } },
            ],
        }),
        // Cold miss within <=5m (prompt size did NOT shrink >=35%)
        JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-10T10:01:00.000Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 9000,
            cache_read_tokens: 1500, // ~14.3%
            output_tokens: 200,
        }),
        // Recovery
        JSON.stringify({
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-10T10:01:30.000Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 1000,
            cache_read_tokens: 9000, // 90%
            output_tokens: 200,
        }),
        // Post-compaction drop within <=5m (prompt shrunk from 10000 -> 4000, <=65%)
        JSON.stringify({
            step_index: 4,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-10T10:02:00.000Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 3500,
            cache_read_tokens: 500, // 12.5%
            output_tokens: 150,
        }),
        // Recovery + TTL miss >5m later
        JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-10T10:03:00.000Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 500,
            cache_read_tokens: 4500, // 90%
            output_tokens: 100,
        }),
        JSON.stringify({
            step_index: 6,
            type: 'PLANNER_RESPONSE',
            timestamp: '2026-12-10T10:12:00.000Z',
            model: 'gemini-4-hydrogen-high',
            input_tokens: 4500,
            cache_read_tokens: 500, // 10%, gap > 5m -> ttlMiss
            output_tokens: 100,
        }),
    ].join('\n');

    const tmpFile = path.join(os.tmpdir(), `audit-fast-${Date.now()}.jsonl`);
    fs.writeFileSync(tmpFile, txLines + '\n');
    try {
        const pricingMod = require(path.join(ROOT, 'bin/lib/patch/router/pricing.js'));
        const summary = ulMod.scanTranscriptSummary(tmpFile, pricingMod.readCachedPrices(), 0);
        assert.strictEqual(summary.coldCacheMisses, 1);
        assert.strictEqual(summary.compactionDrops, 1);
        assert.strictEqual(summary.ttlMisses, 1);
        assert.strictEqual(summary.cacheAnomalies[0].cause, 'cold_miss');
        assert.strictEqual(summary.cacheAnomalies[1].cause, 'compaction');

        const audit = auditMod.buildSessionAuditPayload({
            cascadeId: 'test-fast-audit',
            rawText: txLines,
            summary,
            accountEmail: 'user1@example.com',
            isSubagent: false,
            displayModelFn: (m) => m,
        });
        assert.strictEqual(audit.summary.uniqueFilesRead, 2);
        assert.strictEqual(audit.summary.commandsCount, 2);
        assert.deepStrictEqual(audit.commands.map((c) => c.command).sort(), ['go test ./...', 'npm test']);
    } finally {
        fs.rmSync(tmpFile, { force: true });
    }
});

test('Windows AppData token discovery persists into accounts dir and updater skips redundant re-patch without force', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-sync-'));
    const prevHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.REAL_HOME = tmp;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmp, '.config', 'antigravity', 'accounts');
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        const winTokDir = path.join(tmp, 'AppData', 'Roaming', 'Antigravity');
        fs.mkdirSync(winTokDir, { recursive: true });
        fs.writeFileSync(path.join(winTokDir, 'jetski-standalone-oauth-token'), JSON.stringify({
            email: 'winapp@example.com',
            auth_method: 'oauth',
            token: { access_token: 'ya29.mock', refresh_token: '1//0cmock', token_type: 'Bearer' },
        }));

        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/accounts.js'))];
        const accMod = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        const loaded = accMod.loadAllAccounts();
        assert.ok(loaded['winapp@example.com'], 'Expected Windows AppData token account to be discovered');
        assert.ok(fs.existsSync(path.join(process.env.ANTIGRAVITY_ACCOUNTS_DIR, 'winapp@example.com.json')), 'Expected discovered native login persisted to ACCOUNTS_DIR');

        // Verify updater skips redundant patch re-apply unless force=true
        const ideDir = path.join(tmp, 'ide');
        const outDir = path.join(ideDir, 'resources', 'app', 'out');
        fs.mkdirSync(outDir, { recursive: true });
        const patchVersions = JSON.parse(fs.readFileSync(path.join(ROOT, 'bin/lib/patch/patch_versions.json'), 'utf8')).patches;
        const manifest = { target: 'ide', patches: {} };
        const curPlat = process.platform === 'win32' ? 'windows' : 'linux';
        for (const [id, meta] of Object.entries(patchVersions)) {
            if (Array.isArray(meta.targets) && meta.targets.includes('ide') && (!meta.platforms || meta.platforms.includes(curPlat))) {
                manifest.patches[id] = { version: meta.version };
            }
        }
        fs.writeFileSync(path.join(outDir, 'suite_patches.json'), JSON.stringify(manifest));

        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/updater.js'))];
        const updaterMod = require(path.join(ROOT, 'bin/lib/patch/router/updater.js'));
        updaterMod.clearUpdaterCacheForTest();
        let spawned = false;
        const noOpRes = updaterMod.triggerDetachedUpdate({
            target: 'ide',
            mode: 'patches',
            installDir: ideDir,
            force: false,
            spawnFn: () => { spawned = true; return { unref() {} }; },
        });
        assert.strictEqual(noOpRes.ok, true);
        assert.strictEqual(noOpRes.alreadyUpToDate, true);
        assert.strictEqual(spawned, false, 'Expected non-force patch check to avoid re-patching when up to date');

        const forcedRes = updaterMod.triggerDetachedUpdate({
            target: 'ide',
            mode: 'patches',
            installDir: ideDir,
            force: true,
            spawnFn: () => { spawned = true; return { unref() {} }; },
        });
        assert.strictEqual(forcedRes.ok, true);
        assert.strictEqual(spawned, true, 'Expected force=true to execute Force Re-Patch');

        const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
        assert.ok(uiSrc.includes("'Apply Patches'") && uiSrc.includes("'Force Re-Patch'") && uiSrc.includes("'Unpatched'") && uiSrc.includes('Refresh & Sync Quotas'));
    } finally {
        if (prevHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevHome;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('TOS_VIOLATION classification, burst 429 cooldown, failover dedup, and appeal URL rendering', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tos-'));
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmp;
    process.env.ANTIGRAVITY_TEST = '1';
    try {
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/accounts.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/error_logger.js'))];
        const acc = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        const el = require(path.join(ROOT, 'bin/lib/patch/router/error_logger.js'));

        const tosBody = JSON.stringify({
            error: {
                code: 403,
                message: 'This service has been disabled in this account for violation of Terms of Service.',
                status: 'PERMISSION_DENIED',
                details: [{
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason: 'TOS_VIOLATION',
                    metadata: { appeal_url: 'https://antigravity.google.com/appeal', appeal_url_link_text: 'Submit Appeal' },
                }],
            },
        });
        const cls = acc.classifyHttpError(403, tosBody);
        assert.strictEqual(cls.reason, 'tos_violation');
        assert.strictEqual(cls.appealUrl, 'https://antigravity.google.com/appeal');
        assert.strictEqual(cls.persist, true);

        const em = 'tosuser@example.com';
        fs.writeFileSync(path.join(tmp, `${em}.json`), JSON.stringify({ email: em, is_primary: false, token: { refresh_token: '1//0ctest' } }));
        acc.markAccountUnhealthy(em, cls.reason, cls.message, undefined, { email: em }, { persist: true, verifyUrl: cls.verifyUrl, appealUrl: cls.appealUrl });
        const saved = JSON.parse(fs.readFileSync(path.join(tmp, `${em}.json`), 'utf8'));
        assert.strictEqual(saved.license_status, 'tos_violation');
        assert.strictEqual(saved.appeal_url, 'https://antigravity.google.com/appeal');
        assert.strictEqual(saved.tier, 'TOS Disabled');
        assert.strictEqual(acc.isAccountHealthy(saved), false);

        acc.clearAccountUnhealthy(em);
        const restored = JSON.parse(fs.readFileSync(path.join(tmp, `${em}.json`), 'utf8'));
        assert.strictEqual(restored.license_status, 'ok');
        assert.strictEqual(restored.appeal_url, undefined);

        // Short RPM 429 burst without quota text or resetTime uses short cooldown (< 2m), not 30m lockout
        const em2 = 'burst429@example.com';
        fs.writeFileSync(path.join(tmp, `${em2}.json`), JSON.stringify({ email: em2, token: { refresh_token: '1//0ctest2' } }));
        acc.recordAccountRateLimit(em2, { statusCode: 429, model: 'gemini-4-hydrogen-high', message: 'Too many requests, slow down' });
        const rlSaved = JSON.parse(fs.readFileSync(path.join(tmp, `${em2}.json`), 'utf8')).rate_limit_error;
        assert.ok(rlSaved.expiresAtMs - rlSaved.atMs <= 60 * 1000, 'Expected short RPM cooldown for non-quota 429');

        // Failover UI event deduplication prevents parallel request toast floods
        el.resetErrorLoggerStateForTest();
        const ev1 = el.recordRouterUiEvent({ type: 'failover', fromAccount: em, toAccount: em2, cascadeId: 'cid-1', reason: 'tos_violation' });
        const ev2 = el.recordRouterUiEvent({ type: 'failover', fromAccount: em, toAccount: em2, cascadeId: 'cid-1', reason: 'tos_violation' });
        assert.strictEqual(ev1.seq, ev2.seq, 'Duplicate failover event within dedup window must reuse seq');

        const flySrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8');
        const uiSelSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/multi_account_ui.js'));
        assert.ok(flySrc.includes('Submit Appeal') && flySrc.includes('TOS DISABLED'));
        assert.ok(uiSelSrc.includes('bootLockedEmail = ev.toAccount') && uiSelSrc.includes('_lastFailoverToastAt'));

        // Generic Google ErrorInfo parser handles arbitrary structured 403/400 errors dynamically
        const billingBody = JSON.stringify({
            error: {
                code: 403,
                status: 'PERMISSION_DENIED',
                message: 'Project billing must be enabled to access this service.',
                details: [{
                    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason: 'BILLING_DISABLED',
                    metadata: { billing_url: 'https://console.cloud.google.com/billing', billing_url_link_text: 'Enable Billing' },
                }],
            },
        });
        const gCls = acc.parseGoogleApiError(403, billingBody);
        assert.strictEqual(gCls.reason, 'google_blocked');
        assert.strictEqual(gCls.reasonCode, 'BILLING_DISABLED');
        assert.strictEqual(gCls.errorBadge, 'BILLING');
        assert.strictEqual(gCls.actionUrl, 'https://console.cloud.google.com/billing');
        assert.strictEqual(gCls.actionLabel, 'Enable Billing');
        assert.strictEqual(gCls.persist, true);

        // Passive quota refresh (onlySource: 'quota') must NOT clear generation-time TOS/google blocks
        const emGen = 'genlock@example.com';
        fs.writeFileSync(path.join(tmp, `${emGen}.json`), JSON.stringify({ email: emGen, token: { refresh_token: '1//0cgen' } }));
        acc.markAccountUnhealthy(emGen, cls.reason, cls.message, undefined, { email: emGen }, {
            persist: true,
            appealUrl: cls.appealUrl,
            actionUrl: cls.actionUrl,
            actionLabel: cls.actionLabel,
            errorBadge: cls.errorBadge,
            reasonCode: cls.reasonCode,
            source: 'generation',
        });
        assert.strictEqual(acc.clearAccountUnhealthy(emGen, { onlySource: 'quota' }), false, 'Quota 200 check must not clear generation block');
        const stillBlocked = JSON.parse(fs.readFileSync(path.join(tmp, `${emGen}.json`), 'utf8'));
        assert.strictEqual(stillBlocked.license_status, 'tos_violation');
        assert.strictEqual(stillBlocked.error_badge, 'TOS DISABLED');
        assert.strictEqual(acc.clearAccountUnhealthy(emGen, { force: true }), true, 'Actual generation 200 (force) clears generation block');
    } finally {
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('App native .gemini/antigravity token discovery & single Custom Model starter with setup guide', () => {
    const os = require('node:os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-models-'));
    const prevHome = process.env.HOME;
    const prevRealHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    try {
        process.env.HOME = tmp;
        process.env.REAL_HOME = tmp;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmp, '.config', 'antigravity', 'accounts');
        delete process.env.ANTIGRAVITY_TEST;

        // 1. Native App login under ~/.gemini/antigravity/jetski-standalone-oauth-token with BOM & RFC3339 expiry
        const appTokDir = path.join(tmp, '.gemini', 'antigravity');
        fs.mkdirSync(appTokDir, { recursive: true });
        fs.writeFileSync(path.join(appTokDir, 'jetski-standalone-oauth-token'), '\uFEFF' + JSON.stringify({
            email: 'appnative@example.com',
            auth_method: 'consumer',
            token: { access_token: 'ya29.app', refresh_token: '1//0capp', token_type: 'Bearer', expiry: '2027-01-01T00:00:00Z' },
        }));

        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/accounts.js'))];
        const accMod = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));
        const loaded = accMod.loadAllAccounts();
        const found = loaded['appnative@example.com'];
        assert.ok(found, 'Expected router loadAllAccounts to detect ~/.gemini/antigravity/jetski-standalone-oauth-token');
        assert.strictEqual(found.is_primary, true);
        assert.ok(found.token.expiry_timestamp > 1700000000);

        // 2. Custom Models defaults to 1 single Custom Model starter (no gpt-4o/claude/llama3) & passes schemaValidator
        delete require.cache[require.resolve(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy.js'))];
        const proxyMod = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy.js'));
        const { validateCustomModel } = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/schemaValidator.js'));
        const seeded = proxyMod.loadCustomModels();
        assert.strictEqual(seeded.length, 1);
        assert.strictEqual(seeded[0].name, 'models/custom-model');
        assert.strictEqual(seeded[0].displayName, 'Custom Model');
        assert.strictEqual(validateCustomModel(seeded[0]).valid, true);

        // 3. Custom Models UI includes Quick Setup Guide
        const preloadSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/customPreload.js'));
        assert.ok(preloadSrc.includes('Setup Guide'));
        assert.ok(preloadSrc.includes('Sync to Chat'));
    } finally {
        if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
        if (prevRealHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevRealHome;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('Bindings reject placeholder Account, native Bearer session registers account, and legacy 3-model starter migrates safely', () => {
    const os = require('node:os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-capture-'));
    const prevHome = process.env.HOME;
    const prevRealHome = process.env.REAL_HOME;
    const prevAccDir = process.env.ANTIGRAVITY_ACCOUNTS_DIR;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    try {
        process.env.HOME = tmp;
        process.env.REAL_HOME = tmp;
        process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(tmp, '.config', 'antigravity', 'accounts');
        delete process.env.ANTIGRAVITY_TEST;

        fs.mkdirSync(process.env.ANTIGRAVITY_ACCOUNTS_DIR, { recursive: true });
        fs.writeFileSync(path.join(process.env.ANTIGRAVITY_ACCOUNTS_DIR, 'bindings.json'), JSON.stringify({
            '8a1b5ab9-54ad-414b-a446-59548d49f5eb': {
                cascade_id: '8a1b5ab9-54ad-414b-a446-59548d49f5eb',
                email: 'Account',
                model: 'Claude Sonnet 5.5 Low',
            },
        }));

        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/bindings.js'))];
        delete require.cache[require.resolve(path.join(ROOT, 'bin/lib/patch/router/accounts.js'))];
        const bindings = require(path.join(ROOT, 'bin/lib/patch/router/bindings.js'));
        const accMod = require(path.join(ROOT, 'bin/lib/patch/router/accounts.js'));

        // 1. Stale "Account" placeholder stripped on read and rejected on writes
        const initialB = bindings.getBindings();
        assert.strictEqual(initialB['8a1b5ab9-54ad-414b-a446-59548d49f5eb']?.email, undefined);
        bindings.setBinding('cid-placeholder-test', 'Account', '');
        bindings.setActiveAccount('Account');
        const afterB = bindings.getBindings();
        assert.strictEqual(afterB['cid-placeholder-test'], undefined);
        assert.strictEqual(afterB.__active_account, undefined);

        // 2. upsertObservedNativeAccount registers observed Native LS Bearer session as primary account
        const saved = accMod.upsertObservedNativeAccount({
            email: 'winapp@example.com',
            name: 'Win User',
            accessToken: 'ya29.test-native-ls-session-token',
            cloudaicompanionProject: 'proj-native-123',
        });
        assert.ok(saved);
        assert.strictEqual(saved.email, 'winapp@example.com');
        assert.strictEqual(saved.is_primary, true);
        assert.strictEqual(saved.token.access_token, 'ya29.test-native-ls-session-token');
        assert.strictEqual(bindings.getBindings().__active_account, 'winapp@example.com');

        // 3. Untouched legacy 3-model starter migrates cleanly to single Custom Model starter
        const gmDir = path.join(tmp, '.gemini', 'antigravity');
        fs.mkdirSync(gmDir, { recursive: true });
        fs.writeFileSync(path.join(gmDir, 'custom_models.json'), JSON.stringify({
            models: [
                { name: 'models/gpt-4o', apiUrl: 'https://api.openai.com/v1/chat/completions', apiKey: 'none', enabled: false },
                { name: 'models/claude-3-5-sonnet', apiUrl: 'https://api.anthropic.com/v1/messages', apiKey: 'none', enabled: false },
                { name: 'models/llama3', apiUrl: 'http://localhost:11434/v1/chat/completions', apiKey: 'none', enabled: false },
            ],
        }));
        delete require.cache[require.resolve(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy.js'))];
        const proxyMod = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy.js'));
        const migrated = proxyMod.loadCustomModels();
        assert.strictEqual(migrated.length, 1);
        assert.strictEqual(migrated[0].name, 'models/custom-model');

        // 4. User-configured models must NEVER be overwritten
        fs.writeFileSync(path.join(gmDir, 'custom_models.json'), JSON.stringify({
            models: [
                { name: 'models/gpt-4o', displayName: 'GPT-4o', provider: 'openai', apiFormat: 'openai', externalModelName: 'gpt-4o', apiUrl: 'https://api.openai.com/v1/chat/completions', apiKey: 'sk-real-user-key-1234', enabled: true },
                { name: 'models/claude-3-5-sonnet', displayName: 'Claude 3.5 Sonnet', provider: 'anthropic', apiFormat: 'anthropic', externalModelName: 'claude-3-5-sonnet', apiUrl: 'https://api.anthropic.com/v1/messages', apiKey: 'none', enabled: false },
                { name: 'models/llama3', displayName: 'Llama 3', provider: 'openai', apiFormat: 'openai', externalModelName: 'llama3', apiUrl: 'http://localhost:11434/v1/chat/completions', apiKey: 'none', enabled: false },
            ],
        }));
        delete require.cache[require.resolve(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy.js'))];
        const proxyMod2 = require(path.join(ROOT, 'vendor/antigravity-model-proxy/dist/proxy.js'));
        const preserved = proxyMod2.loadCustomModels();
        assert.strictEqual(preserved.length, 1);
        assert.strictEqual(preserved[0].name, 'models/gpt-4o');
        assert.strictEqual(preserved[0].apiKey, 'sk-real-user-key-1234');
        const preservedOnDisk = JSON.parse(fs.readFileSync(path.join(gmDir, 'custom_models.json'), 'utf8'));
        assert.strictEqual(preservedOnDisk.models.length, 3);
    } finally {
        if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
        if (prevRealHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevRealHome;
        if (prevAccDir === undefined) delete process.env.ANTIGRAVITY_ACCOUNTS_DIR; else process.env.ANTIGRAVITY_ACCOUNTS_DIR = prevAccDir;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('GitHub star allowlist endpoint, IDE JSON release discovery, and in-app App/IDE update UI', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gh-upd-'));
    const prevHome = process.env.HOME;
    const prevRealHome = process.env.REAL_HOME;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    try {
        process.env.HOME = tmp;
        process.env.REAL_HOME = tmp;
        process.env.ANTIGRAVITY_TEST = '1';

        const upd = require(path.join(ROOT, 'bin/lib/patch/router/updater.js'));
        upd.clearUpdaterCacheForTest();
        const ideRel = await upd.discoverLatestRelease('ide', {
            force: true,
            fetchTextFn: async (u) => {
                if (u.includes('antigravity-ide-auto-updater')) {
                    return JSON.stringify([{ version: '2.11.0', execution_id: 'abc123' }]);
                }
                return '';
            },
        });
        assert.strictEqual(ideRel.version, '2.11.0');
        assert.ok(ideRel.url.includes('2.11.0-abc123'));

        const { handleTurboApiRequest } = require(path.join(ROOT, 'bin/lib/patch/router/turbo_api.js'));
        const reqBase = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };

        const rOkUrl = mockRes();
        assert.strictEqual(
            handleTurboApiRequest(
                { ...reqBase, url: '/api/turbo/open-url', method: 'POST' },
                rOkUrl,
                JSON.stringify({ url: 'https://github.com/RezaRashidi/antigravity-suite-manager' })
            ),
            true
        );
        assert.strictEqual(rOkUrl.out.statusCode, 200);
        const okUrlBody = JSON.parse(rOkUrl.out.body);
        assert.strictEqual(okUrlBody.ok, true);
        assert.strictEqual(okUrlBody.dryTest, true);

        const rBadUrl = mockRes();
        assert.strictEqual(
            handleTurboApiRequest(
                { ...reqBase, url: '/api/turbo/open-url', method: 'POST' },
                rBadUrl,
                JSON.stringify({ url: 'https://evil.example.org/phish' })
            ),
            true
        );
        assert.strictEqual(rBadUrl.out.statusCode, 400);
        assert.strictEqual(JSON.parse(rBadUrl.out.body).ok, false);

        const rApplyIde = mockRes();
        assert.strictEqual(
            handleTurboApiRequest(
                { ...reqBase, url: '/api/turbo/apply', method: 'POST' },
                rApplyIde,
                JSON.stringify({ target: 'ide', mode: 'full' })
            ),
            true
        );
        await new Promise((r) => setTimeout(r, 80));
        assert.strictEqual(rApplyIde.out.statusCode, 200);
        const applyIdeBody = JSON.parse(rApplyIde.out.body);
        assert.strictEqual(applyIdeBody.ok, true);
        assert.strictEqual(applyIdeBody.target, 'ide');
        assert.strictEqual(applyIdeBody.mode, 'full');
        assert.strictEqual(applyIdeBody.status.updating, true);

        const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
        assert.ok(uiSrc.includes('https://github.com/RezaRashidi/antigravity-suite-manager'));
        assert.ok(uiSrc.includes('Star on GitHub'));
        assert.ok(uiSrc.includes('renderProgressBannerCard'));
        assert.ok(uiSrc.includes('updEngineBtn'));
        assert.ok(uiSrc.includes('Update IDE'));
    } finally {
        if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
        if (prevRealHome === undefined) delete process.env.REAL_HOME; else process.env.REAL_HOME = prevRealHome;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST; else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
