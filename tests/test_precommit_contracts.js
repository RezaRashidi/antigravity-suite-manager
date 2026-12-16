'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function makeVpnDomNode(tag, opts = {}) {
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const cls = new Set(String(opts.className || '').split(/\s+/).filter(Boolean));
    const listeners = new Map();
    let textVal = opts.text !== undefined ? String(opts.text) : '';
    const node = {
        nodeType: 1,
        tagName: String(tag || 'div').toUpperCase(),
        id: opts.id || '',
        type: opts.type || '',
        value: opts.value !== undefined ? String(opts.value) : '',
        placeholder: opts.placeholder || '',
        disabled: false,
        style: { cssText: '', background: '', display: '', colorScheme: '' },
        children: [],
        childNodes: [],
        parentElement: null,
        get className() { return Array.from(cls).join(' '); },
        set className(v) {
            cls.clear();
            for (const c of String(v || '').split(/\s+/).filter(Boolean)) cls.add(c);
        },
        classList: {
            add: (...a) => a.forEach((c) => cls.add(c)),
            remove: (...a) => a.forEach((c) => cls.delete(c)),
            toggle: (c, force) => (force === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : (force ? cls.add(c) : cls.delete(c))),
            contains: (c) => cls.has(c),
        },
        get textContent() {
            if (node.childNodes.length) {
                return node.childNodes.map((c) => (c.nodeType === 3 ? c.textContent : c.textContent)).join('');
            }
            return textVal;
        },
        set textContent(v) {
            textVal = String(v || '');
            node.children = [];
            node.childNodes = textVal ? [{ nodeType: 3, textContent: textVal, parentElement: node }] : [];
        },
        setAttribute: (k, v) => {
            attrs.set(k, String(v));
            if (k === 'id') node.id = String(v);
        },
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        addEventListener: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
        },
        removeEventListener: (ev, fn) => {
            const list = listeners.get(ev) || [];
            listeners.set(ev, list.filter((f) => f !== fn));
        },
        dispatchEvent: async (evObj) => {
            const list = listeners.get(evObj?.type) || [];
            for (const fn of list) await fn(evObj);
        },
        click: async () => { await node.dispatchEvent({ type: 'click', target: node }); },
        appendChild: (ch) => {
            if (!ch) return ch;
            ch.parentElement = node;
            node.childNodes.push(ch);
            if (ch.nodeType === 1) node.children.push(ch);
            return ch;
        },
        replaceChildren: (...items) => {
            textVal = '';
            node.children = [];
            node.childNodes = [];
            for (const it of items) {
                if (typeof it === 'string') node.childNodes.push({ nodeType: 3, textContent: it, parentElement: node });
                else if (it) node.appendChild(it);
            }
        },
        remove: () => {
            if (!node.parentElement) return;
            node.parentElement.children = node.parentElement.children.filter((c) => c !== node);
            node.parentElement.childNodes = node.parentElement.childNodes.filter((c) => c !== node);
            node.parentElement = null;
        },
    };
    return node;
}

function walkDom(root, pred, out = []) {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) walkDom(c, pred, out);
    return out;
}

function walkFiles(dir, filterFn, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkFiles(full, filterFn, out);
        else if (!filterFn || filterFn(full)) out.push(full);
    }
    return out;
}

describe('Pre-Commit Contracts & Behavioral Checks', () => {
    test('vpn_banner.js renders proxy-status, proxy-test, proxy-scan, and proxy-config JSON contracts', async () => {
        const vpnCode = fs.readFileSync(path.join(ROOT, 'bin', 'lib', 'patch', 'ui', 'vpn_banner.js'), 'utf8');
        const body = makeVpnDomNode('body');
        const pillDot = makeVpnDomNode('span', { id: 'agy-proxy-pill-dot' });
        const proxyPillBtn = makeVpnDomNode('button', { id: 'agy-acc-proxy' });
        proxyPillBtn.appendChild(pillDot);
        proxyPillBtn.appendChild({ nodeType: 3, textContent: 'Proxy', parentElement: proxyPillBtn });
        body.appendChild(proxyPillBtn);

        const doc = {
            body,
            hidden: false,
            documentElement: makeVpnDomNode('html'),
            createElement: (tag) => makeVpnDomNode(tag),
            createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
            getElementById: (id) => walkDom(body, (n) => n.id === id)[0] || null,
            querySelector: () => null,
            addEventListener: () => {},
            removeEventListener: () => {},
        };

        const fetchLog = [];
        const win = {
            __AGY_ROUTER_HOST__: 'http://127.0.0.1:41999',
            __AGY_SESSION_TOKEN__: 'test-tok',
            __antigravityRefreshModels: () => {},
            matchMedia: () => ({ matches: true }),
            addEventListener: () => {},
            removeEventListener: () => {},
        };

        const sandbox = {
            window: win,
            document: doc,
            localStorage: { getItem: () => null },
            AbortController: undefined,
            getComputedStyle: () => ({ backgroundColor: '' }),
            fetch: async (url, opts) => {
                fetchLog.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
                if (url.endsWith('/api/multi-account/proxy-status')) {
                    return {
                        ok: true,
                        json: async () => ({
                            ok: true,
                            vpnStatus: 'vpn_disconnected',
                            activeProxy: 'direct',
                            viaTun: false,
                            tun: { active: false },
                            lastStatusCode: 403,
                            lastError: 'HTTP 403',
                            config: { mode: 'auto', protocol: 'socks5', host: '127.0.0.1', port: 1080, username: '', hasPassword: false },
                        }),
                    };
                }
                if (url.endsWith('/api/multi-account/proxy-test')) {
                    return {
                        ok: true,
                        json: async () => ({
                            ok: true,
                            redactedProxy: 'socks5://user:***@127.0.0.1:1080',
                            statusCode: 200,
                            latencyMs: 42,
                        }),
                    };
                }
                if (url.endsWith('/api/multi-account/proxy-scan')) {
                    return {
                        ok: true,
                        json: async () => ({
                            ok: true,
                            viaTun: true,
                            results: [
                                { url: 'direct', source: 'tun:tun0', ok: true, statusCode: 200, latencyMs: 18 },
                            ],
                            status: {
                                vpnStatus: 'ok',
                                activeProxy: 'direct',
                                viaTun: true,
                                tun: { active: true, primaryInterface: 'tun0', interfaces: ['tun0'], defaultRoute: true },
                                lastStatusCode: 200,
                                config: { mode: 'tun', protocol: 'socks5', host: '127.0.0.1', port: 1080 },
                            },
                        }),
                    };
                }
                if (url.endsWith('/api/multi-account/proxy-config')) {
                    return {
                        ok: true,
                        json: async () => ({
                            ok: true,
                            probeResult: {
                                ok: true,
                                redactedProxy: 'http://127.0.0.1:2070',
                                statusCode: 200,
                                latencyMs: 25,
                            },
                            status: {
                                vpnStatus: 'ok',
                                activeProxy: 'http://127.0.0.1:2070',
                                lastStatusCode: 200,
                                config: { mode: 'http', protocol: 'http', host: '127.0.0.1', port: 2070 },
                            },
                        }),
                    };
                }
                throw new Error(`Unexpected fetch URL: ${url}`);
            },
            setTimeout,
            clearTimeout,
            setInterval: () => ({ unref: () => {} }),
            clearInterval: () => {},
            Object,
            Array,
            String,
            Number,
            Boolean,
            JSON,
        };

        vm.runInNewContext(vpnCode, sandbox);
        await win.__antigravityPollProxyStatus();

        const banner = doc.getElementById('agy-vpn-banner');
        assert.ok(banner, 'Disconnected vpnStatus must render #agy-vpn-banner');
        assert.match(banner.textContent, /Proxy disconnected \(HTTP 403\)/);
        assert.match(pillDot.style.background, /--agy-red/);

        win.__antigravityOpenProxySettings();
        const modal = doc.getElementById('agy-proxy-modal-backdrop');
        assert.ok(modal, 'Proxy settings modal must open');

        const buttons = walkDom(modal, (n) => n.tagName === 'BUTTON');
        const btnByText = (lbl) => buttons.find((b) => b.textContent.trim() === lbl);

        // Exercise proxy-test (redactedProxy + latencyMs)
        await btnByText('Test').click();
        const resultsBox = walkDom(modal, (n) => n.classList.contains('agy-proxy-results'))[0];
        assert.match(resultsBox.textContent, /socks5:\/\/user:\*\*\*@127\.0\.0\.1:1080 \(test\) -> HTTP 200 \(42ms\)/);

        // Exercise proxy-scan (results + viaTun + status)
        await btnByText('Scan Ports').click();
        assert.match(resultsBox.textContent, /TUN \(tun0\) -> HTTP 200 \(18ms\)/);
        assert.equal(doc.getElementById('agy-vpn-banner'), null, 'Healthy scan status must dismiss disconnected banner');
        const modeSel = walkDom(modal, (n) => n.tagName === 'SELECT')[0];
        assert.equal(modeSel.value, 'direct', 'viaTun=true / mode=tun must normalize mode select to direct');

        // Exercise proxy-config (probeResult)
        await btnByText('Save & Apply').click();
        const statusBadge = walkDom(modal, (n) => n.classList.contains('agy-proxy-status-box'))[0];
        assert.match(statusBadge.textContent, /Connected \(http:\/\/127\.0\.0\.1:2070, HTTP 200\)/);
        assert.match(resultsBox.textContent, /http:\/\/127\.0\.0\.1:2070 \(saved\) -> HTTP 200 \(25ms\)/);
    });

    test('auto_updater_parts actions and payload shapes match Go internal/gateway handlers', () => {
        const partsDir = path.join(ROOT, 'bin', 'lib', 'patch', 'ui', 'auto_updater_parts');
        const partFiles = fs.readdirSync(partsDir).filter((f) => f.endsWith('.js')).sort();
        const uiSrc = partFiles.map((f) => fs.readFileSync(path.join(partsDir, f), 'utf8')).join('\n');

        const gwDir = path.join(ROOT, 'internal', 'gateway');
        const gwFiles = fs.readdirSync(gwDir).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'));
        const gwSrc = gwFiles.map((f) => fs.readFileSync(path.join(gwDir, f), 'utf8')).join('\n');
        const opsSrc = fs.readFileSync(path.join(gwDir, 'api_turbo_ops.go'), 'utf8');
        const turboSrc = fs.readFileSync(path.join(gwDir, 'api_turbo.go'), 'utf8');
        const modelsSrc = fs.readFileSync(path.join(gwDir, 'api_turbo_models.go'), 'utf8');

        // 1. Every cli-action invoked by UI must be handled in handleTurboCLIAction
        const cliActions = new Set();
        for (const m of uiSrc.matchAll(/postTurbo\(\s*['"]cli-action['"]\s*,\s*\{\s*action:\s*['"]([^'"]+)['"]/g)) {
            cliActions.add(m[1]);
        }
        for (const expected of ['create-instance', 'list-instances', 'clean-data', 'benchmark']) {
            assert.ok(cliActions.has(expected), `UI must reference cli-action ${expected}`);
        }
        for (const act of cliActions) {
            const caseRe = new RegExp(`case\\s+[^\\n]*["']${act.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`);
            assert.match(opsSrc, caseRe, `Go handleTurboCLIAction must handle cli-action "${act}"`);
        }

        // 2. RTL routes & fields
        assert.ok(uiSrc.includes("postTurbo('rtl'"), 'UI must post to rtl endpoint');
        assert.ok(uiSrc.includes('/api/turbo/rtl-fonts'), 'UI must fetch rtl-fonts endpoint');
        assert.ok(turboSrc.includes('"/api/turbo/rtl"') && turboSrc.includes('"/api/turbo/rtl-fonts"'), 'Go daemon must register RTL routes');
        assert.ok(uiSrc.includes('faFont') && uiSrc.includes('enFont') && uiSrc.includes('codeFont') && uiSrc.includes('forceRTL'));

        // 3. Custom Models routes & payload fields
        for (const ep of [
            'custom-models',
            'custom-models/discover',
            'custom-models/endpoint',
            'custom-models/endpoint/models',
            'custom-models/endpoint/delete',
            'custom-models/delete',
        ]) {
            assert.ok(uiSrc.includes(ep), `UI must call ${ep}`);
            assert.ok(modelsSrc.includes(`"/api/turbo/${ep}"`), `Go gateway must register /api/turbo/${ep}`);
        }
        const accountsCustomModelsSrc = fs.readFileSync(path.join(ROOT, 'internal', 'accounts', 'custom_models.go'), 'utf8');
        const combinedModelsBackend = gwSrc + '\n' + accountsCustomModelsSrc;
        for (const key of ['discoveredModels', 'toggleModelId', 'enabled', 'contextWindow', 'apiUrl', 'apiFormat']) {
            assert.ok(uiSrc.includes(key), `UI custom-models payload must include ${key}`);
            assert.ok(combinedModelsBackend.includes(key), `Go backend must accept custom-models field ${key}`);
        }
    });

    test('zero personal email or user-home path leaks across bin/, tests/*.js, cmd/, internal/, and docs/', () => {
        const targets = [
            ...walkFiles(path.join(ROOT, 'bin')),
            ...fs.readdirSync(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'tests', f)),
            ...walkFiles(path.join(ROOT, 'cmd')),
            ...walkFiles(path.join(ROOT, 'internal')),
            ...walkFiles(path.join(ROOT, 'docs')),
        ];
        const emailRe = new RegExp('@' + 'gmail\\.com', 'i');
        const homeRe = new RegExp('/home/' + 'reza', 'i');
        const violations = [];
        for (const fp of targets) {
            const raw = fs.readFileSync(fp, 'utf8');
            if (emailRe.test(raw) || homeRe.test(raw)) {
                const lines = raw.split('\n');
                lines.forEach((ln, idx) => {
                    if (emailRe.test(ln) || homeRe.test(ln)) {
                        violations.push(`${path.relative(ROOT, fp)}:${idx + 1}: ${ln.trim()}`);
                    }
                });
            }
        }
        assert.deepEqual(violations, [], `Found PII violations:\n${violations.join('\n')}`);
    });

    test('Go tests guard POSIX .Mode().Perm() checks for Windows NTFS parity', () => {
        const goTests = [
            ...walkFiles(path.join(ROOT, 'cmd'), (f) => f.endsWith('_test.go')),
            ...walkFiles(path.join(ROOT, 'internal'), (f) => f.endsWith('_test.go')),
        ];
        const unguarded = [];
        for (const fp of goTests) {
            if (fp.endsWith('_unix_test.go') || fp.endsWith('_linux_test.go')) continue;
            const raw = fs.readFileSync(fp, 'utf8');
            if (/^\/\/go:build\s+!windows\b/m.test(raw)) continue;
            if (!raw.includes('.Mode().Perm()')) continue;
            const lines = raw.split('\n');
            lines.forEach((ln, idx) => {
                if (!ln.includes('.Mode().Perm()')) return;
                const ctxStart = Math.max(0, idx - 12);
                const ctxEnd = Math.min(lines.length, idx + 4);
                const windowTxt = lines.slice(ctxStart, ctxEnd).join('\n');
                if (!/runtime\.GOOS\s*(!=|==)\s*"windows"/.test(windowTxt)) {
                    unguarded.push(`${path.relative(ROOT, fp)}:${idx + 1}: ${ln.trim()}`);
                }
            });
        }
        assert.deepEqual(unguarded, [], `Found unguarded POSIX .Mode().Perm() checks that fail on Windows NTFS:\n${unguarded.join('\n')}`);
    });
});
