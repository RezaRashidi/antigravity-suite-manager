'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function createMiniDom(vw = 390, vh = 844) {
    const byId = new Map();
    const makeNode = (tag, ns = '') => {
        const cls = new Set();
        const attrs = new Map();
        const listeners = new Map();
        let textVal = '';
        let innerHtmlVal = '';
        const node = {
            nodeType: 1,
            tagName: String(tag || 'div').toLowerCase(),
            namespaceURI: ns || 'http://www.w3.org/1999/xhtml',
            id: '',
            type: '',
            value: '',
            dataset: {},
            children: [],
            childNodes: [],
            parentElement: null,
            parentNode: null,
            isConnected: true,
            scrollTop: 0,
            offsetWidth: 332,
            offsetHeight: 200,
            style: (() => {
                let rawCss = '';
                const s = {
                    overflow: '', color: '', marginTop: '', display: '', opacity: '',
                    left: '', right: '', top: '', bottom: '', width: '', height: '', maxHeight: '',
                    get cssText() { return rawCss; },
                    set cssText(v) {
                        rawCss = String(v || '');
                        for (const part of rawCss.split(';')) {
                            const idx = part.indexOf(':');
                            if (idx > 0) {
                                const prop = part.slice(0, idx).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                                s[prop] = part.slice(idx + 1).trim();
                            }
                        }
                    },
                };
                return s;
            })(),
            classList: {
                add: (...a) => a.forEach((c) => cls.add(c)),
                remove: (...a) => a.forEach((c) => cls.delete(c)),
                contains: (c) => cls.has(c),
                toggle: (c, f) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : (f ? cls.add(c) : cls.delete(c))),
            },
            get className() { return Array.from(cls).join(' '); },
            set className(v) { cls.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) cls.add(c); },
            get textContent() { return node.childNodes.length ? node.childNodes.map((c) => c.textContent || '').join('') : textVal; },
            set textContent(v) { textVal = String(v ?? ''); node.children = []; node.childNodes = []; },
            get innerHTML() { return innerHtmlVal; },
            set innerHTML(v) { innerHtmlVal = String(v); },
            get childElementCount() { return node.children.length; },
            setAttribute(k, v) {
                attrs.set(k, String(v));
                if (k === 'id') { node.id = String(v); byId.set(node.id, node); }
                if (k === 'class') node.className = String(v);
            },
            getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
            addEventListener: (ev, fn) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(fn);
            },
            removeEventListener: () => {},
            click() {
                for (const fn of (listeners.get('click') || [])) fn({ preventDefault() {}, stopPropagation() {}, target: node });
            },
            focus() {},
            select() {},
            contains: (other) => other === node || node.children.some((c) => c.contains?.(other)),
            appendChild(c) {
                if (!c) return c;
                c.parentElement = node;
                c.parentNode = node;
                node.childNodes.push(c);
                if (c.nodeType === 1) node.children.push(c);
                return c;
            },
            replaceChildren(...items) {
                node.children = [];
                node.childNodes = [];
                for (const it of items) node.appendChild(it);
            },
            remove() {
                if (node.id) byId.delete(node.id);
                if (node.parentNode) {
                    node.parentNode.children = node.parentNode.children.filter((x) => x !== node);
                    node.parentNode.childNodes = node.parentNode.childNodes.filter((x) => x !== node);
                }
            },
            querySelector(sel) {
                const walk = (root) => {
                    for (const ch of root.children || []) {
                        if (matchesSel(ch, sel)) return ch;
                        const deep = walk(ch);
                        if (deep) return deep;
                    }
                    return null;
                };
                return walk(node);
            },
            querySelectorAll(sel) {
                const out = [];
                const walk = (root) => {
                    for (const ch of root.children || []) {
                        if (matchesSel(ch, sel)) out.push(ch);
                        walk(ch);
                    }
                };
                walk(node);
                return out;
            },
            closest(sel) {
                let cur = node;
                while (cur) {
                    if (matchesSel(cur, sel)) return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
        };
        return node;
    };

    const matchesSel = (n, sel) => {
        if (!n || n.nodeType !== 1) return false;
        const mTagAttr = sel.match(/^([a-z]+)\[([a-z0-9-]+)="([^"]+)"\]$/i);
        if (mTagAttr) return n.tagName === mTagAttr[1].toLowerCase() && n.getAttribute(mTagAttr[2]) === mTagAttr[3];
        if (sel.startsWith('#')) return n.id === sel.slice(1);
        if (sel.startsWith('.')) return n.classList.contains(sel.slice(1));
        return n.tagName === sel.toLowerCase();
    };

    const head = makeNode('head');
    const body = makeNode('body');
    const docEl = makeNode('html');
    docEl.appendChild(head);
    docEl.appendChild(body);
    const document = {
        readyState: 'complete',
        documentElement: docEl,
        head,
        body,
        activeElement: null,
        title: 'Antigravity',
        createElement: (t) => makeNode(t),
        createElementNS: (ns, t) => makeNode(t, ns),
        createTextNode: (t) => ({ nodeType: 3, textContent: String(t ?? '') }),
        getElementById: (id) => byId.get(id) || null,
        querySelector: (sel) => docEl.querySelector(sel),
        querySelectorAll: (sel) => docEl.querySelectorAll(sel),
        addEventListener: () => {},
        removeEventListener: () => {},
        execCommand: () => false,
    };
    const window = {
        innerWidth: vw,
        innerHeight: vh,
        visualViewport: { width: vw, height: vh },
        location: { href: 'http://192.168.1.42:43001/', pathname: '/', hash: '', hostname: '192.168.1.42' },
        isSecureContext: false,
        navigator: { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } },
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        getComputedStyle: () => ({ backgroundColor: 'rgb(24, 24, 27)' }),
    };
    window.window = window;
    window.document = document;
    return { window, document };
}

function assertFinderPattern(grid, size, r0, c0) {
    for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
            const want = (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)) ? 1 : 0;
            assert.equal(grid[(r0 + dr) * size + (c0 + dc)], want, `finder (${r0},${c0}) mismatch at (${dr},${dc})`);
        }
    }
}

test('Account Selector updateDdPos becomes bottom sheet <=520px and clamps left/right edges >520px', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/01_state_and_widgets.js'), 'utf8');
    const fnMatch = src.match(/function updateDdPos\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'updateDdPos function must exist in 01_state_and_widgets.js');

    const runAtViewport = (vw, vh, btnRect) => {
        const { window, document } = createMiniDom(vw, vh);
        const btn = document.createElement('button');
        btn.setAttribute('id', 'agy-acc-btn');
        btn.getBoundingClientRect = () => btnRect;
        const dd = document.createElement('div');
        dd.setAttribute('id', 'agy-acc-dd');
        dd.className = 'agy-acc-dropdown open';
        const fly = document.createElement('div');
        fly.setAttribute('id', 'agy-flyout');
        document.body.appendChild(btn);
        document.body.appendChild(dd);
        document.body.appendChild(fly);

        const ctx = vm.createContext({ window, document });
        vm.runInContext(fnMatch[0], ctx);
        ctx.updateDdPos();
        return dd;
    };

    for (const [vw, vh, rect] of [
        [360, 640, { left: 72, right: 175, top: 580, bottom: 608, width: 103, height: 28 }],
        [390, 844, { left: 90, right: 195, top: 770, bottom: 798, width: 105, height: 28 }],
        [430, 932, { left: 110, right: 220, top: 860, bottom: 888, width: 110, height: 28 }],
    ]) {
        const dd = runAtViewport(vw, vh, rect);
        assert.ok(dd.classList.contains('agy-mobile-sheet'), `expected bottom sheet on ${vw}px`);
        assert.equal(dd.style.left, '8px');
        assert.equal(dd.style.right, '8px');
        assert.equal(dd.style.top, 'auto');
        assert.ok(dd.style.bottom.includes('safe-area-inset-bottom'), 'mobile sheet must honor safe-area-inset-bottom');
    }

    const tabletLeft = runAtViewport(700, 640, { left: 45, right: 150, top: 560, bottom: 588, width: 105, height: 28 });
    assert.ok(!tabletLeft.classList.contains('agy-mobile-sheet'));
    assert.ok(parseInt(tabletLeft.style.left, 10) >= 8, `left clipped on tablet: ${tabletLeft.style.left}`);
    assert.ok(parseInt(tabletLeft.style.left, 10) + 332 <= 700 - 8);

    const desktopRight = runAtViewport(700, 640, { left: 580, right: 692, top: 560, bottom: 588, width: 112, height: 28 });
    const dl = parseInt(desktopRight.style.left, 10);
    assert.ok(dl >= 8 && dl + 332 <= 700 - 8, `right-side dropdown escaped bounds: left=${dl}`);
});

test('Offline ISO-18004 SVG QR encoder builds valid matrices and zero-innerHTML CSP-safe SVG DOM', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/00_qr_svg.js'), 'utf8');
    const { window, document } = createMiniDom(390, 844);
    const ctx = vm.createContext({ root: window, window, document, TextEncoder, Uint8Array, Int8Array });
    vm.runInContext(src, ctx);
    const qr = window.__AntigravityQrSvg;

    for (const url of [
        'http://192.168.1.42:43001',
        'http://192.168.1.42:42999/s/tok_sample_123456',
        'https://agy.example.org/s/' + 'a'.repeat(96),
    ]) {
        const m = qr.encodeQrMatrix(url);
        assert.ok(m && m.size >= 21 && (m.size - 17) % 4 === 0, `invalid QR size for ${url}`);
        assertFinderPattern(m.grid, m.size, 0, 0);
        assertFinderPattern(m.grid, m.size, 0, m.size - 7);
        assertFinderPattern(m.grid, m.size, m.size - 7, 0);
        assert.equal(m.grid[(m.size - 8) * m.size + 8], 1, 'dark module must be set');

        const svg = qr.buildQrSvgElement(url, 160, 3);
        assert.ok(svg);
        assert.equal(svg.tagName, 'svg');
        assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
        const rect = svg.querySelector('rect');
        const pathEl = svg.querySelector('path');
        assert.ok(rect && rect.getAttribute('fill') === '#ffffff');
        assert.ok(pathEl && pathEl.getAttribute('fill') === '#000000');
        assert.match(pathEl.getAttribute('d') || '', /^M\d+ \d+h\d+v1h-\d+z/);
        assert.equal(document.body.innerHTML, '');
    }
});

test('Share UI renders QR drawer + lightbox and falls back to execCommand on HTTP LAN clipboard', async () => {
    const loader = require(path.join(ROOT, 'bin/lib/patch/ui_parts_loader.js'));
    const bundle = loader.loadUiSource(path.join(ROOT, 'bin/lib/patch/ui/share_ui.js'));
    assert.ok(bundle.includes('__AntigravityQrSvg'), 'share_ui bundle must include 00_qr_svg.js');

    const { window, document } = createMiniDom(390, 844);
    let execCopyCount = 0;
    document.execCommand = (cmd) => {
        if (cmd === 'copy') execCopyCount++;
        return true;
    };

    const mockListPayload = {
        ok: true,
        lsConnected: true,
        lanIps: ['192.168.1.42'],
        interfaces: [{ ip: '192.168.1.42', label: '192.168.1.42 (eth0)' }],
        ports: { chat: 42999, full: 43000, server: 43001 },
        accounts: [{ email: 'user1@example.com', tier: 'PRO' }],
        server: { enabled: true, username: 'admin', port: 43001, bindIp: '0.0.0.0', urls: [{ ip: '192.168.1.42', iface: 'eth0', url: 'http://192.168.1.42:43001' }] },
        shares: [{
            token: 'tok-test-1',
            url: 'http://192.168.1.42:42999/s/tok-test-1',
            scope: 'chat',
            cascadeId: '11111111-2222-3333-4444-555555555555',
            title: 'Mobile Test Chat',
            mode: 'interactive',
            allNetworks: true,
            urls: [{ ip: '192.168.1.42', iface: 'eth0', url: 'http://192.168.1.42:42999/s/tok-test-1' }],
        }],
        history: [],
    };

    const CustomEventStub = function CustomEvent(t, d) { return { type: t, detail: d?.detail }; };
    const ctx = vm.createContext({
        window,
        document,
        navigator: window.navigator,
        location: window.location,
        CustomEvent: CustomEventStub,
        Event: CustomEventStub,
        CSS: { escape: (s) => String(s) },
        TextEncoder,
        Uint8Array,
        Int8Array,
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async () => ({ ok: true, json: async () => mockListPayload }),
        getComputedStyle: window.getComputedStyle,
    });
    window.fetch = ctx.fetch;
    vm.runInContext(bundle, ctx);

    window.__antigravityShareController.openShare('11111111-2222-3333-4444-555555555555');
    await new Promise((r) => setTimeout(r, 25));

    const modal = document.getElementById('suite-share-chat-modal');
    assert.ok(modal, 'Share modal must open');

    const copyBtn = modal.querySelectorAll('button').find((b) => b.textContent === 'Copy');
    assert.ok(copyBtn, 'Copy button must exist');
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(execCopyCount >= 1, 'HTTP LAN clipboard fallback must invoke execCommand("copy")');

    const qrBtn = modal.querySelectorAll('button').find((b) => b.textContent === 'QR');
    assert.ok(qrBtn, 'QR toggle button must exist on active share row');
    qrBtn.click();
    const renderedSvg = modal.querySelector('svg[role="img"]');
    assert.ok(renderedSvg, 'Inline QR SVG must render inside share card');

    const enlargeBtn = modal.querySelectorAll('button').find((b) => b.textContent === 'Enlarge QR');
    assert.ok(enlargeBtn, 'Enlarge QR button must exist');
    enlargeBtn.click();
    const lightbox = document.getElementById('suite-share-qr-lightbox');
    assert.ok(lightbox && lightbox.querySelector('svg[role="img"]'), 'Fullscreen QR lightbox must open with SVG');
    document.getElementById('suite-share-chat-modal-backdrop').__agyCleanup();
});

test('Mobile CSS, Turbo tab bar, z-index hierarchy, and overlay guards satisfy contracts', () => {
    const mobileCss = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/mobile_server.css'), 'utf8');
    assert.match(mobileCss, /@media \(max-width:\s*768px\)/);
    assert.match(mobileCss, /100dvh/);
    assert.match(mobileCss, /safe-area-inset-bottom/);
    assert.match(mobileCss, /font-size:\s*16px\s*!important/);

    const turboCss = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/01_core_theme_and_api.js'), 'utf8');
    assert.ok(!turboCss.includes('max-height:124px'), 'Turbo mobile tab bar must not truncate tabs at 124px');
    assert.ok(turboCss.includes('overflow-x:auto'), 'Turbo mobile tab bar must scroll horizontally');
    assert.ok(turboCss.includes('height:100dvh;max-height:100dvh'), 'Turbo mobile modal must use 100dvh sheet');

    const chatTools = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/chat_tools/chat_tools_ui.js'), 'utf8');
    assert.ok(chatTools.includes('Math.max(8, Math.min('), 'Chat tools context menu must clamp left >= 8');

    const stallGuard = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/stall_guard/stall_guard_ui.js'), 'utf8');
    assert.ok(stallGuard.includes('max-width:calc(100vw - 24px)'), 'Stall guard banner must fit mobile viewport');
    assert.ok(stallGuard.includes('z-index:2147483645'), 'Stall guard banner must stay above modals');

    const speedTel = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/telemetry/parts/03_speed_telemetry.js'), 'utf8');
    assert.ok(!speedTel.includes('window.innerWidth - 424'), 'Speed popover must compute actual width instead of hardcoded 424');

    const stylesCss = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
    const infoBase = stylesCss.match(/\.agy-acc-info-btn\s*\{[^}]*\}/)?.[0] || '';
    assert.ok(infoBase.includes('display: none;'), 'Account info button must stay hidden on desktop by default');
    assert.ok(/@media\s*\(max-width:\s*640px\),\s*\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)\s*\{\s*\.agy-acc-info-btn\s*\{\s*display:\s*inline-flex;/.test(stylesCss), 'Account info button must appear only on mobile/touch viewports');
});
