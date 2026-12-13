// Multi-Account Router: Gateway and Facade Module
const { getBindings, setBinding, setActiveAccount, getActiveAccountEmail } = require('./router/bindings.js');
const { loadAllAccounts, setPrimaryAccount, ensureHealthyPrimaryTokenFile, getAccountProvider, isAccountHealthy, markAccountUnhealthy, clearAccountUnhealthy, writeJsonAtomic, findAccountJsonPath, getAccountOrder, setAccountOrder: persistAccountOrder, sortAccountsList, isValidEmailIdentifier, isValidAccountIdentifier, sanitizeAccountForClient, getAccountRateLimit, clearAccountRateLimit, pickHealthyFallbackAccount } = require('./router/accounts.js');
const { fetchLanguageServerTelemetry, fetchDirectAccountQuotas, _quotaCache } = require('./router/telemetry.js');
const { startMultiAccountRouter, setLastCascadeId, hasOtherActiveGenStream } = require('./router/server.js');

const _refreshPromises = new Map();
const _lastRefreshByScope = new Map();
const NON_FORCED_REFRESH_MIN_INTERVAL_MS = 30 * 1000;

async function runWithBoundedConcurrency(items, concurrency, delayMsFn, worker) {
    if (!Array.isArray(items) || !items.length) return;
    let nextIdx = 0;
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async (_, workerId) => {
        while (true) {
            const idx = nextIdx++;
            if (idx >= items.length) break;
            if (idx > 0 && typeof delayMsFn === 'function') {
                const ms = delayMsFn(idx, workerId);
                if (ms > 0) await new Promise(r => setTimeout(r, ms));
            }
            await worker(items[idx], idx);
        }
    });
    await Promise.all(workers);
}

async function refreshQuotasAsync(force = false, targetEmail = null) {
    const scopeKey = targetEmail ? String(targetEmail).toLowerCase() : '__all__';
    const lastScopeTs = _lastRefreshByScope.get(scopeKey) || 0;
    if (!force && (Date.now() - lastScopeTs < NON_FORCED_REFRESH_MIN_INTERVAL_MS)) {
        const cachedList = _quotaCache.accounts || [];
        const cachedTarget = targetEmail
            ? cachedList.find(a => a?.email?.toLowerCase() === scopeKey)
            : null;
        const missingInitialQuotas = targetEmail
            ? Boolean(cachedTarget && !(cachedTarget.quotas?.length > 0) && getAccountProvider(cachedTarget) === 'codex_oauth')
            : cachedList.some(a => getAccountProvider(a) === 'codex_oauth' && !(a?.quotas?.length > 0));
        if (!missingInitialQuotas) return;
    }
    const existing = _refreshPromises.get(scopeKey);
    if (existing) {
        if (!force || (Date.now() - existing.ts < 3000)) {
            return existing.promise;
        }
        await existing.promise;
    }
    _lastRefreshByScope.set(scopeKey, Date.now());
    const run = (async () => {
        try {
            const accountsMap = loadAllAccounts(), accountsList = Object.values(accountsMap);
            if (!_quotaCache.accounts) _quotaCache.accounts = [];
            const cachedByEmail = new Map(_quotaCache.accounts.map(a => [(a.email || '').toLowerCase(), a]));
            for (const acc of accountsList) {
                const em = (acc.email || '').toLowerCase();
                const prev = cachedByEmail.get(em);
                if (prev) {
                    if (!acc.quotas?.length && prev.quotas?.length) acc.quotas = prev.quotas;
                    if (!acc.license_status && prev.license_status) acc.license_status = prev.license_status;
                    if (!acc.tier_type && prev.tier_type) acc.tier_type = prev.tier_type;
                    if ((!acc.tier || acc.tier === 'PRO') && prev.tier) acc.tier = prev.tier;
                    if (!acc.plan && prev.plan) acc.plan = prev.plan;
                    if (!acc.available_models?.length && prev.available_models?.length) acc.available_models = prev.available_models;
                    if (!acc.available_model_ids?.length && prev.available_model_ids?.length) acc.available_model_ids = prev.available_model_ids;
                    if (!acc.model_count && prev.model_count) acc.model_count = prev.model_count;
                    if (prev.verify_url && !acc.verify_url) acc.verify_url = prev.verify_url;
                    if (prev.appeal_url && !acc.appeal_url) acc.appeal_url = prev.appeal_url;
                    if (prev.action_url && !acc.action_url) acc.action_url = prev.action_url;
                    if (prev.action_label && !acc.action_label) acc.action_label = prev.action_label;
                    if (prev.error_badge && !acc.error_badge) acc.error_badge = prev.error_badge;
                    if (prev.reason_code && !acc.reason_code) acc.reason_code = prev.reason_code;
                    if (prev.unhealthy_source && !acc.unhealthy_source) acc.unhealthy_source = prev.unhealthy_source;
                    if (prev.license_message && !acc.license_message) acc.license_message = prev.license_message;
                    if (prev.refresh_error && !acc.refresh_error) acc.refresh_error = prev.refresh_error;
                    if (prev.plan_notice && !acc.plan_notice) acc.plan_notice = prev.plan_notice;
                    if (prev.plan_notice_url && !acc.plan_notice_url) acc.plan_notice_url = prev.plan_notice_url;
                    if (prev.is_bypassed !== undefined) acc.is_bypassed = prev.is_bypassed;
                }
            }
            if (!targetEmail || _quotaCache.accounts.length === 0) {
                _quotaCache.accounts = accountsList;
            }

            const targets = targetEmail
                ? accountsList.filter(a => a.email && a.email.toLowerCase() === scopeKey)
                : accountsList;
            if (!targets.length) return;

            const SKIP_BG_UNHEALTHY = new Set(['verify_required', 'tos_violation', 'auth_failed', 'no_license', 'google_blocked']);
            const refreshTargets = targets.filter(a => {
                const prov = getAccountProvider(a);
                if (prov === 'gemini_api_key' || prov === 'openai_api_key' || prov === 'custom_endpoint') {
                    a.license_status = 'ok';
                    delete a.refresh_error;
                    delete a.license_message;
                    a.quotas = [];
                    return false;
                }
                if (prov === 'codex_oauth') return true;
                if (!targetEmail && !force && targets.length > 1) {
                    return !SKIP_BG_UNHEALTHY.has(a.license_status);
                }
                return true;
            });

            const isTestEnv = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
            const staggerDelayFn = (!isTestEnv && refreshTargets.length > 1)
                ? () => (150 + Math.floor(Math.random() * 200))
                : null;

            const shouldFetchLs = !targetEmail || targets.some(a => a.is_primary);
            const lsPromise = shouldFetchLs
                ? Promise.race([fetchLanguageServerTelemetry(), new Promise(r => setTimeout(() => r(null), 1200))])
                : Promise.resolve(null);
            const [lsTelemetry] = await Promise.all([
                lsPromise,
                runWithBoundedConcurrency(refreshTargets, 2, staggerDelayFn, async (acc) => {
                try {
                    const direct = await Promise.race([
                        fetchDirectAccountQuotas(acc, force),
                        new Promise(r => setTimeout(() => r(null), 8000))
                    ]);
                    const directFailed = direct && (direct.status === 'verify_required' || direct.status === 'tos_violation' || direct.status === 'no_license' || direct.status === 'auth_failed' || direct.status === 'google_blocked' || direct.status === 'forbidden_transient');
                    const hasFreshModels = Boolean(direct && ((direct.available_models && direct.available_models.length > 0) || direct.model_count > 0));
                    const isDirectCodex = getAccountProvider(acc) === 'codex_oauth';
                    if (direct?.tier_type && !directFailed && (hasFreshModels || isDirectCodex)) {
                        acc.tier_type = direct.tier_type;
                        if (hasFreshModels) {
                            acc.available_models = direct.available_models || [];
                            acc.available_model_ids = direct.available_model_ids || [];
                            acc.model_count = direct.model_count || acc.available_models.length;
                        }
                        if (isDirectCodex) {
                            acc.tier = 'ChatGPT Codex';
                            acc.plan = direct.plan || acc.plan || 'OpenAI Codex (ChatGPT OAuth)';
                        } else if (direct.tier_type === 'Paid Pro') {
                            acc.plan = 'Google AI Paid Pro';
                            acc.tier = 'Paid Pro';
                        } else if (direct.tier_type === 'Free Pro') {
                            acc.plan = 'Google AI Free Pro';
                            acc.tier = 'Free Pro';
                        } else {
                            acc.plan = 'Free';
                            acc.tier = 'FREE';
                        }
                        if (direct.is_bypassed !== undefined) {
                            acc.is_bypassed = direct.is_bypassed;
                        }
                    }
                    if (direct?.is_bypassed !== undefined) acc.is_bypassed = direct.is_bypassed;
                    if (direct?.cloudaicompanion_project) acc.cloudaicompanion_project = direct.cloudaicompanion_project;
                    if (direct && typeof direct.plan_notice === 'string') {
                        if (direct.plan_notice) {
                            acc.plan_notice = direct.plan_notice;
                            if (direct.plan_notice_url) acc.plan_notice_url = direct.plan_notice_url;
                            else delete acc.plan_notice_url;
                        } else {
                            delete acc.plan_notice;
                            delete acc.plan_notice_url;
                        }
                    }
                const isNonGoogleOk = Boolean(direct && (direct.status === 'ok' || direct.status === 'exhausted') && (acc.provider && acc.provider !== 'google_oauth'));
                if (direct && (direct.status === 'ok' || direct.status === 'exhausted') && (direct.buckets?.length > 0 || isNonGoogleOk)) {
                    if (direct.buckets?.length > 0) acc.quotas = direct.buckets;
                    acc.license_status = direct.status === 'exhausted' ? 'exhausted' : 'ok';
                    delete acc.refresh_error; delete acc.verify_url;
                    delete acc.unhealthy_at; delete acc.unhealthy_until; delete acc.unhealthy_token_fp;
                    if (direct.status === 'exhausted') {
                        acc.license_message = direct.message || 'Resource Exhausted (HTTP 429)';
                        acc.tier = isNonGoogleOk ? (acc.tier || 'ChatGPT Codex') : 'Resource Exhausted';
                    } else {
                        delete acc.license_message;
                    }
                    if (direct.rate_limit_error) {
                        acc.rate_limit_error = direct.rate_limit_error;
                    } else if (force && direct.status === 'ok') {
                        delete acc.rate_limit_error;
                    }
                    if (!acc.tier || acc.tier === 'UNKNOWN_TIER' || acc.tier === 'No License') {
                        const isPro = (acc.plan && acc.plan.toLowerCase().includes('pro')) ||
                                      (direct.buckets.length >= 4) ||
                                      direct.buckets.some(b => b.family === 'claude');
                        acc.tier = isPro ? 'PRO' : 'FREE';
                        acc.plan = isPro ? (acc.plan || 'Google AI Pro') : 'Free';
                        if (!acc.tier_type) acc.tier_type = isPro ? 'Paid Pro' : 'Free';
                    }
                }
                if (direct && !directFailed && (direct.tier_type || ((direct.status === 'ok' || direct.status === 'exhausted') && (direct.buckets?.length > 0 || isNonGoogleOk)))) {
                    try {
                        const fp = findAccountJsonPath(acc.email) || require('path').join(require('./router/bindings.js').ACCOUNTS_DIR, `${acc.email}.json`);
                        if (require('fs').existsSync(fp)) {
                            const cur = JSON.parse(require('fs').readFileSync(fp, 'utf8'));
                            if (direct.tier_type) {
                                cur.tier_type = acc.tier_type;
                                cur.tier = acc.tier;
                                cur.plan = acc.plan;
                                cur.available_models = acc.available_models;
                                cur.available_model_ids = acc.available_model_ids;
                            }
                            if (direct.status === 'ok' && cur.unhealthy_source !== 'generation') {
                                cur.license_status = 'ok';
                                delete cur.license_message;
                                delete cur.verify_url;
                                delete cur.appeal_url;
                                delete cur.action_url;
                                delete cur.action_label;
                                delete cur.error_badge;
                                delete cur.reason_code;
                                delete cur.unhealthy_source;
                                delete cur.refresh_error;
                                delete cur.unhealthy_at;
                                delete cur.unhealthy_until;
                                delete cur.unhealthy_token_fp;
                            } else if (cur.unhealthy_source === 'generation' && cur.license_status && cur.license_status !== 'ok') {
                                acc.license_status = cur.license_status;
                                acc.license_message = cur.license_message || '';
                                acc.error_badge = cur.error_badge || '';
                                acc.reason_code = cur.reason_code || '';
                                if (cur.verify_url) acc.verify_url = cur.verify_url;
                                if (cur.appeal_url) acc.appeal_url = cur.appeal_url;
                                if (cur.action_url) acc.action_url = cur.action_url;
                                if (cur.action_label) acc.action_label = cur.action_label;
                                acc.tier = cur.tier || acc.tier;
                            }
                            if (direct.rate_limit_error) {
                                cur.rate_limit_error = direct.rate_limit_error;
                            } else if (force && direct.status === 'ok') {
                                delete cur.rate_limit_error;
                            }
                            if (acc.quotas?.length) {
                                cur.quotas = acc.quotas;
                                cur.quotas_updated_at = acc.quotas_updated_at || new Date().toISOString();
                            }
                            if (acc.cloudaicompanion_project) cur.cloudaicompanion_project = acc.cloudaicompanion_project;
                            if (acc.is_bypassed !== undefined) cur.is_bypassed = acc.is_bypassed;
                            if (typeof direct.plan_notice === 'string') {
                                if (direct.plan_notice) {
                                    cur.plan_notice = direct.plan_notice;
                                    if (direct.plan_notice_url) cur.plan_notice_url = direct.plan_notice_url;
                                    else delete cur.plan_notice_url;
                                } else {
                                    delete cur.plan_notice;
                                    delete cur.plan_notice_url;
                                }
                            }
                            writeJsonAtomic(fp, cur);
                        }
                    } catch (_) {}
                    if ((direct.status === 'ok' || direct.status === 'exhausted') && (direct.buckets?.length > 0 || (acc.provider && acc.provider !== 'google_oauth'))) return;
                }
                if (directFailed) {
                    if (direct.tier_type) {
                        acc.tier_type = direct.tier_type;
                        acc.available_models = direct.available_models || [];
                        acc.available_model_ids = direct.available_model_ids || [];
                        acc.model_count = direct.model_count || acc.available_models.length;
                    }
                    acc.license_status = direct.status;
                    acc.license_message = direct.message || '';
                    if (direct.verify_url) acc.verify_url = direct.verify_url;
                    if (direct.appeal_url) acc.appeal_url = direct.appeal_url;
                    if (direct.action_url) acc.action_url = direct.action_url;
                    if (direct.action_label) acc.action_label = direct.action_label;
                    if (direct.error_badge) acc.error_badge = direct.error_badge;
                    if (direct.reason_code) acc.reason_code = direct.reason_code;
                    acc.refresh_error = direct.message || direct.status;
                    acc.quotas = [];
                    acc.tier = direct.status === 'verify_required' ? 'Verify Required'
                        : (direct.status === 'tos_violation' ? 'TOS Disabled'
                            : (direct.status === 'auth_failed' ? 'Auth Required'
                                : (direct.status === 'no_license' ? 'No License'
                                    : (direct.status === 'google_blocked' ? (direct.error_badge || 'Google Blocked') : (acc.tier_type || 'PRO')))));
                    return;
                }
                if (direct?.status === 'exhausted') {
                    acc.license_status = 'exhausted';
                    acc.license_message = direct.message || 'Resource Exhausted (HTTP 429)';
                    acc.tier = isDirectCodex ? (acc.tier || 'ChatGPT Codex') : 'Resource Exhausted';
                    acc.quotas = direct.buckets || [];
                    if (direct.rate_limit_error) acc.rate_limit_error = direct.rate_limit_error;
                    return;
                }
                const errMsg = direct === null
                    ? 'Refresh timed out (8s)'
                    : (direct?.message || (direct?.status && direct.status !== 'ok' ? `Refresh failed (${direct.status})` : 'Refresh failed'));
                const prev = _quotaCache.accounts?.find(a => a.email?.toLowerCase() === acc.email?.toLowerCase());
                if (prev?.quotas?.length) {
                    acc.quotas = prev.quotas; acc.license_status = prev.license_status; acc.tier = prev.tier;
                    acc.refresh_error = errMsg;
                    if (prev.tier_type) acc.tier_type = prev.tier_type;
                    if (prev.plan) acc.plan = prev.plan;
                    if (prev.plan_notice) acc.plan_notice = prev.plan_notice;
                    if (prev.plan_notice_url) acc.plan_notice_url = prev.plan_notice_url;
                    if (prev.is_bypassed !== undefined) acc.is_bypassed = prev.is_bypassed;
                } else {
                    acc.license_status = direct?.status || 'refresh_failed';
                    acc.license_message = errMsg;
                    acc.refresh_error = errMsg;
                    acc.quotas = direct?.buckets || [];
                    if (direct?.status === 'exhausted') acc.tier = 'Resource Exhausted';
                    else if (!acc.tier) {
                        const isPro = acc.quotas?.some(b => b.family === 'claude');
                        acc.tier = isPro ? 'PRO' : 'FREE';
                    }
                }
            } catch (_) {}
        })]);
        const lsRes = lsTelemetry;
        if (lsRes?.buckets?.length > 0) {
            const prim = targets.find(a => a.is_primary && (!a.quotas || !a.quotas.length) && !['verify_required', 'no_license', 'auth_failed'].includes(a.license_status));
            if (prim) {
                prim.quotas = lsRes.buckets; prim.license_status = 'ok';
                delete prim.refresh_error;
                const planName = lsRes.plan || 'Google AI Pro';
                if (!prim.plan) prim.plan = planName;
                if (!prim.tier) prim.tier = (planName.toLowerCase().includes('pro') || lsRes.tierId === 'g1-pro-tier') ? 'PRO' : 'FREE';
            }
        }
        _quotaCache.timestamp = Date.now();
        if (targetEmail && Array.isArray(_quotaCache.accounts) && _quotaCache.accounts.length > 0) {
            const updatedByEmail = new Map(targets.filter(a => a && a.email).map(a => [a.email.toLowerCase(), a]));
            const seen = new Set();
            _quotaCache.accounts = _quotaCache.accounts.map(existing => {
                const em = (existing?.email || '').toLowerCase();
                if (em && updatedByEmail.has(em)) {
                    seen.add(em);
                    return updatedByEmail.get(em);
                }
                return existing;
            });
            for (const [em, upd] of updatedByEmail.entries()) {
                if (!seen.has(em)) _quotaCache.accounts.push(upd);
            }
        } else {
            if (!targetEmail || _quotaCache.accounts.length === 0) {
                _quotaCache.accounts = accountsList;
            }
        }
        } catch (_) {}
    })();
    _refreshPromises.set(scopeKey, { ts: Date.now(), promise: run });
    try { await run; } finally {
        if (_refreshPromises.get(scopeKey)?.promise === run) _refreshPromises.delete(scopeKey);
    }
}

function loadAllAccountsWithQuotasSync() {
    const rawMap = loadAllAccounts();
    const rawList = Object.values(rawMap);
    const UNHEALTHY_SET = new Set(['verify_required', 'tos_violation', 'no_license', 'auth_failed', 'google_blocked']);
    if (!_quotaCache.accounts || _quotaCache.accounts.length === 0) {
        _quotaCache.accounts = rawList;
    } else {
        const cachedByEmail = new Map(_quotaCache.accounts.filter(a => a?.email).map(a => [a.email.toLowerCase(), a]));
        for (const acc of rawList) {
            const em = (acc.email || '').toLowerCase();
            if (!em) continue;
            const cachedAcc = cachedByEmail.get(em);
            if (!cachedAcc) {
                if (['gemini_api_key', 'openai_api_key', 'custom_endpoint'].includes(getAccountProvider(acc)) && (acc.license_status === 'no_token' || acc.refresh_error === 'Refresh failed (no_token)')) {
                    acc.license_status = 'ok';
                    delete acc.refresh_error;
                    delete acc.license_message;
                }
                _quotaCache.accounts.push(acc);
                cachedByEmail.set(em, acc);
            } else {
                if (['gemini_api_key', 'openai_api_key', 'custom_endpoint'].includes(getAccountProvider(acc))) {
                    cachedAcc.license_status = 'ok';
                    delete cachedAcc.refresh_error;
                    delete cachedAcc.license_message;
                    if (Array.isArray(acc.available_models)) cachedAcc.available_models = acc.available_models;
                    if (Array.isArray(acc.discovered_models)) cachedAcc.discovered_models = acc.discovered_models;
                    if (acc.model_count !== undefined) cachedAcc.model_count = acc.model_count;
                    if (acc.base_url) cachedAcc.base_url = acc.base_url;
                    if (acc.api_url) cachedAcc.api_url = acc.api_url;
                    if (acc.api_format) cachedAcc.api_format = acc.api_format;
                    if (acc.key_suffix !== undefined) cachedAcc.key_suffix = acc.key_suffix;
                }
                if (acc.quotas?.length && (!cachedAcc.quotas?.length || (acc.quotas_updated_at || '') > (cachedAcc.quotas_updated_at || ''))) {
                    cachedAcc.quotas = acc.quotas;
                    if (acc.quotas_updated_at) cachedAcc.quotas_updated_at = acc.quotas_updated_at;
                    if (acc.tier_type) cachedAcc.tier_type = acc.tier_type;
                    if (acc.tier) cachedAcc.tier = acc.tier;
                    if (acc.plan) cachedAcc.plan = acc.plan;
                }
                if (acc.is_bypassed !== undefined) cachedAcc.is_bypassed = acc.is_bypassed;
                const liveRl = getAccountRateLimit(acc.email) || acc.rate_limit_error || null;
                if (liveRl) cachedAcc.rate_limit_error = liveRl;
                else delete cachedAcc.rate_limit_error;
                const diskUnhealthy = UNHEALTHY_SET.has(acc.license_status);
                const cacheUnhealthy = UNHEALTHY_SET.has(cachedAcc.license_status);
                if (diskUnhealthy) {
                    cachedAcc.license_status = acc.license_status;
                    cachedAcc.tier = acc.tier || cachedAcc.tier;
                    if (acc.license_message) cachedAcc.license_message = acc.license_message;
                    if (acc.verify_url) cachedAcc.verify_url = acc.verify_url;
                    if (acc.appeal_url) cachedAcc.appeal_url = acc.appeal_url;
                    if (acc.action_url) cachedAcc.action_url = acc.action_url;
                    if (acc.action_label) cachedAcc.action_label = acc.action_label;
                    if (acc.error_badge) cachedAcc.error_badge = acc.error_badge;
                    if (acc.reason_code) cachedAcc.reason_code = acc.reason_code;
                    if (acc.unhealthy_source) cachedAcc.unhealthy_source = acc.unhealthy_source;
                    if (acc.unhealthy_at) cachedAcc.unhealthy_at = acc.unhealthy_at;
                    if (acc.unhealthy_until) cachedAcc.unhealthy_until = acc.unhealthy_until;
                    else delete cachedAcc.unhealthy_until;
                    cachedAcc.quotas = (acc.unhealthy_source === 'generation' && Array.isArray(acc.quotas)) ? acc.quotas : [];
                } else if (cacheUnhealthy && acc.license_status === 'ok') {
                    cachedAcc.license_status = 'ok';
                    delete cachedAcc.license_message;
                    delete cachedAcc.verify_url;
                    delete cachedAcc.appeal_url;
                    delete cachedAcc.action_url;
                    delete cachedAcc.action_label;
                    delete cachedAcc.error_badge;
                    delete cachedAcc.reason_code;
                    delete cachedAcc.unhealthy_source;
                    delete cachedAcc.refresh_error;
                    delete cachedAcc.unhealthy_at;
                    delete cachedAcc.unhealthy_until;
                    if (cachedAcc.tier === 'Verify Required' || cachedAcc.tier === 'TOS Disabled' || cachedAcc.tier === 'No License' || cachedAcc.tier === 'Auth Required' || cachedAcc.tier === 'Google Blocked') {
                        cachedAcc.tier = acc.tier_type || acc.tier || 'PRO';
                    }
                }
            }
        }
        const rawEmails = new Set(rawList.map(a => (a.email || '').toLowerCase()));
        _quotaCache.accounts = _quotaCache.accounts.filter(a => rawEmails.has((a.email || '').toLowerCase()));
    }
    if (_quotaCache.accounts && _quotaCache.accounts.length) {
        _quotaCache.accounts = sortAccountsList(_quotaCache.accounts);
        return _quotaCache.accounts;
    }
    return sortAccountsList(rawList);
}

function setAccountOrder(order) {
    const clean = persistAccountOrder(order);
    if (_quotaCache?.accounts?.length) {
        _quotaCache.accounts = sortAccountsList(_quotaCache.accounts);
    }
    return clean;
}

async function loadAllAccountsWithQuotas() {
    if (!_quotaCache.accounts || !_quotaCache.accounts.some(a => a.quotas?.length)) {
        await refreshQuotasAsync();
    }
    return loadAllAccountsWithQuotasSync();
}

function removeAccount(email) {
    const okId = (typeof isValidAccountIdentifier === 'function' && isValidAccountIdentifier(email)) || isValidEmailIdentifier(email);
    if (!okId) return false;
    try {
        const fs = require('fs'), path = require('path');
        const { ACCOUNTS_DIR } = require('./router/bindings.js');
        const { findPrimaryTokenFiles, sanitizeAccountFilename } = require('./router/accounts.js');
        const safeName = typeof sanitizeAccountFilename === 'function' ? sanitizeAccountFilename(email) : String(email).replace(/[^a-zA-Z0-9._@-]/g, '_');
        const baseDir = path.resolve(ACCOUNTS_DIR);
        let removedAny = false;

        for (const cand of [email, safeName]) {
            const target = path.resolve(ACCOUNTS_DIR, `${cand}.json`);
            if (target.startsWith(baseDir + path.sep) && fs.existsSync(target)) {
                fs.unlinkSync(target);
                removedAny = true;
            }
        }
        try {
            const lowerEmail = String(email).toLowerCase();
            const lowerSafe = String(safeName).toLowerCase();
            for (const f of fs.readdirSync(ACCOUNTS_DIR)) {
                const fl = f.toLowerCase();
                if (fl === `${lowerEmail}.json` || fl === `${lowerSafe}.json`) {
                    const p = path.join(ACCOUNTS_DIR, f);
                    if (fs.existsSync(p)) { fs.unlinkSync(p); removedAny = true; }
                }
            }
        } catch (_) {}

        for (const f of findPrimaryTokenFiles()) {
            try {
                const d = JSON.parse(fs.readFileSync(f, 'utf8'));
                let em = d.email;
                if (!em && d.id_token) {
                    const parts = d.id_token.split('.');
                    if (parts[1]) em = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8')).email;
                }
                if (em && em.toLowerCase() === String(email).toLowerCase()) {
                    fs.unlinkSync(f);
                    removedAny = true;
                }
            } catch (_) {}
        }

        try { clearAccountUnhealthy(email, { force: true }); } catch (_) {}
        try { clearAccountRateLimit(email); } catch (_) {}
        if (_quotaCache?.accounts) {
            _quotaCache.accounts = _quotaCache.accounts.filter(a => (a.email || '').toLowerCase() !== String(email).toLowerCase());
        }
        try {
            const b = getBindings();
            const emLow = String(email).toLowerCase();
            const remaining = loadAllAccounts();
            const nextBest = pickHealthyFallbackAccount(remaining, [], null) || Object.values(remaining)[0]?.email || '';
            let changedB = false;
            if ((b.__active_account || '').toLowerCase() === emLow) {
                if (nextBest) setActiveAccount(nextBest, 'both');
                else { delete b.__active_account; changedB = true; }
            }
            if ((b.__active_app_account || '').toLowerCase() === emLow) {
                if (nextBest) setActiveAccount(nextBest, 'app');
                else { delete b.__active_app_account; changedB = true; }
            }
            if ((b.__active_ide_account || '').toLowerCase() === emLow) {
                if (nextBest) setActiveAccount(nextBest, 'ide');
                else { delete b.__active_ide_account; changedB = true; }
            }
            for (const [k, v] of Object.entries(b)) {
                if (k.startsWith('__')) continue;
                const valEm = typeof v === 'object' ? v?.email : v;
                if (String(valEm || '').toLowerCase() === emLow) {
                    delete b[k];
                    changedB = true;
                }
            }
            if (changedB) {
                const { saveBindings } = require('./router/bindings.js');
                if (typeof saveBindings === 'function') saveBindings(b);
            }
        } catch (_) {}
        return removedAny;
    } catch (_) {
        return false;
    }
}

module.exports = {
    startMultiAccountRouter,
    loadAllAccounts,
    loadAllAccountsWithQuotas,
    loadAllAccountsWithQuotasSync,
    refreshQuotasAsync,
    removeAccount,
    markAccountBypassed: require('./router/accounts.js').markAccountBypassed,
    isAccountHealthy,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    clearAccountRateLimit,
    isEligibilityRpc: require('./router/eligibility_middleware.js').isEligibilityRpc,
    normalizeEligibilityResponse: require('./router/eligibility_middleware.js').normalizeEligibilityResponse,
    getBindings,
    setBinding,
    setActiveAccount,
    setPrimaryAccount,
    ensureHealthyPrimaryTokenFile,
    getAccountOrder,
    setAccountOrder,
    sortAccountsList,
    isValidEmailIdentifier,
    sanitizeAccountForClient,
    setLastCascadeId,
    hasOtherActiveGenStream,
    getActiveAccountEmail: (accounts) => getActiveAccountEmail(accounts || loadAllAccounts()),
    getAuthenticUserAgent: require('./router/ua.js').getAuthenticUserAgent,
    resetProxyAgent: require('./router/proxy_agent.js').resetProxyAgent,
};
