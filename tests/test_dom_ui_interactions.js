'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { JSDOM } = require(path.resolve(__dirname, '../runtime-ts/node_modules/jsdom'));

const ROOT = path.resolve(__dirname, '..');

test('runtime_core.bundle.js Pure-DOM builder + DisposableScope work cleanly in real JSDOM', () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', {
        url: 'http://127.0.0.1:41999/',
        runScripts: 'outside-only',
    });
    const { window } = dom;
    const { document } = window;
    const bundleSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/runtime_core.bundle.js'), 'utf8');
    const ctx = vm.createContext({
        window,
        document,
        globalThis: window,
        setTimeout: window.setTimeout.bind(window),
        clearTimeout: window.clearTimeout.bind(window),
        setInterval: window.setInterval.bind(window),
        clearInterval: window.clearInterval.bind(window),
        MutationObserver: window.MutationObserver,
        CustomEvent: window.CustomEvent,
        Event: window.Event,
    });
    vm.runInContext(bundleSrc, ctx);

    const rt = window.__AntigravityRuntimeTS;
    assert.ok(rt && typeof rt.el === 'function' && typeof rt.DisposableScope === 'function');

    // Pure-DOM XSS defense: unsafe href becomes '#', HTML tags render as literal text nodes
    const evilLink = rt.el(document, 'a', {
        href: 'javascript:alert(1)',
        text: '<img src=x onerror=alert(1)>',
    });
    document.getElementById('mount').appendChild(evilLink);
    assert.equal(evilLink.getAttribute('href'), '#');
    assert.equal(document.querySelectorAll('img').length, 0);
    assert.equal(evilLink.textContent, '<img src=x onerror=alert(1)>');

    // DisposableScope cleans up listeners completely on dispose()
    const scope = new rt.DisposableScope();
    let clicks = 0;
    const btn = rt.el(document, 'button', { text: 'Apply' });
    scope.on(btn, 'click', () => { clicks++; });
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(clicks, 1);

    scope.dispose();
    btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(clicks, 1, 'listener must NOT fire after DisposableScope.dispose()');
});

test('RTL font autocomplete renders matching fonts, selects via keyboard, and destroys listeners cleanly in JSDOM', () => {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
        url: 'http://127.0.0.1:41999/',
    });
    const { window } = dom;
    const { document } = window;
    const rtlStyles = require(path.join(ROOT, 'bin/lib/patch/rtl/rtl_styles.js'));

    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);

    let selected = '';
    const catalog = {
        all: ['Inter', 'Vazirmatn', 'Vazir Code', 'JetBrains Mono'],
        fa: ['Vazirmatn', 'Vazir Code'],
        en: ['Inter'],
        code: ['JetBrains Mono'],
        weights: { vazirmatn: [400, 500, 700] },
    };

    const handle = rtlStyles.attachFontAutocomplete(
        document,
        input,
        'fa',
        () => catalog,
        (fontName) => { selected = fontName; },
        false
    );

    // Focus opens preferred FA fonts in menu
    input.dispatchEvent(new window.Event('focus', { bubbles: true }));
    const menu = document.getElementById('ag-rtl-font-menu');
    assert.ok(menu && menu.style.display === 'block', 'font menu must open on focus');
    assert.ok(menu.textContent.includes('Vazirmatn') && menu.textContent.includes('Vazir Code'));

    // Filter with input event + pick via ArrowDown + Enter
    input.value = 'Vazirmat';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.equal(selected, 'Vazirmatn');
    assert.equal(input.value, 'Vazirmatn');
    assert.equal(menu.style.display, 'none');

    // Destroy handle and re-open must NOT leak suite:rtl-fonts-updated listeners
    let getFontCalls = 0;
    const h2 = rtlStyles.attachFontAutocomplete(
        document,
        input,
        'fa',
        () => { getFontCalls++; return catalog; },
        () => {},
        false
    );
    input.dispatchEvent(new window.Event('focus', { bubbles: true }));
    const callsOpen = getFontCalls;
    h2.destroy();
    window.dispatchEvent(new window.CustomEvent('suite:rtl-fonts-updated'));
    assert.equal(getFontCalls, callsOpen, 'destroyed autocomplete must detach window suite:rtl-fonts-updated listener');
    handle.destroy();
});

test('share_parts renderActiveShareRow builds Pure-DOM cards, handles revoke, and prevents XSS', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
        url: 'http://127.0.0.1:41999/',
    });
    const { window } = dom;
    const { document } = window;
    const src = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/02_modal_lists_history.js'), 'utf8');

    const elFn = (tag, style, textOrChildren, attrs) => {
        const node = document.createElement(tag);
        if (style) node.setAttribute('style', style);
        if (Array.isArray(textOrChildren)) {
            for (const ch of textOrChildren) if (ch) node.appendChild(ch);
        } else if (textOrChildren !== undefined && textOrChildren !== null) {
            node.textContent = String(textOrChildren);
        }
        if (attrs) {
            for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
        }
        return node;
    };

    let revokeCalls = 0;
    let shareCountsEvents = 0;
    window.addEventListener('suite:share-counts', () => { shareCountsEvents++; });

    const ctx = vm.createContext({
        window,
        document,
        CustomEvent: window.CustomEvent,
        el: elFn,
        getRouterBase: () => 'http://127.0.0.1:41999',
        fetch: async (u) => {
            if (String(u).endsWith('/api/share/revoke')) revokeCalls++;
            return { ok: true, json: async () => ({ ok: true }) };
        },
        navigator: { clipboard: { writeText: async () => {} } },
    });
    vm.runInContext(src, ctx);

    const statusMsg = document.createElement('div');
    const modalObj = {
        formState: {}, srvForm: {}, fg: '#fff', muted: '#222', border: '#333', inputBg: '#111', bg: '#000', dark: true,
        statusMsg, modal: document.getElementById('root'), tabBarSlot: document.createElement('div'),
        formSlot: document.createElement('div'), listSlot: document.createElement('div'),
        setStatus: () => {}, flashBtnLabel: () => {}, fmtRel: () => 'now', fmtTime: () => 'now',
        renderActiveListSection: () => {},
        silentRefreshStatusOnly: async () => {},
        latestData: {
            shares: [{ token: 'tok1', url: 'http://127.0.0.1:41999/s/tok1', title: '<script>xss()</script>', scope: 'chat', cascadeId: '11111111' }],
            counts: { total: 1, limited: 1, full: 0, server: 0 },
        },
    };
    ctx.attachShareModalLists(modalObj);

    const row = modalObj.renderActiveShareRow(modalObj.latestData.shares[0]);
    document.getElementById('root').appendChild(row);
    assert.equal(document.querySelectorAll('script').length, 0, 'XSS script title must not execute');
    assert.ok(row.textContent.includes('<script>xss()</script>'));

    const revokeBtn = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === 'Revoke');
    assert.ok(revokeBtn, 'expected Revoke button in share row');
    revokeBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(revokeCalls, 1);
    assert.equal(modalObj.latestData.shares.length, 0);
    assert.equal(shareCountsEvents, 1);
    assert.equal(statusMsg.textContent, 'Share link revoked immediately.');
});

test('flyout omits duplicate Gemini 4 Argon group and auto_updater shows Restart APP Now banner', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
        url: 'http://127.0.0.1:41999/',
    });
    const { window } = dom;
    const { document } = window;

    // 1. Flyout removes synthetic Gemini 4 Argon section when Gemini Models exists.
    const flySrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8');
    const domEl = (tag, opts = {}, children = []) => {
        const el = document.createElement(tag);
        if (opts.className) el.className = opts.className;
        if (opts.style) el.setAttribute('style', opts.style);
        if (opts.text !== undefined) el.textContent = String(opts.text);
        if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) el.setAttribute(k, String(v));
        for (const ch of (Array.isArray(children) ? children : [])) if (ch) el.appendChild(ch);
        return el;
    };
    const flyCtx = vm.createContext({
        window, document, domEl,
        clearChildren: (el) => { el.textContent = ''; },
        normalizeEmail: (e) => String(e || ''),
        getAccountLabelByEmail: (e) => String(e || ''),
        getAccountDisplayEmail: (a) => a?.email || '',
        escapeHtml: (s) => String(s || ''),
        sanitizeHttpsUrl: (u) => u,
        formatCount: (n) => String(n || 0),
        fmtResetTime: () => '',
        fmtRemaining: () => '1h',
        calcPct: (f) => Math.round((f ?? 1) * 100),
    });
    vm.runInContext(flySrc, flyCtx);
    const flyEl = document.createElement('div');
    document.body.appendChild(flyEl);
    window.__antigravityShowFlyout(flyEl, {
        email: 'user1@example.com',
        license_status: 'ok',
        tier: 'Paid Pro',
        quotas: [
            { family: 'gemini', window: 'weekly', fraction: 0.9, label: 'Weekly Limit Remaining' },
            { family: 'argon', window: 'weekly', fraction: 0.9, label: 'Weekly Limit' },
            { family: 'claude', window: 'weekly', fraction: 1.0, label: 'Weekly Limit Remaining' },
        ],
    }, null, null);
    assert.ok(flyEl.textContent.includes('Gemini Models'), 'expected Gemini Models group rendered');
    assert.ok(!flyEl.textContent.includes('Gemini 4 Argon'), 'expected duplicate Gemini 4 Argon group omitted');

    // 2. auto_updater renders Restart APP Now banner after update and Dismiss clears it.
    const updSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/01_core_theme_and_api.js'), 'utf8');
    const updCtx = vm.createContext({
        window, document, console, localStorage: { getItem: () => null, setItem: () => {} },
        location: { href: 'app://local', protocol: 'app:', hostname: '' },
        setTimeout, clearTimeout, setInterval, clearInterval,
        domEl: (tag, opts = {}, children = []) => domEl(tag, opts, children),
        getOrMountButton: () => null,
        renderModalBody: () => {},
        showToast: () => {},
        postTurbo: async () => ({ ok: true }),
    });
    vm.runInContext(updSrc, updCtx);
    updCtx.markTargetRestartRequired('app', { message: 'Update complete', updatedAt: new Date(Date.now() + 5000).toISOString() });
    assert.equal(updCtx.isTargetRestartRequired('app'), true);
    const banner = updCtx.renderRestartBannerCard('app', { message: 'Update complete' });
    assert.ok(banner.textContent.includes('Restart APP Now'), 'expected Restart APP Now button in banner');
    const dismissBtn = Array.from(banner.querySelectorAll('button')).find((b) => b.textContent === 'Dismiss');
    assert.ok(dismissBtn);
    dismissBtn.click();
    assert.equal(updCtx.isTargetRestartRequired('app'), false);
});

