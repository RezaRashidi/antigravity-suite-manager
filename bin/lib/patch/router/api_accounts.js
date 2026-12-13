'use strict';
/**
 * Account state, cascade binding, failover policy, and smart-switch API routes.
 */
const {
    getBindings,
    setBinding,
    setActiveAccount,
    getActiveAccountEmail,
    setCatalogTargetEmail,
    isSharedAppIde,
    setSharedAppIde,
    logTraffic,
    requireParentCompat,
} = require('./bindings.js');
const {
    loadAllAccounts,
    isAccountHealthy,
    pickHealthyFallbackAccount,
    isValidEmailIdentifier,
    isValidAccountIdentifier,
    sanitizeAccountForClient,
    getAccountProvider,
    getRouterPolicyConfig,
    setRouterPolicyConfig,
} = require('./accounts.js');
const { isAddonPatchEnabled, getEnabledAddonsSnapshot } = require('./addon_gate.js');

function isProviderAddonEnabled(prov) {
    if (prov === 'codex_oauth' || prov === 'openai_api_key') return isAddonPatchEnabled('codex');
    if (prov === 'gemini_api_key') return isAddonPatchEnabled('gemini_key');
    if (prov === 'custom_endpoint') return isAddonPatchEnabled('models');
    return true;
}

function handleAccountRoutes(req, res, url, bodyStr, { isLocalLsLive, refreshLsAvailableModelsIfLive }) {
    if (req.url.startsWith('/api/multi-account/state')) {
        const mar = requireParentCompat('multi_account_router');
        let wantsRefresh = false, wantsWait = false, wantsForce = false, targetEmail = null;
        try {
            const u = new URL(req.url, 'http://127.0.0.1');
            wantsRefresh = u.searchParams.has('refresh');
            wantsWait = u.searchParams.get('wait') === '1';
            wantsForce = u.searchParams.get('force') === '1';
            targetEmail = u.searchParams.get('email') || null;
        } catch (_) {
            wantsRefresh = req.url.includes('refresh');
            wantsWait = req.url.includes('wait=1');
            wantsForce = req.url.includes('force=1');
        }
        if (wantsRefresh && wantsWait) {
            const waitTimeoutMs = targetEmail ? 7500 : 4500;
            Promise.race([mar.refreshQuotasAsync(wantsForce, targetEmail), new Promise((r) => setTimeout(r, waitTimeoutMs))])
                .catch(() => {})
                .finally(() => {
                    if (res.headersSent) return;
                    const rawAccs = mar.loadAllAccountsWithQuotasSync();
                    const accounts = rawAccs.map(sanitizeAccountForClient), bindings = getBindings();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        accounts,
                        bindings,
                        policy: getRouterPolicyConfig(),
                        shared_app_ide: isSharedAppIde(),
                        patches_enabled: getEnabledAddonsSnapshot(),
                        active_default: getActiveAccountEmail(rawAccs, 'app'),
                        active_app: getActiveAccountEmail(rawAccs, 'app'),
                        active_ide: getActiveAccountEmail(rawAccs, 'ide'),
                    }));
                });
            return true;
        }
        if (wantsRefresh) mar.refreshQuotasAsync(wantsForce, targetEmail).catch(() => {});
        const rawAccs = mar.loadAllAccountsWithQuotasSync();
        const addonsSnap = getEnabledAddonsSnapshot();
        if (!wantsRefresh && addonsSnap.codex !== false && rawAccs.some((a) => getAccountProvider(a) === 'codex_oauth' && (!Array.isArray(a.quotas) || a.quotas.length === 0))) {
            if (typeof mar?.refreshQuotasAsync === 'function') {
                void mar.refreshQuotasAsync(false, null).catch(() => {});
            }
        }
        const accounts = rawAccs.map(sanitizeAccountForClient), bindings = getBindings();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            accounts,
            bindings,
            policy: getRouterPolicyConfig(),
            shared_app_ide: isSharedAppIde(),
            patches_enabled: addonsSnap,
            active_default: getActiveAccountEmail(rawAccs, 'app'),
            active_app: getActiveAccountEmail(rawAccs, 'app'),
            active_ide: getActiveAccountEmail(rawAccs, 'ide'),
        }));
        return true;
    }

    const getSwitchedAccountSummary = (email) => {
        if (!email) return null;
        try {
            const mar = requireParentCompat('multi_account_router');
            const list = typeof mar?.loadAllAccountsWithQuotasSync === 'function'
                ? mar.loadAllAccountsWithQuotasSync()
                : Object.values(loadAllAccounts());
            const found = list.find((a) => a && a.email && a.email.toLowerCase() === String(email).toLowerCase());
            if (found && (!found.quotas || !found.quotas.length) && typeof mar?.refreshQuotasAsync === 'function') {
                void mar.refreshQuotasAsync(false, found.email);
            }
            return found ? sanitizeAccountForClient(found) : null;
        } catch (_) {
            return null;
        }
    };

    if (req.url === '/api/multi-account/bind' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            let switchedAccount = null;
            let otherStreaming = false;
            let changedActivePool = false;
            if (data.cascadeId && data.email) {
                const accounts = loadAllAccounts();
                const acc = accounts[data.email.toLowerCase()];
                const fallback = pickHealthyFallbackAccount(accounts);
                if (acc && !isAccountHealthy(acc, accounts) && fallback && !data.force) {
                    logTraffic(`[BIND_SKIP] Ignored bind to unhealthy account [${data.email}] (${acc.license_status || 'unhealthy'})`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: false,
                        skipped: true,
                        unhealthy: true,
                        reason: acc.license_status || 'unhealthy',
                        message: acc.license_message || acc.license_status || 'Account unhealthy',
                        active_account: getActiveAccountEmail(accounts),
                    }));
                    return true;
                }
                setBinding(data.cascadeId, data.email, data.model || null);
                const s = require('./server.js');
                const isDraftTarget = !data.cascadeId || data.cascadeId === 'default' || data.cascadeId === '__default__' || String(data.cascadeId).startsWith('draft_') || String(data.cascadeId).startsWith('chat_');
                otherStreaming = Boolean(s.hasOtherActiveGenStream && s.hasOtherActiveGenStream(data.cascadeId));
                if (isDraftTarget || data.setGlobalActive === true) {
                    setActiveAccount(data.email);
                    changedActivePool = true;
                } else if (data.rememberDefault === true && !otherStreaming) {
                    setActiveAccount(data.email, 'app');
                    changedActivePool = true;
                }
                if (s.setLastCascadeId && !otherStreaming) {
                    s.setLastCascadeId(data.cascadeId, data.email);
                }
                try { void require('./telemetry.js').forceRefreshLanguageServerQuota().catch(() => {}); } catch (_) {}
                if (changedActivePool || !data.isBootSync) {
                    setCatalogTargetEmail(data.email, data.target === 'ide' ? 'ide' : 'app');
                }
                switchedAccount = getSwitchedAccountSummary(data.email);
            }
            const hasLiveLs = Boolean(data.email) && !data.isBootSync && isLocalLsLive();
            if (hasLiveLs) void refreshLsAvailableModelsIfLive();
            const sendBindOk = () => {
                const accountsAfter = loadAllAccounts();
                const activeDefAfter = getActiveAccountEmail(accountsAfter, 'app');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    ok: true,
                    account: switchedAccount,
                    active_default: activeDefAfter,
                    active_default_skipped: Boolean(data.rememberDefault && otherStreaming),
                    lsRefreshInFlight: hasLiveLs,
                }));
            };
            sendBindOk();
        } catch {
            if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        }
        return true;
    }

    if (req.url === '/api/multi-account/sync-catalog' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            const targetScope = data.target === 'ide' ? 'ide' : 'app';
            let targetEmail = typeof data.email === 'string' ? data.email.trim() : '';
            if (!targetEmail && data.cascadeId) {
                const b = getBindings();
                const entry = b[data.cascadeId];
                targetEmail = (typeof entry === 'object' ? entry?.email : entry) || '';
            }
            if (targetEmail && targetEmail !== 'Primary (Native)') {
                setCatalogTargetEmail(targetEmail, targetScope);
            }
            const finishSync = (refreshed) => {
                if (res.headersSent) return;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, email: targetEmail, refreshed: Boolean(refreshed), account: targetEmail ? getSwitchedAccountSummary(targetEmail) : null }));
            };
            const hasLiveLs = Boolean(targetEmail) && isLocalLsLive();
            if (hasLiveLs) refreshLsAvailableModelsIfLive().then(finishSync).catch(() => finishSync(false));
            else finishSync(false);
        } catch {
            if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        }
        return true;
    }

    if (req.url === '/api/multi-account/set-active' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            const targetScope = (data.target === 'app' || data.target === 'ide') ? data.target : 'both';
            let skipped = false, skipReason = null, addonDisabled = false;
            if (data.email) {
                const accounts = loadAllAccounts();
                const acc = accounts[data.email.toLowerCase()];
                const accProv = acc ? getAccountProvider(acc) : 'google_oauth';
                if (acc && !isProviderAddonEnabled(accProv)) {
                    skipped = true;
                    addonDisabled = true;
                    skipReason = 'addon_disabled';
                    logTraffic(`[ACTIVE_SKIP] Ignored set-active for [${data.email}] because ${accProv} patch is disabled`);
                } else if (!acc || isAccountHealthy(acc, accounts) || !pickHealthyFallbackAccount(accounts)) {
                    setActiveAccount(data.email, targetScope);
                    setCatalogTargetEmail(data.email, targetScope);
                } else {
                    skipped = true;
                    skipReason = acc.license_status || 'unhealthy';
                    logTraffic(`[ACTIVE_SKIP] Ignored set-active for unhealthy account [${data.email}]`);
                }
            }
            if (data.cascadeId && !skipped) {
                if (data.model) setBinding(data.cascadeId, data.email, data.model);
                const s = require('./server.js');
                if (s.setLastCascadeId && (!s.hasOtherActiveGenStream || !s.hasOtherActiveGenStream(data.cascadeId))) {
                    s.setLastCascadeId(data.cascadeId, data.email);
                }
            }
            let switchedAccount = null;
            if (!skipped) {
                try { void require('./telemetry.js').forceRefreshLanguageServerQuota().catch(() => {}); } catch (_) {}
                switchedAccount = getSwitchedAccountSummary(data.email);
            }
            const hasLiveLs = !skipped && !data.isBootSync && isLocalLsLive();
            if (hasLiveLs) void refreshLsAvailableModelsIfLive();
            const sendSetActiveOk = () => {
                const accountsNow = loadAllAccounts();
                res.writeHead(addonDisabled ? 403 : 200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(skipped ? { ok: false, skipped: true, unhealthy: !addonDisabled, addonDisabled, reason: skipReason, error: addonDisabled ? 'Provider patch is disabled. Enable it in Patches & Updates first.' : undefined } : {
                    ok: true,
                    account: switchedAccount,
                    shared_app_ide: isSharedAppIde(),
                    active_default: getActiveAccountEmail(accountsNow, 'app'),
                    active_app: getActiveAccountEmail(accountsNow, 'app'),
                    active_ide: getActiveAccountEmail(accountsNow, 'ide'),
                    lsRefreshInFlight: hasLiveLs,
                }));
            };
            sendSetActiveOk();
        } catch {
            if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        }
        return true;
    }

    if (req.url === '/api/multi-account/set-shared' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            const shared = setSharedAppIde(Boolean(data.shared));
            const accountsNow = loadAllAccounts();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                shared_app_ide: shared,
                active_default: getActiveAccountEmail(accountsNow, 'app'),
                active_app: getActiveAccountEmail(accountsNow, 'app'),
                active_ide: getActiveAccountEmail(accountsNow, 'ide'),
            }));
        } catch (_) { if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); } }
        return true;
    }

    if (req.url === '/api/multi-account/smart-switch' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            const targetScope = (data.target === 'app' || data.target === 'ide') ? data.target : 'both';
            const accounts = loadAllAccounts();
            const prevEmail = getActiveAccountEmail(accounts, targetScope === 'ide' ? 'ide' : 'app');
            const picked = pickHealthyFallbackAccount(accounts, [], null, data.model || null);
            if (!picked) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'No healthy account with remaining quota available' }));
                return true;
            }
            setActiveAccount(picked, targetScope);
            try { void require('./telemetry.js').forceRefreshLanguageServerQuota().catch(() => {}); } catch (_) {}
            try {
                const { recordRouterUiEvent } = require('./error_logger.js');
                if (typeof recordRouterUiEvent === 'function' && picked !== prevEmail) {
                    recordRouterUiEvent({ type: 'failover', fromAccount: prevEmail, toAccount: picked, reason: 'smart_switch' });
                }
            } catch (_) {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                email: picked,
                from: prevEmail,
                shared_app_ide: isSharedAppIde(),
                active_default: getActiveAccountEmail(accounts, 'app'),
                active_app: getActiveAccountEmail(accounts, 'app'),
                active_ide: getActiveAccountEmail(accounts, 'ide'),
            }));
        } catch (_) { if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); } }
        return true;
    }

    if (req.url === '/api/multi-account/set-primary' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            if (data.email) {
                const { setPrimaryAccount } = require('./accounts.js');
                setPrimaryAccount(data.email);
                setCatalogTargetEmail(data.email, 'both');
                if (isLocalLsLive()) void refreshLsAvailableModelsIfLive();
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        } catch (_) { if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); } }
        return true;
    }

    if (req.url === '/api/multi-account/reorder' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            if (!Array.isArray(data.order)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'order array required' }));
                return true;
            }
            const mar = requireParentCompat('multi_account_router');
            const order = mar.setAccountOrder
                ? mar.setAccountOrder(data.order)
                : require('./accounts.js').setAccountOrder(data.order);
            const accounts = mar.loadAllAccountsWithQuotasSync().map(sanitizeAccountForClient);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, order, accounts }));
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad json' }));
        }
        return true;
    }

    if (req.url === '/api/multi-account/remove' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            const idOk = (isValidAccountIdentifier ? isValidAccountIdentifier(data.email) : false) || isValidEmailIdentifier(data.email);
            if (!idOk) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'invalid account identifier' }));
                return true;
            }
            const removed = requireParentCompat('multi_account_router').removeAccount?.(data.email);
            res.writeHead(removed === false ? 404 : 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: removed !== false }));
        } catch (_) { if (!res.headersSent) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); } }
        return true;
    }

    if (req.url === '/api/multi-account/failover-policy' && (req.method === 'GET' || req.method === 'POST')) {
        try {
            if (req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: true, ...getRouterPolicyConfig() }));
                return true;
            }
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const updated = setRouterPolicyConfig(payload);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ...updated }));
        } catch (err) {
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err?.message || 'policy update failed' }));
            }
        }
        return true;
    }

    return false;
}

module.exports = { handleAccountRoutes };
