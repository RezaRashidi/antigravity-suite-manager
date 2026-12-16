'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { JSDOM } = require(path.resolve(__dirname, '../runtime-ts/node_modules/jsdom'));

const ROOT = path.resolve(__dirname, '..');

function createServerTurboContext({ initialUpdateAvailable = true } = {}) {
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="mount"></div></body></html>', {
        url: 'https://antigravity.example.org/',
        runScripts: 'outside-only',
    });
    const { window } = dom;
    const { document } = window;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    let reloaded = false;
    window.__AGY_ROUTER_HOST__ = 'https://antigravity.example.org';
    window.__AGY_SHARE_GATEWAY_CONFIG__ = {
        isServerSession: true,
        isRemoteClient: true,
        isGuest: false,
    };

    const requests = [];
    let currentVersion = '4.1.0';
    let latestVersion = initialUpdateAvailable ? '4.2.0' : '4.1.0';
    let updateAvailable = initialUpdateAvailable;
    let healthUp = true;
    let statusPayload = { updating: false, stage: 'idle', progress: 0 };

    const mockFetch = async (url) => {
        const u = String(url);
        requests.push(u);
        const jsonResp = (obj, status = 200) => ({
            ok: status >= 200 && status < 300,
            status,
            json: async () => obj,
            text: async () => JSON.stringify(obj),
        });
        if (u.includes('/healthz')) {
            if (!healthUp) throw new Error('ECONNREFUSED');
            return jsonResp({ ok: true, status: 'ok' });
        }
        if (u.includes('/api/turbo/self-update?status=1')) {
            return jsonResp({ ok: true, version: currentVersion, status: statusPayload, service: { supported: true, active: false } });
        }
        if (u.includes('/api/turbo/self-update?force=1')) {
            updateAvailable = true;
            latestVersion = '4.2.0';
            return jsonResp({ ok: true, version: currentVersion, updateAvailable, latestVersion, repoVersion: '4.2.0', status: statusPayload });
        }
        if (u.endsWith('/api/turbo/self-update')) {
            statusPayload = { updating: true, stage: 'building', message: 'Building updated Antigravity Turbo...', progress: 55 };
            return jsonResp({ ok: true, started: true, restartRequested: true, patchInstalled: true, status: statusPayload });
        }
        if (u.endsWith('/api/turbo/daemon-restart')) {
            return jsonResp({ ok: true, restarting: true, method: 'systemd', version: currentVersion });
        }
        if (u.includes('/api/turbo/state')) {
            return jsonResp({
                ok: true,
                target: 'app',
                version: currentVersion,
                turboAvailable: true,
                turbo: {
                    version: currentVersion,
                    installed: true,
                    os: 'linux',
                    arch: 'amd64',
                    updateAvailable,
                    latestVersion,
                    repoVersion: latestVersion,
                    service: { supported: true, installed: true, active: true },
                    status: statusPayload,
                },
                app: { installed: true, version: '2.41.1', dir: '/opt/antigravity' },
                ide: { installed: false },
                patches: { app: [], ide: [] },
                updaters: {
                    app: { currentVersion: '2.41.1', latestVersion: '2.41.1', updateAvailable: false, outdatedPatches: [] },
                    ide: { currentVersion: '2.10.0', latestVersion: '2.10.0', updateAvailable: false, outdatedPatches: [] },
                },
                proxyConfig: { mode: 'auto' },
                net: { candidates: [] },
            });
        }
        if (u.includes('/api/updater/check')) {
            return jsonResp({ ok: true, target: 'app', currentVersion: '2.41.1', latestVersion: '2.41.1', status: {} });
        }
        if (u.includes('/api/multi-account/state')) {
            return jsonResp({ ok: true, router_online: true, active_default: 'user1@example.com', accounts: [] });
        }
        if (u.includes('/api/share/list')) {
            return jsonResp({ ok: true, shares: [], server: { enabled: true, url: 'https://antigravity.example.org' } });
        }
        return jsonResp({ ok: true });
    };

    const intervals = new Map();
    let nextId = 1;
    const fakeSetInterval = (fn) => {
        const id = nextId++;
        intervals.set(id, fn);
        return id;
    };
    const fakeClearInterval = (id) => {
        intervals.delete(id);
    };

    const src = require(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_ui.js'));
    const ctx = vm.createContext({
        window,
        document,
        location: window.location,
        fetch: mockFetch,
        localStorage: window.localStorage,
        AbortController: window.AbortController,
        MutationObserver: window.MutationObserver,
        CustomEvent: window.CustomEvent,
        Event: window.Event,
        HTMLElement: window.HTMLElement,
        CSS: window.CSS,
        setTimeout: window.setTimeout.bind(window),
        clearTimeout: window.clearTimeout.bind(window),
        setInterval: fakeSetInterval,
        clearInterval: fakeClearInterval,
        Date,
        Promise,
        URL,
        URLSearchParams,
        encodeURIComponent,
        decodeURIComponent,
        console,
    });
    vm.runInContext(src, ctx);
    vm.runInContext('try { window.location.reload = () => { globalThis.__reloaded = true; }; } catch (_) {}', ctx);

    const markReloadHook = () => { reloaded = true; };
    return {
        window,
        document,
        ctx,
        requests,
        intervals,
        setServerState: (s) => {
            if (s.currentVersion !== undefined) currentVersion = s.currentVersion;
            if (s.latestVersion !== undefined) latestVersion = s.latestVersion;
            if (s.updateAvailable !== undefined) updateAvailable = s.updateAvailable;
            if (s.healthUp !== undefined) healthUp = s.healthUp;
            if (s.statusPayload !== undefined) statusPayload = s.statusPayload;
        },
        getReloaded: () => reloaded || Boolean(ctx.__reloaded),
        tickIntervals: async () => {
            for (const fn of Array.from(intervals.values())) {
                await fn();
            }
            await new Promise((r) => setTimeout(r, 25));
        },
        markReloadHook,
    };
}

test('Turbo Control Center renders Turbo & Server Engine card exclusively outside Share modal and triggers update+reconnect flow', async () => {
    const sharePartsDir = path.join(ROOT, 'bin/lib/patch/ui/share_parts');
    for (const f of fs.readdirSync(sharePartsDir)) {
        const txt = fs.readFileSync(path.join(sharePartsDir, f), 'utf8');
        assert.ok(!txt.includes('daemon-restart') && !txt.includes('self-update'), `Share modal (${f}) must NOT contain Turbo self-update controls`);
    }

    const env = createServerTurboContext({ initialUpdateAvailable: true });
    const { document, ctx, requests } = env;

    // Wait for initial startLifecycle() -> fetchCheck(false), then open Turbo modal in Server Mode
    await new Promise((r) => setTimeout(r, 30));
    env.window.__antigravityOpenUpdaterModal();
    await new Promise((r) => setTimeout(r, 30));

    const engineCard = document.querySelector('[data-tb-section="turbo-server-engine"]');
    assert.ok(engineCard, 'Turbo & Server Engine card must render inside Turbo Control Center');
    assert.ok(engineCard.textContent.includes('v4.1.0'));
    assert.ok(engineCard.textContent.includes('Update -> v4.2.0'));
    assert.ok(engineCard.textContent.includes('systemd Service (Active)'));

    const buttons = Array.from(engineCard.querySelectorAll('button'));
    const updBtn = buttons.find((b) => b.textContent.includes('Update & Restart -> v4.2.0'));
    const restartBtn = buttons.find((b) => b.textContent === 'Restart Server');
    assert.ok(updBtn && restartBtn, 'Update & Restart and Restart Server buttons must exist');

    // Click Update & Restart -> launches async self-update and starts live polling
    updBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(requests.some((u) => u.endsWith('/api/turbo/self-update')), 'must POST /api/turbo/self-update');
    assert.ok(document.body.textContent.includes('[TURBO] Building updated Antigravity Turbo...'), 'must show live [TURBO] progress bar');

    // Simulate backend completing build and scheduling server restart
    env.setServerState({
        healthUp: false,
        statusPayload: { updating: false, stage: 'restarting', restarting: true, targetVersion: '4.2.0', progress: 98, message: 'Updated to v4.2.0 — restarting server...' },
    });
    await env.tickIntervals();
    assert.ok(document.body.textContent.includes('Updated to v4.2.0'), 'must transition UI to reconnecting card');

    // Poll attempt #1 (waits before probing), attempt #2 (/healthz succeeds with new version!)
    await env.tickIntervals();
    env.setServerState({
        healthUp: true,
        currentVersion: '4.2.0',
        latestVersion: '4.2.0',
        updateAvailable: false,
        statusPayload: { updating: false, stage: 'done', progress: 100 },
    });
    await env.tickIntervals();
    assert.ok(requests.some((u) => u.includes('/healthz')), 'must poll /healthz during server restart reconnect');
});

test('Restart Server requires two-step confirmation before POST /api/turbo/daemon-restart', async () => {
    const env = createServerTurboContext({ initialUpdateAvailable: false });
    const { document, window, requests } = env;

    await new Promise((r) => setTimeout(r, 30));
    window.__antigravityOpenUpdaterModal();
    await new Promise((r) => setTimeout(r, 30));

    const engineCard = document.querySelector('[data-tb-section="turbo-server-engine"]');
    const firstRestartBtn = Array.from(engineCard.querySelectorAll('button')).find((b) => b.textContent === 'Restart Server');
    assert.ok(firstRestartBtn);
    firstRestartBtn.click();
    assert.equal(requests.filter((u) => u.endsWith('/api/turbo/daemon-restart')).length, 0, 'first click only arms confirmation');

    const armedRestartBtn = Array.from(document.querySelectorAll('[data-tb-section="turbo-server-engine"] button')).find((b) => b.textContent === 'Confirm Server Restart');
    assert.ok(armedRestartBtn, 'second click label must show Confirm Server Restart');
    armedRestartBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(requests.filter((u) => u.endsWith('/api/turbo/daemon-restart')).length, 1, 'confirmed click must POST /api/turbo/daemon-restart');
});

test('Turbo modal CSS maintains compact IDE-grade sizing scale', () => {
    const cssSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/01_core_theme_and_api.js'), 'utf8');
    assert.ok(cssSrc.includes('width:960px;max-width:100%;height:660px;'), 'sheet dimensions should be 960x660');
    assert.ok(cssSrc.includes('font-size:13px;direction:ltr;'), 'modal base font should be compact 13px');
    assert.ok(cssSrc.includes('.tb-sidebar{width:200px;'), 'sidebar width should be compact 200px');
    assert.ok(cssSrc.includes('.tb-btn{border:none;background:var(--tb-primary);color:var(--tb-primary-fg);border-radius:8px;padding:6px 12px;font-size:12px;'), 'buttons should use compact 6px 12px / 12px scale');
});
