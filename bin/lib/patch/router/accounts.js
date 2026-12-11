// Multi-Account Router: Account Discovery and Primary Credentials
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { ACCOUNTS_DIR, ensureAccountsDir, logTraffic } = require('./bindings.js');

const UNHEALTHY_STATUSES = new Set(['verify_required', 'tos_violation', 'no_license', 'auth_failed', 'google_blocked']);
const DEFAULT_UNHEALTHY_COOLDOWN_MS = 30 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 60 * 1000;
const _unhealthyAccounts = new Map();
const _unsupportedModels = new Map();
const RATE_LIMIT_TTL_MS = 30 * 60 * 1000;
const TRANSIENT_RATE_LIMIT_MS = 45 * 1000;
const _rateLimitedAccounts = new Map();
const _MODEL_FAMILY_TOKENS = ['carbon', 'hydrogen', 'argon', 'opus', 'sonnet', 'flash'];

function normalizeModelKey(name) {
    if (!name || typeof name !== 'string') return '';
    return name.toLowerCase().trim()
        .replace(/\bextra\b/g, 'xhigh')
        .replace(/[^a-z0-9]/g, '');
}

function getAccountCatalogSet(acc) {
    const out = new Set();
    if (!acc || typeof acc !== 'object') return out;
    for (const list of [acc.available_models, acc.available_model_ids]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
            const norm = normalizeModelKey(item);
            if (norm) out.add(norm);
        }
    }
    return out;
}

function markModelUnsupported(email, modelName, cooldownMs = DEFAULT_UNHEALTHY_COOLDOWN_MS) {
    const norm = normalizeModelKey(modelName);
    if (!email || email === 'Primary (Native)' || !norm) return false;
    const key = email.toLowerCase();
    let perAcc = _unsupportedModels.get(key);
    if (!perAcc) {
        perAcc = new Map();
        _unsupportedModels.set(key, perAcc);
    }
    perAcc.set(norm, Date.now() + (cooldownMs > 0 ? cooldownMs : DEFAULT_UNHEALTHY_COOLDOWN_MS));
    return true;
}

function isModelMarkedUnsupported(email, modelName) {
    const norm = normalizeModelKey(modelName);
    if (!email || !norm) return false;
    const perAcc = _unsupportedModels.get(email.toLowerCase());
    if (!perAcc) return false;
    const until = perAcc.get(norm);
    if (!until) return false;
    if (Date.now() >= until) {
        perAcc.delete(norm);
        return false;
    }
    return true;
}

function clearUnsupportedModels(email) {
    if (!email) return;
    _unsupportedModels.delete(email.toLowerCase());
}

/**
 * Checks if an account supports a requested model based on learned 404s and fetched model catalogs.
 */
function accountSupportsModel(acc, modelName, accountsMap = null, parentAcc = null, parentModelName = null) {
    if (!acc) return false;
    if (!modelName) return true;
    if (acc.email && isModelMarkedUnsupported(acc.email, modelName)) return false;

    const target = normalizeModelKey(modelName);
    if (!target) return true;

    const accSet = getAccountCatalogSet(acc);
    if (accSet.size === 0) return true;
    if (accSet.has(target)) return true;

    if (parentAcc && getAccountCatalogSet(parentAcc).has(target)) return false;
    if (accountsMap && typeof accountsMap === 'object') {
        for (const peer of Object.values(accountsMap)) {
            if (peer && getAccountCatalogSet(peer).has(target)) return false;
        }
    }

    // Unlisted internal models (e.g. orchestrator aliases): require matching tier & parent family set.
    if (parentAcc) {
        const parentTier = String(parentAcc.tier_type || parentAcc.tier || '').toLowerCase();
        const accTier = String(acc.tier_type || acc.tier || '').toLowerCase();
        if (parentTier && accTier && parentTier !== accTier) return false;

        const parentSet = getAccountCatalogSet(parentAcc);
        const hint = normalizeModelKey(parentModelName || modelName);
        const fam = _MODEL_FAMILY_TOKENS.find(t => hint.includes(t));
        if (fam && parentSet.size > 0) {
            const parentFam = Array.from(parentSet).filter(m => m.includes(fam));
            if (parentFam.length > 0 && !parentFam.every(m => accSet.has(m))) return false;
        }
    }
    return true;
}

function isValidEmailIdentifier(email) {
    if (!email || typeof email !== 'string') return false;
    const trimmed = email.trim();
    if (!trimmed || trimmed.length > 254) return false;
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
    return /^[^/\\\0\s@]+@[^/\\\0\s@]+$/.test(trimmed);
}

function sanitizeAccountForClient(acc) {
    if (!acc || typeof acc !== 'object') return acc;
    const out = { ...acc };
    delete out.token;
    delete out.access_token;
    delete out.refresh_token;
    delete out.id_token;
    delete out.client_secret;
    delete out.oauth_token;
    return out;
}

function writeJsonAtomic(filePath, dataObj) {
    ensureAccountsDir();
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(dataObj, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (_) {}
    fs.renameSync(tmp, filePath);
}

function getRefreshTokenFingerprint(acc) {
    const rt = acc?.token?.refresh_token || acc?.refresh_token || '';
    return rt ? String(rt).slice(-12) : '';
}

function extractVerifyUrl(bodyStr = '') {
    const body = String(bodyStr || '');
    try {
        const parsed = JSON.parse(body);
        const details = parsed?.error?.details || parsed?.details || [];
        for (const d of details) {
            const metaUrl = d?.metadata?.validation_url || d?.metadata?.verification_url || d?.metadata?.url;
            if (metaUrl && /^https?:\/\//i.test(metaUrl)) return metaUrl;
            if (Array.isArray(d?.links)) {
                for (const l of d.links) {
                    if (l?.url && /^https?:\/\//i.test(l.url)) return l.url;
                }
            }
        }
    } catch (_) {}
    const m = body.match(/https:\/\/(?:accounts\.google\.com|myaccount\.google\.com|g\.co|support\.google\.com)[^\s"'<>\\)]+/i);
    return m ? m[0] : '';
}

function extractAppealUrl(bodyStr = '') {
    const body = String(bodyStr || '');
    try {
        const parsed = JSON.parse(body);
        const details = parsed?.error?.details || parsed?.details || [];
        for (const d of details) {
            const metaUrl = d?.metadata?.appeal_url || d?.metadata?.url;
            if (metaUrl && /^https?:\/\//i.test(metaUrl)) return metaUrl;
            if (Array.isArray(d?.links)) {
                for (const l of d.links) {
                    if (l?.url && /appeal/i.test(l.url) && /^https?:\/\//i.test(l.url)) return l.url;
                }
            }
        }
    } catch (_) {}
    const m = body.match(/https:\/\/(?:antigravity\.google\.com\/appeal|support\.google\.com)[^\s"'<>\\)]*/i);
    return m ? m[0] : '';
}

function deriveShortErrorBadge(reason, reasonCode = '') {
    if (reason === 'verify_required') return 'VERIFY';
    if (reason === 'tos_violation') return 'TOS DISABLED';
    if (reason === 'no_license') return 'NO LIC';
    if (reason === 'auth_failed') return 'LOGGED OUT';
    const rc = String(reasonCode || '').trim().toUpperCase();
    if (!rc) return reason === 'google_blocked' ? 'BLOCKED' : 'ERR';
    if (rc.includes('TOS')) return 'TOS DISABLED';
    if (rc.includes('VALIDATION') || rc.includes('VERIFY')) return 'VERIFY';
    if (rc.includes('SUBSCRIPTION') || rc.includes('LICENSE')) return 'NO LIC';
    if (rc.includes('BILLING')) return 'BILLING';
    if (rc.includes('AGE')) return 'AGE VERIFY';
    if (rc.includes('REGION') || rc.includes('COUNTRY')) return 'REGION';
    if (rc.includes('DISABLED')) return 'DISABLED';
    const compact = rc.replace(/_(REQUIRED|VIOLATION|ERROR)$/g, '').replace(/_/g, ' ').trim();
    return compact.length > 14 ? compact.slice(0, 14) : compact;
}

function parseGoogleApiError(statusCode, bodyStr = '') {
    const body = String(bodyStr || '');
    let errMsg = '';
    let errStatus = '';
    let reasonCode = '';
    let actionUrl = '';
    let actionLabel = '';
    let verifyUrl = '';
    let appealUrl = '';

    try {
        const parsed = JSON.parse(body);
        const errObj = parsed?.error || parsed || {};
        if (typeof errObj.message === 'string' && errObj.message.trim()) errMsg = errObj.message.trim();
        if (typeof errObj.status === 'string' && errObj.status.trim()) errStatus = errObj.status.trim();
        const details = Array.isArray(errObj.details) ? errObj.details : (Array.isArray(parsed?.details) ? parsed.details : []);
        for (const d of details) {
            if (!d || typeof d !== 'object') continue;
            if (!reasonCode && typeof d.reason === 'string' && d.reason.trim()) reasonCode = d.reason.trim();
            const md = d.metadata;
            if (md && typeof md === 'object') {
                if (typeof md.appeal_url === 'string' && /^https?:\/\//i.test(md.appeal_url)) {
                    appealUrl = md.appeal_url;
                    if (!actionUrl) {
                        actionUrl = md.appeal_url;
                        actionLabel = md.appeal_url_link_text || 'Submit Appeal';
                    }
                }
                const vCand = md.validation_url || md.verification_url;
                if (typeof vCand === 'string' && /^https?:\/\//i.test(vCand)) {
                    verifyUrl = vCand;
                    if (!actionUrl) {
                        actionUrl = vCand;
                        actionLabel = md.validation_url_link_text || md.verification_url_link_text || 'Verify Account';
                    }
                }
                for (const [k, v] of Object.entries(md)) {
                    if (!actionUrl && typeof v === 'string' && /url$/i.test(k) && /^https?:\/\//i.test(v)) {
                        actionUrl = v;
                        const txtKey = `${k}_link_text`;
                        actionLabel = typeof md[txtKey] === 'string' && md[txtKey].trim() ? md[txtKey].trim() : 'Open Link';
                    }
                }
            }
            if (Array.isArray(d.links)) {
                for (const l of d.links) {
                    if (l?.url && /^https?:\/\//i.test(l.url)) {
                        if (!actionUrl) {
                            actionUrl = l.url;
                            actionLabel = (typeof l.description === 'string' && l.description.trim() && l.description.length <= 36) ? l.description.trim() : 'Open Link';
                        }
                        if (/appeal/i.test(l.url) && !appealUrl) appealUrl = l.url;
                    }
                }
            }
        }
    } catch (_) {}

    if (!actionUrl) {
        const m = body.match(/https:\/\/(?:antigravity\.google\.com|accounts\.google\.com|myaccount\.google\.com|console\.cloud\.google\.com|support\.google\.com|g\.co)[^\s"'<>\\)]+/i);
        if (m) actionUrl = m[0];
    }

    const rc = reasonCode || errStatus || '';
    if (/TOS_VIOLATION|violation of Terms of Service|service has been disabled in this account|appeal_url/i.test(body) || /TOS_VIOLATION/i.test(rc)) {
        const finalUrl = appealUrl || actionUrl || extractAppealUrl(body) || 'https://antigravity.google.com/appeal';
        return {
            reason: 'tos_violation',
            reasonCode: rc || 'TOS_VIOLATION',
            errorBadge: 'TOS DISABLED',
            message: errMsg || 'Service disabled for Terms of Service violation. Submit an appeal to continue.',
            actionUrl: finalUrl,
            actionLabel: actionLabel || 'Submit Appeal',
            appealUrl: finalUrl,
            verifyUrl: finalUrl,
            persist: true,
        };
    }
    if (/verify your account|VALIDATION_REQUIRED/i.test(body) || /VALIDATION_REQUIRED/i.test(rc)) {
        const finalUrl = verifyUrl || actionUrl || extractVerifyUrl(body) || 'https://accounts.google.com/ServiceLogin';
        return {
            reason: 'verify_required',
            reasonCode: rc || 'VALIDATION_REQUIRED',
            errorBadge: 'VERIFY',
            message: errMsg || 'Verify your account to continue.',
            actionUrl: finalUrl,
            actionLabel: actionLabel || 'Verify Account',
            verifyUrl: finalUrl,
            persist: true,
        };
    }
    if (/valid license|SUBSCRIPTION_REQUIRED|UNSUPPORTED_CLIENT/i.test(body) || /SUBSCRIPTION_REQUIRED/i.test(rc)) {
        return {
            reason: 'no_license',
            reasonCode: rc || 'SUBSCRIPTION_REQUIRED',
            errorBadge: 'NO LIC',
            message: errMsg || 'Subscription Required',
            actionUrl: actionUrl || '',
            actionLabel: actionLabel || '',
            persist: true,
        };
    }
    if (statusCode === 401 || /UNAUTHENTICATED|invalid_grant/i.test(body)) {
        return {
            reason: 'auth_failed',
            reasonCode: rc || 'UNAUTHENTICATED',
            errorBadge: 'LOGGED OUT',
            message: errMsg || 'Logged out or authentication expired/revoked',
            actionUrl: actionUrl || '',
            actionLabel: actionLabel || '',
            persist: true,
        };
    }
    if (statusCode === 404 && /Requested entity was not found|NOT_FOUND/i.test(body)) {
        return {
            reason: 'model_not_found',
            reasonCode: rc || 'NOT_FOUND',
            errorBadge: '',
            message: errMsg || 'Requested entity was not found (model or tier unavailable)',
            actionUrl: '',
            actionLabel: '',
            persist: false,
        };
    }
    if (statusCode === 403 || (statusCode === 400 && (reasonCode || errStatus === 'FAILED_PRECONDITION'))) {
        const hasStructuredBlock = Boolean(reasonCode || actionUrl || /PERMISSION_DENIED|FAILED_PRECONDITION|disabled|suspended|restricted|blocked|ineligible|appeal/i.test(errStatus + ' ' + errMsg));
        if (hasStructuredBlock) {
            return {
                reason: 'google_blocked',
                reasonCode: rc || `HTTP_${statusCode}`,
                errorBadge: deriveShortErrorBadge('google_blocked', rc),
                message: errMsg || `Upstream Google Error (${rc || 'HTTP ' + statusCode})`,
                actionUrl: actionUrl || '',
                actionLabel: actionLabel || (actionUrl ? 'Open Action Link' : ''),
                verifyUrl: verifyUrl || actionUrl || '',
                appealUrl: appealUrl || '',
                persist: true,
            };
        }
        return {
            reason: 'forbidden_transient',
            reasonCode: rc || 'HTTP_403',
            errorBadge: 'ERR 403',
            message: errMsg || 'Upstream HTTP 403 Forbidden (temporary cooldown)',
            actionUrl: '',
            actionLabel: '',
            persist: false,
        };
    }
    return {
        reason: 'unknown',
        reasonCode: rc || `HTTP_${statusCode}`,
        errorBadge: '',
        message: errMsg || `Upstream HTTP ${statusCode}`,
        actionUrl: actionUrl || '',
        actionLabel: actionLabel || '',
        persist: false,
    };
}

function classifyHttpError(statusCode, bodyStr = '') {
    return parseGoogleApiError(statusCode, bodyStr);
}

function findAccountJsonPath(email) {
    if (!isValidEmailIdentifier(email)) return null;
    ensureAccountsDir();
    const baseDir = path.resolve(ACCOUNTS_DIR);
    const direct = path.resolve(ACCOUNTS_DIR, `${email}.json`);
    if (direct.startsWith(baseDir + path.sep) && fs.existsSync(direct)) return direct;
    try {
        const lower = `${email.toLowerCase()}.json`;
        for (const f of fs.readdirSync(ACCOUNTS_DIR)) {
            if (f.toLowerCase() === lower) {
                const candidate = path.resolve(ACCOUNTS_DIR, f);
                if (candidate.startsWith(baseDir + path.sep)) return candidate;
            }
        }
    } catch (_) {}
    return null;
}

function scrubAccountHealthFields(acc) {
    if (!acc || typeof acc !== 'object') return acc;
    acc.license_status = 'ok';
    delete acc.license_message;
    delete acc.verify_url;
    delete acc.appeal_url;
    delete acc.action_url;
    delete acc.action_label;
    delete acc.error_badge;
    delete acc.reason_code;
    delete acc.unhealthy_source;
    delete acc.refresh_error;
    delete acc.unhealthy_at;
    delete acc.unhealthy_until;
    delete acc.unhealthy_token_fp;
    if (acc.tier === 'Verify Required' || acc.tier === 'TOS Disabled' || acc.tier === 'No License' || acc.tier === 'Auth Required' || acc.tier === 'Google Blocked') {
        acc.tier = acc.tier_type || 'PRO';
    }
    return acc;
}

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
    try {
        const fpJson = findAccountJsonPath(email);
        if (fpJson) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            if (!force && onlySource === 'quota' && UNHEALTHY_STATUSES.has(cur.license_status) && cur.unhealthy_source === 'generation') {
                return false;
            }
            const hadMem = _unhealthyAccounts.delete(key);
            if (UNHEALTHY_STATUSES.has(cur.license_status) || cur.license_message || cur.unhealthy_at || cur.unhealthy_until || cur.unhealthy_token_fp || cur.action_url || cur.error_badge) {
                scrubAccountHealthFields(cur);
                writeJsonAtomic(fpJson, cur);
                return true;
            }
            return hadMem;
        }
    } catch (_) {}
    return _unhealthyAccounts.delete(key);
}

function isRateLimitEntryFresh(entry, now = Date.now()) {
    if (!entry || typeof entry !== 'object') return false;
    const ts = typeof entry.atMs === 'number' ? entry.atMs : Date.parse(entry.at || '');
    if (!Number.isFinite(ts) || ts <= 0) return false;
    if (typeof entry.expiresAtMs === 'number' && Number.isFinite(entry.expiresAtMs) && entry.expiresAtMs > 0) {
        if (now >= entry.expiresAtMs) return false;
    } else if ((now - ts) > RATE_LIMIT_TTL_MS) {
        return false;
    }
    if (entry.resetTime) {
        const resetMs = Date.parse(entry.resetTime);
        if (Number.isFinite(resetMs) && now >= (resetMs + 5000)) return false;
    }
    return true;
}

function resolveConcreteEmail(email, accountsMap = null) {
    if (!email) return '';
    if (email !== 'Primary (Native)') return String(email);
    try {
        const map = accountsMap || loadAllAccounts();
        const prim = Object.values(map).find(a => a && a.is_primary && a.email);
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
    return _MODEL_FAMILY_TOKENS.some(tok => a.includes(tok) && b.includes(tok));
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
        let matched = modelName ? quotas.filter(b => modelBucketMatches(b, modelName)) : [];
        if (modelName && /flash|lite|hydrogen/.test(String(modelName).toLowerCase())) {
            const specific = matched.filter(b => /flash|hydrogen/i.test(b.label || ''));
            if (specific.length > 0) matched = specific;
        }
        const pool = matched.length > 0 ? matched : quotas;
        let maxFrac = -1;
        let sawNumeric = false;
        for (const b of pool) {
            const f = getBucketFraction(b);
            if (f !== null) {
                sawNumeric = true;
                if (f > maxFrac) maxFrac = f;
            }
        }
        if (sawNumeric) {
            if (maxFrac <= 0) {
                return { ok: false, fraction: 0, known: true, reason: 'quota_zero' };
            }
            return { ok: true, fraction: maxFrac, known: true };
        }
    }
    return { ok: true, fraction: 0.5, known: false };
}

function getRouterPolicyPath() {
    return path.join(ACCOUNTS_DIR, 'router_policy.json');
}

function getRouterFailoverPolicy() {
    try {
        const p = getRouterPolicyPath();
        if (fs.existsSync(p)) {
            const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (parsed?.failoverPolicy === 'manual' || parsed?.failoverPolicy === 'smart') {
                return parsed.failoverPolicy;
            }
        }
    } catch (_) {}
    return 'smart';
}

function setRouterFailoverPolicy(policy) {
    const val = String(policy || '').toLowerCase() === 'manual' ? 'manual' : 'smart';
    ensureAccountsDir();
    writeJsonAtomic(getRouterPolicyPath(), { failoverPolicy: val, updated_at: new Date().toISOString() });
    logTraffic(`[POLICY] Router failover policy set to: ${val}`);
    return val;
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
    try {
        const fpJson = findAccountJsonPath(resolved);
        if (fpJson && fs.existsSync(fpJson)) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            if (cur?.rate_limit_error && isRateLimitEntryFresh(cur.rate_limit_error)) {
                _rateLimitedAccounts.set(key, cur.rate_limit_error);
                if (!modelName || isSameRateLimitFamily(cur.rate_limit_error.model, modelName)) {
                    return { ...cur.rate_limit_error };
                }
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
            const sameFamily = _MODEL_FAMILY_TOKENS.some(tok => curFam.includes(tok) && targetFam.includes(tok));
            if (!sameFamily) return false;
        }
    }
    const hadMem = _rateLimitedAccounts.delete(key);
    try {
        const fpJson = findAccountJsonPath(resolved);
        if (fpJson) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            if (cur.rate_limit_error) {
                if (modelFilter && cur.rate_limit_error.model) {
                    const curFam = normalizeModelKey(cur.rate_limit_error.model);
                    const targetFam = normalizeModelKey(modelFilter);
                    const sameFamily = curFam === targetFam || _MODEL_FAMILY_TOKENS.some(tok => curFam.includes(tok) && targetFam.includes(tok));
                    if (!sameFamily) return hadMem;
                }
                delete cur.rate_limit_error;
                writeJsonAtomic(fpJson, cur);
                return true;
            }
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
            const prim = accountsMap ? Object.values(accountsMap).find(a => a && a.is_primary) : null;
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
        if (acc.token !== undefined) {
            const hasAccess = typeof acc.token === 'string' ? !!acc.token : !!(acc.token && (acc.token.access_token || acc.token.refresh_token));
            if (!hasAccess && !acc.access_token && !acc.refresh_token) return false;
        }
    }
    return true;
}

function pickHealthyFallbackAccount(accountsMap = {}, excludeEmails = [], preferredEmail = null, modelName = null, parentAcc = null, parentModelName = null) {
    const excluded = new Set((excludeEmails || []).filter(Boolean).map(e => String(e).toLowerCase()));
    const healthyEntries = Object.values(accountsMap || {}).filter(a =>
        a && a.email &&
        !excluded.has(a.email.toLowerCase()) &&
        isAccountHealthy(a, accountsMap) &&
        (!modelName || accountSupportsModel(a, modelName, accountsMap, parentAcc, parentModelName))
    );
    if (!healthyEntries.length) return null;

    const quotaEntries = healthyEntries.filter(a => doesAccountHaveQuota(a, modelName).ok);
    if (!quotaEntries.length) return null;

    if (preferredEmail && preferredEmail !== 'Primary (Native)') {
        const pref = quotaEntries.find(a => a.email.toLowerCase() === preferredEmail.toLowerCase());
        if (pref) return pref.email;
    }

    const orderList = getAccountOrder();
    const orderIdx = new Map();
    orderList.forEach((em, idx) => orderIdx.set(String(em).toLowerCase(), idx));

    quotaEntries.sort((a, b) => {
        const qa = doesAccountHaveQuota(a, modelName);
        const qb = doesAccountHaveQuota(b, modelName);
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
    return quotaEntries[0].email;
}

function findPrimaryTokenFiles() {
    const isolatedAccounts = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1';
    const homes = isolatedAccounts
        ? [os.homedir()]
        : (process.env.ANTIGRAVITY_TEST ? [process.env.REAL_HOME || os.homedir()] : [os.homedir()]);
    if (!isolatedAccounts && !process.env.ANTIGRAVITY_TEST && process.env.REAL_HOME && process.env.REAL_HOME !== os.homedir()) homes.push(process.env.REAL_HOME);
    const files = [];
    const addFile = (p) => {
        if (p && fs.existsSync(p) && !files.includes(p)) files.push(p);
    };
    for (const home of homes) {
        for (const p of [
            path.join(home, '.gemini', 'jetski-standalone-oauth-token'),
            path.join(home, '.gemini', 'antigravity', 'jetski-standalone-oauth-token'),
            path.join(home, '.gemini', 'antigravity-ide', 'jetski-standalone-oauth-token'),
            path.join(home, '.gemini', 'antigravity-dev', 'jetski-standalone-oauth-token'),
            path.join(home, '.gemide', 'jetski-standalone-oauth-token'),
            path.join(home, '.config', 'antigravity', 'jetski-standalone-oauth-token'),
            path.join(home, '.config', 'Antigravity', 'jetski-standalone-oauth-token'),
            path.join(home, '.config', 'Antigravity IDE', 'jetski-standalone-oauth-token'),
            path.join(home, 'AppData', 'Roaming', 'Antigravity', 'jetski-standalone-oauth-token'),
            path.join(home, 'AppData', 'Roaming', 'Antigravity IDE', 'jetski-standalone-oauth-token'),
            path.join(home, 'AppData', 'Local', 'Antigravity', 'jetski-standalone-oauth-token'),
            path.join(home, 'AppData', 'Local', 'Antigravity IDE', 'jetski-standalone-oauth-token'),
        ]) {
            addFile(p);
        }
        try {
            const gemSubEntries = fs.readdirSync(path.join(home, '.gemini'), { withFileTypes: true });
            for (const ent of gemSubEntries) {
                if (ent.isDirectory()) {
                    addFile(path.join(home, '.gemini', ent.name, 'jetski-standalone-oauth-token'));
                }
            }
        } catch (_) {}
        try {
            const entries = fs.readdirSync(home, { withFileTypes: true });
            for (const ent of entries) {
                if (ent.isDirectory() && ent.name.startsWith('.')) {
                    for (const sub of [
                        'jetski-standalone-oauth-token',
                        path.join('.gemini', 'jetski-standalone-oauth-token'),
                        path.join('.gemini', 'antigravity', 'jetski-standalone-oauth-token'),
                    ]) {
                        addFile(path.join(home, ent.name, sub));
                    }
                }
            }
        } catch (_) {}
    }
    if (!isolatedAccounts && !process.env.ANTIGRAVITY_TEST) {
        for (const envRoot of [process.env.APPDATA, process.env.LOCALAPPDATA].filter(Boolean)) {
            for (const appName of ['Antigravity', 'Antigravity IDE', 'antigravity', 'antigravity-ide']) {
                addFile(path.join(envRoot, appName, 'jetski-standalone-oauth-token'));
                addFile(path.join(envRoot, appName, 'User', 'jetski-standalone-oauth-token'));
            }
        }
    }
    return files;
}

function _readPbVarint(buf, pos) {
    let val = 0n, shift = 0n;
    while (pos < buf.length && shift < 64n) {
        const b = buf[pos++];
        val |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) return [val, pos, true];
        shift += 7n;
    }
    return [0n, pos, false];
}

function _parsePbFields(buf) {
    const out = [];
    let pos = 0;
    while (pos < buf.length) {
        const [tag, next, ok] = _readPbVarint(buf, pos);
        if (!ok) break;
        pos = next;
        const fn = Number(tag >> 3n), wt = Number(tag & 7n);
        if (wt === 0) {
            const [val, next2, ok2] = _readPbVarint(buf, pos);
            if (!ok2) break;
            pos = next2;
            out.push({ fn, wt, val });
        } else if (wt === 2) {
            const [lnBig, next2, ok2] = _readPbVarint(buf, pos);
            const ln = Number(lnBig);
            if (!ok2 || next2 + ln > buf.length) break;
            out.push({ fn, wt, data: buf.subarray(next2, next2 + ln) });
            pos = next2 + ln;
        } else if (wt === 1) {
            if (pos + 8 > buf.length) break;
            pos += 8;
        } else if (wt === 5) {
            if (pos + 4 > buf.length) break;
            pos += 4;
        } else {
            break;
        }
    }
    return out;
}

function decodeUnifiedOAuthProtobuf(outerB64) {
    try {
        const raw = Buffer.from(String(outerB64 || '').trim(), 'base64');
        for (const entry of _parsePbFields(raw)) {
            if (entry.wt !== 2) continue;
            const subs = _parsePbFields(entry.data);
            let key = '', valB64 = '';
            for (const sub of subs) {
                if (sub.fn === 1 && sub.wt === 2) key = sub.data.toString('utf8');
                else if (sub.fn === 2 && sub.wt === 2) {
                    for (const inSub of _parsePbFields(sub.data)) {
                        if (inSub.fn === 1 && inSub.wt === 2) valB64 = inSub.data.toString('utf8');
                    }
                }
            }
            if (key !== 'oauthTokenInfoSentinelKey' || !valB64) continue;
            const inner = Buffer.from(valB64, 'base64');
            let accessToken = '', tokenType = 'Bearer', refreshToken = '', expiryTimestamp = 0;
            for (const f of _parsePbFields(inner)) {
                if (f.fn === 1 && f.wt === 2) accessToken = f.data.toString('utf8');
                else if (f.fn === 2 && f.wt === 2) tokenType = f.data.toString('utf8');
                else if (f.fn === 3 && f.wt === 2) refreshToken = f.data.toString('utf8');
                else if (f.fn === 4 && f.wt === 2) {
                    for (const ts of _parsePbFields(f.data)) {
                        if (ts.fn === 1 && ts.wt === 0) expiryTimestamp = Number(ts.val);
                    }
                }
            }
            if (accessToken || refreshToken) {
                return { access_token: accessToken, token_type: tokenType || 'Bearer', refresh_token: refreshToken, expiry_timestamp: expiryTimestamp };
            }
        }
    } catch (_) {}
    return null;
}

function findNativeVscdbFiles() {
    const isolatedAccounts = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1';
    const homes = isolatedAccounts
        ? [os.homedir()]
        : (process.env.ANTIGRAVITY_TEST ? [process.env.REAL_HOME || os.homedir()] : [os.homedir()]);
    if (!isolatedAccounts && !process.env.ANTIGRAVITY_TEST && process.env.REAL_HOME && process.env.REAL_HOME !== os.homedir()) homes.push(process.env.REAL_HOME);
    const roots = [];
    const addRoot = (r) => { if (r && !roots.includes(r)) roots.push(r); };
    for (const h of homes) {
        addRoot(path.join(h, '.config'));
        addRoot(path.join(h, 'AppData', 'Roaming'));
        addRoot(path.join(h, 'AppData', 'Local'));
        if (process.platform === 'darwin') addRoot(path.join(h, 'Library', 'Application Support'));
    }
    if (!isolatedAccounts && !process.env.ANTIGRAVITY_TEST) {
        if (process.env.APPDATA) addRoot(process.env.APPDATA);
        if (process.env.LOCALAPPDATA) addRoot(process.env.LOCALAPPDATA);
    }
    const out = [];
    const addDb = (p) => { if (p && fs.existsSync(p) && !out.includes(p)) out.push(p); };
    for (const root of roots) {
        for (const appName of ['Antigravity', 'Antigravity IDE', 'antigravity', 'antigravity-ide']) {
            addDb(path.join(root, appName, 'User', 'globalStorage', 'state.vscdb'));
        }
    }
    return out;
}

function readAccountsFromVscdb(dbPath) {
    try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const authRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'antigravityAuthStatus'").get();
            const tokRow = db.prepare("SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync.oauthToken'").get();
            const authObj = authRow?.value ? JSON.parse(String(authRow.value)) : null;
            const em = String(authObj?.email || '').trim();
            if (!em || !em.includes('@')) return null;
            const pbTok = tokRow?.value ? decodeUnifiedOAuthProtobuf(tokRow.value) : null;
            const accessTok = pbTok?.access_token || (String(authObj?.apiKey || '').startsWith('ya29.') ? authObj.apiKey : '');
            const refreshTok = pbTok?.refresh_token || '';
            if (!accessTok && !refreshTok) return null;
            return {
                email: em,
                name: String(authObj?.name || '').trim() || undefined,
                auth_method: 'oauth',
                token: {
                    access_token: accessTok,
                    refresh_token: refreshTok,
                    token_type: pbTok?.token_type || 'Bearer',
                    ...(pbTok?.expiry_timestamp ? { expiry_timestamp: pbTok.expiry_timestamp } : {}),
                },
            };
        } finally {
            try { db.close(); } catch (_) {}
        }
    } catch (_) {
        return null;
    }
}

function readTokenFromKeyring() {
    if (process.env.ANTIGRAVITY_TEST || process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1') return null;
    try {
        const rh = process.env.REAL_HOME || os.homedir();
        if (fs.existsSync(path.join(rh, '.gemini', 'cache', 'antigravity-keyring-unavailable'))) return null;
        const py = process.platform === 'win32' ? 'python' : (process.env.PYTHON || 'python3');
        const sDirs = [
            process.env.ANTIGRAVITY_SUITE_DIR,
            path.join(rh, 'PhpstormProjects', 'antigravity-suite-manager'),
            path.join(rh, '.antigravity-suite-manager'),
            path.join(rh, 'antigravity-suite-manager'),
        ].filter(Boolean);
        const pypath = sDirs.map(d => path.join(d, 'src')).join(':') + (process.env.PYTHONPATH ? ':' + process.env.PYTHONPATH : '');
        const script = 'import sys; from antigravity_suite.auth.keyring_dbus import get_token_from_keyring; t = get_token_from_keyring(); sys.stdout.write(t if t else "")';
        const env = { ...process.env, REAL_HOME: rh, PYTHONPATH: pypath };
        const res = spawnSync(py, ['-c', script], { env, timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const raw = res?.stdout ? res.stdout.trim() : '';
        if (raw && raw.startsWith('{')) {
            try {
                const targetPath = path.join(rh, '.gemini', 'jetski-standalone-oauth-token');
                fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                if (!fs.existsSync(targetPath)) {
                    fs.writeFileSync(targetPath, raw, { encoding: 'utf8', mode: 0o600 });
                }
                const cacheDir = path.join(rh, '.gemini', 'cache');
                fs.mkdirSync(cacheDir, { recursive: true });
                const marker = path.join(cacheDir, 'antigravity-keyring-unavailable');
                if (!fs.existsSync(marker)) fs.writeFileSync(marker, '', 'utf8');
            } catch (_) {}
            return raw;
        }
    } catch (_) {}
    return null;
}

function isAccountJsonFile(f) {
    return f.endsWith('.json') && f !== 'bindings.json' && f !== 'oauth_credentials.json' && f !== 'subagent_policy.json' && f !== 'account_order.json';
}

function normalizeOrderList(order) {
    if (!Array.isArray(order)) return [];
    const seen = new Set();
    const out = [];
    for (const item of order) {
        const em = String(item || '').trim().toLowerCase();
        if (em && !seen.has(em)) {
            seen.add(em);
            out.push(em);
        }
    }
    return out;
}

let _orderCache = { file: null, mtimeMs: -1, ctimeMs: -1, size: -1, list: null };

function getAccountOrder() {
    try {
        const fp = path.join(ACCOUNTS_DIR, 'account_order.json');
        if (!fs.existsSync(fp)) {
            _orderCache = { file: fp, mtimeMs: -1, ctimeMs: -1, size: -1, list: null };
            return [];
        }
        const st = fs.statSync(fp);
        if (_orderCache.list && _orderCache.file === fp && _orderCache.mtimeMs === st.mtimeMs && _orderCache.ctimeMs === st.ctimeMs && _orderCache.size === st.size) {
            return _orderCache.list.slice();
        }
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.order) ? parsed.order : []);
        const clean = normalizeOrderList(arr);
        _orderCache = { file: fp, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, list: clean };
        return clean.slice();
    } catch (_) {}
    return [];
}

function setAccountOrder(order) {
    const clean = normalizeOrderList(order);
    ensureAccountsDir();
    const fp = path.join(ACCOUNTS_DIR, 'account_order.json');
    writeJsonAtomic(fp, clean);
    _orderCache = { file: fp, mtimeMs: -1, ctimeMs: -1, size: -1, list: null };
    logTraffic(`[ORDER] Account order updated (${clean.length} accounts)`);
    return clean;
}

function sortAccountsList(list) {
    if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
    const order = getAccountOrder();
    if (!order.length) return list;
    const rank = new Map();
    order.forEach((em, idx) => rank.set(em, idx));
    return list
        .map((acc, origIdx) => {
            const k = String(acc?.email || '').toLowerCase();
            return { acc, origIdx, r: rank.has(k) ? rank.get(k) : Number.MAX_SAFE_INTEGER };
        })
        .sort((a, b) => (a.r !== b.r ? a.r - b.r : a.origIdx - b.origIdx))
        .map(x => x.acc);
}

function loadAllAccounts() {
    ensureAccountsDir();
    const primaryHome = (process.env.ANTIGRAVITY_TEST && process.env.REAL_HOME) ? process.env.REAL_HOME : os.homedir();
    const accounts = {}, primary = path.join(primaryHome, '.gemini', 'jetski-standalone-oauth-token');
    try {
        for (const f of fs.readdirSync(ACCOUNTS_DIR)) {
            if (isAccountJsonFile(f)) {
                try {
                    const d = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, f), 'utf8'));
                    if (d && d.email) {
                        d.is_primary = false;
                        d.is_bypassed = !!d.is_bypassed;
                        accounts[d.email.toLowerCase()] = d;
                    }
                } catch (_) {}
            }
        }
    } catch (_) {}
    for (const f of findPrimaryTokenFiles()) {
        try {
            const rawTxt = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
            const d = JSON.parse(rawTxt);
            let em = d.email || d.id_token_email || d.token?.email;
            if (!em && d.id_token) {
                const parts = d.id_token.split('.');
                if (parts[1]) {
                    try { em = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')).email; } catch (_) {
                        em = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8')).email;
                    }
                }
            }
            if (d.token && !d.token.expiry_timestamp && d.token.expiry) {
                const ms = typeof d.token.expiry === 'number' ? (d.token.expiry > 1e12 ? d.token.expiry : d.token.expiry * 1000) : Date.parse(String(d.token.expiry));
                if (!Number.isNaN(ms) && ms > 0) d.token.expiry_timestamp = Math.floor(ms / 1000);
            }
            if (em) {
                const k = em.toLowerCase(), isPrim = (f === primary) || !Object.values(accounts).some(a => a && a.is_primary);
                d.email = em; d.is_primary = isPrim;
                if (!accounts[k]) {
                    accounts[k] = d;
                    try {
                        writeJsonAtomic(path.join(ACCOUNTS_DIR, `${em}.json`), accounts[k]);
                    } catch (_) {}
                } else {
                    const hadPrim = Boolean(accounts[k].is_primary);
                    const curTok = accounts[k].token || {};
                    const newTok = d.token || {};
                    const missingTok = (!curTok.refresh_token && newTok.refresh_token) || (!curTok.access_token && newTok.access_token);
                    const prevTokStr = d.token ? JSON.stringify(accounts[k].token) : null;
                    const newTokStr = d.token ? JSON.stringify(d.token) : null;
                    const tokenChanged = Boolean(d.token && (isPrim ? prevTokStr !== newTokStr : missingTok));
                    const authChanged = Boolean(d.auth_method && accounts[k].auth_method !== d.auth_method);
                    if (isPrim) accounts[k].is_primary = true;
                    if (tokenChanged) accounts[k].token = { ...curTok, ...newTok };
                    if (d.auth_method && isPrim) accounts[k].auth_method = d.auth_method;
                    if ((isPrim && !hadPrim) || tokenChanged || (isPrim && authChanged)) {
                        try {
                            writeJsonAtomic(path.join(ACCOUNTS_DIR, `${em}.json`), accounts[k]);
                        } catch (_) {}
                    }
                }
            }
        } catch (_) {}
    }
    for (const dbPath of findNativeVscdbFiles()) {
        const d = readAccountsFromVscdb(dbPath);
        if (!d || !d.email) continue;
        const em = d.email;
        const k = em.toLowerCase();
        if (!accounts[k]) {
            d.is_primary = !Object.values(accounts).some((a) => a && a.is_primary);
            accounts[k] = d;
            try {
                writeJsonAtomic(path.join(ACCOUNTS_DIR, `${em}.json`), accounts[k]);
            } catch (_) {}
        } else if (d.token && ((d.token.refresh_token && !accounts[k].token?.refresh_token) || (d.token.access_token && !accounts[k].token?.access_token))) {
            accounts[k].token = { ...(accounts[k].token || {}), ...d.token };
            if (d.name && !accounts[k].name) accounts[k].name = d.name;
            try {
                writeJsonAtomic(path.join(ACCOUNTS_DIR, `${em}.json`), accounts[k]);
            } catch (_) {}
        }
    }
    const hasPrimary = Object.values(accounts).some(a => a.is_primary);
    if (!hasPrimary) {
        const kToken = readTokenFromKeyring();
        if (kToken) {
            try {
                const d = JSON.parse(kToken);
                let em = d.email || d.id_token_email;
                if (!em && d.id_token) {
                    const parts = d.id_token.split('.');
                    if (parts[1]) em = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8')).email;
                }
                if (em) {
                    d.email = em;
                    d.is_primary = true;
                    accounts[em.toLowerCase()] = d;
                }
            } catch (_) {}
        }
    }
    const now = Date.now();
    for (const [k, acc] of Object.entries(accounts)) {
        const memRl = _rateLimitedAccounts.get(k);
        if (memRl) {
            if (isRateLimitEntryFresh(memRl, now)) acc.rate_limit_error = { ...memRl };
            else _rateLimitedAccounts.delete(k);
        } else if (acc.rate_limit_error) {
            if (isRateLimitEntryFresh(acc.rate_limit_error, now)) {
                _rateLimitedAccounts.set(k, acc.rate_limit_error);
            } else {
                delete acc.rate_limit_error;
            }
        }
    }
    const sorted = sortAccountsList(Object.values(accounts));
    const ordered = {};
    for (const acc of sorted) {
        if (acc && acc.email) ordered[acc.email.toLowerCase()] = acc;
    }
    return ordered;
}

function markPrimaryFlagOnDisk(email) {
    if (!email) return;
    try {
        for (const f of fs.readdirSync(ACCOUNTS_DIR)) {
            if (isAccountJsonFile(f)) {
                try {
                    const fp = path.join(ACCOUNTS_DIR, f);
                    const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
                    if (d && d.email) {
                        d.is_primary = (d.email.toLowerCase() === email.toLowerCase());
                        writeJsonAtomic(fp, d);
                    }
                } catch (_) {}
            }
        }
    } catch (_) {}
}

function syncPrimaryTokenFiles(target) {
    if (!target || !target.email) return false;
    const tokenData = {
        token: target.token || {},
        id_token: target.id_token || '',
        email: target.email,
        name: target.name || target.email.split('@')[0],
        auth_method: target.auth_method || 'consumer'
    };
    const writeTargetFile = (pDir) => {
        try {
            const tf = path.join(pDir, 'jetski-standalone-oauth-token');
            fs.writeFileSync(tf, JSON.stringify(tokenData, null, 2), { encoding: 'utf8', mode: 0o600 });
            try { fs.chmodSync(tf, 0o600); } catch (_) {}
        } catch (_) {}
    };
    if (process.env.ANTIGRAVITY_TEST) {
        const testHome = process.env.REAL_HOME || os.homedir();
        for (const dName of ['.gemini', '.gemide']) {
            const pDir = path.join(testHome, dName);
            try {
                fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
                writeTargetFile(pDir);
            } catch (_) {}
        }
    } else {
        const rh = process.env.REAL_HOME || os.homedir();
        const defaultGemDir = path.join(rh, '.gemini');
        try { fs.mkdirSync(defaultGemDir, { recursive: true, mode: 0o700 }); } catch (_) {}
        const pDirs = [
            defaultGemDir,
            path.join(rh, '.gemide'),
            path.join(rh, '.gemini', 'antigravity-ide'),
            path.join(rh, '.config', 'antigravity'),
            path.join(rh, '.config', 'Antigravity')
        ];
        if (process.env.REAL_HOME && process.env.REAL_HOME !== os.homedir()) {
            pDirs.push(path.join(os.homedir(), '.gemini'));
            pDirs.push(path.join(os.homedir(), '.gemide'));
        }
        for (const pDir of pDirs) {
            if (fs.existsSync(pDir)) {
                writeTargetFile(pDir);
            }
        }
    }
    return true;
}

function setPrimaryAccount(email) {
    if (!email) return false;
    const accounts = loadAllAccounts();
    const target = accounts[email.toLowerCase()];
    if (!target) return false;

    markPrimaryFlagOnDisk(email);
    syncPrimaryTokenFiles(target);

    try {
        const { setActiveAccount, setBinding } = require('./bindings.js');
        setActiveAccount(target.email);
        setBinding('__default__', target.email);
    } catch (_) {}

    try {
        require('./telemetry.js').forceRefreshLanguageServerQuota();
    } catch (_) {}

    return true;
}

function ensureHealthyPrimaryTokenFile() {
    const accounts = loadAllAccounts();
    const accList = Object.values(accounts).filter(Boolean);
    if (!accList.length) return { ok: false, reason: 'no_accounts' };

    let hasValidToken = false;
    let tokenEmail = '';
    for (const tf of findPrimaryTokenFiles()) {
        try {
            const raw = JSON.parse(fs.readFileSync(tf, 'utf8'));
            const tokObj = raw?.token || raw;
            if (tokObj && (tokObj.access_token || tokObj.refresh_token)) {
                hasValidToken = true;
                tokenEmail = raw?.email || extractEmailFromIdToken(raw?.id_token) || '';
                break;
            }
        } catch (_) {}
    }

    const curAcc = accList.find(a => a.is_primary)
        || (tokenEmail && accounts[tokenEmail.toLowerCase()])
        || null;
    const curHealthy = Boolean(curAcc && isAccountHealthy(curAcc, accounts) && !getAccountRateLimit(curAcc.email));

    if (hasValidToken && curHealthy) {
        return { ok: true, email: curAcc.email, repaired: false };
    }

    const exclude = curAcc?.email ? [curAcc.email] : [];
    const fallbackEmail = pickHealthyFallbackAccount(accounts, exclude);
    let chosen = fallbackEmail ? accounts[fallbackEmail.toLowerCase()] : null;
    if (!chosen && !hasValidToken) {
        chosen = curAcc || accList.find(a => (a.token?.refresh_token || a.refresh_token || a.token?.access_token || a.access_token)) || accList[0];
    }
    if (!chosen) return { ok: false, reason: 'no_healthy_fallback' };

    markPrimaryFlagOnDisk(chosen.email);
    syncPrimaryTokenFiles(chosen);
    try {
        const { setActiveAccount, setBinding } = require('./bindings.js');
        setActiveAccount(chosen.email);
        setBinding('__default__', chosen.email);
    } catch (_) {}
    return { ok: true, email: chosen.email, repaired: true };
}

function markAccountBypassed(email, isBypassed = true) {
    if (!email) return false;
    ensureAccountsDir();
    try {
        const fpJson = findAccountJsonPath(email);
        if (fpJson) {
            const cur = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
            cur.is_bypassed = !!isBypassed;
            writeJsonAtomic(fpJson, cur);
            return true;
        }
    } catch (_) {}
    return false;
}

/**
 * Registers or updates an account observed from a live Antigravity App/IDE Native LS Bearer session
 * (e.g., Windows Credential Manager DPAPI login where no standalone oauth token file exists on disk).
 */
function upsertObservedNativeAccount({ email, name = '', accessToken = '', cloudaicompanionProject = '' } = {}) {
    if (!isValidEmailIdentifier(email)) return null;
    const cleanEmail = email.trim();
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanTok = typeof accessToken === 'string' ? accessToken.trim() : '';
    const cleanProj = typeof cloudaicompanionProject === 'string' ? cloudaicompanionProject.trim() : '';
    if (!cleanTok) return null;

    ensureAccountsDir();
    const existingAll = loadAllAccounts();
    const hasPrimary = Object.values(existingAll).some(a => a && a.is_primary);
    const existing = existingAll[cleanEmail.toLowerCase()];
    const fpJson = findAccountJsonPath(cleanEmail) || path.join(ACCOUNTS_DIR, `${cleanEmail}.json`);

    let doc = null;
    try {
        if (fpJson && fs.existsSync(fpJson)) {
            doc = JSON.parse(fs.readFileSync(fpJson, 'utf8'));
        }
    } catch (_) {}
    if (!doc || typeof doc !== 'object') {
        doc = existing && typeof existing === 'object' ? { ...existing } : {};
    }

    const prevTok = (doc.token && typeof doc.token === 'object') ? doc.token : {};
    const changed = !fs.existsSync(fpJson)
        || doc.email !== cleanEmail
        || prevTok.access_token !== cleanTok
        || (!doc.name && Boolean(cleanName))
        || (!doc.cloudaicompanion_project && Boolean(cleanProj))
        || (!hasPrimary && !doc.is_primary);

    doc.email = cleanEmail;
    if (cleanName && !doc.name) doc.name = cleanName;
    if (!doc.auth_method) doc.auth_method = 'native_session';
    if (!hasPrimary && !doc.is_primary) doc.is_primary = true;
    if (doc.is_bypassed === undefined) doc.is_bypassed = false;
    if (cleanProj && !doc.cloudaicompanion_project) doc.cloudaicompanion_project = cleanProj;
    doc.token = {
        ...prevTok,
        access_token: cleanTok,
        token_type: prevTok.token_type || 'Bearer',
    };
    doc.updated_at = new Date().toISOString();

    if (changed) {
        try {
            writeJsonAtomic(fpJson, doc);
            logTraffic(`[NATIVE_SYNC] Captured active session account [${cleanEmail}]`);
        } catch (_) {}
    }

    try {
        const { getBindings, setActiveAccount } = require('./bindings.js');
        const b = getBindings();
        if (!b.__active_account || b.__active_account === 'Primary (Native)' || b.__active_account === 'Account') {
            setActiveAccount(cleanEmail, 'both');
        }
    } catch (_) {}

    return doc;
}

module.exports = {
    isValidEmailIdentifier,
    sanitizeAccountForClient,
    writeJsonAtomic,
    findPrimaryTokenFiles,
    loadAllAccounts,
    setPrimaryAccount,
    ensureHealthyPrimaryTokenFile,
    markAccountBypassed,
    upsertObservedNativeAccount,
    getAccountOrder,
    setAccountOrder,
    sortAccountsList,
    UNHEALTHY_STATUSES,
    parseGoogleApiError,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    isAccountHealthy,
    pickHealthyFallbackAccount,
    normalizeModelKey,
    accountSupportsModel,
    markModelUnsupported,
    clearUnsupportedModels,
    recordAccountRateLimit,
    clearAccountRateLimit,
    getAccountRateLimit,
    doesAccountHaveQuota,
    getRouterFailoverPolicy,
    setRouterFailoverPolicy,
    _unhealthyAccounts,
    _unsupportedModels,
    _rateLimitedAccounts,
};
