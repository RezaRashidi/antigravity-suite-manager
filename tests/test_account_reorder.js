const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_reorder_test_'));
process.env.ANTIGRAVITY_ACCOUNTS_DIR = tmpDir;
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_TEST = '1';

const mar = require('../bin/lib/patch/multi_account_router.js');
const { loadAllAccounts, getAccountOrder, setAccountOrder } = require('../bin/lib/patch/router/accounts.js');
const { handleApiRequest } = require('../bin/lib/patch/router/api.js');

test('account reordering persists order, enforces validation, and uses pointer drag UI', () => {
try {
    for (const em of ['alpha@example.com', 'beta@example.com', 'gamma@example.com']) {
        fs.writeFileSync(
            path.join(tmpDir, `${em}.json`),
            JSON.stringify({ email: em, token: { access_token: `tok-${em}` } }),
            'utf8'
        );
    }

    // Test 1: Persist custom order and verify loadAllAccounts + loadAllAccountsWithQuotasSync respect it
    const saved = setAccountOrder(['gamma@example.com', 'alpha@example.com', 'beta@example.com']);
    assert.deepStrictEqual(saved, ['gamma@example.com', 'alpha@example.com', 'beta@example.com']);
    assert.deepStrictEqual(getAccountOrder(), ['gamma@example.com', 'alpha@example.com', 'beta@example.com']);

    const orderedMapKeys = Object.keys(loadAllAccounts());
    assert.deepStrictEqual(orderedMapKeys, ['gamma@example.com', 'alpha@example.com', 'beta@example.com']);

    const syncedEmails = mar.loadAllAccountsWithQuotasSync().map(a => a.email);
    assert.deepStrictEqual(syncedEmails, ['gamma@example.com', 'alpha@example.com', 'beta@example.com']);

    // Test 2: Newly added unlisted account appends after ordered accounts without error
    fs.writeFileSync(
        path.join(tmpDir, 'delta@example.com.json'),
        JSON.stringify({ email: 'delta@example.com', token: { access_token: 'tok-delta' } }),
        'utf8'
    );
    const withNew = mar.loadAllAccountsWithQuotasSync().map(a => a.email);
    assert.deepStrictEqual(withNew.slice(0, 3), ['gamma@example.com', 'alpha@example.com', 'beta@example.com']);
    assert.strictEqual(withNew[3], 'delta@example.com');

    // Test 3: POST /api/multi-account/reorder updates account_order.json and returns reordered list
    let status = 0;
    let body = '';
    const handled = handleApiRequest(
        { url: '/api/multi-account/reorder', method: 'POST', setHeader: () => {} },
        {
            setHeader: () => {},
            writeHead: (code) => { status = code; },
            end: (str) => { body = str; },
        },
        JSON.stringify({ order: ['beta@example.com', 'delta@example.com', 'alpha@example.com', 'gamma@example.com'] })
    );
    assert.strictEqual(handled, true);
    assert.strictEqual(status, 200);
    const parsed = JSON.parse(body);
    assert.strictEqual(parsed.ok, true);
    assert.deepStrictEqual(
        parsed.accounts.map(a => a.email),
        ['beta@example.com', 'delta@example.com', 'alpha@example.com', 'gamma@example.com']
    );

    // Test 4: GET /api/multi-account/state reflects reordered accounts
    let stateStatus = 0;
    let stateBody = '';
    handleApiRequest(
        { url: '/api/multi-account/state', method: 'GET', setHeader: () => {} },
        {
            setHeader: () => {},
            writeHead: (code) => { stateStatus = code; },
            end: (str) => { stateBody = str; },
        },
        ''
    );
    assert.strictEqual(stateStatus, 200);
    assert.deepStrictEqual(
        JSON.parse(stateBody).accounts.map(a => a.email),
        ['beta@example.com', 'delta@example.com', 'alpha@example.com', 'gamma@example.com']
    );

    // Test 5: Invalid payload returns 400
    let badStatus = 0;
    handleApiRequest(
        { url: '/api/multi-account/reorder', method: 'POST', setHeader: () => {} },
        {
            setHeader: () => {},
            writeHead: (code) => { badStatus = code; },
            end: () => {},
        },
        JSON.stringify({ order: 'not-an-array' })
    );
    assert.strictEqual(badStatus, 400);

    // Test 6: UI uses pointer-based drag reorder (no HTML5 draggable prompt conflict, no arrow buttons)
    const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(__dirname, '..', 'bin', 'lib', 'patch', 'multi_account_ui.js'));
    assert.ok(!uiSrc.includes('agy-reorder-btn'), 'UI must not include arrow reorder buttons');
    assert.ok(!uiSrc.includes('draggable="true"'), 'UI must not use HTML5 draggable="true"');
    assert.ok(uiSrc.includes('pointerdown') && uiSrc.includes('pointermove') && uiSrc.includes('pointerup'), 'UI must use pointer-based drag');
    assert.ok(uiSrc.includes('agy-drag-handle'), 'UI must include drag handle');
    assert.ok(uiSrc.includes('/api/multi-account/reorder'), 'UI must post reorder to router API');

    console.log('✓ All account reordering tests passed successfully');
} finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
}
});
