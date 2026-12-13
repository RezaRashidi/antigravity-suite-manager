'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stat = fs.statSync;
const vm = require('vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const {
    detectTextDir,
    markdownToPrintableHtml,
    exportResponseBundle,
} = require(path.join(ROOT, 'bin/lib/patch/experiments/response_exporter.js'));
const { patchAppExperiments, patchIdeExperiments, unpatchIdeExperiments } = require(path.join(ROOT, 'bin/lib/patch/patch_experiments.js'));

function loadSuiteFeaturesInSandbox(overrides = {}) {
    const code = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(ROOT, 'bin/lib/patch/experiments/suite_features_ui.js'));
    const sandbox = {
        window: {},
        document: {
            hidden: false,
            documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
            body: { appendChild: () => {} },
            activeElement: null,
            addEventListener: () => {},
            querySelector: () => null,
            querySelectorAll: () => [],
            getElementById: () => null,
            createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {}, replaceChildren: () => {}, addEventListener: () => {} }),
            createElementNS: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
            execCommand: () => true,
        },
        navigator: { clipboard: { writeText: async () => {} } },
        setInterval: () => 0,
        clearTimeout: () => {},
        setTimeout: () => 0,
        console,
        ...overrides,
    };
    sandbox.globalThis = sandbox;
    sandbox.window.addEventListener = sandbox.document.addEventListener;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    return { sandbox, features: sandbox.window.__antigravitySuiteFeatures };
}

test('stripToolExecutionText removes tool execution summaries while preserving prose and code blocks', () => {
    const { features } = loadSuiteFeaturesInSandbox();
    const raw = [
        'Ran check git status and scan new tests for PII',
        'Ran commit and push security hardening changes to origin main',
        '',
        '### خلاصه تغییرات',
        '',
        'Searched for "handleApiRequest"',
        'Viewed bin/lib/patch/router/api.js:1-120',
        'Edited src/main.py',
        '',
        'تغییرات با موفقیت کامیت و پوش شد.',
        '',
        '```bash',
        '# Inside code fences, tool-looking lines must NEVER be stripped',
        'Ran check git status and scan new tests for PII',
        '```',
        '',
        'Used MCP tool: portainer/EndpointList',
    ].join('\n');

    const cleaned = features.stripToolExecutionText(raw);
    assert.ok(!cleaned.includes('Ran check git status and scan new tests for PII\nRan commit'));
    assert.ok(!cleaned.includes('Searched for "handleApiRequest"'));
    assert.ok(!cleaned.includes('Viewed bin/lib/patch/router/api.js:1-120'));
    assert.ok(!cleaned.includes('Edited src/main.py'));
    assert.ok(!cleaned.includes('Used MCP tool: portainer/EndpointList'));
    assert.ok(cleaned.includes('### خلاصه تغییرات'));
    assert.ok(cleaned.includes('تغییرات با موفقیت کامیت و پوش شد.'));
    assert.ok(cleaned.includes('```bash\n# Inside code fences, tool-looking lines must NEVER be stripped\nRan check git status and scan new tests for PII\n```'));
});

test('extractCleanMarkdownFromSteps keeps only plannerResponse and notifyUser text', () => {
    const { features } = loadSuiteFeaturesInSandbox();
    const steps = [
        { step: { case: 'userInput', value: { items: [{ text: 'status?' }] } } },
        { step: { case: 'generic', value: { args: {} } } },
        { step: { case: 'runCommand', value: { commandLine: 'git status' } } },
        { step: { case: 'plannerResponse', value: { response: 'پاسخ اول با **مارک‌داون** و `کد`.' } } },
        { step: { case: 'viewFile', value: { absolutePathUri: 'file:///tmp/a.js' } } },
        { step: { case: 'notifyUser', value: { notificationContent: 'نکته نهایی به کاربر.' } } },
    ];
    const md = features.extractCleanMarkdownFromSteps(steps);
    assert.strictEqual(md, 'پاسخ اول با **مارک‌داون** و `کد`.\n\nنکته نهایی به کاربر.');
});

test('mountResponseCopyAndSave intercepts Copy button cleanly and mounts Save button next to Copy', async () => {
    const written = [];
    const exportedPayloads = [];
    const docListeners = {};

    const createEl = (tag) => {
        const node = {
            tagName: tag.toUpperCase(),
            children: [],
            childNodes: [],
            style: {},
            dataset: {},
            attrs: {},
            className: '',
            textContent: '',
            parentElement: null,
            listeners: {},
            setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'aria-label') this.ariaLabel = String(v); },
            getAttribute(k) { return this.attrs[k] ?? null; },
            appendChild(ch) { ch.parentElement = this; this.children.push(ch); this.childNodes.push(ch); return ch; },
            replaceChildren(...items) { this.children = []; this.childNodes = []; items.forEach((i) => this.appendChild(i)); },
            addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
            insertAdjacentElement(pos, newEl) {
                if (pos === 'afterend' && this.parentElement) {
                    newEl.parentElement = this.parentElement;
                    const idx = this.parentElement.children.indexOf(this);
                    this.parentElement.children.splice(idx + 1, 0, newEl);
                }
            },
            querySelector(sel) {
                if (sel.includes('.suite-response-save-btn')) {
                    return this.children.find((c) => (c.className || '').includes('suite-response-save-btn'))
                        || this.children.flatMap((c) => c.children || []).find((c) => (c.className || '').includes('suite-response-save-btn'))
                        || null;
                }
                if (sel.includes('aria-label="Copy"')) {
                    return btnGroup.children.find((c) => c.getAttribute?.('aria-label') === 'Copy') || null;
                }
                return null;
            },
            closest(sel) {
                let cur = this;
                while (cur) {
                    if (sel.includes('cascade-system-message-toolbar') && cur.getAttribute?.('data-testid') === 'cascade-system-message-toolbar') return cur;
                    if (sel.includes('button[aria-label="Copy"]') && cur.tagName === 'BUTTON' && cur.getAttribute?.('aria-label') === 'Copy') return cur;
                    cur = cur.parentElement;
                }
                return null;
            },
        };
        return node;
    };

    const toolbar = createEl('div');
    toolbar.setAttribute('data-testid', 'cascade-system-message-toolbar');
    const btnGroup = createEl('div');
    const copyBtn = createEl('button');
    copyBtn.setAttribute('aria-label', 'Copy');
    toolbar.appendChild(btnGroup);
    btnGroup.appendChild(copyBtn);

    // Attach React fiber holding turn steps including tool steps + plannerResponse
    toolbar['__reactFiber$test'] = {
        memoizedProps: {
            steps: [
                { step: { case: 'generic', value: {} } },
                { step: { case: 'plannerResponse', value: { response: 'Clean answer only\n\n- item 1' } } },
            ],
        },
        return: null,
    };

    const clipboardObj = {
        writeText: async (txt) => {
            written.push(txt);
        },
    };

    const { sandbox, features } = loadSuiteFeaturesInSandbox({
        navigator: { clipboard: clipboardObj },
        document: {
            hidden: false,
            documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} }, appendChild: () => {} },
            body: { appendChild: () => {} },
            activeElement: null,
            addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn); },
            querySelector: (sel) => (sel.includes('section-header') ? { textContent: 'Chat Export Test' } : null),
            querySelectorAll: (sel) => (sel === '[data-testid="cascade-system-message-toolbar"]' ? [toolbar] : []),
            getElementById: () => null,
            createElement: createEl,
            createElementNS: (_ns, t) => createEl(t),
            execCommand: () => true,
        },
    });

    features.mountResponseCopyAndSave(
        () => true,
        (payload) => exportedPayloads.push(payload)
    );

    // Verify Save button injected right after Copy button
    const saveBtn = btnGroup.children.find((c) => (c.className || '').includes('suite-response-save-btn'));
    assert.ok(saveBtn, 'Save button should be inserted next to Copy button');

    // Simulate clicking Copy button: capture listener primes clean markdown, then native handler writes dirty string
    for (const fn of docListeners.click || []) fn({ target: copyBtn });
    await sandbox.navigator.clipboard.writeText(
        'Ran check git status and scan new tests for PII\n\nClean answer only\n\n- item 1'
    );
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0], 'Clean answer only\n\n- item 1', 'Copied clipboard must strip tool summaries');

    // Non-toolbar clipboard writes (e.g. code block copy or manual Ctrl+C) stay untouched
    await sandbox.navigator.clipboard.writeText('Ran ls -la');
    assert.strictEqual(written[1], 'Ran ls -la');

    // Simulate clicking Save button
    for (const fn of saveBtn.listeners.click || []) fn({ stopPropagation: () => {}, preventDefault: () => {} });
    assert.strictEqual(exportedPayloads.length, 1);
    assert.strictEqual(exportedPayloads[0].markdown, 'Clean answer only\n\n- item 1');
});

test('response_exporter renders bilingual RTL/LTR HTML, writes response.md + response.pdf to /tmp, and opens folder', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_export_suite_test_'));
    const openedDirs = [];
    try {
        const md = [
            '# گزارش تغییرات',
            '',
            'این یک متن فارسی با `bin/lib/patch/api.js` است.',
            '',
            '| فایل | وضعیت |',
            '| --- | --- |',
            '| api.js | آماده |',
            '',
            '```js',
            'console.log("ok");',
            '```',
            '',
            '[Unsafe](javascript:alert(1)) [Safe](https://example.com)',
        ].join('\n');

        assert.strictEqual(detectTextDir('سلام دنیا با `src/app.js`'), 'rtl');
        assert.strictEqual(detectTextDir('Pure English paragraph'), 'ltr');

        const html = markdownToPrintableHtml(md, { title: 'گزارش تغییرات', fontBase64: 'AAAA' });
        assert.ok(html.includes('<h1 dir="rtl">گزارش تغییرات</h1>'));
        assert.ok(html.includes('<p dir="rtl">'));
        assert.ok(html.includes('<pre dir="ltr"><div class="code-lang">js</div>'));
        assert.ok(!html.includes('javascript:alert(1)'));
        assert.ok(html.includes('https://example.com'));
        assert.ok(html.includes("font-family: 'Vazirmatn'"));

        const res = await exportResponseBundle(
            JSON.stringify({ markdown: md, title: 'گزارش تغییرات' }),
            {
                baseTmp: tmpRoot,
                fontBase64: '',
                renderPdf: async (renderedHtml) => {
                    assert.ok(renderedHtml.includes('<!DOCTYPE html>'));
                    return Buffer.from('%PDF-1.4\n%fake-pdf\n', 'utf8');
                },
                shell: { openPath: (p) => openedDirs.push(p) },
            }
        );

        assert.strictEqual(res.ok, true);
        assert.ok(res.exportDir.startsWith(tmpRoot));
        assert.strictEqual(stat(res.exportDir).mode & 0o777, 0o700);
        assert.strictEqual(fs.readFileSync(res.mdPath, 'utf8').trim(), md.trim());
        assert.strictEqual(stat(res.mdPath).mode & 0o777, 0o600);
        assert.ok(fs.readFileSync(res.pdfPath, 'utf8').startsWith('%PDF-1.4'));
        assert.strictEqual(stat(res.pdfPath).mode & 0o777, 0o600);
        assert.deepStrictEqual(openedDirs, [res.exportDir]);
    } finally {
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    }
});

test('patchAppExperiments and patchIdeExperiments deploy and clean up response_exporter.js', () => {
    const tmpApp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_patch_exp_app_'));
    const tmpIde = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_patch_exp_ide_'));
    try {
        // Minimal App unpacked fixture
        const appDist = path.join(tmpApp, 'dist');
        fs.mkdirSync(appDist, { recursive: true });
        fs.writeFileSync(path.join(appDist, 'utils.js'), 'async function f(){ await win.loadURL(url); }\n', 'utf8');
        fs.writeFileSync(path.join(appDist, 'preload.js'), "const { contextBridge } = require('electron');\n", 'utf8');
        fs.writeFileSync(path.join(appDist, 'main.js'), 'function boot(){}\n', 'utf8');
        patchAppExperiments(tmpApp);
        assert.ok(fs.existsSync(path.join(appDist, 'experiments', 'response_exporter.js')));

        // Minimal IDE fixture with ESM package.json matching Antigravity IDE
        const idePkg = path.join(tmpIde, 'resources', 'app', 'package.json');
        const ideOut = path.join(tmpIde, 'resources', 'app', 'out');
        fs.mkdirSync(path.join(ideOut, 'jetskiAgent'), { recursive: true });
        fs.mkdirSync(path.join(ideOut, 'vs', 'workbench'), { recursive: true });
        fs.writeFileSync(idePkg, JSON.stringify({ type: 'module' }), 'utf8');
        fs.writeFileSync(path.join(ideOut, 'main.js'), '// ide main\n', 'utf8');
        fs.writeFileSync(path.join(ideOut, 'jetskiAgent', 'main.js'), '// jetski\n', 'utf8');
        fs.writeFileSync(path.join(ideOut, 'vs', 'workbench', 'workbench.desktop.main.js'), '// wb\n', 'utf8');
        patchIdeExperiments(tmpIde);
        assert.ok(fs.existsSync(path.join(ideOut, 'response_exporter.cjs')));
        assert.ok(fs.existsSync(path.join(ideOut, 'experiments_catalog.cjs')));
        assert.ok(fs.existsSync(path.join(ideOut, 'relaunch_helper.cjs')));
        assert.ok(!fs.existsSync(path.join(ideOut, 'response_exporter.js')), 'Must not drop CommonJS .js in ESM IDE package');
        assert.ok(!fs.existsSync(path.join(ideOut, 'experiments_catalog.js')), 'Must not drop CommonJS .js in ESM IDE package');
        const { createRequire } = require('module');
        const esmReq = createRequire(path.join(ideOut, 'antigravity-experiments-main.js'));
        assert.ok(Array.isArray(esmReq('./experiments_catalog.cjs').EXPERIMENT_CATALOG));
        assert.strictEqual(typeof esmReq('./response_exporter.cjs').exportResponseBundle, 'function');
        assert.strictEqual(typeof esmReq('./relaunch_helper.cjs').scheduleCleanRelaunch, 'function');
        unpatchIdeExperiments(tmpIde);
        assert.ok(!fs.existsSync(path.join(ideOut, 'response_exporter.cjs')));
        assert.ok(!fs.existsSync(path.join(ideOut, 'experiments_catalog.cjs')));
        assert.ok(!fs.existsSync(path.join(ideOut, 'relaunch_helper.cjs')));
    } finally {
        try { fs.rmSync(tmpApp, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(tmpIde, { recursive: true, force: true }); } catch (_) {}
    }
});

test('IDE ESM out/ deploys zero unguarded CJS .js modules and router/ resolves parent .cjs cleanly', () => {
    const { patchIdeMultiAccount, unpatchIdeMultiAccount } = require(path.join(ROOT, 'bin/lib/patch/patch_multi_account_ide.js'));
    const { patchIde: patchIdeRtl, unpatchIde: unpatchIdeRtl } = require(path.join(ROOT, 'bin/lib/patch/rtl/patch_rtl.js'));
    const tmpIde = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_esm_audit_'));
    try {
        const idePkg = path.join(tmpIde, 'resources', 'app', 'package.json');
        const ideOut = path.join(tmpIde, 'resources', 'app', 'out');
        fs.mkdirSync(path.join(ideOut, 'jetskiAgent'), { recursive: true });
        fs.mkdirSync(path.join(ideOut, 'vs', 'workbench'), { recursive: true });
        fs.mkdirSync(path.join(ideOut, 'vs', 'code', 'electron-browser', 'workbench'), { recursive: true });
        fs.writeFileSync(idePkg, JSON.stringify({ type: 'module' }), 'utf8');
        fs.writeFileSync(path.join(ideOut, 'main.js'), '// ide main\n', 'utf8');
        fs.writeFileSync(path.join(ideOut, 'jetskiAgent', 'main.js'), '// jetski\n', 'utf8');
        fs.writeFileSync(path.join(ideOut, 'vs', 'workbench', 'workbench.desktop.main.js'), '// wb\n', 'utf8');
        fs.writeFileSync(path.join(ideOut, 'vs', 'code', 'electron-browser', 'workbench', 'workbench.html'), "<meta http-equiv=\"Content-Security-Policy\" content=\"font-src 'self';\">", 'utf8');

        patchIdeExperiments(tmpIde);
        patchIdeMultiAccount(tmpIde);
        patchIdeRtl(tmpIde);

        // Every .js file placed directly in ESM out/ must be either ESM (import/createRequire) or a pure browser script (no bare module.exports/require)
        for (const name of fs.readdirSync(ideOut)) {
            const fp = path.join(ideOut, name);
            if (!fs.statSync(fp).isFile() || !name.endsWith('.js') || name === 'main.js') continue;
            const txt = fs.readFileSync(fp, 'utf8');
            const isEsmFile = /^\s*(?:import|export)\s+/m.test(txt);
            if (!isEsmFile) {
                const stripped = txt.replace(/if\s*\(\s*typeof\s+module\s*!==\s*['"]undefined['"]\s*&&\s*module\.exports\s*\)\s*\{\s*module\.exports\s*=[^}]*\}/g, '');
                assert.ok(!/\bmodule\.exports\b/.test(stripped), `Unexpected bare module.exports in ESM out/${name}`);
                assert.ok(!/\bexports\.[A-Za-z_$]/.test(stripped), `Unexpected exports.* in ESM out/${name}`);
                assert.ok(!/\brequire\s*\(/.test(stripped), `Unexpected bare require() in ESM out/${name}`);
            }
        }

        // CommonJS router/ must resolve parent compat modules as .cjs (never hitting ESM multi_account_router.js)
        const { requireParentCompat } = require(path.join(ideOut, 'router', 'bindings.js'));
        assert.strictEqual(typeof requireParentCompat('multi_account_router').startMultiAccountRouter, 'function');
        assert.ok(Array.isArray(requireParentCompat('experiments_catalog').EXPERIMENT_CATALOG));

        // Deployed router/*.js modules must not contain hardcoded require('../multi_account_router(.js)')
        for (const rf of fs.readdirSync(path.join(ideOut, 'router'))) {
            if (!rf.endsWith('.js')) continue;
            const rtxt = fs.readFileSync(path.join(ideOut, 'router', rf), 'utf8');
            assert.ok(!/require\(['"]\.\.\/multi_account_router(?:\.js)?['"]\)/.test(rtxt), `Found unguarded parent require in router/${rf}`);
            assert.ok(!/require\(['"]\.\.\/experiments_catalog\.js['"]\)/.test(rtxt), `Found unguarded catalog require in router/${rf}`);
        }

        unpatchIdeRtl(tmpIde);
        unpatchIdeMultiAccount(tmpIde);
        unpatchIdeExperiments(tmpIde);
    } finally {
        try { fs.rmSync(tmpIde, { recursive: true, force: true }); } catch (_) {}
    }
});
