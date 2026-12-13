'use strict';
/**
 * External provider registration, Codex OAuth/CLI import, Native Gemini BYOK, and Google OAuth login routes.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setActiveAccount, requireParentCompat } = require('./bindings.js');
const { sanitizeAccountForClient, upsertProviderAccount } = require('./accounts.js');
const { isAddonPatchEnabled } = require('./addon_gate.js');

function loadCodexModules() {
    const pick = (rel) => {
        const c1 = path.join(__dirname, '..', 'modelPatch', rel);
        return fs.existsSync(c1) ? c1 : path.join(__dirname, '..', '..', '..', '..', 'vendor', 'antigravity-model-proxy', 'dist', rel);
    };
    return {
        codexOAuth: require(pick('codexOAuth.js')),
        codexAccounts: require(pick('codexAccounts.js')),
    };
}

function persistCodexOAuthAccount(out, codexAccounts, target, activate, { isLocalLsLive, refreshLsAvailableModelsIfLive }) {
    const saved = upsertProviderAccount({
        id: out.id,
        provider: 'codex_oauth',
        label: out.label,
        token: { access_token: out.accessToken, refresh_token: out.refreshToken, expires_at: out.expiresAt },
        chatgptAccountId: out.chatgptAccountId || '',
        availableModels: codexAccounts.CODEX_MODELS.map((m) => m.id),
    });
    if (saved) {
        try {
            const mar = requireParentCompat('multi_account_router');
            if (typeof mar?.refreshQuotasAsync === 'function') void mar.refreshQuotasAsync(true, saved.email);
        } catch (_) {}
    }
    if (saved && activate !== false) {
        const scope = (target === 'app' || target === 'ide') ? target : 'both';
        setActiveAccount(saved.email, scope);
        try {
            if (isLocalLsLive()) void refreshLsAvailableModelsIfLive();
        } catch (_) {}
    }
    return saved ? sanitizeAccountForClient(saved) : null;
}

function handleProviderRoutes(req, res, url, bodyStr, helpers) {
    const { getAppRestartHook, isLocalLsLive, refreshLsAvailableModelsIfLive } = helpers;

    if (req.url === '/api/multi-account/add-provider' && req.method === 'POST') {
        (async () => {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const provider = String(payload.provider || '').trim().toLowerCase();
            if (provider === 'gemini_api_key') {
                if (!isAddonPatchEnabled('gemini_key')) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Gemini API Key patch is disabled. Enable it in Patches & Updates first.' }));
                    return;
                }
                const byok = require('./gemini_byok.js');
                const srv = require('./server.js');
                const out = await byok.addAndActivateGeminiApiKey({
                    label: payload.label,
                    apiKey: payload.apiKey,
                    baseUrl: payload.baseUrl || '',
                    paidMetered: Boolean(payload.paidMetered),
                    contextWindow: payload.contextWindow,
                    validateKey: payload.validate !== false,
                    hasActiveStreams: typeof srv.hasOtherActiveGenStream === 'function' ? () => srv.hasOtherActiveGenStream('') : () => false,
                    restartLs: null,
                });
                if (out.ok && payload.activate === true && out.account?.email) {
                    setActiveAccount(out.account.email, payload.target === 'ide' ? 'ide' : 'both');
                    if (byok.discoverLocalLanguageServer()) await refreshLsAvailableModelsIfLive();
                }
                res.writeHead(out.ok ? 200 : (out.statusCode || 400), { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    ...out,
                    ...(out.account ? { account: sanitizeAccountForClient(out.account) } : {}),
                }));
                return;
            }
            if (provider === 'openai_api_key' || provider === 'codex_oauth') {
                if (!isAddonPatchEnabled('codex')) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: `${provider} patch is disabled. Enable it in Patches & Updates first.` }));
                    return;
                }
                const apiKey = String(payload.apiKey || '').trim();
                const accessToken = String(payload.accessToken || '').trim();
                if (provider === 'openai_api_key' && !apiKey) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'OpenAI API key is required' }));
                    return;
                }
                const saved = upsertProviderAccount({
                    id: payload.id,
                    provider,
                    label: payload.label,
                    apiKey,
                    token: accessToken ? { access_token: accessToken, refresh_token: payload.refreshToken || '', expires_at: Number(payload.expiresAt || 0) } : undefined,
                    chatgptAccountId: payload.chatgptAccountId || '',
                    baseUrl: payload.baseUrl || '',
                    paidMetered: provider === 'openai_api_key' ? (payload.paidMetered !== false) : Boolean(payload.paidMetered),
                    contextWindow: payload.contextWindow,
                    availableModels: Array.isArray(payload.availableModels) ? payload.availableModels : [],
                });
                if (!saved) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Failed to save provider account' }));
                    return;
                }
                if (payload.activate) {
                    const scope = (payload.target === 'app' || payload.target === 'ide') ? payload.target : 'both';
                    setActiveAccount(saved.email, scope);
                    try { if (isLocalLsLive()) await refreshLsAvailableModelsIfLive(); } catch (_) {}
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, account: sanitizeAccountForClient(saved) }));
                return;
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: `Unsupported provider: ${provider}` }));
        })().catch((err) => {
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err?.message || 'add-provider failed' }));
            }
        });
        return true;
    }

    if (req.url === '/api/multi-account/codex-login' && req.method === 'POST') {
        if (!isAddonPatchEnabled('codex')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'OpenAI Codex patch is disabled. Enable it in Patches & Updates first.' }));
            return true;
        }
        (async () => {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const { codexOAuth, codexAccounts } = loadCodexModules();
            const activate = payload.activate !== false;
            const target = payload.target === 'ide' ? 'ide' : 'both';
            if (payload.sync === true) {
                const out = await codexOAuth.loginCodexOAuth({ label: payload.label || '' });
                const clientAcc = persistCodexOAuthAccount(out, codexAccounts, target, activate, helpers);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, account: clientAcc, email: clientAcc?.email || out.email }));
                return;
            }
            const sess = await codexOAuth.startRemoteCodexOAuthSession({
                label: payload.label || '',
                remote: Boolean(payload.remote),
                copyUrl: payload.copyUrl !== false,
                openBrowser: payload.openBrowser !== false,
                onSuccess: (out) => persistCodexOAuthAccount(out, codexAccounts, target, activate, helpers),
            });
            res.writeHead(sess.ok ? 200 : 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(sess));
        })().catch((err) => {
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err?.message || 'codex-login failed' }));
            }
        });
        return true;
    }

    if (req.url.startsWith('/api/multi-account/codex-login-status') && req.method === 'GET') {
        try {
            const { codexOAuth } = loadCodexModules();
            const q = new URL(req.url, 'http://127.0.0.1');
            const out = codexOAuth.getRemoteCodexOAuthStatus(q.searchParams.get('sessionId') || '');
            res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(out));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, status: 'error', error: err?.message || 'codex-login-status failed' }));
        }
        return true;
    }

    if (req.url === '/api/multi-account/codex-login-complete' && req.method === 'POST') {
        if (!isAddonPatchEnabled('codex')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'OpenAI Codex patch is disabled. Enable it in Patches & Updates first.' }));
            return true;
        }
        (async () => {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const { codexOAuth } = loadCodexModules();
            const out = await codexOAuth.completeRemoteCodexOAuthSession(payload.sessionId, payload.callbackInput);
            res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(out));
        })().catch((err) => {
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err?.message || 'codex-login-complete failed' }));
            }
        });
        return true;
    }

    if (req.url === '/api/multi-account/codex-import-cli' && req.method === 'POST') {
        if (!isAddonPatchEnabled('codex')) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'OpenAI Codex patch is disabled. Enable it in Patches & Updates first.' }));
            return true;
        }
        try {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const { codexOAuth, codexAccounts } = loadCodexModules();
            let cliAuthPath = undefined;
            if (typeof payload.path === 'string' && payload.path.trim()) {
                const codexHome = path.resolve(process.env.CODEX_HOME || path.join(process.env.REAL_HOME || os.homedir(), '.codex'));
                const resolvedCli = path.resolve(payload.path.trim());
                if (resolvedCli !== codexHome && !resolvedCli.startsWith(codexHome + path.sep)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Custom auth path must stay inside CODEX_HOME' }));
                    return true;
                }
                cliAuthPath = resolvedCli;
            }
            const imp = codexOAuth.importCodexCliAuth(cliAuthPath);
            if (!imp.ok) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(imp));
                return true;
            }
            const saved = imp.provider === 'codex_oauth'
                ? upsertProviderAccount({
                    id: imp.id,
                    provider: 'codex_oauth',
                    label: imp.label,
                    token: { access_token: imp.accessToken, refresh_token: imp.refreshToken, expires_at: imp.expiresAt },
                    chatgptAccountId: imp.chatgptAccountId || '',
                    availableModels: codexAccounts.CODEX_MODELS.map((m) => m.id),
                })
                : upsertProviderAccount({
                    id: imp.id,
                    provider: 'openai_api_key',
                    label: imp.label,
                    apiKey: imp.apiKey,
                    paidMetered: true,
                });
            if (saved && payload.activate) {
                const scope = (payload.target === 'app' || payload.target === 'ide') ? payload.target : 'both';
                setActiveAccount(saved.email, scope);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, account: sanitizeAccountForClient(saved) }));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'codex-import-cli failed' }));
        }
        return true;
    }

    if (req.url === '/api/multi-account/native-gemini-key' && (req.method === 'GET' || req.method === 'POST')) {
        if (!isAddonPatchEnabled('gemini_key')) {
            if (req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: true, enabled: false, supported: false, configured: false, maskedKey: '' }));
                return true;
            }
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Gemini API Key patch is disabled. Enable it in Patches & Updates first.' }));
            return true;
        }
        (async () => {
            const byok = require('./gemini_byok.js');
            const srv = require('./server.js');
            if (req.method === 'GET') {
                const st = await byok.getNativeGeminiApiKeyStatus();
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify(st));
                return;
            }
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const action = String(payload.action || (payload.apiKey ? 'set' : 'clear'));
            const setOut = await byok.setNativeGeminiApiKey(action === 'clear' ? '' : (payload.apiKey || ''));
            let restarted = false;
            let deferred = false;
            if (setOut.ok && payload.restart !== false) {
                const hasActive = typeof srv.hasOtherActiveGenStream === 'function' ? srv.hasOtherActiveGenStream('') : false;
                const restartHook = getAppRestartHook();
                if (hasActive && !payload.force) deferred = true;
                else if (restartHook) {
                    await restartHook();
                    restarted = true;
                }
            }
            res.writeHead(setOut.ok ? 200 : 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...setOut, restarted, deferred }));
        })().catch((err) => {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, supported: false, error: err?.message || 'native-gemini-key error' }));
            }
        });
        return true;
    }

    if (req.url === '/api/multi-account/ls-restart' && req.method === 'POST') {
        (async () => {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const srv = require('./server.js');
            const hasActive = typeof srv.hasOtherActiveGenStream === 'function' ? srv.hasOtherActiveGenStream('') : false;
            if (hasActive && !payload.force) {
                res.writeHead(409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, deferred: true, reason: 'active_stream', error: 'Active generation stream in progress' }));
                return;
            }
            const restartHook = getAppRestartHook();
            if (!restartHook) {
                res.writeHead(501, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'restartLanguageServer hook not available in this process' }));
                return;
            }
            const out = await restartHook();
            res.writeHead(out?.ok ? 200 : 500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out || { ok: true }));
        })().catch((err) => {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err?.message || 'ls-restart error' }));
            }
        });
        return true;
    }

    if (req.url === '/api/multi-account/login' && req.method === 'POST') {
        let payload = {};
        try { payload = bodyStr ? JSON.parse(bodyStr) : {}; } catch (_) {}
        const wantsRemote = payload?.remote === true || (payload?.remote !== false && req.headers?.['x-agy-remote-client'] === '1');
        const wantsUrl = wantsRemote || payload?.copyUrl === true || payload?.returnUrl === true;
        try {
            const oauth = require('./oauth.js');
            oauth.startRemoteOAuthSession({
                ...(wantsUrl ? { remote: wantsRemote, openBrowser: !wantsRemote } : { openBrowser: true }),
                copyToClipboard: true,
            }).then((out) => {
                if (res.headersSent) return;
                res.writeHead(out.ok ? 200 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
            }).catch((err) => {
                if (res.headersSent) return;
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'login init failed' }));
            });
        } catch (_) { if (!res.headersSent) { res.writeHead(500); res.end(JSON.stringify({ error: 'login init failed' })); } }
        return true;
    }

    if (req.url.startsWith('/api/multi-account/login-status') && req.method === 'GET') {
        try {
            const u = new URL(req.url, 'http://127.0.0.1');
            const sid = u.searchParams.get('sessionId') || '';
            const out = require('./oauth.js').getRemoteOAuthStatus(sid);
            res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out));
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad request' }));
        }
        return true;
    }

    if (req.url === '/api/multi-account/login-complete' && req.method === 'POST') {
        try {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const oauth = require('./oauth.js');
            oauth.completeRemoteOAuthSession(payload.sessionId, payload.callbackInput || payload.url || payload.code).then((out) => {
                if (res.headersSent) return;
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
            }).catch((err) => {
                if (res.headersSent) return;
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'oauth complete error' }));
            });
        } catch (_) {
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'bad json' }));
            }
        }
        return true;
    }

    if (req.url === '/api/multi-account/provider-context' && req.method === 'POST') {
        try {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const email = String(payload.email || payload.id || '').trim();
            if (!email) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Account email is required' }));
                return true;
            }
            const { loadAllAccounts, getAccountProvider, saveAccountToDisk } = require('./accounts.js');
            const { sanitizeContextWindow } = require('./context_limits.js');
            const { routerState } = require('./router_watchdog.js');
            const { resetUsageLiveCaches } = require('./usage_live_store.js');
            const all = loadAllAccounts();
            const acc = all[email.toLowerCase()];
            if (!acc) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Account not found' }));
                return true;
            }
            const prov = getAccountProvider(acc);
            if (prov === 'google_oauth') {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Google OAuth accounts use global Context Target' }));
                return true;
            }
            if (payload.contextWindow !== undefined) {
                const cw = sanitizeContextWindow(payload.contextWindow);
                if (cw > 0) acc.context_window = cw;
                else delete acc.context_window;
            }
            if (payload.reasoningSummary !== undefined && (prov === 'codex_oauth' || prov === 'openai_api_key')) {
                const rs = String(payload.reasoningSummary || '').trim().toLowerCase();
                if (rs === 'auto' || rs === 'detailed' || rs === 'concise') acc.reasoning_summary = rs;
                else delete acc.reasoning_summary;
            }
            if (!saveAccountToDisk(acc)) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Could not save account configuration' }));
                return true;
            }
            if (prov === 'gemini_api_key' && routerState?.geminiKeyCatalogCache) {
                for (const ck of Array.from(routerState.geminiKeyCatalogCache.keys())) {
                    if (ck.toLowerCase().startsWith(email.toLowerCase() + ':')) {
                        routerState.geminiKeyCatalogCache.delete(ck);
                    }
                }
            }
            try { resetUsageLiveCaches(); } catch (_) {}
            try { if (isLocalLsLive()) void refreshLsAvailableModelsIfLive(true); } catch (_) {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, account: sanitizeAccountForClient(acc) }));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'provider-context update failed' }));
        }
        return true;
    }

    return false;
}

module.exports = { handleProviderRoutes };
