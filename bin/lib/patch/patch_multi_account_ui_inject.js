// Multi-Account Patcher: UI and Styles Injection in utils.js
const fs = require('fs');
const path = require('path');
const { assembleUiFile } = require('./ui_parts_loader.js');

function copyFolderRecursiveSync(source, target) {
    if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
    if (fs.lstatSync(source).isDirectory()) {
        for (const file of fs.readdirSync(source)) {
            const curSource = path.join(source, file);
            if (fs.lstatSync(curSource).isDirectory()) copyFolderRecursiveSync(curSource, path.join(target, file));
            else fs.copyFileSync(curSource, path.join(target, file));
        }
    }
}

function copySubsystemFiles(distDir) {
    const patchDir = path.dirname(__filename);
    const isEsm = (() => {
        try {
            const pkgPath = path.join(distDir, '..', 'package.json');
            return fs.existsSync(pkgPath) && JSON.parse(fs.readFileSync(pkgPath, 'utf8')).type === 'module';
        } catch (_) { return false; }
    })();

    for (const f of ['multi_account_router.js', 'multi_account_ui.js', 'experiments_catalog.js']) {
        const src = path.join(patchDir, f);
        if (fs.existsSync(src)) {
            if (f === 'multi_account_router.js') {
                fs.copyFileSync(src, path.join(distDir, 'multi_account_router.cjs'));
                if (isEsm) {
                    const esmFacade = `import { createRequire } from 'module';\nconst require = createRequire(import.meta.url);\nconst router = require('./multi_account_router.cjs');\nexport default router;\nexport const {\n    startMultiAccountRouter,\n    loadAllAccounts,\n    loadAllAccountsWithQuotas,\n    loadAllAccountsWithQuotasSync,\n    refreshQuotasAsync,\n    removeAccount,\n    markAccountBypassed,\n    isAccountHealthy,\n    markAccountUnhealthy,\n    clearAccountUnhealthy,\n    clearAccountRateLimit,\n    isEligibilityRpc,\n    normalizeEligibilityResponse,\n    getBindings,\n    setBinding,\n    setActiveAccount,\n    setPrimaryAccount,\n    ensureHealthyPrimaryTokenFile,\n    getAccountOrder,\n    setAccountOrder,\n    sortAccountsList,\n    isValidEmailIdentifier,\n    sanitizeAccountForClient,\n    setLastCascadeId,\n    hasOtherActiveGenStream,\n    getActiveAccountEmail,\n    getAuthenticUserAgent,\n    resetProxyAgent\n} = router;\n`;
                    fs.writeFileSync(path.join(distDir, 'multi_account_router.js'), esmFacade, 'utf8');
                } else {
                    fs.copyFileSync(src, path.join(distDir, f));
                }
            } else if (f === 'multi_account_ui.js') {
                assembleUiFile(src, path.join(distDir, f));
            } else if (f === 'experiments_catalog.js' && isEsm) {
                fs.copyFileSync(src, path.join(distDir, 'experiments_catalog.cjs'));
                fs.rmSync(path.join(distDir, 'experiments_catalog.js'), { force: true });
            } else {
                fs.copyFileSync(src, path.join(distDir, f));
            }
        }
    }
    const routerSrc = path.join(patchDir, 'router');
    if (fs.existsSync(routerSrc)) copyFolderRecursiveSync(routerSrc, path.join(distDir, 'router'));
    const uiDest = path.join(distDir, 'ui');
    fs.mkdirSync(uiDest, { recursive: true });
    for (const uiFile of ['styles.css', 'flyout.js', 'mount.js', 'vpn_banner.js']) {
        const uSrc = path.join(patchDir, 'ui', uiFile);
        if (fs.existsSync(uSrc)) fs.copyFileSync(uSrc, path.join(uiDest, uiFile));
    }
    const addonRouters = [
        ['codex_router.js', 'antigravity_codex_patch.marker'],
        ['gemini_byok.js', 'antigravity_gemini_key_patch.marker'],
        ['gemini_byok_catalog.js', 'antigravity_gemini_key_patch.marker'],
        ['gemini_byok_native.js', 'antigravity_gemini_key_patch.marker'],
        ['custom_endpoint_router.js', 'antigravity_models_patch.marker'],
    ];
    for (const [addonRouter, markerFile] of addonRouters) {
        if (fs.existsSync(path.join(distDir, markerFile))) continue;
        const p = path.join(distDir, 'router', addonRouter);
        if (fs.existsSync(p)) {
            try { fs.unlinkSync(p); } catch (_) {}
        }
    }
    const routerPkg = path.join(distDir, 'router', 'package.json');
    try {
        fs.writeFileSync(routerPkg, JSON.stringify({ type: 'commonjs' }, null, 2), 'utf8');
    } catch (_) {}
}

const ADDON_OWNED_ROUTER_FILES = new Set([
    'codex_router.js',
    'gemini_byok.js',
    'gemini_byok_catalog.js',
    'gemini_byok_native.js',
    'custom_endpoint_router.js',
    'api_session.js',
    'updater.js',
    'pricing.js',
    'share_gateway.js',
    'share_gateway_store.js',
    'share_gateway_persist.js',
    'share_gateway_firewall.js',
    'share_gateway_security.js',
    'share_gateway_html.js',
    'share_gateway_ops.js',
    'share_gateway_http.js',
    'ws_proxy.js',
]);
const SELECTOR_UI_FILES = ['styles.css', 'flyout.js', 'mount.js', 'vpn_banner.js'];

function stripUtilsUiHooks(distDir) {
    const utilsPath = path.join(distDir, 'utils.js');
    if (fs.existsSync(utilsPath)) {
        let code = fs.readFileSync(utilsPath, 'utf8');
        code = code.replace(/\/\* MULTI_ACCOUNT_UI_START \*\/[\s\S]*?\/\* MULTI_ACCOUNT_UI_END \*\//g, '');
        code = code.replace(/try\s*\{\s*const (?:cssPath|uiCodePath)[\s\S]*?console\.error\('\[MultiAccount\] UI injection error:'[^\n]*\n\s*\}/g, '');
        fs.writeFileSync(utilsPath, code, 'utf8');
    }
}

function unpatchUiInjection(distDir) {
    stripUtilsUiHooks(distDir);
    for (const f of ['multi_account_router.js', 'multi_account_router.cjs', 'multi_account_ui.js']) {
        const p = path.join(distDir, f);
        if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    const uiDir = path.join(distDir, 'ui');
    if (fs.existsSync(uiDir)) {
        for (const f of SELECTOR_UI_FILES) {
            const p = path.join(uiDir, f);
            if (fs.existsSync(p)) fs.unlinkSync(p);
        }
        try {
            if (fs.readdirSync(uiDir).length === 0) fs.rmdirSync(uiDir);
        } catch (_) {}
    }
    const routerDir = path.join(distDir, 'router');
    if (fs.existsSync(routerDir)) {
        const srcRouterDir = path.join(path.dirname(__filename), 'router');
        const ownedSelectorFiles = fs.existsSync(srcRouterDir)
            ? fs.readdirSync(srcRouterDir).filter((n) => !ADDON_OWNED_ROUTER_FILES.has(n) && n !== 'package.json')
            : [];
        for (const f of ownedSelectorFiles) {
            const p = path.join(routerDir, f);
            if (fs.existsSync(p) && fs.lstatSync(p).isFile()) {
                try { fs.unlinkSync(p); } catch (_) {}
            }
        }
        try {
            const rem = fs.readdirSync(routerDir).filter((n) => n !== 'package.json');
            if (rem.length === 0) {
                const pkg = path.join(routerDir, 'package.json');
                if (fs.existsSync(pkg)) fs.unlinkSync(pkg);
                fs.rmSync(routerDir, { recursive: true, force: true });
            }
        } catch (_) {}
    }
}

function patchUiInjection(distDir) {
    stripUtilsUiHooks(distDir);
    copySubsystemFiles(distDir);
    const utilsPath = path.join(distDir, 'utils.js');
    if (!fs.existsSync(utilsPath)) return;
    let code = fs.readFileSync(utilsPath, 'utf8');
    if (!code.includes('MULTI_ACCOUNT_UI_START')) {
        const snippet = `/* MULTI_ACCOUNT_UI_START */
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
        __agyCachedBundle = parts.join('\\n;\\n');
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
                const __rp = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
                let __tokBoot = '';
                try { __tokBoot = require('./router/api_session.js').buildRendererSessionBootstrapJS(__rp) + '\\n;\\n'; } catch (_) {}
                void win.webContents.executeJavaScript(__tokBoot + __getAgyBundle()).catch(e => console.error('[MultiAccount] UI bundle error:', e.message));
            }
        } catch (e) { console.error('[MultiAccount] UI injection error:', e.message); }
    };
    win.webContents.on('did-start-loading', () => { __agyLastJsUrl = null; });
    win.webContents.on('did-finish-load', __injectMultiAccountUI);
    /* MULTI_ACCOUNT_UI_END */`;
        if (code.includes('/* ANTIGRAVITY_SUITE_RTL_START */')) {
            code = code.replace('    /* ANTIGRAVITY_SUITE_RTL_START */', () => snippet + '\n    /* ANTIGRAVITY_SUITE_RTL_START */');
        } else if (code.includes("win.webContents.on('dom-ready', () => {")) {
            code = code.replace("win.webContents.on('dom-ready', () => {", () => snippet + "\n    win.webContents.on('dom-ready', () => {");
        } else if (/([ \t]*(?:await|void)\s+win\.loadURL\(url\);)/.test(code)) {
            code = code.replace(/([ \t]*(?:await|void)\s+win\.loadURL\(url\);)/, snippet + '\n$1');
        }
        fs.writeFileSync(utilsPath, code, 'utf8');
    }
}

module.exports = { patchUiInjection, unpatchUiInjection };
