/**
 * Tests for Antigravity Suite Internal RTL Engine, Styles, Migration, and Multi-Account Coexistence.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const engine = require('../bin/lib/patch/rtl/rtl_engine.js');
const styles = require('../bin/lib/patch/rtl/rtl_styles.js');
const patcher = require('../bin/lib/patch/rtl/patch_rtl.js');

// Lightweight DOM stub sufficient to exercise querySelectorAll, closest, tree walking, and attributes
function makeEl(tag, opts) {
    const o = opts || {};
    const attrs = new Map(Object.entries(o.attrs || {}));
    const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: o.id || '',
        className: o.className || '',
        value: o.value !== undefined ? o.value : '',
        parentElement: null,
        children: [],
        childNodes: [],
        isConnected: true,
        style: {},
        classList: {
            contains: (cls) => (` ${el.className} `).includes(` ${cls} `)
        },
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        hasAttribute: (k) => attrs.has(k),
        get previousElementSibling() {
            if (!el.parentElement) return null;
            const siblings = el.parentElement.children;
            const idx = siblings.indexOf(el);
            return idx > 0 ? siblings[idx - 1] : null;
        },
        append: (...nodes) => {
            for (const n of nodes) {
                if (typeof n === 'string') {
                    el.childNodes.push({ nodeType: 3, nodeValue: n, parentElement: el });
                } else {
                    n.parentElement = el;
                    el.childNodes.push(n);
                    if (n.nodeType === 1) el.children.push(n);
                }
            }
            return el;
        },
        get textContent() {
            return el.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
        },
        set textContent(v) {
            el.children = [];
            el.childNodes = v ? [{ nodeType: 3, nodeValue: String(v), parentElement: el }] : [];
        },
        matches: (sel) => {
            const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
            for (const s of parts) {
                if (matchesSingle(el, s)) return true;
            }
            return false;
        },
        closest: (sel) => {
            let cur = el;
            while (cur) {
                if (cur.matches(sel)) return cur;
                cur = cur.parentElement;
            }
            return null;
        },
        querySelectorAll: (sel) => {
            const res = [];
            const visit = (node) => {
                for (const c of node.children) {
                    if (c.matches(sel)) res.push(c);
                    visit(c);
                }
            };
            visit(el);
            return res;
        },
        querySelector: (sel) => el.querySelectorAll(sel)[0] || null
    };
    if (o.id) attrs.set('id', o.id);
    if (o.children) el.append(...o.children);
    return el;
}

function matchesSingle(el, sel) {
    // Support descendant selectors while preserving spaces inside attribute brackets [...]
    if (sel.includes(' > ')) {
        const idx = sel.lastIndexOf(' > ');
        const parentSel = sel.slice(0, idx).trim();
        const childSel = sel.slice(idx + 3).trim();
        return Boolean(el.parentElement && matchesSimple(el, childSel) && matchesSingle(el.parentElement, parentSel));
    }
    let splitIdx = -1;
    let inBrackets = false;
    for (let i = sel.length - 1; i >= 0; i--) {
        if (sel[i] === ']') inBrackets = true;
        else if (sel[i] === '[') inBrackets = false;
        else if (sel[i] === ' ' && !inBrackets) { splitIdx = i; break; }
    }
    if (splitIdx !== -1) {
        const ancSel = sel.slice(0, splitIdx).trim();
        const tailSel = sel.slice(splitIdx + 1).trim();
        if (!matchesSimple(el, tailSel)) return false;
        let cur = el.parentElement;
        while (cur) {
            if (matchesSingle(cur, ancSel)) return true;
            cur = cur.parentElement;
        }
        return false;
    }
    return matchesSimple(el, sel);
}

function matchesSimple(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    const tagMatch = sel.match(/^[a-zA-Z0-9]+/);
    if (tagMatch && el.tagName !== tagMatch[0].toUpperCase()) return false;
    const idMatch = sel.match(/#([a-zA-Z0-9_-]+)/);
    if (idMatch && el.id !== idMatch[1]) return false;
    for (const cm of sel.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!el.classList.contains(cm[1])) return false;
    }
    for (const am of sel.matchAll(/\[([^\]=^]+)(?:(\^?=)"([^"]*)")?\]/g)) {
        const val = el.getAttribute(am[1]);
        if (val === null) return false;
        if (am[2] === '=' && val !== am[3]) return false;
        if (am[2] === '^=' && !val.startsWith(am[3])) return false;
    }
    return true;
}

function runTests() {
    console.log('Running Antigravity Internal RTL Tests...');

    // 1. Code-stripped weighted text direction detection
    assert.strictEqual(engine.classifyText('سلام دنیا'), 'rtl');
    assert.strictEqual(engine.classifyText('Hello world'), 'ltr');
    assert.strictEqual(engine.classifyText('**Bug 1:** مشکل اینجاست که جدول می‌شکنه'), 'rtl', 'Should detect RTL despite English prefix');
    assert.strictEqual(engine.classifyText('GitHub API خطا داد و توکن برنگشت'), 'rtl', 'Should detect RTL despite leading acronym');
    assert.strictEqual(engine.classifyText('Fix bug in parser when streaming tokens'), 'ltr');
    assert.strictEqual(engine.classifyText('Check the word سلام in documentation only'), 'ltr', 'Single incidental Persian word in English sentence stays LTR');
    assert.strictEqual(engine.classifyText('فایل https://example.com/some/very/long/english/path/here باز شد'), 'rtl', 'URLs stripped before ratio');
    assert.strictEqual(engine.classifyText('مسیر /home/reza/.antigravity-suite-manager/bin/lib/sh/patch_rtl.sh بررسی شد'), 'rtl', 'Paths stripped before ratio');

    const mixedPara = makeEl('p', {
        children: [
            makeEl('code', { children: ['patch_rtl_v234_shim.js'] }),
            ' بررسی شد و مشکل حل گردید'
        ]
    });
    assert.strictEqual(engine.detectDirection(mixedPara), 'rtl', 'Inline <code> at start of Persian paragraph must be ignored');

    const pureCodePara = makeEl('p', {
        children: [makeEl('code', { children: ['npm run build'] })]
    });
    assert.strictEqual(engine.detectDirection(pureCodePara), 'ltr', 'Pure code paragraph stays LTR');

    // 2. Table RTL: reverses column direction on <table> while keeping .md-table-host & .md-table-scroll LTR!
    const doc = makeEl('body');
    doc.body = doc;
    doc.defaultView = null;
    doc.activeElement = null;

    const mdContainer = makeEl('div', { className: 'leading-relaxed md-divider-spacing' });
    const persianP = makeEl('p', { children: [makeEl('code', { children: ['app.asar'] }), ' با موفقیت پچ شد'] });
    const tableHost = makeEl('div', { className: 'group/md-table relative my-4 md-table-host', attrs: { 'data-width-mode': 'column' } });
    const tableScroll = makeEl('div', { className: 'w-full overflow-x-auto md-table-scroll' });
    const tableInner = makeEl('div', { attrs: { 'data-md-table': 't1' } });
    const faTable = makeEl('table', {
        children: [
            makeEl('thead', {
                children: [
                    makeEl('tr', {
                        children: [
                            makeEl('th', { children: ['نام فایل'] }),
                            makeEl('th', { children: ['وضعیت'] }),
                            makeEl('th', { children: ['تعداد'] })
                        ]
                    })
                ]
            }),
            makeEl('tbody', {
                children: [
                    makeEl('tr', {
                        children: [
                            makeEl('td', { children: [makeEl('code', { children: ['rtl_engine.js'] })] }),
                            makeEl('td', { children: ['سالم و فعال'] }),
                            makeEl('td', { children: ['12'] })
                        ]
                    })
                ]
            })
        ]
    });
    tableInner.append(faTable);
    tableScroll.append(tableInner);
    tableHost.append(tableScroll);

    const enTableHost = makeEl('div', { className: 'md-table-host' });
    const enTableScroll = makeEl('div', { className: 'md-table-scroll' });
    const enTable = makeEl('table', {
        children: [
            makeEl('thead', { children: [makeEl('tr', { children: [makeEl('th', { children: ['File'] }), makeEl('th', { children: ['Status'] })] })] }),
            makeEl('tbody', { children: [makeEl('tr', { children: [makeEl('td', { children: ['main.js'] }), makeEl('td', { children: ['OK'] })] })] })
        ]
    });
    enTableScroll.append(enTable);
    enTableHost.append(enTableScroll);

    const preBlock = makeEl('pre', { children: [makeEl('code', { children: ['// فارسی comment\nconst x = 1;'] })] });
    const listEl = makeEl('ul', {
        children: [
            makeEl('li', { children: ['مورد اول'] }),
            makeEl('li', { children: ['مورد دوم'] })
        ]
    });

    // User prompt bubble with @mention + hover action buttons (historical bubble)
    const userStep = makeEl('div', { attrs: { 'data-testid': 'user-input-step' } });
    const userBubbleCard = makeEl('div', { className: 'relative p-px rounded-xl bg-card-border' });
    const userBubble = makeEl('div', { attrs: { 'data-testid': 'user-message-bubble' }, className: 'relative flex flex-row items-center gap-2 p-1.5 bg-card' });
    const userScroll = makeEl('div', { className: 'flex-1 p-0.5' });
    const userPromptText = makeEl('div', {
        attrs: { 'data-quotable': 'true' },
        className: 'whitespace-pre-wrap text-sm',
        children: [
            makeEl('span', { className: 'context-scope-mention', children: ['very_long_english_filename_here.ts'] }),
            ' این فایل رو بررسی کن'
        ]
    });
    const userHoverBtns = makeEl('div', { className: 'user-input-buttons-container', children: [makeEl('button', { children: ['Copy'] })] });
    userScroll.append(userPromptText);
    userBubble.append(userScroll, userHoverBtns);
    userBubbleCard.append(userBubble);
    userStep.append(userBubbleCard);

    const faAlertTitle = makeEl('p', { className: 'markdown-alert-title', children: ['Note'] });
    const faAlert = makeEl('div', {
        className: 'markdown-alert markdown-alert-note',
        children: [faAlertTitle, makeEl('p', { children: ['این یک باکس یادداشت فارسی است'] })]
    });
    const enAlertTitle = makeEl('p', { className: 'markdown-alert-title', children: ['Warning'] });
    const enAlert = makeEl('div', {
        className: 'markdown-alert markdown-alert-warning',
        children: [enAlertTitle, makeEl('p', { children: ['English warning body'] })]
    });

    mdContainer.append(persianP, tableHost, enTableHost, preBlock, listEl, faAlert, enAlert);
    doc.append(userStep, mdContainer);

    engine.updateScope(doc, doc.body, { isRTL: true, forceRTL: false });

    assert.strictEqual(faAlert.getAttribute('dir'), 'rtl', 'Persian alert must get dir="rtl"');
    assert.strictEqual(faAlertTitle.getAttribute('dir'), 'rtl', 'Persian alert title ("Note") must align RTL with alert');
    assert.strictEqual(enAlert.getAttribute('dir'), 'ltr', 'English alert stays dir="ltr"');
    assert.strictEqual(enAlertTitle.getAttribute('dir'), 'ltr', 'English alert title stays dir="ltr"');

    assert.strictEqual(userStep.getAttribute('dir'), 'rtl', 'Historical Persian user-input-step must get dir="rtl"');
    assert.strictEqual(userBubble.getAttribute('dir'), 'rtl', 'User message bubble must get dir="rtl"');
    assert.strictEqual(userBubble.getAttribute('data-ag-rtl-bubble'), '1', 'Persian bubble must be tagged for physical right alignment');
    assert.strictEqual(userBubbleCard.getAttribute('data-ag-rtl-bubble'), '1', 'Bubble card wrapper must be tagged for physical right alignment');
    assert.strictEqual(userPromptText.getAttribute('dir'), 'rtl', 'Prompt text with @mention must ignore mention & get dir="rtl"');

    // English prompt bubble must stay LTR and NOT get RTL bubble tag
    const enStep = makeEl('div', { attrs: { 'data-testid': 'user-input-step' } });
    const enBubble = makeEl('div', { attrs: { 'data-testid': 'user-message-bubble' }, children: [makeEl('div', { className: 'whitespace-pre-wrap', children: ['Please check this build error'] })] });
    enStep.append(enBubble);
    engine.updateUserInputStep(enStep, false, true);
    assert.strictEqual(enStep.getAttribute('dir'), 'ltr');
    assert.strictEqual(enBubble.getAttribute('data-ag-rtl-bubble'), null, 'English prompt bubble stays on left');

    // Font autocomplete & OS font weight selector checks
    const osCatalog = {
        all: ['Arial', 'Dana', 'DanaNoEn', 'JetBrains Mono', 'Sahel', 'Vazirmatn', 'Verdana', 'Fira Code'],
        fa: ['Dana', 'DanaNoEn', 'Sahel', 'Vazirmatn'],
        en: ['Arial', 'Verdana'],
        code: ['Fira Code', 'JetBrains Mono'],
        weights: {
            dana: [400, 700],
            dananoen: [400, 700],
            sahel: [300, 400, 600, 700, 900]
        }
    };
    const faFiltered = styles.filterFonts(osCatalog, 'da', 'fa');
    assert.strictEqual(faFiltered[0], 'Dana', 'OS lang=fa prefix match must rank first for FA input');
    const codeFiltered = styles.filterFonts(osCatalog, '', 'code');
    assert.deepStrictEqual(codeFiltered, ['Fira Code', 'JetBrains Mono'], 'Empty Code input must list OS monospace fonts');
    const danaWeights = styles.getAvailableWeights(osCatalog, 'DanaNoEn');
    assert.deepStrictEqual(danaWeights.map((w) => w.value), ['', '400', '700'], 'Weight selector must show OS weights for selected font');
    const sahelWeights = styles.getAvailableWeights(osCatalog, 'Sahel');
    assert.deepStrictEqual(sahelWeights.map((w) => w.value), ['', '300', '400', '600', '700', '900']);
    const weightedCss = styles.buildDynamicCSS({ faFont: 'Sahel', fw: '500', lh: '2.1', fs: '20' }, '');
    assert.ok(weightedCss.includes('font-weight: 500 !important'), 'Custom fw must apply body font-weight override');
    assert.ok(weightedCss.includes('font-weight: 700 !important'), 'Custom fw must preserve stronger bold headings/strong');
    assert.ok(weightedCss.includes('[data-testid="user-input-step"] .whitespace-pre-wrap') && weightedCss.includes('font-size: 20px !important'), 'Font size must override Tailwind .text-sm on prompt bubbles & chat blocks');
    assert.ok(weightedCss.includes('line-height: 2.1 !important'), 'Line height must apply cleanly to chat blocks and spans');
    assert.ok(styles.getLineHeightOptions().some((o) => o.value === '1.6' && o.label.includes('Default')), 'Line height selector options include 1.6 default');
    assert.ok(styles.getFontSizeOptions().some((o) => o.value === '16' && o.label === '16px (Default)'), 'Font size selector options include 16px default');
    const stylesSrc = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/rtl/rtl_styles.js'), 'utf8');
    assert.ok(!stylesSrc.includes('FA_FONT_BOOST_RE') && !stylesSrc.includes('CODE_FONT_BOOST_RE'), 'Must not hardcode font name regexes');

    // Best-practice check on UI app: panelSeen hides dot, no forced resize event
    const appUiSrc = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/rtl/rtl_ui_app.js'), 'utf8');
    assert.ok(appUiSrc.includes('panelSeen'), 'App UI must persist panelSeen to dismiss topbar dot after first open');
    assert.ok(!appUiSrc.includes("new Event('resize')"), 'App UI must not trigger forced synchronous resize events');

    assert.strictEqual(persianP.getAttribute('dir'), 'rtl');
    assert.strictEqual(tableHost.getAttribute('dir'), null, '.md-table-host must NOT have dir');
    assert.strictEqual(tableScroll.getAttribute('dir'), null, '.md-table-scroll must NOT have dir');
    assert.strictEqual(faTable.getAttribute('dir'), 'rtl', 'Persian table gets dir="rtl" to reverse columns RTL');
    assert.strictEqual(enTable.getAttribute('dir'), 'ltr', 'English table keeps dir="ltr"');
    assert.strictEqual(preBlock.getAttribute('dir'), null, '<pre> must never get dir attribute');
    assert.strictEqual(listEl.getAttribute('dir'), 'rtl', 'Persian list gets dir="rtl"');

    // Force RTL keeps table wrappers clean and sets table & non-code cells RTL
    engine.updateScope(doc, doc.body, { isRTL: true, forceRTL: true });
    assert.strictEqual(tableHost.getAttribute('dir'), null);
    assert.strictEqual(tableScroll.getAttribute('dir'), null);
    assert.strictEqual(enTable.getAttribute('dir'), 'rtl', 'Force RTL reverses tables too');
    const enCells = enTable.querySelectorAll('th, td');
    assert.ok(enCells.every((c) => c.getAttribute('dir') === 'rtl'));

    // 3. CSS hygiene: zero :has(), zero global Tailwind overrides, Dana Regular + Bold @font-face matching
    const baseFontCss = styles.buildBaseFontCSS('AAA=');
    assert.ok(baseFontCss.includes('data:font/woff2;base64,AAA='), 'Base font-face builds separately once');
    const css = styles.buildDynamicCSS({ faFont: 'dana', lh: '1.6', fs: '16', forceRTL: true }, '');
    assert.ok(!css.includes('data:font/woff2'), 'Dynamic CSS omits static base64 font payload');
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/:has\(/i.test(cssNoComments), 'RTL CSS must NOT use :has() selectors');
    assert.ok(!/\*\s*:not\(|\]\s+\*\s*[:{]/.test(cssNoComments), 'RTL CSS must NOT use universal * selector rules outside :not(.katex *)');
    assert.ok(!/\.w-11\b|\.h-6\b|\.h-7\b|\.bg-accent\b/.test(cssNoComments), 'RTL CSS must NOT override Tailwind utilities');
    assert.ok(css.includes('.md-table-host') && css.includes('table[dir="rtl"]'), 'RTL CSS must preserve .md-table-host LTR and fix table[dir="rtl"] borders');
    assert.ok(css.includes("local('Dana Regular')") && css.includes("local('Dana-Regular')"), 'User faFont must emit Regular FullName/PostScriptName for non-bold text');
    assert.ok(css.includes("local('Dana Bold')") && css.includes("local('Dana-Bold')"), 'User faFont must emit Bold FullName/PostScriptName');
    const danaNoEnCss = styles.buildDynamicCSS({ faFont: 'DanaNoEn Bold', lh: '1.6', fs: '16', forceRTL: false }, '');
    assert.ok(danaNoEnCss.includes("local('DanaNoEn Regular')") && danaNoEnCss.includes("local('DanaNoEn Bold')"), 'Must resolve both Regular & Bold for DanaNoEn');
    assert.ok(/font-weight:\s*600 699/.test(danaNoEnCss) && /font-weight:\s*700 799/.test(danaNoEnCss), 'Bold/SemiBold @font-face must cover font-weight 600-799');
    assert.ok(danaNoEnCss.includes(':not(.katex):not(.katex *)') && danaNoEnCss.includes('font-family: KaTeX_Main'), 'KaTeX must stay excluded from Persian font/size/lh overrides and keep KaTeX_Main + LTR');
    assert.ok(danaNoEnCss.includes('[role="navigation"][aria-label="Sidebar"]') && danaNoEnCss.includes('[data-testid^="conversation-row-"]'), 'Sidebar & conversation-row chat lists must get Persian font-family');
    assert.ok(danaNoEnCss.includes('[data-testid="breadcrumb-segment"]') && danaNoEnCss.includes('[data-testid="commentable-content"]'), 'Breadcrumb chat header & commentable-content must get Persian font-family');
    assert.ok(danaNoEnCss.includes('.artifact-card [dir="rtl"]') && danaNoEnCss.includes('[data-testid="artifact-view"] [dir="rtl"]'), 'Artifact card summary and artifact-view must enforce RTL');

    // 3b. Chat lists, Breadcrumb Chat Header, For Turn chip, Artifact Card summary, Thought block, and clicked Artifact Viewer
    const uiDoc = makeEl('body');
    uiDoc.body = uiDoc;
    const sidebarNav = makeEl('div', { attrs: { role: 'navigation', 'aria-label': 'Sidebar' } });
    const faSidebarTitle = makeEl('span', { className: 'truncate text-left w-full text-sm', children: ['بررسی باگ فونت فارسی'] });
    const enSidebarTitle = makeEl('span', { className: 'truncate text-left w-full text-sm', children: ['Fix build pipeline'] });
    sidebarNav.append(
        makeEl('div', { attrs: { 'data-testid': 'conversation-row-sidebar' }, children: [faSidebarTitle] }),
        makeEl('div', { attrs: { 'data-testid': 'conversation-row-sidebar' }, children: [enSidebarTitle] })
    );
    const historyRowTitle = makeEl('span', { className: 'truncate text-left w-full text-sm', children: ['گزارش ارتقای سیستم'] });
    const historyRow = makeEl('div', { attrs: { 'data-testid': 'conversation-row-history' }, children: [historyRowTitle] });

    const wsHeader = makeEl('span', { className: 'truncate inline-block', children: ['k6'] });
    const chatHeader = makeEl('span', { className: 'truncate inline-block', children: ['K6 Load Testing - طراحی سناریو تست بارگذاری'] });
    const breadcrumbBar = makeEl('div', {
        children: [
            makeEl('span', { attrs: { 'data-testid': 'breadcrumb-segment' }, children: [wsHeader] }),
            makeEl('span', { attrs: { 'data-testid': 'breadcrumb-segment' }, children: [chatHeader] })
        ]
    });

    const forTurnText = makeEl('div', { className: 'px-2 h-full flex items-center truncate text-secondary-foreground min-w-0', attrs: { title: 'بررسی تغییرات این مرحله' }, children: ['بررسی تغییرات این مرحله'] });
    const forTurnChip = makeEl('div', {
        className: 'flex h-6 items-center bg-border rounded-md text-xs',
        children: [
            makeEl('div', { children: ['For Turn'] }),
            forTurnText,
            makeEl('button', { attrs: { 'aria-label': 'Clear filter' } })
        ]
    });

    const artifactCardHeader = makeEl('span', { children: ['Upgrade Audit Report'] });
    const artifactCardSummary = makeEl('span', { className: 'text-sm text-secondary-foreground line-clamp-2', children: ['گزارش جامع ممیزی و نقشه راه ارتقای سیستم'] });
    const artifactCard = makeEl('div', { className: 'border p-2 rounded-xl artifact-card', children: [makeEl('div', { className: 'pointer-events-none', children: [artifactCardHeader] }), artifactCardSummary] });

    const thinkingBody = makeEl('div', { className: 'cursor-edit group relative text-secondary-foreground pl-2', children: [makeEl('p', { children: ['در حال تحلیل فایل‌های پروژه هستم'] })] });
    const cvNode = makeEl('div', { attrs: { 'data-testid': 'conversation-view' }, children: [artifactCard, thinkingBody] });

    const artifactViewPara = makeEl('p', { children: ['این گزارش به صورت کامل راست‌به‌چپ است'] });
    const artifactRawDiv = makeEl('div', { children: ['خط دوم فایل مارک‌داون فارسی'] });
    const artifactView = makeEl('div', {
        attrs: { 'data-testid': 'artifact-view' },
        children: [
            makeEl('div', {
                attrs: { 'data-testid': 'commentable-content' },
                children: [makeEl('div', { className: 'leading-relaxed select-text text-sm', children: [artifactViewPara, artifactRawDiv] })]
            })
        ]
    });

    uiDoc.append(sidebarNav, historyRow, breadcrumbBar, forTurnChip, cvNode, artifactView);
    engine.updateScope(uiDoc, uiDoc.body, { isRTL: true, forceRTL: false });

    assert.strictEqual(faSidebarTitle.getAttribute('dir'), 'rtl', 'Persian sidebar chat title must get dir="rtl"');
    assert.strictEqual(enSidebarTitle.getAttribute('dir'), 'ltr', 'English sidebar chat title must stay dir="ltr"');
    assert.strictEqual(historyRowTitle.getAttribute('dir'), 'rtl', 'Persian history chat title must get dir="rtl"');
    assert.strictEqual(wsHeader.getAttribute('dir'), 'ltr', 'English workspace breadcrumb must stay dir="ltr"');
    assert.strictEqual(chatHeader.getAttribute('dir'), 'rtl', 'Persian chat header breadcrumb must get dir="rtl"');
    assert.strictEqual(forTurnText.getAttribute('dir'), 'rtl', 'Persian For Turn chip prompt must get dir="rtl"');
    assert.strictEqual(artifactCardHeader.getAttribute('dir'), null, 'Artifact card filename header inside .pointer-events-none stays untouched');
    assert.strictEqual(artifactCardSummary.getAttribute('dir'), 'rtl', 'Persian artifact-card summary must get dir="rtl"');
    assert.strictEqual(thinkingBody.querySelector('p').getAttribute('dir'), 'rtl', 'Persian thinking body inside .cursor-edit must get dir="rtl"');
    assert.strictEqual(artifactViewPara.getAttribute('dir'), 'rtl', 'Clicked artifact markdown viewer paragraph must get dir="rtl"');
    assert.strictEqual(artifactRawDiv.getAttribute('dir'), 'rtl', 'Leaf prose div inside commentable-content must get dir="rtl"');

    // 4. Migration & Multi-Account UI coexistence in dist/utils.js
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag_rtl_test_'));
    try {
        const distDir = path.join(tmpDir, 'dist');
        fs.mkdirSync(distDir, { recursive: true });
        const utilsPath = path.join(distDir, 'utils.js');

        // Simulate legacy antigravity-rtl with nested MULTI_ACCOUNT_UI block
        const legacyUtils = `
async function invokeWindowLoadUrl(win, url) {
    try {
        /* ANTIGRAVITY RTL PATCH */
        win.webContents.on('console-message', () => {});
        /* MULTI_ACCOUNT_UI_START */
        const maMarker = 'KEEP_ME_ALIVE';
        /* MULTI_ACCOUNT_UI_END */
        win.webContents.on('dom-ready', () => {});
        await win.loadURL(url);
/* END ANTIGRAVITY RTL PATCH */
    } catch (e) {}
}
`;
        fs.writeFileSync(utilsPath, legacyUtils, 'utf8');

        patcher.patchApp(tmpDir);
        const patchedUtils = fs.readFileSync(utilsPath, 'utf8');
        assert.ok(patchedUtils.includes('/* MULTI_ACCOUNT_UI_START */') && patchedUtils.includes('KEEP_ME_ALIVE'), 'Migration must preserve nested MULTI_ACCOUNT_UI block');
        assert.ok(!patchedUtils.includes('/* ANTIGRAVITY RTL PATCH */'), 'Legacy RTL markers must be removed');
        assert.ok(patchedUtils.includes('/* ANTIGRAVITY_SUITE_RTL_START */'), 'Internal RTL hook must be installed');
        assert.ok(fs.existsSync(path.join(distDir, 'rtl', 'rtl_engine.js')), 'Internal RTL runtime assets must be copied');

        // Verify unpatch removes RTL completely while leaving MULTI_ACCOUNT_UI untouched
        patcher.unpatchApp(tmpDir);
        const unpatchedUtils = fs.readFileSync(utilsPath, 'utf8');
        assert.ok(!unpatchedUtils.includes('ANTIGRAVITY_SUITE_RTL'), 'Unpatch must strip internal RTL hook');
        assert.ok(unpatchedUtils.includes('KEEP_ME_ALIVE'), 'Unpatch must preserve Multi-Account UI hook');
        assert.ok(!fs.existsSync(path.join(distDir, 'rtl')), 'Unpatch must remove dist/rtl directory');
        assert.ok(unpatchedUtils.includes('await win.loadURL(url);'), 'Unpatch must preserve await win.loadURL(url)');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4b. Streaming chat update still runs while input has focus
    const streamDoc = makeEl('body');
    streamDoc.body = streamDoc;
    const listeners = {};
    streamDoc.addEventListener = (ev, cb) => { listeners[ev] = cb; };
    const chatBox = makeEl('div', { className: 'leading-relaxed', attrs: { 'data-testid': 'conversation-view' } });
    const streamP = makeEl('p', { children: ['API error... '] });
    chatBox.append(streamP);
    const inputBox = makeEl('div', { attrs: { contenteditable: 'true' }, children: [makeEl('p', { children: ['hello'] })] });
    streamDoc.append(chatBox, inputBox);
    streamDoc.activeElement = inputBox;

    let observedCb = null;
    class MockObserver {
        constructor(cb) { observedCb = cb; }
        observe() {}
        disconnect() {}
    }
    streamDoc.defaultView = { MutationObserver: MockObserver };

    const watcher = engine.createWatcher(streamDoc, () => ({ isRTL: true, forceRTL: false }));
    watcher.flushAll();
    assert.strictEqual(streamP.getAttribute('dir'), 'ltr');

    // Simulate streaming Persian chunk appended to streamP while inputBox stays focused
    streamP.append('مشکل برطرف شد و سیستم درست کار می‌کند');
    observedCb([{ type: 'characterData', target: streamP.childNodes[1], addedNodes: [] }]);

    setTimeout(async () => {
        try {
            assert.strictEqual(streamP.getAttribute('dir'), 'rtl', 'Streaming chunk must flip block to RTL even while chat input is focused');
            watcher.disconnect();

            // 5. Runtime execution test for rtl_ui_app.js (catches ReferenceErrors like statusDot & verifies fonts + prompt input RTL)
            const rtlUiSrc = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/rtl/rtl_ui_app.js'), 'utf8');
            const makeUiNode = (tag) => {
                const attrs = new Map();
                const listenersMap = new Map();
                const clsSet = new Set();
                const node = {
                    nodeType: 1,
                    tagName: String(tag || 'DIV').toUpperCase(),
                    id: '',
                    value: '',
                    textContent: '',
                    style: { cssText: '' },
                    dataset: {},
                    children: [],
                    childNodes: [],
                    parentElement: null,
                    isConnected: true,
                    get className() { return Array.from(clsSet).join(' '); },
                    set className(v) {
                        clsSet.clear();
                        for (const p of String(v || '').split(/\s+/).filter(Boolean)) clsSet.add(p);
                    },
                    classList: {
                        add: (...a) => a.forEach((c) => clsSet.add(c)),
                        remove: (...a) => a.forEach((c) => clsSet.delete(c)),
                        toggle: (c, force) => (force === undefined ? (clsSet.has(c) ? clsSet.delete(c) : clsSet.add(c)) : (force ? clsSet.add(c) : clsSet.delete(c))),
                        contains: (c) => clsSet.has(c),
                    },
                    setAttribute: (k, v) => {
                        attrs.set(k, String(v));
                        if (k === 'id') node.id = String(v);
                        if (k === 'class') node.className = String(v);
                    },
                    getAttribute: (k) => (k === 'class' ? node.className : (k === 'id' ? node.id : (attrs.has(k) ? attrs.get(k) : null))),
                    hasAttribute: (k) => attrs.has(k),
                    removeAttribute: (k) => attrs.delete(k),
                    addEventListener: (ev, fn) => { listenersMap.set(ev, fn); },
                    dispatchEvent: (evObj) => { const fn = listenersMap.get(evObj?.type); if (fn) fn(evObj); },
                    appendChild: (ch) => {
                        if (!ch) return ch;
                        ch.parentElement = node;
                        if (!node.children.includes(ch)) node.children.push(ch);
                        if (!node.childNodes.includes(ch)) node.childNodes.push(ch);
                        return ch;
                    },
                    append: (...items) => { items.forEach((it) => typeof it === 'object' && node.appendChild(it)); },
                    replaceChildren: (...items) => { node.children = []; node.childNodes = []; items.forEach((it) => typeof it === 'object' && node.appendChild(it)); },
                    contains: (t) => t === node || node.children.some((c) => c.contains(t)),
                    getBoundingClientRect: () => ({ top: 0, right: 100, bottom: 26, left: 0, width: 60, height: 26 }),
                    closest: (sel) => {
                        let cur = node;
                        while (cur) {
                            if (sel.split(',').some((s) => cur.matches(s.trim()))) return cur;
                            cur = cur.parentElement;
                        }
                        return null;
                    },
                    matches: (sel) => {
                        if (!sel) return false;
                        for (const raw of sel.split(',').map((s) => s.trim())) {
                            if (raw === 'p' && node.tagName === 'P') return true;
                            if (raw === '[contenteditable="true"]' && node.getAttribute('contenteditable') === 'true') return true;
                            if (raw === '[contenteditable="true"] p' && node.tagName === 'P' && node.parentElement?.getAttribute('contenteditable') === 'true') return true;
                            if (raw.startsWith('#') && node.id === raw.slice(1)) return true;
                        }
                        return false;
                    },
                    querySelectorAll: (sel) => {
                        const res = [];
                        const walk = (cur) => {
                            for (const c of cur.children || []) {
                                if (c.matches(sel)) res.push(c);
                                walk(c);
                            }
                        };
                        walk(node);
                        return res;
                    },
                    querySelector: (sel) => node.querySelectorAll(sel)[0] || null,
                };
                return node;
            };
            const simDoc = makeUiNode('document');
            const simHead = makeUiNode('head');
            const simBody = makeUiNode('body');
            const simRoot = makeUiNode('div'); simRoot.id = 'root';
            const simToolbar = makeUiNode('div');
            const simAnchor = makeUiNode('button'); simAnchor.setAttribute('data-testid', 'titlebar-more-actions');
            const simPrompt = makeUiNode('div'); simPrompt.setAttribute('contenteditable', 'true');
            const simPromptFaP = makeUiNode('p'); simPromptFaP.textContent = 'سلام بررسی کن';
            const simPromptEnP = makeUiNode('p'); simPromptEnP.textContent = 'https://example.org:43001/';
            simPrompt.appendChild(simPromptFaP);
            simPrompt.appendChild(simPromptEnP);
            simToolbar.appendChild(simAnchor);
            simRoot.appendChild(simToolbar);
            simBody.appendChild(simRoot);
            simBody.appendChild(simPrompt);
            simDoc.appendChild(simHead);
            simDoc.appendChild(simBody);
            simDoc.head = simHead;
            simDoc.body = simBody;
            simDoc.documentElement = simDoc;
            simDoc.createElement = (t) => makeUiNode(t);
            simDoc.getElementById = (id) => {
                const walk = (n) => {
                    if (n.id === id) return n;
                    for (const c of n.children || []) { const f = walk(c); if (f) return f; }
                    return null;
                };
                return walk(simDoc);
            };
            simDoc.querySelector = (sel) => {
                if (sel.includes('#root')) return simRoot;
                if (sel.includes('titlebar-more-actions')) return simAnchor;
                return simDoc.querySelectorAll(sel)[0] || null;
            };
            const simWin = {
                innerWidth: 1280,
                document: simDoc,
                __antigravityRtlEngine: engine,
                __antigravityRtlStyles: styles,
                addEventListener: () => {},
            };
            simDoc.defaultView = simWin;
            vm.runInNewContext(rtlUiSrc, {
                window: simWin,
                document: simDoc,
                navigator: { userAgent: 'Linux', platform: 'Linux' },
                setTimeout, clearTimeout, setInterval, clearInterval,
                MutationObserver: MockObserver,
                console,
            });
            simWin.__antigravityMountAppRtl('AA==', false, { isRTL: true, forceRTL: false });

            const injectedRtlStyle = simDoc.getElementById('antigravity-rtl-style');
            const injectedFontStyle = simDoc.getElementById('antigravity-rtl-base-font');
            const rtlCtrl = simWin.__antigravityRtlController;
            assert.ok(injectedRtlStyle && injectedRtlStyle.textContent.includes('PersianOnlyFont'), 'Runtime RTL mount must inject Persian font stylesheet');
            assert.ok(injectedFontStyle && injectedFontStyle.textContent.includes('@font-face'), 'Runtime RTL mount must inject base font');
            assert.ok(rtlCtrl && typeof rtlCtrl.update === 'function' && rtlCtrl.getState().isRTL === true, 'Runtime RTL mount must expose __antigravityRtlController for Turbo consolidation');
            assert.strictEqual(simDoc.getElementById('rtl-topbar-btn'), null, 'RTL topbar button must stay consolidated inside Turbo modal');
            assert.strictEqual(simPromptFaP.getAttribute('dir'), 'rtl', 'Persian prompt paragraph must get dir="rtl"');
            assert.strictEqual(simPromptEnP.getAttribute('dir'), 'ltr', 'URL prompt paragraph must get dir="ltr"');

            // 6. Immediate (0ms) 1-char Persian direction switch & Lexical dir="auto" overwrite self-healing
            let lastDirObsCb = null;
            class DirAttrMockObserver {
                constructor(cb) { lastDirObsCb = cb; }
                observe() {}
                disconnect() {}
            }
            const rtDoc = makeUiNode('body');
            rtDoc.body = rtDoc;
            const rtListeners = {};
            rtDoc.addEventListener = (ev, cb) => { rtListeners[ev] = cb; };
            rtDoc.defaultView = { MutationObserver: DirAttrMockObserver };
            const rtCe = makeUiNode('div'); rtCe.setAttribute('contenteditable', 'true');
            const rtP = makeUiNode('p');
            rtCe.appendChild(rtP);
            rtDoc.appendChild(rtCe);
            rtDoc.activeElement = rtCe;
            const rtWatcher = engine.createWatcher(rtDoc, () => ({ isRTL: true, forceRTL: false }));
            // User types just ONE single Persian character -> input event flips direction synchronously (0ms)
            rtP.textContent = 'س';
            rtListeners.input({ target: rtP });
            assert.strictEqual(rtP.getAttribute('dir'), 'rtl', 'Single 1st Persian char must become dir="rtl" immediately at 0ms');
            // Simulate Lexical resetting dir="auto" right after commit -> MutationObserver heals back to rtl
            rtP.setAttribute('dir', 'auto');
            lastDirObsCb([{ type: 'attributes', attributeName: 'dir', target: rtP, addedNodes: [] }]);
            assert.strictEqual(rtP.getAttribute('dir'), 'rtl', 'Observer must heal Lexical dir="auto" overwrite back to rtl on first char');

            // Hidden tab optimization: chat block mutations when hidden are deferred until visibilitychange -> !hidden
            rtDoc.hidden = true;
            const hidMsg = makeUiNode('div');
            const hidP = makeUiNode('p');
            hidP.textContent = 'سلام دنیا';
            hidMsg.appendChild(hidP);
            rtDoc.appendChild(hidMsg);
            lastDirObsCb([
                { type: 'characterData', target: hidP },
                { type: 'characterData', target: hidP },
            ]);
            await new Promise((r) => setTimeout(r, 130));
            assert.strictEqual(hidP.getAttribute('dir'), null, 'Hidden tab must defer DOM scanning work until visible');
            rtDoc.hidden = false;
            assert.ok(typeof rtListeners.visibilitychange === 'function', 'Watcher must register visibilitychange listener');
            rtListeners.visibilitychange();
            assert.strictEqual(hidP.getAttribute('dir'), 'rtl', 'Becoming visible must flush deferred RTL scan');
            rtWatcher.disconnect();

            // 7. Vazirmatn Google Fonts CDN fallback (both empty base64 & explicit faFont="Vazirmatn") + Share/IDE CSP verification
            const noB64BaseCss = styles.buildBaseFontCSS('');
            assert.ok(noB64BaseCss.includes('https://fonts.googleapis.com/css2?family=Vazirmatn:wght@100..900&display=swap'), 'Empty fontBase64 base CSS must still include Google Fonts Vazirmatn @import fallback');
            const dynFallbackCss = styles.buildDynamicCSS({ faFont: 'Vazirmatn', lh: '1.6', fs: '16' }, '');
            assert.ok(dynFallbackCss.includes('https://fonts.googleapis.com/css2?family=Vazirmatn:wght@100..900&display=swap'), 'faFont=Vazirmatn without local font must include Google Fonts @import fallback');
            assert.ok(dynFallbackCss.includes("'UserPersianFont', 'PersianOnlyFont', 'Vazirmatn'"), 'Font stack must preserve PersianOnlyFont + Vazirmatn fallback');
            const gwHttpSrc = fs.readFileSync(path.join(__dirname, '../bin/lib/patch/router/share_gateway_http.js'), 'utf8');
            assert.ok(gwHttpSrc.includes("font-src 'self' data: https://fonts.gstatic.com") && gwHttpSrc.includes('https://fonts.googleapis.com'), 'Share Gateway CSP must permit data:, fonts.gstatic.com, and fonts.googleapis.com');
            const exporter = require('../bin/lib/patch/experiments/response_exporter.js');
            const expHtml = exporter.markdownToPrintableHtml('سلام دنیا', { fontBase64: '' });
            assert.ok(expHtml.includes('https://fonts.googleapis.com/css2?family=Vazirmatn:wght@100..900&display=swap'), 'Printable HTML export must include Google Fonts Vazirmatn link fallback');

            // 8. Queued chat messages RTL direction, font CSS coverage, live font asset @font-face & cross-frame syncExternal
            const qDoc = makeEl('body');
            qDoc.body = qDoc;
            const qFaText = makeEl('div', { attrs: { 'data-queued-text-clip': '' }, children: ['پیام در صف فارسی برای تست فونت و جهت'] });
            const qActions = makeEl('div', { attrs: { 'data-no-drag': '' }, children: [makeEl('button', { attrs: { 'data-queued-action': 'send-now' }, children: ['Send'] })] });
            const qFaRow = makeEl('div', { attrs: { 'data-queued-msg-id': 'msg-1' }, children: [qFaText, qActions] });
            const qEnText = makeEl('div', { attrs: { 'data-queued-text-clip': '' }, children: ['Queued English command item'] });
            const qEnRow = makeEl('div', { attrs: { 'data-queued-msg-id': 'msg-2' }, children: [qEnText] });
            const qCard = makeEl('div', { attrs: { 'data-testid': 'queued-messages-card' }, children: [qFaRow, qEnRow] });
            const qDragOverlayClip = makeEl('div', { className: 'min-w-0', children: ['متن فارسی در حال جابجایی'] });
            const qDragOverlay = makeEl('div', { attrs: { 'data-testid': 'queued-message-drag-overlay' }, children: [qDragOverlayClip] });
            qDoc.append(qCard, qDragOverlay);
            engine.updateScope(qDoc, qDoc.body, { isRTL: true, forceRTL: false });

            assert.strictEqual(qFaText.getAttribute('dir'), 'rtl', 'Persian queued message text must receive dir="rtl"');
            assert.strictEqual(qEnText.getAttribute('dir'), 'ltr', 'English queued message text must receive dir="ltr"');
            assert.strictEqual(qActions.getAttribute('dir'), null, 'Queued action buttons [data-no-drag] must stay untouched');
            assert.strictEqual(qDragOverlayClip.getAttribute('dir'), 'rtl', 'Queued drag overlay Persian text must receive dir="rtl"');

            const qCss = styles.buildDynamicCSS(
                { faFont: 'Dana', enFont: 'Inter', lh: '1.6', fs: '16' },
                '',
                { fa: [{ weight: 400, weightRange: '400', dataUri: 'data:font/ttf;base64,REFOR0E=', format: 'truetype' }] }
            );
            assert.ok(qCss.includes('[data-testid="queued-messages-card"]'), 'RTL CSS must apply configured font to queued messages card');
            assert.ok(qCss.includes('[data-queued-msg-id]'), 'RTL CSS must style queued message rows');
            assert.ok(qCss.includes('data:font/ttf;base64,REFOR0E='), 'Live user font data URI must be embedded in UserPersianFont @font-face');

            // Live cross-frame syncExternal & refreshFonts() test on rtlCtrl
            const refreshLogs = [];
            const prevLog = console.log;
            console.log = (...a) => refreshLogs.push(a.join(' '));
            try {
                rtlCtrl.refreshFonts();
            } finally {
                console.log = prevLog;
            }
            assert.strictEqual(typeof rtlCtrl.syncExternal, 'function', 'Controller must expose syncExternal for cross-frame live updates');
            rtlCtrl.syncExternal(
                { faFont: 'Dana', fs: '18', isRTL: true },
                { all: ['Dana', 'Vazirmatn'], fa: ['Dana', 'Vazirmatn'], en: [], code: [], weights: { dana: [400, 700] } },
                { fa: [{ weight: 400, weightRange: '400', dataUri: 'data:font/ttf;base64,TElWRQ==', format: 'truetype' }] }
            );
            assert.ok(injectedRtlStyle.textContent.includes('data:font/ttf;base64,TElWRQ=='), 'syncExternal must live-update stylesheet with newly installed font data URI');
            assert.ok(injectedRtlStyle.textContent.includes('font-size: 18px'), 'syncExternal must live-update typography size');

            // Host shared font file resolver & legacy config migration test
            const rtlHostShared = require('../bin/lib/patch/rtl/rtl_host_shared.cjs');
            const parsedList = rtlHostShared.parseFcListOutput('Dana,Dana Regular\tfa|en\t0\t80\t/nonexistent/Dana-Regular.ttf\n');
            assert.ok(parsedList.catalog.fa.includes('Dana'), 'parseFcListOutput must classify Persian font family');
            assert.strictEqual(parsedList.filesMap.get('dana')[0].file, '/nonexistent/Dana-Regular.ttf', 'parseFcListOutput must record font file path for live loading');

            // 9. Large artifact table performance guard (>80 cells sets table dir & uses CSS inheritance instead of mutating 3000+ tds)
            const bigArtifactDoc = makeEl('body');
            bigArtifactDoc.body = bigArtifactDoc;
            const bigTbl = makeEl('table');
            for (let r = 0; r < 45; r++) {
                const tr = makeEl('tr');
                tr.append(
                    makeEl(r === 0 ? 'th' : 'td', { children: [makeEl('div', { children: ['مرحله مهاجرت سیستم'] })] }),
                    makeEl(r === 0 ? 'th' : 'td', { children: [makeEl('div', { children: ['توضیحات دقیق عملیات'] })] })
                );
                bigTbl.append(tr);
            }
            const bigArtView = makeEl('div', { attrs: { 'data-testid': 'artifact-view' }, children: [bigTbl, makeEl('p', { children: ['متن خلاصه پلن مهاجرت'] })] });
            bigArtifactDoc.append(bigArtView);
            const t0 = Date.now();
            engine.updateScope(bigArtifactDoc, bigArtView, { isRTL: true, forceRTL: false });
            const dtMs = Date.now() - t0;
            assert.strictEqual(bigTbl.getAttribute('dir'), 'rtl', 'Large RTL table must receive dir="rtl" via sampling');
            assert.strictEqual(bigTbl.querySelectorAll('td')[10].getAttribute('dir'), null, 'Large >80-cell table must inherit direction via CSS instead of setting dir on 1000s of cells');
            assert.ok(qCss.includes('table[dir="rtl"] th:not([dir="ltr"])'), 'RTL CSS must propagate table[dir="rtl"] to cells via CSS');
            assert.ok(dtMs < 500, `Large artifact updateScope took too long: ${dtMs}ms`);

            console.log('✓ Weighted code-stripped direction detection verified');
            console.log('✓ Streaming chat update while input focused verified');
            console.log('✓ Persian/LTR table column reversal & .md-table-host protection verified');
            console.log('✓ CSS zero-:has() & Tailwind safety verified');
            console.log('✓ Legacy migration + Multi-Account UI preservation verified');
            console.log('✓ Runtime UI mount, Vazirmatn font injection & prompt input bidi verified');
            console.log('✓ Zero-latency 1st-char Persian RTL & Lexical dir self-healing verified');
            console.log('✓ Queued chat RTL/font styling & live user font reload verified');
            console.log('✓ Large artifact table fast-path verified');
            console.log('All Antigravity Internal RTL tests passed successfully!');
        } catch (err) {
            console.error(err);
            process.exit(1);
        }
    }, 220);
}

runTests();
