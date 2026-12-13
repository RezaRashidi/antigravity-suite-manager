'use strict';
/**
 * Account health tracking, rate-limit tracking, quota checks, router policy, and fallback selection.
 */
const fs = require('fs');
const path = require('path');
const { getAccountsDir, ensureAccountsDir, logTraffic } = require('./bindings.js');
const {
    UNHEALTHY_STATUSES,
    DEFAULT_UNHEALTHY_COOLDOWN_MS,
    TRANSIENT_COOLDOWN_MS,
    RATE_LIMIT_TTL_MS,
    TRANSIENT_RATE_LIMIT_MS,
    _unhealthyAccounts,
    _rateLimitedAccounts,
    _MODEL_FAMILY_TOKENS,
    _diskHealthDirty,
    _diskRateLimitDirty,
    _diskState,
    normalizeModelKey,
    accountSupportsModel,
    getAccountProvider,
    isRateLimitEntryFresh,
    writeJsonAtomic,
    getRefreshTokenFingerprint,
    findAccountJsonPath,
    scrubAccountHealthFields,
    getAccountOrder,
} = require('./accounts_store.js');

let _policyCache = { file: '', sig: '', data: null };
const DEFAULT_BACKGROUND_ROUTING = { mode: 'google', modelId: '', accountId: '', byProvider: {}, byAccount: {} };
const BG_PROVIDER_KEYS = ['codex_oauth', 'custom_endpoint', 'gemini_api_key'];

function markAccountUnhealthy(email, reason = 'verify_required', message = '', cooldownMs = undefined, accountObj = null, options = {}) {
    if (!email || email === 'Primary (Native)') return false;
    const key = email.toLowerCase();
    const isPersistentReason = UNHEALTHY_STATUSES.has(reason);
    const hasExplicitCooldown = typeof cooldownMs === 'number' && Number.isFinite(cooldownMs) && cooldownMs > 0;
    const effectiveCooldownMs = hasExplicitCooldown
        ? cooldownMs
        : (reason === 'forbidden_transient'
            ? TRANSIENT_COOLDOWN_MS
            : (isPersistentReason ? Infinity : DEFAULT_UNHEALTHY_COOLDOWN_MS));
    const shouldPersist = options.persist !== undefined ? !!options.persist : isPersistentReason;
    const fp = accountObj ? getRefreshTokenFingerprint(accountObj) : (_unhealthyAccounts.get(key)?.tokenFp || '');
    const now = Date.now();
    _unhealthyAccounts.set(key, {
        reason,
        message: message || reason,
        markedAt: now,
        cooldownMs: effectiveCooldownMs,
        untilMs: Number.isFinite(effectiveCooldownMs) ? (now + effectiveCooldownMs) : Infinity,
        tokenFp: fp,
    });
    if (shouldPersist) {
        try {
            const fpJson = findAccountJsonPath(email);
            if (fpJson) {
                const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
                const refreshFp = getRefreshTokenFingerprint(cur);
                if (refreshFp) _unhealthyAccounts.get(key).tokenFp = refreshFp;
                cur.license_status = reason;
                cur.license_message = message || reason;
                if (options.verifyUrl) cur.verify_url = options.verifyUrl;
                if (options.appealUrl) cur.appeal_url = options.appealUrl;
                if (options.actionUrl) cur.action_url = options.actionUrl;
                if (options.actionLabel) cur.action_label = options.actionLabel;
                if (options.errorBadge) cur.error_badge = options.errorBadge;
                if (options.reasonCode) cur.reason_code = options.reasonCode;
                if (options.source) cur.unhealthy_source = options.source;
                cur.unhealthy_at = new Date(now).toISOString();
                if (Number.isFinite(effectiveCooldownMs)) {
                    cur.unhealthy_until = new Date(now + effectiveCooldownMs).toISOString();
                } else {
                    delete cur.unhealthy_until;
                }
                if (refreshFp) cur.unhealthy_token_fp = refreshFp;
                if (reason === 'verify_required') cur.tier = 'Verify Required';
                else if (reason === 'tos_violation') cur.tier = 'TOS Disabled';
                else if (reason === 'no_license') cur.tier = 'No License';
                else if (reason === 'auth_failed') cur.tier = 'Auth Required';
                else if (reason === 'google_blocked') cur.tier = options.errorBadge || 'Google Blocked';
                _diskHealthDirty.add(key);
                writeJsonAtomic(fpJson, cur);
            }
        } catch (_) {}
    }
    try { logTraffic(`[HEALTH] Marked [${email}] unhealthy (${reason}, src=${options.source || 'quota'}, persist=${shouldPersist}): ${message || reason}`); } catch (_) {}
    return true;
}

function clearAccountUnhealthy(email, options = {}) {
    if (!email || email === 'Primary (Native)') return false;
    const key = email.toLowerCase();
    const force = Boolean(options && options.force);
    const onlySource = options && options.onlySource ? String(options.onlySource) : '';
    const hadMem = _unhealthyAccounts.delete(key);
    if (!force && _diskState.bootstrapped && !_diskHealthDirty.has(key)) {
        return hadMem;
    }
    try {
        const fpJson = findAccountJsonPath(email);
        if (fpJson) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            if (!force && onlySource === 'quota' && UNHEALTHY_STATUSES.has(cur.license_status) && cur.unhealthy_source === 'generation') {
                return false;
            }
            if (UNHEALTHY_STATUSES.has(cur.license_status) || cur.license_message || cur.unhealthy_at || cur.unhealthy_until || cur.unhealthy_token_fp || cur.action_url || cur.error_badge) {
                scrubAccountHealthFields(cur);
                _diskHealthDirty.delete(key);
                writeJsonAtomic(fpJson, cur);
                return true;
            }
            _diskHealthDirty.delete(key);
            return hadMem;
        }
    } catch (_) {}
    return hadMem;
}

function resolveConcreteEmail(email, accountsMap = null) {
    if (!email) return '';
    if (email !== 'Primary (Native)') return String(email);
    try {
        const map = accountsMap || require('./accounts.js').loadAllAccounts();
        const prim = Object.values(map).find((a) => a && a.is_primary && a.email);
        return prim?.email || '';
    } catch (_) {}
    return '';
}

function modelBucketMatches(bucket, modelName) {
    if (!bucket || !modelName) return false;
    const low = String(modelName).toLowerCase();
    const fam = String(bucket.family || '').toLowerCase();
    const lbl = String(bucket.label || '').toLowerCase();
    if (/claude|opus|sonnet|haiku/.test(low)) return fam === 'claude' || /claude/.test(lbl);
    if (/gpt|openai|oss|o1|o3|o4/.test(low)) return fam === 'claude' || /gpt|openai|oss/.test(lbl);
    if (/argon/.test(low)) return fam === 'argon' || /argon/.test(lbl);
    if (/flash|lite|hydrogen/.test(low)) return /flash|hydrogen/.test(lbl) || fam === 'gemini';
    if (/gemini|pro|neon|carbon|ultra/.test(low)) return /pro|neon|carbon|gemini/.test(lbl) || fam === 'gemini';
    return false;
}

function getBucketFraction(b) {
    if (!b || typeof b !== 'object') return null;
    if (typeof b.fraction === 'number' && Number.isFinite(b.fraction)) return b.fraction;
    if (typeof b.percent === 'number' && Number.isFinite(b.percent)) return b.percent / 100;
    return null;
}

function isSameRateLimitFamily(rlModel, modelName) {
    if (!rlModel || !modelName) return true;
    const a = normalizeModelKey(rlModel);
    const b = normalizeModelKey(modelName);
    if (!a || !b) return true;
    if (a === b) return true;
    return _MODEL_FAMILY_TOKENS.some((tok) => a.includes(tok) && b.includes(tok));
}

function doesAccountHaveQuota(acc, modelName = null) {
    if (!acc) return { ok: false, fraction: 0, known: true, reason: 'missing' };
    if (acc.license_status === 'exhausted') {
        return { ok: false, fraction: 0, known: true, reason: 'exhausted' };
    }
    const rl = getAccountRateLimit(acc.email) || (isRateLimitEntryFresh(acc.rate_limit_error) ? acc.rate_limit_error : null);
    if (rl && isSameRateLimitFamily(rl.model, modelName)) {
        return { ok: false, fraction: 0, known: true, reason: 'rate_limit_429' };
    }
    const quotas = Array.isArray(acc.quotas) ? acc.quotas : [];
    if (quotas.length > 0) {
        let matched = modelName ? quotas.filter((b) => modelBucketMatches(b, modelName)) : [];
        if (modelName && /flash|lite|hydrogen/.test(String(modelName).toLowerCase())) {
            const specific = matched.filter((b) => /flash|hydrogen/i.test(b.label || ''));
            if (specific.length > 0) matched = specific;
        }
        const pool = matched.length > 0 ? matched : quotas;
        const isCodex = getAccountProvider(acc) === 'codex_oauth';
        let maxFrac = -1;
        let minFrac = 2;
        let sawNumeric = false;
        for (const b of pool) {
            const f = getBucketFraction(b);
            if (f !== null) {
                sawNumeric = true;
                if (f > maxFrac) maxFrac = f;
                if (f < minFrac) minFrac = f;
            }
        }
        if (sawNumeric) {
            const effFrac = isCodex ? minFrac : maxFrac;
            if (effFrac <= 0) {
                return { ok: false, fraction: 0, known: true, reason: 'quota_zero' };
            }
            return { ok: true, fraction: effFrac, known: true };
        }
    }
    return { ok: true, fraction: 0.5, known: false };
}

function getRouterPolicyPath() {
    return path.join(getAccountsDir(), 'router_policy.json');
}

function sanitizeBackgroundRule(raw, allowInherit = false) {
    const allowed = allowInherit ? new Set(['inherit', 'google', 'active', 'custom']) : new Set(['google', 'active', 'custom']);
    const rawMode = String(raw?.mode || '').trim().toLowerCase();
    const mode = allowed.has(rawMode) ? rawMode : (allowInherit ? 'inherit' : 'google');
    return {
        mode,
        modelId: typeof raw?.modelId === 'string' ? raw.modelId.trim() : (typeof raw?.customModel === 'string' ? raw.customModel.trim() : ''),
        accountId: typeof raw?.accountId === 'string' ? raw.accountId.trim() : '',
    };
}

function sanitizeBackgroundRouting(raw) {
    const base = sanitizeBackgroundRule(raw, false);
    const byProvider = {};
    const srcMap = raw && typeof raw.byProvider === 'object' && raw.byProvider ? raw.byProvider : {};
    for (const pk of BG_PROVIDER_KEYS) {
        if (srcMap[pk] && typeof srcMap[pk] === 'object') {
            const cleaned = sanitizeBackgroundRule(srcMap[pk], true);
            if (cleaned.mode !== 'inherit' || cleaned.modelId || cleaned.accountId) {
                byProvider[pk] = cleaned;
            }
        }
    }
    const byAccount = {};
    const srcAccMap = raw && typeof raw.byAccount === 'object' && raw.byAccount ? raw.byAccount : {};
    for (const [rawAccKey, ruleVal] of Object.entries(srcAccMap)) {
        const ak = String(rawAccKey || '').trim().toLowerCase();
        if (!ak || !ruleVal || typeof ruleVal !== 'object') continue;
        const cleaned = sanitizeBackgroundRule(ruleVal, true);
        if (cleaned.mode !== 'inherit' || cleaned.modelId || cleaned.accountId) {
            byAccount[ak] = cleaned;
        }
    }
    return { ...base, byProvider, byAccount };
}

function resolveEffectiveBackgroundConfig(providerOrAccount, policyObj = null) {
    const pol = policyObj || getRouterPolicyConfig();
    const bg = pol?.backgroundModelRouting || DEFAULT_BACKGROUND_ROUTING;
    const isAccObj = providerOrAccount && typeof providerOrAccount === 'object';
    const accId = isAccObj ? String(providerOrAccount.email || '').trim().toLowerCase() : '';
    const prov = String(isAccObj ? getAccountProvider(providerOrAccount) : (providerOrAccount || '')).trim().toLowerCase();
    if (accId) {
        const accOv = bg.byAccount && bg.byAccount[accId];
        if (accOv && accOv.mode && accOv.mode !== 'inherit') {
            return { mode: accOv.mode, modelId: accOv.modelId || '', accountId: accOv.accountId || '', source: accId };
        }
    }
    const ov = bg.byProvider && bg.byProvider[prov];
    if (ov && ov.mode && ov.mode !== 'inherit') {
        return { mode: ov.mode, modelId: ov.modelId || '', accountId: ov.accountId || '', source: prov };
    }
    return { mode: bg.mode || 'google', modelId: bg.modelId || '', accountId: bg.accountId || '', source: 'default' };
}

function getRouterPolicyConfig() {
    const def = {
        failoverPolicy: 'smart',
        allowPaidKeyFailover: false,
        backgroundModelRouting: { ...DEFAULT_BACKGROUND_ROUTING },
    };
    try {
        const p = getRouterPolicyPath();
        let st = null;
        try { st = fs.statSync(p); } catch (_) {}
        const sig = st ? `${st.mtimeMs}:${st.size}` : 'missing';
        if (_policyCache.file === p && _policyCache.sig === sig && _policyCache.data) {
            const c = _policyCache.data;
            return {
                failoverPolicy: c.failoverPolicy,
                allowPaidKeyFailover: c.allowPaidKeyFailover,
                backgroundModelRouting: {
                    ...c.backgroundModelRouting,
                    byProvider: { ...(c.backgroundModelRouting?.byProvider || {}) },
                    byAccount: { ...(c.backgroundModelRouting?.byAccount || {}) },
                },
            };
        }
        if (st) {
            const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (parsed?.failoverPolicy === 'manual' || parsed?.failoverPolicy === 'smart') {
                def.failoverPolicy = parsed.failoverPolicy;
            }
            def.allowPaidKeyFailover = Boolean(parsed?.allowPaidKeyFailover);
            if (parsed?.backgroundModelRouting) {
                def.backgroundModelRouting = sanitizeBackgroundRouting(parsed.backgroundModelRouting);
            }
        }
        _policyCache = { file: p, sig, data: def };
    } catch (_) {}
    return def;
}

function setRouterPolicyConfig(patch = {}) {
    const cur = getRouterPolicyConfig();
    let nextBg = cur.backgroundModelRouting;
    if (patch.backgroundModelRouting !== undefined && patch.backgroundModelRouting && typeof patch.backgroundModelRouting === 'object') {
        const mergedRaw = {
            ...patch.backgroundModelRouting,
            ...(patch.backgroundModelRouting.byProvider === undefined ? { byProvider: cur.backgroundModelRouting?.byProvider || {} } : {}),
            ...(patch.backgroundModelRouting.byAccount === undefined ? { byAccount: cur.backgroundModelRouting?.byAccount || {} } : {}),
        };
        nextBg = sanitizeBackgroundRouting(mergedRaw);
    }
    const next = {
        failoverPolicy: (patch.failoverPolicy !== undefined)
            ? (String(patch.failoverPolicy || '').toLowerCase() === 'manual' ? 'manual' : 'smart')
            : cur.failoverPolicy,
        allowPaidKeyFailover: patch.allowPaidKeyFailover !== undefined ? Boolean(patch.allowPaidKeyFailover) : cur.allowPaidKeyFailover,
        backgroundModelRouting: nextBg,
        updated_at: new Date().toISOString(),
    };
    ensureAccountsDir();
    _policyCache = { file: '', sig: '', data: null };
    writeJsonAtomic(getRouterPolicyPath(), next);
    logTraffic(`[POLICY] Policy updated: failover=${next.failoverPolicy} paidFailover=${next.allowPaidKeyFailover} bgMode=${next.backgroundModelRouting.mode}`);
    return next;
}

function getRouterFailoverPolicy() {
    return getRouterPolicyConfig().failoverPolicy;
}

function setRouterFailoverPolicy(policy) {
    return setRouterPolicyConfig({ failoverPolicy: policy }).failoverPolicy;
}

function getAccountRateLimit(email, modelName = '') {
    const resolved = resolveConcreteEmail(email);
    if (!resolved) return null;
    const key = resolved.toLowerCase();
    const mem = _rateLimitedAccounts.get(key);
    if (mem) {
        if (isRateLimitEntryFresh(mem)) {
            if (!modelName || isSameRateLimitFamily(mem.model, modelName)) return { ...mem };
            return null;
        }
        _rateLimitedAccounts.delete(key);
    }
    if (_diskState.bootstrapped && !_diskRateLimitDirty.has(key)) {
        return null;
    }
    try {
        const fpJson = findAccountJsonPath(resolved);
        if (fpJson && fs.existsSync(fpJson)) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            if (cur?.rate_limit_error && isRateLimitEntryFresh(cur.rate_limit_error)) {
                _diskRateLimitDirty.add(key);
                _rateLimitedAccounts.set(key, cur.rate_limit_error);
                if (!modelName || isSameRateLimitFamily(cur.rate_limit_error.model, modelName)) {
                    return { ...cur.rate_limit_error };
                }
            } else {
                _diskRateLimitDirty.delete(key);
            }
        }
    } catch (_) {}
    return null;
}

function recordAccountRateLimit(email, info = {}) {
    const resolved = resolveConcreteEmail(email);
    if (!resolved) return false;
    const key = resolved.toLowerCase();
    const now = Date.now();
    const rawMsg = String(info.message || 'Resource Exhausted (HTTP 429)').slice(0, 260);
    const resetStr = String(info.resetTime || '').slice(0, 64);
    const hasReset = Boolean(resetStr && Number.isFinite(Date.parse(resetStr)));
    const explicitQuotaText = /quota|exhaust|resets in|limit reached/i.test(rawMsg);
    const ttlMs = (typeof info.cooldownMs === 'number' && info.cooldownMs > 0)
        ? info.cooldownMs
        : ((hasReset || explicitQuotaText) ? RATE_LIMIT_TTL_MS : TRANSIENT_RATE_LIMIT_MS);
    const entry = {
        statusCode: 429,
        model: String(info.model || '').slice(0, 120),
        message: rawMsg,
        resetTime: resetStr,
        source: String(info.source || 'chat').slice(0, 32),
        at: new Date(now).toISOString(),
        atMs: now,
        expiresAtMs: now + ttlMs,
    };
    _rateLimitedAccounts.set(key, entry);
    _diskRateLimitDirty.add(key);
    try {
        const fpJson = findAccountJsonPath(resolved);
        if (fpJson) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            cur.rate_limit_error = entry;
            writeJsonAtomic(fpJson, cur);
        }
    } catch (_) {}
    try { logTraffic(`[RATE_LIMIT] [${resolved}] HTTP 429 (${entry.model || entry.source}): ${entry.message}`); } catch (_) {}
    return true;
}

function clearAccountRateLimit(email, modelFilter = '') {
    const resolved = resolveConcreteEmail(email);
    if (!resolved) return false;
    const key = resolved.toLowerCase();
    const existing = _rateLimitedAccounts.get(key);
    if (modelFilter && existing?.model) {
        const curFam = normalizeModelKey(existing.model);
        const targetFam = normalizeModelKey(modelFilter);
        if (curFam && targetFam && curFam !== targetFam) {
            const sameFamily = _MODEL_FAMILY_TOKENS.some((tok) => curFam.includes(tok) && targetFam.includes(tok));
            if (!sameFamily) return false;
        }
    }
    const hadMem = _rateLimitedAccounts.delete(key);
    if (_diskState.bootstrapped && !_diskRateLimitDirty.has(key)) {
        return hadMem;
    }
    try {
        const fpJson = findAccountJsonPath(resolved);
        if (fpJson) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            if (cur.rate_limit_error) {
                if (modelFilter && cur.rate_limit_error.model) {
                    const curFam = normalizeModelKey(cur.rate_limit_error.model);
                    const targetFam = normalizeModelKey(modelFilter);
                    const sameFamily = curFam === targetFam || _MODEL_FAMILY_TOKENS.some((tok) => curFam.includes(tok) && targetFam.includes(tok));
                    if (!sameFamily) return hadMem;
                }
                delete cur.rate_limit_error;
                _diskRateLimitDirty.delete(key);
                writeJsonAtomic(fpJson, cur);
                return true;
            }
            _diskRateLimitDirty.delete(key);
        }
    } catch (_) {}
    return hadMem;
}

function isAccountHealthy(accOrEmail, accountsMap = null) {
    if (!accOrEmail) return false;
    let acc = null;
    let email = null;
    if (typeof accOrEmail === 'string') {
        email = accOrEmail;
        if (email === 'Primary (Native)') {
            const prim = accountsMap ? Object.values(accountsMap).find((a) => a && a.is_primary) : null;
            return prim ? isAccountHealthy(prim, accountsMap) : true;
        }
        acc = accountsMap ? accountsMap[email.toLowerCase()] : null;
    } else {
        acc = accOrEmail;
        email = acc.email || '';
    }

    const key = (email || '').toLowerCase();
    const curFp = acc ? getRefreshTokenFingerprint(acc) : '';
    if (key) {
        const mem = _unhealthyAccounts.get(key);
        if (mem) {
            if (mem.tokenFp && curFp && mem.tokenFp !== curFp) {
                _unhealthyAccounts.delete(key);
                clearAccountUnhealthy(email);
                scrubAccountHealthFields(acc);
            } else if ((Date.now() - mem.markedAt) < mem.cooldownMs) {
                return false;
            } else {
                _unhealthyAccounts.delete(key);
                clearAccountUnhealthy(email);
                scrubAccountHealthFields(acc);
            }
        }
    }

    if (acc) {
        if (acc.unhealthy_token_fp && curFp && acc.unhealthy_token_fp !== curFp) {
            clearAccountUnhealthy(email || acc.email);
            scrubAccountHealthFields(acc);
        } else if (acc.unhealthy_until) {
            const untilMs = Date.parse(acc.unhealthy_until);
            if (!Number.isNaN(untilMs) && Date.now() >= untilMs) {
                clearAccountUnhealthy(email || acc.email);
                scrubAccountHealthFields(acc);
            }
        }
        if (UNHEALTHY_STATUSES.has(acc.license_status)) return false;
        if (acc.tier === 'Verify Required' || acc.tier === 'TOS Disabled' || acc.tier === 'No License' || acc.tier === 'Auth Required' || acc.tier === 'Google Blocked') return false;
        const prov = getAccountProvider(acc);
        if (prov === 'gemini_api_key' || prov === 'openai_api_key') {
            if (!acc.api_key && !acc.apiKey) return false;
        } else if (prov === 'custom_endpoint') {
            if (!acc.base_url && !acc.api_url) return false;
        } else if (acc.token !== undefined) {
            const hasAccess = typeof acc.token === 'string' ? !!acc.token : !!(acc.token && (acc.token.access_token || acc.token.refresh_token));
            if (!hasAccess && !acc.access_token && !acc.refresh_token) return false;
        }
    }
    return true;
}

function isFailoverProviderCompatible(sourceProvider, candidateAcc, allowPaidFailover) {
    const candProv = getAccountProvider(candidateAcc);
    if (sourceProvider && candProv === sourceProvider) return true;
    if (!allowPaidFailover && candidateAcc?.paid_metered) return false;
    if (!sourceProvider) return true;
    if (!allowPaidFailover) return false;
    if (sourceProvider === 'google_oauth' && candProv === 'gemini_api_key') return true;
    if (sourceProvider === 'codex_oauth' && candProv === 'openai_api_key') return true;
    return false;
}

function pickHealthyFallbackAccount(accountsMap = {}, excludeEmails = [], preferredEmail = null, modelName = null, parentAcc = null, parentModelName = null, options = {}) {
    const excluded = new Set((excludeEmails || []).filter(Boolean).map((e) => String(e).toLowerCase()));
    const pol = getRouterPolicyConfig();
    const allowPaid = options.allowPaidKeyFailover !== undefined ? Boolean(options.allowPaidKeyFailover) : pol.allowPaidKeyFailover;
    const sourceProvider = options.sourceProvider || (parentAcc ? getAccountProvider(parentAcc) : null);
    const healthyEntries = Object.values(accountsMap || {}).filter((a) =>
        a && a.email &&
        !excluded.has(a.email.toLowerCase()) &&
        isAccountHealthy(a, accountsMap) &&
        isFailoverProviderCompatible(sourceProvider, a, allowPaid) &&
        (!modelName || accountSupportsModel(a, modelName, accountsMap, parentAcc, parentModelName))
    );
    if (!healthyEntries.length) return null;

    const scoredEntries = [];
    for (const a of healthyEntries) {
        const q = doesAccountHaveQuota(a, modelName);
        if (q.ok) scoredEntries.push({ acc: a, q });
    }
    if (!scoredEntries.length) return null;

    if (preferredEmail && preferredEmail !== 'Primary (Native)') {
        const pref = scoredEntries.find((e) => e.acc.email.toLowerCase() === preferredEmail.toLowerCase());
        if (pref) return pref.acc.email;
    }

    const orderList = getAccountOrder();
    const orderIdx = new Map();
    orderList.forEach((em, idx) => orderIdx.set(String(em).toLowerCase(), idx));

    scoredEntries.sort((ea, eb) => {
        const a = ea.acc;
        const b = eb.acc;
        const qa = ea.q;
        const qb = eb.q;
        const aKnown = qa.known ? 1 : 0;
        const bKnown = qb.known ? 1 : 0;
        if (aKnown !== bKnown) return bKnown - aKnown;

        const aOk = a.license_status === 'ok' ? 1 : 0;
        const bOk = b.license_status === 'ok' ? 1 : 0;
        if (aOk !== bOk) return bOk - aOk;

        const aTier = String(a.tier_type || a.tier || '').toLowerCase().includes('paid') ? 1 : 0;
        const bTier = String(b.tier_type || b.tier || '').toLowerCase().includes('paid') ? 1 : 0;
        if (aTier !== bTier) return bTier - aTier;

        if (qa.known && qb.known && Math.abs(qa.fraction - qb.fraction) > 0.05) {
            return qb.fraction - qa.fraction;
        }

        const oa = orderIdx.has(a.email.toLowerCase()) ? orderIdx.get(a.email.toLowerCase()) : 99999;
        const ob = orderIdx.has(b.email.toLowerCase()) ? orderIdx.get(b.email.toLowerCase()) : 99999;
        if (oa !== ob) return oa - ob;

        return a.email.localeCompare(b.email);
    });
    return scoredEntries[0].acc.email;
}

module.exports = {
    markAccountUnhealthy,
    clearAccountUnhealthy,
    isAccountHealthy,
    isFailoverProviderCompatible,
    pickHealthyFallbackAccount,
    recordAccountRateLimit,
    clearAccountRateLimit,
    getAccountRateLimit,
    doesAccountHaveQuota,
    getRouterPolicyConfig,
    setRouterPolicyConfig,
    resolveEffectiveBackgroundConfig,
    getRouterFailoverPolicy,
    setRouterFailoverPolicy,
};
