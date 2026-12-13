'use strict';
/**
 * Shared account storage state, sanitization, atomic persistence, ordering, and model support checks.
 */
const fs = require('fs');
const path = require('path');
const { getAccountsDir, ensureAccountsDir, logTraffic } = require('./bindings.js');

const UNHEALTHY_STATUSES = new Set(['verify_required', 'tos_violation', 'no_license', 'auth_failed', 'google_blocked']);
const DEFAULT_UNHEALTHY_COOLDOWN_MS = 30 * 60 * 1000;
const TRANSIENT_COOLDOWN_MS = 60 * 1000;
const _unhealthyAccounts = new Map();
const _unsupportedModels = new Map();
const RATE_LIMIT_TTL_MS = 30 * 60 * 1000;
const TRANSIENT_RATE_LIMIT_MS = 45 * 1000;
const _rateLimitedAccounts = new Map();
const _MODEL_FAMILY_TOKENS = ['carbon', 'hydrogen', 'argon', 'opus', 'sonnet', 'flash'];
const _diskHealthDirty = new Set();
const _diskRateLimitDirty = new Set();
const _diskState = { bootstrapped: false };
const _accJsonFileCache = new Map();
let _orderCache = { file: null, mtimeMs: -1, ctimeMs: -1, size: -1, list: null };

function extractEmailFromIdToken(idToken) {
    if (!idToken || typeof idToken !== 'string') return '';
    try {
        const parts = idToken.split('.');
        if (!parts[1]) return '';
        let decoded = '';
        try {
            decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
        } catch (_) {
            decoded = Buffer.from(parts[1], 'base64').toString('utf8');
        }
        const payload = JSON.parse(decoded);
        return typeof payload?.email === 'string' ? payload.email.trim() : '';
    } catch (_) {
        return '';
    }
}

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

    if (parentAcc) {
        const parentTier = String(parentAcc.tier_type || parentAcc.tier || '').toLowerCase();
        const accTier = String(acc.tier_type || acc.tier || '').toLowerCase();
        if (parentTier && accTier && parentTier !== accTier) return false;

        const parentSet = getAccountCatalogSet(parentAcc);
        const hint = normalizeModelKey(parentModelName || modelName);
        const fam = _MODEL_FAMILY_TOKENS.find((t) => hint.includes(t));
        if (fam && parentSet.size > 0) {
            const parentFam = Array.from(parentSet).filter((m) => m.includes(fam));
            if (parentFam.length > 0 && !parentFam.every((m) => accSet.has(m))) return false;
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

function isValidAccountIdentifier(id) {
    if (!id || typeof id !== 'string') return false;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 254 || trimmed === 'Account' || trimmed === 'Primary (Native)') return false;
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(':') || trimmed.includes('\0')) return false;
    return isValidEmailIdentifier(trimmed) || /^(?:gemini-key|codex|openai-key|custom)-[A-Za-z0-9._-]{1,120}$/.test(trimmed);
}

function getAccountProvider(acc) {
    const p = String(acc?.provider || '').trim().toLowerCase();
    if (p === 'gemini_api_key' || p === 'codex_oauth' || p === 'openai_api_key' || p === 'custom_endpoint' || p === 'google_oauth') return p;
    return 'google_oauth';
}

function maskKeySuffix(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    return s.length > 4 ? s.slice(-4) : s;
}

function resolveDisplayEmail(acc) {
    if (!acc || typeof acc !== 'object') return '';
    const prov = getAccountProvider(acc);
    const em = String(acc.email || '').trim();
    const lbl = String(acc.label || acc.name || '').trim();
    if (prov === 'codex_oauth') {
        if (/^codex-/i.test(em) && em.slice(6).includes('@')) return em.slice(6);
        const m = lbl.match(/^([^\s()]+@[^\s()]+)/);
        if (m) return m[1];
    }
    if ((prov === 'gemini_api_key' || prov === 'openai_api_key' || prov === 'custom_endpoint') && lbl) return lbl;
    return em;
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

function sanitizeAccountFilename(em) {
    return String(em || '').trim().replace(/[^a-zA-Z0-9._@-]/g, '_');
}

function sanitizeAccountForClient(acc) {
    if (!acc || typeof acc !== 'object') return acc;
    const out = { ...acc };
    const keyRaw = out.api_key || out.apiKey || '';
    if (!out.key_suffix && keyRaw) out.key_suffix = maskKeySuffix(keyRaw);
    out.provider = getAccountProvider(out);
    out.display_email = resolveDisplayEmail(out);
    out.paid_metered = Boolean(out.paid_metered);
    if (out.provider === 'gemini_api_key' && Array.isArray(out.available_models)) {
        const cleanModels = out.available_models.filter((id) => id && !/(?:-tts\b|-image\b|imagen|embedding|aqa|lyria|nano-banana|transcribe|live-translate|deep-research|robotics|computer-use|decision|learnlm|antigravity-preview)/i.test(String(id)));
        out.available_models = cleanModels;
        out.model_count = cleanModels.length;
    }
    if (out.rate_limit_error && !isRateLimitEntryFresh(out.rate_limit_error)) {
        delete out.rate_limit_error;
    }
    delete out.token;
    delete out.access_token;
    delete out.refresh_token;
    delete out.id_token;
    delete out.client_secret;
    delete out.oauth_token;
    delete out.api_key;
    delete out.apiKey;
    delete out.codex_auth;
    if (out.custom_headers && typeof out.custom_headers === 'object') {
        const safeHeaders = {};
        for (const k of Object.keys(out.custom_headers)) {
            safeHeaders[k] = '***';
        }
        out.custom_headers = safeHeaders;
    }
    return out;
}

function writeJsonAtomic(filePath, dataObj) {
    ensureAccountsDir();
    const rand = Math.random().toString(36).slice(2, 8);
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${rand}`;
    fs.writeFileSync(tmp, JSON.stringify(dataObj, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (_) {}
    fs.renameSync(tmp, filePath);
    _accJsonFileCache.delete(filePath);
}

function getRefreshTokenFingerprint(acc) {
    const rt = acc?.token?.refresh_token || acc?.refresh_token || '';
    return rt ? String(rt).slice(-12) : '';
}

function findAccountJsonPath(email) {
    if (!isValidAccountIdentifier(email)) return null;
    ensureAccountsDir();
    const baseDir = path.resolve(getAccountsDir());
    const direct = path.resolve(getAccountsDir(), `${email}.json`);
    if (direct.startsWith(baseDir + path.sep) && fs.existsSync(direct)) return direct;
    try {
        const lower = `${email.toLowerCase()}.json`;
        for (const f of fs.readdirSync(getAccountsDir())) {
            if (f.toLowerCase() === lower) {
                const candidate = path.resolve(getAccountsDir(), f);
                if (candidate.startsWith(baseDir + path.sep)) return candidate;
            }
        }
    } catch (_) {}
    return null;
}

function saveAccountToDisk(accObj) {
    if (!accObj || typeof accObj !== 'object' || !accObj.email) return false;
    const fp = findAccountJsonPath(accObj.email);
    if (!fp) return false;
    try {
        writeJsonAtomic(fp, accObj);
        return true;
    } catch (_) {
        return false;
    }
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

function isAccountJsonFile(f) {
    return f.endsWith('.json')
        && f !== 'bindings.json'
        && f !== 'oauth_credentials.json'
        && f !== 'subagent_policy.json'
        && f !== 'router_policy.json'
        && f !== 'account_order.json';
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

function getAccountOrder() {
    try {
        const fp = path.join(getAccountsDir(), 'account_order.json');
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
    const fp = path.join(getAccountsDir(), 'account_order.json');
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
        .map((x) => x.acc);
}

function getTokenExpiryEpochSec(tok, doc) {
    if (tok && typeof tok === 'object') {
        const ts = Number(tok.expiry_timestamp || 0);
        if (Number.isFinite(ts) && ts > 0) return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts);
        for (const k of ['expiry', 'expires_at']) {
            const raw = tok[k];
            if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
            if (typeof raw === 'string' && raw.trim()) {
                const ms = Date.parse(raw.trim());
                if (!Number.isNaN(ms) && ms > 0) return Math.floor(ms / 1000);
            }
        }
    }
    const idTok = typeof doc?.id_token === 'string' ? doc.id_token : '';
    const parts = idTok.split('.');
    if (parts[1]) {
        try {
            const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
            const iat = Number(claims?.iat || 0);
            if (Number.isFinite(iat) && iat > 0) return Math.floor(iat) + 3600;
        } catch (_) {}
    }
    return 0;
}

function readAccountJsonCached(fullPath) {
    try {
        const st = fs.statSync(fullPath);
        const sig = `${st.mtimeMs}:${st.size}`;
        const hit = _accJsonFileCache.get(fullPath);
        if (hit && hit.sig === sig && hit.data) {
            return JSON.parse(JSON.stringify(hit.data));
        }
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        _accJsonFileCache.set(fullPath, { sig, data: parsed });
        return JSON.parse(JSON.stringify(parsed));
    } catch (_) {
        return null;
    }
}

module.exports = {
    UNHEALTHY_STATUSES,
    DEFAULT_UNHEALTHY_COOLDOWN_MS,
    TRANSIENT_COOLDOWN_MS,
    RATE_LIMIT_TTL_MS,
    TRANSIENT_RATE_LIMIT_MS,
    _unhealthyAccounts,
    _unsupportedModels,
    _rateLimitedAccounts,
    _MODEL_FAMILY_TOKENS,
    _diskHealthDirty,
    _diskRateLimitDirty,
    _diskState,
    extractEmailFromIdToken,
    normalizeModelKey,
    getAccountCatalogSet,
    markModelUnsupported,
    isModelMarkedUnsupported,
    clearUnsupportedModels,
    accountSupportsModel,
    isValidEmailIdentifier,
    isValidAccountIdentifier,
    sanitizeAccountFilename,
    getAccountProvider,
    maskKeySuffix,
    resolveDisplayEmail,
    isRateLimitEntryFresh,
    sanitizeAccountForClient,
    writeJsonAtomic,
    getRefreshTokenFingerprint,
    findAccountJsonPath,
    saveAccountToDisk,
    scrubAccountHealthFields,
    isAccountJsonFile,
    normalizeOrderList,
    getAccountOrder,
    setAccountOrder,
    sortAccountsList,
    getTokenExpiryEpochSec,
    readAccountJsonCached,
};
