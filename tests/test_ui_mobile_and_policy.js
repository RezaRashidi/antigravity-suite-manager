'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

test('control center tab guards missing/outdated patch counts by installed flags', () => {
    const src = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/02_control_tab.js'), 'utf8');
    assert.match(src, /const appInstalled = turboState\?\.app\?\.installed !== false;/);
    assert.match(src, /const ideInstalled = Boolean\(turboState\?\.ide\?\.installed\);/);
    assert.match(src, /const ideOutdatedCnt = ideInstalled \? idePatches\.filter/);
    assert.match(src, /const ideMissingCnt = ideInstalled \? idePatches\.filter/);
});

test('turbo mobile CSS keeps badges readable and uses wrapping flex basis', () => {
    const core = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/01_core_theme_and_api.js'), 'utf8');
    assert.match(core, /\.tb-badge\{[^}]*word-break:normal;/);
    const mobileRuleMatch = core.match(/@media \(max-width:640px\)\{([^']+)'/);
    assert.ok(mobileRuleMatch, 'expected @media (max-width:640px) block');
    assert.ok(!mobileRuleMatch[1].includes('overflow-wrap:anywhere'), 'mobile CSS should not break words letter-by-letter');
    assert.match(core, /flex:1 1 220px;max-width:100%;/);
});

test('account selector CSS enforces light/dark overrides after system media query and rounded mobile sheet', () => {
    const css = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
    const sysDarkIdx = css.indexOf('@media (prefers-color-scheme: dark)');
    const lightClassIdx = css.indexOf('.agy-acc-dropdown.agy-theme-light');
    assert.ok(sysDarkIdx >= 0, 'missing system dark media query');
    assert.ok(lightClassIdx > sysDarkIdx, '.agy-acc-dropdown.agy-theme-light must follow system dark media query');
    assert.match(css, /\.agy-acc-dropdown\.agy-mobile-sheet\s*\{[^}]*border-radius:\s*20px 20px 0 0(?:\s*!important)?;/);
    assert.match(css, /\.agy-sheet-handle-pill\s*\{/);
});

test('share server UI deduplicates connected IPs and accounts UI exposes workload distribution modes', () => {
    const shareUi = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/02_modal_lists_history.js'), 'utf8');
    assert.match(shareUi, /new Set\(/);
    assert.match(shareUi, /seenConn/);

    const vm = require('node:vm');
    const mkNode = (tag) => {
        const node = { tag, style: {}, children: [], attrs: {}, textContent: '', listeners: {} };
        node.appendChild = (ch) => { node.children.push(ch); return ch; };
        node.setAttribute = (k, v) => { node.attrs[k] = v; };
        node.addEventListener = (k, fn) => { node.listeners[k] = fn; };
        node.replaceChildren = (...a) => { node.children = a; };
        return node;
    };
    const m = {
        formState: { tab: 'server', ports: {} }, srvForm: {}, fg: '#111', muted: '#666', border: '#ccc',
        inputBg: '#fff', bg: '#fff', dark: false, statusMsg: mkNode('div'), modal: mkNode('div'),
        tabBarSlot: mkNode('div'), formSlot: mkNode('div'), listSlot: mkNode('div'),
        setStatus: () => {}, flashBtnLabel: () => {}, fmtRel: () => 'now', fmtTime: () => '12:00',
    };
    const ctx = vm.createContext({
        window: {},
        el: (tag, _css, ch, attrs) => {
            const n = mkNode(tag);
            if (typeof ch === 'string') n.textContent = ch;
            else if (Array.isArray(ch)) n.children.push(...ch.filter(Boolean));
            if (attrs) Object.assign(n.attrs, attrs);
            return n;
        },
    });
    vm.runInContext(`${shareUi}\nattachShareModalLists`, ctx)(m);
    const rowConns = m.buildConnStatusRow({
        isConnected: true,
        connectedIps: ['203.0.113.10', '203.0.113.10'],
        connections: [
            { ip: '203.0.113.10', ua: 'Chrome', liveWsCount: 1, isConnected: true },
            { ip: '203.0.113.10', ua: 'Chrome', liveWsCount: 1, isConnected: true },
        ],
    }, true);
    assert.equal(rowConns.children.length, 2, 'expected status pill + 1 deduplicated connection chip');
    const rowFallback = m.buildConnStatusRow({
        isConnected: true,
        connectedIps: ['203.0.113.10', '203.0.113.10', '203.0.113.10'],
        sessions: [],
        liveWsCount: 2,
    }, true);
    assert.equal(rowFallback.children[1].textContent, '203.0.113.10 (WS)');

    const accUi = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/03_accounts_and_guards.js'), 'utf8');
    for (const mode of ['round_robin', 'per_chat', 'per_request', 'workloadDistribution']) {
        assert.ok(accUi.includes(mode), `missing ${mode} in 03_accounts_and_guards.js`);
    }
});

test('mobile quota panel reads percent/reset_in cleanly and animations match Antigravity easing', () => {
    const selRender = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/02_selector_render.js'), 'utf8');
    assert.ok(!selRender.includes('remainingPct'), 'stale remainingPct field must not remain in 02_selector_render.js');
    assert.match(selRender, /q\?\.percent/);
    assert.match(selRender, /q\.reset_in/);
    assert.match(selRender, /quotaSlot/);

    const selCss = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
    assert.ok(selCss.includes('cubic-bezier(0.16, 1, 0.3, 1)'), 'Account Selector desktop easing missing');
    assert.ok(selCss.includes('cubic-bezier(0.23, 1, 0.32, 1)'), 'Account Selector bottom sheet easing missing');

    const turboCore = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/01_core_theme_and_api.js'), 'utf8');
    assert.ok(turboCore.includes('.tb-page-hdr') && turboCore.includes('tb-closing'));
    assert.ok(turboCore.includes('cubic-bezier(0.16,1,0.3,1)'));

    const shareShell = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/04_modal_shell.js'), 'utf8');
    assert.ok(shareShell.includes('agy-closing') && shareShell.includes('cubic-bezier(0.16,1,0.3,1)'));
});

test('flyout mounts on body sibling, renders native model-quota-panel SVG rings, and settings modals use transparent cards', () => {
    const selRender = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/02_selector_render.js'), 'utf8');
    assert.match(selRender, /document\.body\.appendChild\s*\(\s*flyEl\s*\)/);
    assert.match(selRender, /__antigravityBuildQuotaPanel/);

    const selEvents = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/03_events_and_lifecycle.js'), 'utf8');
    assert.match(selEvents, /!fly\?\.contains\?\.\(e\.target\)/);

    const selCss = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
    assert.match(selCss, /\.agy-acc-dropdown\s*\{[^}]*border-radius:\s*10px;/);
    assert.match(selCss, /\.agy-acc-list\s*\{[^}]*scrollbar-width:\s*auto(?:\s*!important)?;/);
    assert.match(selCss, /\.agy-acc-list\s*\{[^}]*scrollbar-gutter:\s*auto;/);
    assert.match(selCss, /\.agy-acc-dropdown\.open\s*\{[^}]*transform:\s*none;/);

    const flySrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8');
    assert.ok(!flySrc.includes('#3b82f6'), 'flyout should use neutral native styling instead of #3b82f6');
    assert.ok(flySrc.includes('81.68140899333463'), 'flyout should use exact native SVG ring circumference');

    const vm = require('node:vm');
    const mkNode = (tag) => {
        const node = {
            tagName: String(tag || 'div').toUpperCase(),
            style: {},
            children: [],
            attributes: {},
            dataset: {},
            className: '',
            textContent: '',
        };
        node.setAttribute = (k, v) => { node.attributes[k] = String(v); };
        node.appendChild = (ch) => { if (ch) node.children.push(ch); return ch; };
        node.append = (...a) => { for (const c of a) if (c) node.children.push(c); };
        node.replaceChildren = (...a) => { node.children = a.filter(Boolean); };
        return node;
    };
    const fakeDoc = {
        createElement: (tag) => mkNode(tag),
        createElementNS: (_ns, tag) => mkNode(tag),
    };
    const ctx = vm.createContext({ window: {}, document: fakeDoc });
    vm.runInContext(flySrc, ctx);
    assert.equal(typeof ctx.window.__antigravityBuildQuotaPanel, 'function');

    const panel = ctx.window.__antigravityBuildQuotaPanel([
        { family: 'gemini', window: 'weekly', label: 'Weekly Limit Remaining', group: 'Gemini Models', percent: 24, reset_in: '3d 14h' },
        { family: 'gemini', window: '5h', label: 'Five Hour Limit Remaining', group: 'Gemini Models', percent: 93, reset_in: '1h 51m' },
        { family: 'claude', window: 'weekly', label: 'Weekly Limit Remaining', group: 'Claude and GPT models', percent: 100 },
    ], { showHeader: true });

    const flat = [];
    const walk = (n) => {
        if (!n) return;
        flat.push(n);
        if (Array.isArray(n.children)) n.children.forEach(walk);
    };
    walk(panel);
    assert.equal(panel.attributes['data-testid'], 'model-quota-panel');
    const circles = flat.filter((n) => n.attributes?.['data-testid'] === 'quota-progress-circle');
    assert.equal(circles.length, 3, 'expected 3 native quota progress circles');
    assert.ok(flat.some((n) => n.textContent === 'Weekly limit'));
    assert.ok(flat.some((n) => n.textContent === '5h limit'));
    assert.ok(flat.some((n) => n.textContent === '24% left'));
    assert.ok(flat.some((n) => n.textContent === 'Resets in 3d 14h'));

    const flySrcFull = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/flyout.js'), 'utf8');
    assert.ok(!flySrcFull.includes("text: 'Models:'"), 'Models count box must be removed from quota flyout');
    assert.ok(!flySrcFull.includes('Image Generation (Nano Banana)'), 'duplicate image quota group must be removed from quota flyout');
    assert.ok(!flySrcFull.includes('Log Out (${rawEmail})'), 'logout button should not embed raw email');
    const selRenderFull = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/02_selector_render.js'), 'utf8');
    assert.ok(!selRenderFull.includes('Image Generation (Nano Banana)'), 'duplicate image quota group must be removed from mobile inline view');
    assert.ok(selRenderFull.includes('has-scroll-bottom'), 'Account Selector list should toggle scroll-fade affordance');
    const stateSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/01_state_and_widgets.js'), 'utf8');
    assert.ok(!stateSrc.includes("text: '✓'"), 'checkmark must be removed from selected account row');
    assert.match(selCss, /\.agy-mqp-row\s*\{[^}]*font-size:\s*12px;/);
    const turboCore = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/auto_updater_parts/01_core_theme_and_api.js'), 'utf8');
    assert.match(turboCore, /#suite-turbo-modal-sheet\.tb-light\{[^}]*--tb-primary:#1A73E8;[^}]*--tb-switch-on:#1A73E8;/);
    assert.match(turboCore, /\.tb-switch\[aria-checked="true"\]\{background:var\(--tb-switch-on\);/);
    assert.match(turboCore, /#suite-turbo-modal-sheet input\[type="checkbox"\]:checked\{background:var\(--tb-primary\);/);
    assert.match(turboCore, /\.tb-card\{[^}]*background:transparent;/);
    const shareForm = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/03_modal_form.js'), 'utf8');
    assert.ok(shareForm.includes('#1a73e8') && !shareForm.includes('#16a34a'), 'share form should use native Antigravity blue primary button');

    // Verify muted gray Primary star, 2px ultra-light hairline scrollbar, exact Antigravity radii & telemetry/cost/audit animations
    assert.match(stateSrc, /color:var\(--agy-dropdown-subtext\);opacity:0\.65/);
    assert.match(selRenderFull, /className:\s*'agy-acc-list'[^}]*data-overlay-scrollbar-track/);
    assert.match(selCss, /\.agy-acc-list::-webkit-scrollbar\s*\{[^}]*width:\s*2px\s*!important;/);
    assert.match(selCss, /\.agy-acc-list:hover::-webkit-scrollbar/);
    assert.match(selCss, /\.agy-acc-list::-webkit-scrollbar-thumb\s*\{[^}]*rgba\(128,\s*128,\s*128,\s*0\.14\)\s*!important;/);
    assert.match(turboCore, /\.tb-seg\s*\{[^}]*border-radius:\s*9999px;/);
    assert.match(turboCore, /\.tb-btn\s*\{[^}]*border-radius:\s*8px;/);
    const shareShellSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/share_parts/04_modal_shell.js'), 'utf8');
    assert.match(shareShellSrc, /\.agy-sh-btn\s*\{[^}]*border-radius:\s*8px\s*!important;/);
    assert.match(shareShellSrc, /\.agy-sh-tab,\.agy-sh-chip\s*\{[^}]*border-radius:\s*9999px\s*!important;/);

    const speedSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/telemetry/parts/03_speed_telemetry.js'), 'utf8');
    assert.ok(speedSrc.includes('suite-speed-pop-style') && speedSrc.includes('suite-pop-closing') && speedSrc.includes('cubic-bezier(0.16,1,0.3,1)'));
    assert.ok(speedSrc.includes('Compact saves cost') && !speedSrc.includes('border:1px solid #059669'), 'High Context notice should be compact muted Antigravity badge');
    const costSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/context_cost/response_cost_ui.js'), 'utf8');
    assert.ok(costSrc.includes('suite-cost-pop-style') && costSrc.includes('suite-pop-closing') && costSrc.includes('border-radius:9999px'));
    assert.ok(costSrc.includes('transform-origin:bottom left') && costSrc.includes('Math.min(vw - w - 8, r.left)'), 'Prompt Cost Details should anchor left and open to the right above button');
    const dashSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/telemetry/parts/02_usage_dashboard_modal.js'), 'utf8');
    assert.ok(dashSrc.includes('suite-dash-in') && dashSrc.includes('suite-dash-closing') && dashSrc.includes('border-radius:16px'));
});

test('remote OAuth modal input defines --agy-input-bg across light/dark root themes and avoids dark fallback', () => {
    const css = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/styles.css'), 'utf8');
    const rootIdx = css.indexOf(':root {');
    const darkIdx = css.indexOf('html.dark,');
    const mediaIdx = css.indexOf('@media (prefers-color-scheme: dark)');
    const lightIdx = css.indexOf('html.light,');
    assert.ok(rootIdx >= 0 && darkIdx > rootIdx && mediaIdx > darkIdx && lightIdx > mediaIdx);
    const rootBlock = css.slice(rootIdx, darkIdx);
    const darkBlock = css.slice(darkIdx, mediaIdx);
    const mediaBlock = css.slice(mediaIdx, lightIdx);
    const lightBlock = css.slice(lightIdx, css.indexOf('.agy-acc-pill-container'));
    for (const [name, block] of [['root', rootBlock], ['dark', darkBlock], ['media-dark', mediaBlock], ['light', lightBlock]]) {
        assert.ok(block.includes('--agy-input-bg:'), `${name} block must define --agy-input-bg`);
        assert.ok(block.includes('--agy-input-border:'), `${name} block must define --agy-input-border`);
    }
    assert.ok(css.includes('#agy-remote-oauth-backdrop input::placeholder'));
    const selSrc = fs.readFileSync(path.join(ROOT, 'bin/lib/patch/ui/multi_account_parts/02_selector_render.js'), 'utf8');
    assert.ok(!selSrc.includes('var(--agy-input-bg, #27272a)'), 'remote OAuth input must not fall back to dark #27272a');
    assert.ok(selSrc.includes('var(--agy-input-bg, #f9fafb)'));
});
