'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function makeDomNode(tag, opts = {}) {
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const cls = new Set(String(opts.className || '').split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const node = {
        nodeType: 1,
        tagName: String(tag || 'div').toUpperCase(),
        id: opts.id || '',
        dataset: {},
        style: { setProperty: () => {} },
        children: [],
        childNodes: [],
        parentElement: null,
        isConnected: true,
        isContentEditable: Boolean(opts.isContentEditable),
        get childElementCount() { return node.children.length; },
        get className() { return Array.from(cls).join(' '); },
        set className(v) {
            cls.clear();
            for (const c of String(v || '').split(/\s+/).filter(Boolean)) cls.add(c);
        },
        classList: {
            add: (...a) => a.forEach((c) => cls.add(c)),
            remove: (...a) => a.forEach((c) => cls.delete(c)),
            contains: (c) => cls.has(c),
        },
        setAttribute: (k, v) => {
            attrs.set(k, String(v));
            if (k === 'id') node.id = String(v);
        },
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        addEventListener: (ev, fn) => { listeners.set(ev, fn); },
        removeEventListener: (ev) => { listeners.delete(ev); },
        appendChild: (ch) => {
            if (!ch) return ch;
            ch.parentElement = node;
            node.childNodes.push(ch);
            if (ch.nodeType === 1) node.children.push(ch);
            return ch;
        },
        insertBefore: (ch) => node.appendChild(ch),
        replaceChildren: (...items) => {
            node.replaceCount = (node.replaceCount || 0) + 1;
            node.children = [];
            node.childNodes = [];
            for (const it of items) {
                if (typeof it === 'string') node.childNodes.push({ nodeType: 3, textContent: it, parentElement: node });
                else if (it) node.appendChild(it);
            }
        },
        remove: () => {},
        contains: (t) => t === node || node.children.some((c) => c.contains?.(t)),
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: (sel) => {
            const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
            let cur = node;
            while (cur) {
                for (const s of parts) {
                    if (s === '[contenteditable]' && (cur.isContentEditable || cur.getAttribute?.('contenteditable') !== null)) return cur;
                    if (s === '[data-lexical-editor]' && cur.getAttribute?.('data-lexical-editor') !== null) return cur;
                    if (s === '.monaco-editor' && cur.classList?.contains('monaco-editor')) return cur;
                    if (s === '[role="textbox"]' && cur.getAttribute?.('role') === 'textbox') return cur;
                    if (s === 'textarea' && cur.tagName === 'TEXTAREA') return cur;
                    if (s === 'input' && cur.tagName === 'INPUT') return cur;
                }
                cur = cur.parentElement;
            }
            return null;
        },
        trigger: (ev, evObj) => {
            const fn = listeners.get(ev);
            if (fn) fn(evObj);
        },
    };
    if (opts.id) attrs.set('id', opts.id);
    return node;
}

describe('Prompt Input Typing Performance & Isolation', () => {
    test('multi_account_ui skips redundant rebuilds via renderSig and ignores typing mutations', async () => {
        const uiCode = require(path.join(ROOT, 'bin', 'lib', 'patch', 'ui_parts_loader.js'))
            .loadUiSource(path.join(ROOT, 'bin', 'lib', 'patch', 'multi_account_ui.js'));

        assert.ok(!uiCode.includes('30000'), 'multi_account_ui.js must NOT poll fetchState in background when dropdown is closed');
        assert.ok(!uiCode.includes('showFly = async'), 'hovering an account item must not block UI with async handler');
        assert.ok(uiCode.includes('targetEmail') && uiCode.includes('inFlightByEmail'), 'hover refresh must scope per account');

        const targetParent = makeDomNode('div');
        const editorHost = makeDomNode('div', {
            isContentEditable: true,
            attrs: { contenteditable: 'true', 'data-lexical-editor': 'true', role: 'textbox' },
        });
        const editorText = { nodeType: 3, parentElement: editorHost };
        const monacoHost = makeDomNode('div', { className: 'monaco-editor' });
        const body = makeDomNode('body');
        body.appendChild(targetParent);
        body.appendChild(editorHost);
        body.appendChild(monacoHost);

        const nodesById = new Map();
        let observerCb = null;
        let fetchCount = 0;
        const docListeners = new Map();

        const doc = {
            body,
            hidden: false,
            activeElement: editorHost,
            createElement: (tag) => makeDomNode(tag),
            createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
            getElementById: (id) => nodesById.get(id) || null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: (ev, fn) => {
                if (!docListeners.has(ev)) docListeners.set(ev, []);
                docListeners.get(ev).push(fn);
            },
            removeEventListener: () => {},
        };

        const origAppend = body.appendChild;
        body.appendChild = (ch) => {
            if (ch?.id) nodesById.set(ch.id, ch);
            return origAppend(ch);
        };
        const origTargetAppend = targetParent.appendChild;
        targetParent.appendChild = (ch) => {
            if (ch?.id) nodesById.set(ch.id, ch);
            return origTargetAppend(ch);
        };

        const win = {
            __AGY_ROUTER_HOST__: 'http://127.0.0.1:41999',
            __AGY_INITIAL_STATE__: {
                accounts: [{ email: 'user1@example.com', is_primary: true, quotas: [] }],
                bindings: { 'chat-1': { email: 'user1@example.com', model: 'Gemini 4' } },
                active_default: 'user1@example.com',
            },
            __antigravityFindTarget: () => ({ target: targetParent, insertAfter: null, floating: false }),
            __antigravityDetectCascadeId: () => 'chat-1',
            __antigravityAvailableConfigs: [],
            innerWidth: 1280,
            innerHeight: 800,
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => {},
        };

        class MockMutationObserver {
            constructor(cb) { observerCb = cb; }
            observe() {}
            disconnect() {}
        }

        const sandbox = {
            window: win,
            document: doc,
            localStorage: { getItem: () => null },
            CustomEvent: function (t, init) { this.type = t; this.detail = init?.detail; },
            MutationObserver: MockMutationObserver,
            fetch: async () => {
                fetchCount++;
                return { ok: true, json: async () => win.__AGY_INITIAL_STATE__ };
            },
            setTimeout,
            clearTimeout,
            setInterval: () => 0,
            clearInterval: () => {},
            history: {},
            Promise,
            Set,
            Date,
            JSON,
        };

        vm.runInNewContext(uiCode, sandbox);
        await new Promise((r) => setTimeout(r, 30));

        const pill = nodesById.get('antigravity-account-pill');
        assert.ok(pill, 'Account pill must mount on initial render');
        const initialReplaceCount = pill.replaceCount || 0;
        const initialFetches = fetchCount;

        // Repeated render with identical state must short-circuit via renderSig.
        win.__antigravityRenderSelector();
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(pill.replaceCount || 0, initialReplaceCount, 'Identical state must skip DOM rebuild via renderSig');

        // Typing keystroke + MutationObserver inside contenteditable/Lexical/Monaco must be ignored.
        for (const fn of (docListeners.get('input') || [])) fn({ target: editorHost });
        assert.ok(observerCb, 'MutationObserver must be registered');
        observerCb([
            { target: editorText, addedNodes: [] },
            { target: monacoHost, addedNodes: [] },
        ]);
        await new Promise((r) => setTimeout(r, 360));
        assert.equal(fetchCount, initialFetches, 'Typing mutations must NOT trigger fetchState');
        assert.equal(pill.replaceCount || 0, initialReplaceCount, 'Typing mutations must NOT rebuild account pill');
    });

    test('flyout, styles.css, mount.js, and IDE patch maintain performance isolation contracts', () => {
        const flyCode = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'patch', 'ui', 'flyout.js'), 'utf8');
        assert.ok(flyCode.includes('agy-flyout-verify-link'));
        assert.ok(flyCode.includes('Logged Out / Session Expired'));
        assert.ok(flyCode.includes('Refresh Failed') && flyCode.includes('Not Refreshed (Cached)'));

        const cssCode = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'patch', 'ui', 'styles.css'), 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '');
        assert.ok(!/:has\(/i.test(cssCode), 'styles.css must NOT contain :has() selectors');
        assert.ok(!/(^|[^\w-])\.agy-toast(?![\w-])/m.test(cssCode), 'styles.css must NOT style native .agy-toast (blocks clicks on notification permission dialog)');
        assert.ok(cssCode.includes('#antigravity-account-toast') && cssCode.includes('.agy-suite-toast'), 'styles.css must scope toast styles to suite toast selectors');

        const mountCode = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'patch', 'ui', 'mount.js'), 'utf8');
        assert.ok(!mountCode.includes('el.getBoundingClientRect().height > 0'));
        assert.ok(!mountCode.includes('el.getBoundingClientRect().width > 0'));
        assert.ok(mountCode.includes('__antigravityMountInit'));
        assert.ok(mountCode.includes('footerHidden') && mountCode.includes('footerMo.disconnect()') && mountCode.includes('disconnectFooterMo'));
        assert.ok(mountCode.includes('optimizeRtl'));

        const ideCode = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'patch', 'antigravity-multi-account-ide.js'), 'utf8');
        assert.ok(ideCode.includes('target._agyInjected'));
        assert.ok(ideCode.includes('4000') || ideCode.includes('5000'));

        const mockWindow = { addEventListener: () => {}, removeEventListener: () => {} };
        const mockDocument = {
            querySelectorAll: (sel) => {
                if (sel === '[data-testid="model-selector-trigger"]') {
                    return [{
                        closest: () => ({ parentElement: null }),
                        parentElement: { closest: () => ({ firstElementChild: {} }) },
                    }];
                }
                if (sel === 'button[title="Reset State"], button[title*="Reset"]') {
                    return [{
                        closest: () => ({ style: { setProperty: () => {} } }),
                        parentElement: null,
                    }];
                }
                return [];
            },
            querySelector: (sel) => (sel === '[data-testid="conversation-view"]' ? { getAttribute: () => 'cascade-test-123' } : null),
            getElementById: () => null,
            addEventListener: () => {},
        };

        vm.runInNewContext(mountCode, {
            window: mockWindow,
            document: mockDocument,
            MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
            setTimeout,
            clearTimeout,
        });
        assert.equal(typeof mockWindow.__antigravityDetectCascadeId, 'function');
        assert.equal(mockWindow.__antigravityDetectCascadeId(), 'cascade-test-123');
        assert.equal(typeof mockWindow.__antigravityFindTarget, 'function');
        assert.ok(mockWindow.__antigravityFindTarget());
    });
});
