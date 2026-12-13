// Test: Multi-Account IPC Patcher & Login Dispatcher
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const _isolatedTestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_ipc_env_'));
process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = _isolatedTestDir;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(_isolatedTestDir, 'accounts');
fs.mkdirSync(process.env.ANTIGRAVITY_ACCOUNTS_DIR, { recursive: true });

const { patchIpcAndPreload, unpatchIpcAndPreload } = require('../bin/lib/patch/patch_multi_account_ipc.js');
const { handleApiRequest } = require('../bin/lib/patch/router/api.js');

async function runTests() {
    console.log('Running Multi-Account IPC & Login Tests...');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_ipc_patch_test_'));

    try {
        // Test 1: Patching modern App v2.32+ signature: function registerIpcHandlers(storageManager, deps = {})
        const modernIpcContent = `
const electron_1 = require("electron");
function registerIpcHandlers(storageManager, deps = {}) {
    electron_1.ipcMain.handle('existing:ping', () => 'pong');
}
exports.registerIpcHandlers = registerIpcHandlers;
`;
        const modernPreloadContent = `
const electron_1 = require("electron");
electron_1.contextBridge.exposeInMainWorld('existingBridge', {});
`;
        fs.writeFileSync(path.join(tmpDir, 'ipcHandlers.js'), modernIpcContent, 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'preload.js'), modernPreloadContent, 'utf8');

        patchIpcAndPreload(tmpDir);

        let patchedIpc = fs.readFileSync(path.join(tmpDir, 'ipcHandlers.js'), 'utf8');
        assert.ok(patchedIpc.includes("electron_1.ipcMain.handle('multi-account:start-login'"), "Should inject multi-account:start-login");
        assert.ok(patchedIpc.includes("electron_1.ipcMain.handle('multi-account:get-state'"), "Should inject multi-account:get-state");
        assert.ok(patchedIpc.includes("startRemoteOAuthSession"), "Should delegate login to startRemoteOAuthSession cleanly");
        assert.ok(patchedIpc.includes("/* AGY_MULTI_ACCOUNT_IPC_START */"), "Should wrap with start marker");
        assert.ok(patchedIpc.includes("/* AGY_MULTI_ACCOUNT_IPC_END */"), "Should wrap with end marker");

        let patchedPreload = fs.readFileSync(path.join(tmpDir, 'preload.js'), 'utf8');
        assert.ok(patchedPreload.includes("antigravityMultiAccount"), "Should inject antigravityMultiAccount into preload");

        // Idempotency check: patching again should not duplicate
        patchIpcAndPreload(tmpDir);
        let doublePatchedIpc = fs.readFileSync(path.join(tmpDir, 'ipcHandlers.js'), 'utf8');
        const countStartLogin = (doublePatchedIpc.match(/multi-account:start-login/g) || []).length;
        assert.strictEqual(countStartLogin, 1, "Patcher should be idempotent");

        // Test Unpatch
        unpatchIpcAndPreload(tmpDir);
        let unpatchedIpc = fs.readFileSync(path.join(tmpDir, 'ipcHandlers.js'), 'utf8');
        assert.ok(!unpatchedIpc.includes("multi-account:start-login"), "Unpatch should remove start-login");
        assert.ok(!unpatchedIpc.includes("/* AGY_MULTI_ACCOUNT_IPC_START */"), "Unpatch should remove markers");
        assert.ok(unpatchedIpc.includes("electron_1.ipcMain.handle('existing:ping'"), "Unpatch should preserve original code");

        let unpatchedPreload = fs.readFileSync(path.join(tmpDir, 'preload.js'), 'utf8');
        assert.ok(!unpatchedPreload.includes("antigravityMultiAccount"), "Unpatch should remove context bridge");
        console.log('✓ Modern App v2.32+ IPC patch & unpatch passed');

        // Test 2: Patching legacy signature: function registerIpcHandlers(storageManager)
        const legacyIpcContent = `
function registerIpcHandlers(storageManager) {
    electron_1.ipcMain.handle('legacy:call', () => true);
}
`;
        fs.writeFileSync(path.join(tmpDir, 'ipcHandlers.js'), legacyIpcContent, 'utf8');
        patchIpcAndPreload(tmpDir);
        patchedIpc = fs.readFileSync(path.join(tmpDir, 'ipcHandlers.js'), 'utf8');
        assert.ok(patchedIpc.includes("electron_1.ipcMain.handle('multi-account:start-login'"), "Should inject into legacy signature");
        console.log('✓ Legacy signature IPC patch passed');

        // Test 3: HTTP API /api/multi-account/login endpoint (mock oauth so tests never open browser)
        const oauthMod = require('../bin/lib/patch/router/oauth.js');
        const origStartOAuth = oauthMod.startRemoteOAuthSession;
        let oauthCalledWith = null;
        oauthMod.startRemoteOAuthSession = async (opts) => {
            oauthCalledWith = opts;
            return { ok: true, sessionId: 'test-session', authUrl: 'https://accounts.google.com/o/oauth2/auth' };
        };
        let statusCode = 0;
        let responseBody = '';
        try {
            const mockReq = {
                url: '/api/multi-account/login',
                method: 'POST',
                headers: {},
                socket: { remoteAddress: '127.0.0.1' },
                setHeader: () => {}
            };
            const mockRes = {
                setHeader: () => {},
                writeHead: (code) => { statusCode = code; },
                end: (data) => { responseBody = data; }
            };

            const handled = handleApiRequest(mockReq, mockRes, '');
            assert.strictEqual(handled, true, "handleApiRequest should handle /api/multi-account/login");
            await new Promise((r) => setTimeout(r, 15));
            assert.ok(oauthCalledWith && oauthCalledWith.openBrowser === true, "Should invoke startRemoteOAuthSession");
            assert.strictEqual(statusCode, 200, "Should return HTTP 200");
            const parsed = JSON.parse(responseBody);
            assert.strictEqual(parsed.ok, true, "Response payload should have { ok: true }");
        } finally {
            oauthMod.startRemoteOAuthSession = origStartOAuth;
        }
        console.log('✓ HTTP API /api/multi-account/login test passed (mocked, no browser launched)');

        console.log('All Multi-Account IPC & Login tests passed successfully!');
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

test('multi-account IPC patcher and remote OAuth login dispatcher work cleanly', async () => {
    try {
        await runTests();
    } finally {
        try { fs.rmSync(_isolatedTestDir, { recursive: true, force: true }); } catch (_) {}
    }
});
