'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const { loadUiSource } = require(path.join(ROOT, 'bin/lib/patch/ui_parts_loader.js'));

function makeMiniNode(tag, doc) {
    const node = {
        tagName: String(tag || 'div').toUpperCase(),
        nodeType: 1,
        children: [],
        childNodes: [],
        style: {},
        dataset: {},
        attrs: {},
        className: '',
        textContent: '',
        parentElement: null,
        listeners: {},
        offsetWidth: 336,
        offsetHeight: 220,
        classList: {
            contains(cls) { return String(node.className || '').split(/\s+/).includes(cls); },
        },
        setAttribute(k, v) {
            this.attrs[k] = String(v);
            if (k === 'class') this.className = String(v);
        },
        getAttribute(k) {
            return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
        },
        appendChild(ch) {
            if (ch && typeof ch === 'object') {
                ch.parentElement = this;
                this.children.push(ch);
                this.childNodes.push(ch);
            }
            return ch;
        },
        replaceChildren(...items) {
            this.children = [];
            this.childNodes = [];
            for (const it of items) this.appendChild(it);
        },
        remove() {
            if (this.parentElement) {
                this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
                this.parentElement.childNodes = this.parentElement.childNodes.filter((c) => c !== this);
                this.parentElement = null;
            }
        },
        addEventListener(type, fn) {
            (this.listeners[type] ||= []).push(fn);
        },
        removeEventListener(type, fn) {
            if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
        },
        contains(target) {
            if (target === this) return true;
            return this.children.some((c) => typeof c.contains === 'function' && c.contains(target));
        },
        getBoundingClientRect() {
            return { left: 420, top: 380, right: 448, bottom: 408, width: 28, height: 28 };
        },
        insertAdjacentElement(pos, newEl) {
            if (pos === 'afterend' && this.parentElement) {
                const idx = this.parentElement.children.indexOf(this);
                if (idx >= 0) {
                    newEl.parentElement = this.parentElement;
                    this.parentElement.children.splice(idx + 1, 0, newEl);
                    this.parentElement.childNodes.splice(idx + 1, 0, newEl);
                }
            }
            return newEl;
        },
        matches(sel) {
            return sel.split(',').map((s) => s.trim()).some((part) => {
                if (part === '.suite-response-cost-btn') return this.classList.contains('suite-response-cost-btn');
                if (part === '.suite-response-save-btn') return this.classList.contains('suite-response-save-btn');
                if (part === '[data-testid="cascade-system-message-toolbar"]') return this.attrs['data-testid'] === 'cascade-system-message-toolbar';
                if (part === '[data-testid="agent-response"]') return this.attrs['data-testid'] === 'agent-response';
                if (part === '[data-testid="user-message"][data-step-index]') return this.attrs['data-testid'] === 'user-message' && this.attrs['data-step-index'] != null;
                if (part === 'button[aria-label="Copy"]') return this.tagName === 'BUTTON' && this.attrs['aria-label'] === 'Copy';
                if (part === 'button[aria-label*="Cost summary"]') return this.tagName === 'BUTTON' && String(this.attrs['aria-label'] || '').includes('Cost summary');
                if (part === 'button[title*="Cost summary"]') return this.tagName === 'BUTTON' && String(this.attrs.title || '').includes('Cost summary');
                return false;
            });
        },
        closest(sel) {
            let cur = this;
            while (cur) {
                if (cur.matches && cur.matches(sel)) return cur;
                cur = cur.parentElement;
            }
            return null;
        },
        querySelectorAll(sel) {
            const out = [];
            const walk = (n) => {
                for (const ch of n.children || []) {
                    if (ch.matches && ch.matches(sel)) out.push(ch);
                    walk(ch);
                }
            };
            walk(this);
            return out;
        },
        querySelector(sel) {
            return this.querySelectorAll(sel)[0] || null;
        },
        collectText() {
            const parts = [];
            if (this.textContent) parts.push(this.textContent);
            for (const ch of this.children || []) {
                if (typeof ch.collectText === 'function') parts.push(ch.collectText());
                else if (ch && ch.nodeValue) parts.push(ch.nodeValue);
            }
            return parts.join(' ');
        },
    };
    return node;
}

function loadSuiteFeaturesHarness() {
    const commonCode = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/suite_ui_common.js'), 'utf8');
    const telemetryCode = loadUiSource(path.join(ROOT, 'bin/lib/patch/telemetry/telemetry_ui.js'));
    const costCode = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/context_cost/response_cost_ui.js'), 'utf8');
    const code = [commonCode, telemetryCode, costCode].join('\n;\n');
    const body = makeMiniNode('body');
    const docEl = makeMiniNode('html');
    const winListeners = {};
    const docListeners = {};

    const doc = {
        hidden: false,
        body,
        documentElement: docEl,
        head: makeMiniNode('head'),
        activeElement: null,
        createElement: (tag) => makeMiniNode(tag),
        createElementNS: (_ns, tag) => makeMiniNode(tag),
        createTextNode: (txt) => ({ nodeType: 3, nodeValue: String(txt) }),
        querySelector: (sel) => body.querySelector(sel),
        querySelectorAll: (sel) => body.querySelectorAll(sel),
        getElementById: () => null,
        addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
        removeEventListener: (ev, fn) => { if (docListeners[ev]) docListeners[ev] = docListeners[ev].filter((f) => f !== fn); },
    };
    const win = {
        innerWidth: 1280,
        innerHeight: 800,
        location: { href: 'http://127.0.0.1:41999/' },
        addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn); },
        removeEventListener: (ev, fn) => { if (winListeners[ev]) winListeners[ev] = winListeners[ev].filter((f) => f !== fn); },
        dispatchEvent: (ev) => {
            for (const fn of winListeners[ev.type] || []) fn(ev);
            return true;
        },
    };
    const sandbox = {
        window: win,
        document: doc,
        CustomEvent: function CustomEvent(type, init) { this.type = type; this.detail = init?.detail; },
        navigator: { clipboard: { writeText: async () => {} } },
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        fetch: async () => ({ ok: false, json: async () => ({}) }),
        console,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    return { sandbox, win, doc, body, features: win.__antigravitySuiteFeatures };
}

test('formatAbortReasonForUI cleans truncated Google 429 JSON, HTML errors, and keeps watchdog codes', () => {
    const { features } = loadSuiteFeaturesHarness();
    const raw429 = '{ "error": { "code": 429, "message": "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h11m41s.", "status": "RESOURCE_EXHAUSTED", "details": [ { "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "QUOTA_EXHAUSTED", "domain": "cloudcode-pa.googleapis.com", "metadata": { "uiMes';
    const cleaned = features.formatAbortReasonForUI(raw429);
    assert.ok(cleaned.startsWith('HTTP 429: Individual quota reached.'), cleaned);
    assert.ok(!/[{}"]/.test(cleaned), `expected no raw JSON punctuation, got: ${cleaned}`);
    assert.ok(cleaned.length <= 160);

    assert.strictEqual(features.formatAbortReasonForUI('thinking_stall_watchdog'), 'thinking_stall_watchdog');
    assert.strictEqual(features.formatAbortReasonForUI('<html><title>Error 502 (Bad Gateway)!!1</title></html>'), 'Error 502 (Bad Gateway)');
});

test('mountResponseCostSummary adds bar-chart cost button next to Save, hides native duplicate, and shows Orchestrator per-model breakdown', async () => {
    const { win, doc, body, features } = loadSuiteFeaturesHarness();

    const turnWrap = makeMiniNode('div');
    const userMsg = makeMiniNode('div');
    userMsg.setAttribute('data-testid', 'user-message');
    userMsg.setAttribute('data-step-index', '10');
    const agentResp = makeMiniNode('div');
    agentResp.setAttribute('data-testid', 'agent-response');
    const toolbar = makeMiniNode('div');
    toolbar.setAttribute('data-testid', 'cascade-system-message-toolbar');

    const copyBtn = makeMiniNode('button');
    copyBtn.setAttribute('aria-label', 'Copy');
    const saveBtn = makeMiniNode('button');
    saveBtn.className = 'suite-response-save-btn';
    const nativeCostBtn = makeMiniNode('button');
    nativeCostBtn.setAttribute('aria-label', 'Cost summary: $0.00');

    toolbar.appendChild(copyBtn);
    toolbar.appendChild(saveBtn);
    toolbar.appendChild(nativeCostBtn);
    agentResp.appendChild(toolbar);
    turnWrap.appendChild(userMsg);
    turnWrap.appendChild(agentResp);
    body.appendChild(turnWrap);

    features.mountResponseCostSummary(() => true);

    const costBtn = toolbar.querySelector('.suite-response-cost-btn');
    assert.ok(costBtn, 'expected .suite-response-cost-btn inserted in toolbar');
    assert.strictEqual(toolbar.children.indexOf(costBtn), toolbar.children.indexOf(saveBtn) + 1, 'cost button must sit directly after Save button');
    assert.strictEqual(nativeCostBtn.style.display, 'none', 'duplicate native Cost summary button must be hidden');
    assert.strictEqual(costBtn.children[0].attrs['data-suite-cost-icon'], 'bar-chart');

    const usagePayload = {
        cascadeId: 'cid-test',
        accountEmail: 'alice@example.com',
        sessionCostUsd: 1.45,
        turnsList: [
            {
                userStepIndex: 10,
                model: 'Orchestrator (Neon)',
                steps: 3,
                inputTokens: 15000,
                cacheReadTokens: 185000,
                outputTokens: 6000,
                thoughtsTokens: 1200,
                cacheHitPct: 92.5,
                costUsd: 0.142,
                savingsUsd: 0.33,
                cumulativeCostUsd: 1.45,
                tokPerSec: 184.2,
                ttftMs: 1400,
                durationMs: 12000,
                accountEmail: 'alice@example.com',
                modelBreakdown: [
                    { model: 'Orchestrator (Neon)', steps: 2, inputTokens: 10000, cacheReadTokens: 125000, outputTokens: 2000, costUsd: 0.089 },
                    { model: 'Gemini 4 Hydrogen', steps: 1, inputTokens: 5000, cacheReadTokens: 60000, outputTokens: 4000, costUsd: 0.053 },
                ],
            },
        ],
    };

    win.dispatchEvent({ type: 'suite:usage-active', detail: usagePayload });
    assert.ok(costBtn.attrs.title.includes('2 models'), `expected tooltip to mention 2 models: ${costBtn.attrs.title}`);

    // Click cost button to open popover
    for (const fn of costBtn.listeners.click || []) {
        await fn({ stopPropagation() {}, preventDefault() {} });
    }
    const pop = body.children.find((c) => c.classList.contains('suite-turn-cost-popover'));
    assert.ok(pop, 'expected turn cost popover appended to document.body');
    const text = pop.collectText();
    assert.ok(text.includes('Prompt Cost Details'), text);
    assert.ok(text.includes('3 reqs'), text);
    assert.ok(text.includes('Orchestrator · By Model Breakdown'), text);
    assert.ok(text.includes('Orchestrator (Neon) (2×)'), text);
    assert.ok(text.includes('Gemini 4 Hydrogen (1×)'), text);
    assert.ok(text.includes('$0.089'), text);
    assert.ok(text.includes('$0.053'), text);
    assert.ok(text.includes('$1.45'), text);

    // Single-endpoint Orchestrator turn still renders the breakdown section cleanly with routing note
    const singleBox = makeMiniNode('div');
    features.buildTurnCostPopoverContent(singleBox, {
        model: 'Orchestrator (Neon)',
        steps: 2,
        inputTokens: 10000,
        cacheReadTokens: 90000,
        outputTokens: 1500,
        cacheHitPct: 90,
        costUsd: 0.056,
        modelBreakdown: [
            { model: 'Orchestrator (Neon)', steps: 2, inputTokens: 10000, cacheReadTokens: 90000, outputTokens: 1500, costUsd: 0.056 },
        ],
    }, usagePayload);
    const singleText = singleBox.collectText();
    assert.ok(singleText.includes('Orchestrator · By Model Breakdown'), singleText);
    assert.ok(singleText.includes('server-side'), singleText);

    // Rich Prompt Cost Details renders wall time, tool breakdown, and internal sub-steps
    const richBox = makeMiniNode('div');
    features.buildTurnCostPopoverContent(richBox, {
        model: 'Gemini 4 Hydrogen High',
        provider: 'google_oauth',
        accountEmail: 'user1@example.com',
        steps: 2,
        promptWallMs: 24300,
        aiSumMs: 16900,
        toolExecMs: 7400,
        toolsCount: 3,
        toolBreakdown: [{ name: 'read_file', count: 2 }, { name: 'run_command', count: 1 }],
        inputTokens: 12000,
        cacheReadTokens: 288000,
        outputTokens: 1500,
        thoughtsTokens: 1300,
        cacheHitPct: 96,
        tokPerSec: 259.9,
        e2eTokPerSec: 146.8,
        rateQuality: 'ok',
        costUsd: 0.042,
        subSteps: [
            { stepIndex: 1, model: 'Gemini 4 Hydrogen High', inputTokens: 6000, cacheReadTokens: 140000, outputTokens: 500, thoughtsTokens: 600, cacheHitPct: 95.9, durationMs: 7000, tokPerSec: 210.5, tools: ['read_file'], costUsd: 0.018 },
            { stepIndex: 2, model: 'Gemini 4 Hydrogen High', inputTokens: 6000, cacheReadTokens: 148000, outputTokens: 1000, thoughtsTokens: 700, cacheHitPct: 96.1, durationMs: 9900, tokPerSec: 260.2, tools: ['read_file', 'run_command'], costUsd: 0.024 },
        ],
    }, usagePayload);
    const richText = richBox.collectText();
    assert.ok(richText.includes('Prompt Wall Time') && richText.includes('24.30s'), richText);
    assert.ok(richText.includes('Tools Executed (3)') && richText.includes('read_file ×2') && richText.includes('run_command ×1'), richText);
    assert.ok(richText.includes('Internal Steps (2)') && richText.includes('210.5t/s'), richText);
});

test('modular feature UI files contain zero innerHTML and single-line Thinking/Stall styling', () => {
    const uiFiles = [
        'bin/lib/patch/ui/suite_ui_common.js',
        'bin/lib/patch/telemetry/parts/01_daily_svg_chart.js',
        'bin/lib/patch/telemetry/parts/02_usage_dashboard_modal.js',
        'bin/lib/patch/telemetry/parts/03_speed_telemetry.js',
        'bin/lib/patch/response_export/response_export_ui.js',
        'bin/lib/patch/stall_guard/stall_guard_ui.js',
        'bin/lib/patch/chat_tools/chat_tools_ui.js',
        'bin/lib/patch/context_cost/response_cost_ui.js',
    ];
    for (const rel of uiFiles) {
        const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        assert.ok(!raw.includes('innerHTML'), `${rel} must not use innerHTML`);
    }
    const speedSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/telemetry/parts/03_speed_telemetry.js'), 'utf8');
    assert.ok(speedSrc.includes("'Thinking/Stall'"), 'expected concise single-line Thinking/Stall label');
    assert.ok(speedSrc.includes('width:440px') || speedSrc.includes('width:416px'), 'expected widened single-line-friendly telemetry popover');
    assert.ok(speedSrc.includes('Total Tokens') && speedSrc.includes('By Account') && speedSrc.includes('By Model'), 'expected rich multi-account and per-model breakdown in speed popover');
    assert.ok(speedSrc.includes('white-space:nowrap;flex-shrink:0;'), 'expected nowrap key labels');
    const modalSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/telemetry/parts/02_usage_dashboard_modal.js'), 'utf8');
    assert.ok(modalSrc.includes('By Account Breakdown') && modalSrc.includes('By Model Breakdown') && modalSrc.includes('Subagents / Swarm Activity'), 'expected enriched Session Audit breakdown sections');
});
