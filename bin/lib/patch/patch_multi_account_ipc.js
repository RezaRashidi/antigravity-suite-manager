// Multi-Account Patcher: IPC Handlers and Preload Context Bridge
const fs = require('fs');
const path = require('path');

function patchIpcAndPreload(distDir) {
    const ipcPath = path.join(distDir, 'ipcHandlers.js');
    if (fs.existsSync(ipcPath)) {
        let code = fs.readFileSync(ipcPath, 'utf8');
        code = code.replace(/[ \t]*\/\* AGY_MULTI_ACCOUNT_IPC_START \*\/[\s\S]*?\/\* AGY_MULTI_ACCOUNT_IPC_END \*\/\r?\n?/g, '');
        if (!code.includes("electron_1.ipcMain.handle('multi-account:get-state'")) {
            const snippets = `
    /* AGY_MULTI_ACCOUNT_IPC_START */
    electron_1.ipcMain.handle('multi-account:get-state', async () => {
        try {
            const router = require('./multi_account_router.js');
            let accounts = router.loadAllAccountsWithQuotasSync ? router.loadAllAccountsWithQuotasSync() : Object.values(router.loadAllAccounts());
            if (!accounts || !accounts.length) accounts = Object.values(router.loadAllAccounts());
            const safeAccounts = router.sanitizeAccountForClient ? accounts.map(router.sanitizeAccountForClient) : accounts;
            const bindings = router.getBindings();
            const activeDefault = router.getActiveAccountEmail ? router.getActiveAccountEmail(accounts) : bindings.__active_account;
            return { accounts: safeAccounts, bindings, active_default: activeDefault, proxy_running: true };
        } catch (_) {
            try {
                const router = require('./multi_account_router.js');
                const raw = Object.values(router.loadAllAccounts());
                const safeAccounts = router.sanitizeAccountForClient ? raw.map(router.sanitizeAccountForClient) : raw;
                return { accounts: safeAccounts, bindings: router.getBindings() };
            } catch (e) { return { accounts: [], bindings: {} }; }
        }
    });
    electron_1.ipcMain.handle('multi-account:bind-cascade', async (_event, cascadeId, email, model) => {
        try {
            const router = require('./multi_account_router.js');
            router.setBinding(cascadeId, email, model || '');
            if (router.setActiveAccount && (cascadeId === 'default' || cascadeId === '__default__' || cascadeId.startsWith('draft_') || cascadeId.startsWith('chat_'))) router.setActiveAccount(email);
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:set-active-account', async (_event, email) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.setActiveAccount) router.setActiveAccount(email);
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:set-primary', async (_event, email) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.setPrimaryAccount) return router.setPrimaryAccount(email);
            return false;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:reorder', async (_event, order) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.setAccountOrder && Array.isArray(order)) return router.setAccountOrder(order);
            return false;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:start-login', async () => {
        try {
            const oauth = require('./router/oauth.js');
            await oauth.startRemoteOAuthSession({ openBrowser: true, copyToClipboard: true });
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:remove-account', async (_event, email) => {
        try {
            const router = require('./multi_account_router.js');
            if (router.removeAccount) router.removeAccount(email);
            return true;
        } catch (_) { return false; }
    });
    electron_1.ipcMain.handle('multi-account:log', async (_event, msg) => {
        try {
            const p = electron_1.app?.getPath ? electron_1.app.getPath('userData') : require('path').join(require('os').homedir(), '.config', 'antigravity');
            require('fs').mkdirSync(p, { recursive: true });
            require('fs').appendFileSync(require('path').join(p, 'ui_debug.log'), '[' + new Date().toISOString() + '] ' + msg + '\\n');
        } catch (_) {}
        return true;
    });
    electron_1.ipcMain.handle('multi-account:restart-language-server', async (_event, opts) => {
        try {
            const router = require('./multi_account_router.js');
            const hasActive = typeof router.hasOtherActiveGenStream === 'function' ? router.hasOtherActiveGenStream('') : false;
            if (hasActive && !(opts && opts.force)) {
                return { ok: false, deferred: true, reason: 'active_stream', error: 'Active generation stream in progress' };
            }
            const ls = require('./languageServer.js');
            if (typeof ls.restartLanguageServer === 'function') {
                return await ls.restartLanguageServer();
            }
            return { ok: false, error: 'restartLanguageServer hook unavailable' };
        } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
    });
    electron_1.ipcMain.handle('multi-account:native-gemini-key', async (_event, payload) => {
        try {
            const byok = require('./router/gemini_byok.js');
            const ls = require('./languageServer.js');
            const info = typeof ls.getLsRuntimeInfo === 'function' ? ls.getLsRuntimeInfo() : {};
            const action = String(payload?.action || 'status');
            if (action === 'set') return await byok.setNativeGeminiApiKey(payload?.apiKey || '', info);
            if (action === 'clear') return await byok.setNativeGeminiApiKey('', info);
            return await byok.getNativeGeminiApiKeyStatus(info);
        } catch (e) { return { ok: false, supported: false, error: e && e.message ? e.message : String(e) }; }
    });
    electron_1.ipcMain.handle('suite:relaunch-app', async () => {
        try {
            return require('./experiments/relaunch_helper.js').scheduleCleanRelaunch(electron_1.app);
        } catch (_) {
            setTimeout(() => {
                try { electron_1.app.releaseSingleInstanceLock?.(); } catch (_) {}
                try { electron_1.app.relaunch(); } catch (_) {}
                try { electron_1.app.quit(); } catch (_) {}
            }, 80);
            return true;
        }
    });
    /* AGY_MULTI_ACCOUNT_IPC_END */
`;
            const m = code.match(/function registerIpcHandlers\s*\([^)]*\)\s*\{/);
            if (m) {
                code = code.replace(m[0], () => m[0] + snippets);
                fs.writeFileSync(ipcPath, code, 'utf8');
            }
        }
    }

    const preloadPath = path.join(distDir, 'preload.js');
    if (fs.existsSync(preloadPath)) {
        let code = fs.readFileSync(preloadPath, 'utf8');
        code = code.replace(/\r?\n?\/\* AGY_MULTI_ACCOUNT_PRELOAD_START \*\/[\s\S]*?\/\* AGY_MULTI_ACCOUNT_PRELOAD_END \*\/\r?\n?/g, '');
        code = code.replace(/\r?\n?const multiAccountAPI = \{[^\n]+\n[^\n]*exposeInMainWorld\('antigravityMultiAccount',\s*multiAccountAPI\);\r?\n?/g, '');
        if (!code.includes("'antigravityMultiAccount'")) {
            const snippet = `\n/* AGY_MULTI_ACCOUNT_PRELOAD_START */\nconst multiAccountAPI = { getState: () => electron_1.ipcRenderer.invoke('multi-account:get-state'), bindCascade: (c, e, m) => electron_1.ipcRenderer.invoke('multi-account:bind-cascade', c, e, m), setActiveAccount: (e) => electron_1.ipcRenderer.invoke('multi-account:set-active-account', e), setPrimary: (e) => electron_1.ipcRenderer.invoke('multi-account:set-primary', e), reorder: (o) => electron_1.ipcRenderer.invoke('multi-account:reorder', o), removeAccount: (e) => electron_1.ipcRenderer.invoke('multi-account:remove-account', e), startLogin: () => electron_1.ipcRenderer.invoke('multi-account:start-login'), log: (m) => electron_1.ipcRenderer.invoke('multi-account:log', m), relaunchApp: () => electron_1.ipcRenderer.invoke('suite:relaunch-app'), restartLanguageServer: (opts) => electron_1.ipcRenderer.invoke('multi-account:restart-language-server', opts), nativeGeminiKey: (payload) => electron_1.ipcRenderer.invoke('multi-account:native-gemini-key', payload) };\nelectron_1.contextBridge.exposeInMainWorld('antigravityMultiAccount', multiAccountAPI);\n/* AGY_MULTI_ACCOUNT_PRELOAD_END */\n`;
            fs.writeFileSync(preloadPath, code + snippet, 'utf8');
        }
    }
}

function unpatchIpcAndPreload(distDir) {
    const ipcPath = path.join(distDir, 'ipcHandlers.js'), preloadPath = path.join(distDir, 'preload.js');
    if (fs.existsSync(ipcPath)) {
        let code = fs.readFileSync(ipcPath, 'utf8');
        code = code.replace(/\/\* AGY_MULTI_ACCOUNT_IPC_START \*\/[\s\S]*?\/\* AGY_MULTI_ACCOUNT_IPC_END \*\/\n?/g, '');
        code = code.replace(/electron_1\.ipcMain\.handle\('multi-account:get-state'[\s\S]*?electron_1\.ipcMain\.handle\('multi-account:log'[\s\S]*?\}\);\n?/g, '');
        code = code.replace(/electron_1\.ipcMain\.handle\('multi-account:get-state'[\s\S]*?\}\);/g, '');
        fs.writeFileSync(ipcPath, code, 'utf8');
    }
    if (fs.existsSync(preloadPath)) {
        let code = fs.readFileSync(preloadPath, 'utf8');
        code = code.replace(/\r?\n?\/\* AGY_MULTI_ACCOUNT_PRELOAD_START \*\/[\s\S]*?\/\* AGY_MULTI_ACCOUNT_PRELOAD_END \*\/\r?\n?/g, '');
        code = code.replace(/\r?\n?const multiAccountAPI = \{[\s\S]*?exposeInMainWorld\('antigravityMultiAccount'[\s\S]*?\);\r?\n?/g, '');
        fs.writeFileSync(preloadPath, code, 'utf8');
    }
}

module.exports = { patchIpcAndPreload, unpatchIpcAndPreload };
