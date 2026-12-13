package patcher

func buildAppMultiAccountUiSnippet() string {
	return `/* MULTI_ACCOUNT_UI_START */
    let __agyLastCssUrl = null;
    let __agyLastJsUrl = null;
    let __agyCachedCss = null;
    let __agyCachedBundle = null;
    const __getAgyBundle = () => {
        if (__agyCachedBundle !== null) return __agyCachedBundle;
        const pMod = require('path');
        const fsMod = require('fs');
        const __agyRouterPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
        const parts = ['window.__AGY_ROUTER_HOST__ = "http://127.0.0.1:' + __agyRouterPort + '";'];
        for (const s of ['ui/flyout.js', 'ui/mount.js', 'ui/vpn_banner.js', 'multi_account_ui.js']) {
            const sp = pMod.join(__dirname, s);
            if (fsMod.existsSync(sp)) parts.push(fsMod.readFileSync(sp, 'utf8'));
        }
        __agyCachedBundle = parts.join('\n;\n');
        return __agyCachedBundle;
    };
    const __injectMultiAccountUI = () => {
        try {
            if (!win || !win.webContents || win.webContents.isDestroyed?.()) return;
            const curUrl = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : '';
            const fsMod = require('fs');
            const cssPath = require('path').join(__dirname, 'ui', 'styles.css');
            if (__agyLastCssUrl !== curUrl && fsMod.existsSync(cssPath)) {
                __agyLastCssUrl = curUrl;
                if (__agyCachedCss === null) __agyCachedCss = fsMod.readFileSync(cssPath, 'utf8');
                void win.webContents.insertCSS(__agyCachedCss);
            }
            if (__agyLastJsUrl !== curUrl || !curUrl) {
                __agyLastJsUrl = curUrl || '__loaded__';
                void win.webContents.executeJavaScript(__getAgyBundle()).catch(e => console.error('[MultiAccount] UI bundle error:', e.message));
            }
        } catch (e) { console.error('[MultiAccount] UI injection error:', e.message); }
    };
    win.webContents.on('did-start-loading', () => { __agyLastJsUrl = null; });
    win.webContents.on('did-finish-load', __injectMultiAccountUI);
    /* MULTI_ACCOUNT_UI_END */`
}

func buildAppIpcHandlersSnippet() string {
	return `
    /* AGY_MULTI_ACCOUNT_IPC_START */
    electron_1.ipcMain.handle('multi-account:get-state', async () => {
        try {
            const router = require('./multi_account_router.js');
            let accounts = router.loadAllAccountsWithQuotasSync ? router.loadAllAccountsWithQuotasSync() : Object.values(router.loadAllAccounts());
            if (!accounts || !accounts.length) accounts = Object.values(router.loadAllAccounts());
            const safeAccounts = router.sanitizeAccountForClient ? accounts.map(router.sanitizeAccountForClient) : accounts;
            const bindings = router.getBindings();
            return { accounts: safeAccounts, bindings, active_default: router.getActiveAccountEmail ? router.getActiveAccountEmail() : bindings.__active_account, proxy_running: true };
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
`
}

func buildForkPreloadSnippet() string {
	return `/* FORK_EXP_PRELOAD_START */
try {
    const { webFrame } = require('electron');
    const __fs = require('fs');
    const __os = require('os');
    const __path = require('path');
    let __expFlags = {};
    try {
        const expPath = __path.join(process.env.REAL_HOME || __os.homedir(), '.config', 'antigravity', 'experiments.json');
        if (__fs.existsSync(expPath)) {
            const raw = JSON.parse(__fs.readFileSync(expPath, 'utf8'));
            if (raw && raw.flags && typeof raw.flags === 'object') __expFlags = raw.flags;
        }
    } catch (_) {}
    const __expJson = JSON.stringify(__expFlags);
    if (webFrame && typeof webFrame.executeJavaScriptInIsolatedWorld === 'function') {
        webFrame.executeJavaScriptInIsolatedWorld(0, [{
            code: ` + "`" + `(function() {
                try {
                    const enableDevMode = (cfg) => {
                        if (cfg && typeof cfg === 'object') cfg.devMode = true;
                        return cfg;
                    };
                    if (window.__APP_CONFIG__) {
                        enableDevMode(window.__APP_CONFIG__);
                    } else {
                        let _cfg;
                        Object.defineProperty(window, '__APP_CONFIG__', {
                            configurable: true,
                            enumerable: true,
                            get() { return _cfg; },
                            set(v) { _cfg = enableDevMode(v); }
                        });
                    }
                    const savedFlags = ${__expJson};
                    const k = 'jetski.developer.customFlagOverrides';
                    let f = {};
                    try { f = JSON.parse(window.localStorage.getItem(k) || '{}'); } catch (_) {}
                    const forkDefaults = ['enable-conversation-forking', 'enable-fork-in-new-worktree', 'enable-fork-at-historical-step'];
                    for (const fk of forkDefaults) {
                        if (typeof savedFlags[fk] === 'boolean') f[fk] = savedFlags[fk];
                        else if (!(fk in f)) f[fk] = true;
                    }
                    for (const [eid, evalBool] of Object.entries(savedFlags)) {
                        if (typeof evalBool === 'boolean') f[eid] = evalBool;
                    }
                    for (const [lk, lv] of Object.entries({ 'enable-developer-mode': false, 'enable-git-vcs-ui': false, 'enable-jj-vcs-ui': false, 'enable-abfs-workspace-ui': false, 'google-workspace-mentions': false })) {
                        if (!(lk in f)) f[lk] = lv;
                    }
                    window.localStorage.setItem(k, JSON.stringify(f));
                    if (typeof savedFlags['enable-context-usage-indicator'] === 'boolean') {
                        window.localStorage.setItem('contextUsageIndicatorEnabled', savedFlags['enable-context-usage-indicator'] ? 'true' : 'false');
                    } else if (window.localStorage.getItem('contextUsageIndicatorEnabled') === null) {
                        window.localStorage.setItem('contextUsageIndicatorEnabled', 'true');
                    }
                    window.localStorage.removeItem('jetski.developer.featureEnvironmentOverride');
                } catch (_) {}
            })();` + "`" + `
        }]);
    }
} catch (_) {}
/* FORK_EXP_PRELOAD_END */
`
}

func buildOpenIdePreloadSnippet() string {
	return `/* OPEN_IDE_PRELOAD_START */
try {
    const { webFrame } = require('electron');
    let __showOpenIde = true;
    try {
        const __fs = require('fs'), __os = require('os'), __path = require('path');
        const expPath = __path.join(process.env.REAL_HOME || __os.homedir(), '.config', 'antigravity', 'experiments.json');
        if (__fs.existsSync(expPath)) {
            const raw = JSON.parse(__fs.readFileSync(expPath, 'utf8'));
            if (raw && raw.flags && raw.flags['enable-open-in-ide-button'] === false) __showOpenIde = false;
        }
    } catch (_) {}
    if (webFrame && typeof webFrame.executeJavaScriptInIsolatedWorld === 'function') {
        webFrame.executeJavaScriptInIsolatedWorld(0, [{
            code: ` + "`" + `(function() {
                try {
                    const applyOpenIde = ${__showOpenIde ? 'true' : 'false'};
                    const os = Map.prototype.set, og = Map.prototype.get;
                    Map.prototype.set = function(k, v) {
                        if (k === 'titlebarComponent' && v && typeof v === 'object') {
                            v.showOpenIde = applyOpenIde;
                        }
                        return os.call(this, k, v);
                    };
                    Map.prototype.get = function(k) {
                        const v = og.call(this, k);
                        if (k === 'titlebarComponent' && v && typeof v === 'object') {
                            v.showOpenIde = applyOpenIde;
                            return v;
                        }
                        return v;
                    };
                } catch (_) {}
            })();` + "`" + `
        }]);
    }
} catch (_) {}
/* OPEN_IDE_PRELOAD_END */
`
}
