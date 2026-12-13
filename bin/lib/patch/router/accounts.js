// Multi-Account Router: Account Discovery and Primary Credentials
const fs = require('fs');
const path = require('path');
const os = require('os');
const { getAccountsDir, ensureAccountsDir, logTraffic } = require('./bindings.js');
// Keep private submodules synchronized whenever top-level accounts.js is freshly loaded (e.g. test cache eviction).
for (const _sub of ['./accounts_native.js', './accounts_store.js', './accounts_errors.js', './accounts_health.js']) {
    try { delete require.cache[require.resolve(_sub)]; } catch (_) {}
}
const {
    findPrimaryTokenFiles,
    findNativeVscdbFiles,
    readAccountsFromVscdb,
    readTokenFromKeyring,
} = require('./accounts_native.js');
const {
    UNHEALTHY_STATUSES,
    _unhealthyAccounts,
    _unsupportedModels,
    _rateLimitedAccounts,
    _diskHealthDirty,
    _diskRateLimitDirty,
    _diskState,
    extractEmailFromIdToken,
    normalizeModelKey,
    markModelUnsupported,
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
    findAccountJsonPath,
    saveAccountToDisk,
    scrubAccountHealthFields,
    isAccountJsonFile,
    getAccountOrder,
    setAccountOrder,
    sortAccountsList,
    getTokenExpiryEpochSec,
    readAccountJsonCached,
} = require('./accounts_store.js');
const {
    parseGoogleApiError,
    classifyHttpError,
} = require('./accounts_errors.js');
const {
    markAccountUnhealthy,
    clearAccountUnhealthy,
    isAccountHealthy,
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
} = require('./accounts_health.js');

let _externalPrimaryCache = { key: '', at: 0, files: [], vscdb: [] };
const _externalTokenFileCache = new Map();
const _vscdbAccountCache = new Map();

function cloneCachedAcc(doc) {
    if (!doc || typeof doc !== 'object') return null;
    return { ...doc, ...(doc.token && typeof doc.token === 'object' ? { token: { ...doc.token } } : {}) };
}

function readExternalTokenCached(filePath) {
    try {
        const st = fs.statSync(filePath);
        const stamp = `${st.mtimeMs}:${st.size}`;
        const prev = _externalTokenFileCache.get(filePath);
        if (prev && prev.stamp === stamp) return cloneCachedAcc(prev.doc);
        const rawTxt = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
        const doc = JSON.parse(rawTxt);
        _externalTokenFileCache.set(filePath, { stamp, doc });
        return cloneCachedAcc(doc);
    } catch (_) {
        _externalTokenFileCache.delete(filePath);
        return null;
    }
}

function readVscdbCached(dbPath) {
    try {
        const st = fs.statSync(dbPath);
        let walMtime = 0;
        try { walMtime = fs.statSync(dbPath + '-wal').mtimeMs; } catch (_) {}
        const stamp = `${st.mtimeMs}:${st.size}:${walMtime}`;
        const prev = _vscdbAccountCache.get(dbPath);
        if (prev && prev.stamp === stamp) return cloneCachedAcc(prev.doc);
        const doc = readAccountsFromVscdb(dbPath);
        _vscdbAccountCache.set(dbPath, { stamp, doc });
        return cloneCachedAcc(doc);
    } catch (_) {
        _vscdbAccountCache.delete(dbPath);
        return null;
    }
}

function loadAllAccounts() {
    ensureAccountsDir();
    const primaryHome = (process.env.ANTIGRAVITY_TEST && process.env.REAL_HOME) ? process.env.REAL_HOME : os.homedir();
    const accounts = {}, primary = path.join(primaryHome, '.gemini', 'jetski-standalone-oauth-token');
    _diskHealthDirty.clear();
    _diskRateLimitDirty.clear();
    try {
        for (const f of fs.readdirSync(getAccountsDir())) {
            if (isAccountJsonFile(f)) {
                const d = readAccountJsonCached(path.join(getAccountsDir(), f));
                if (d && d.email) {
                    const lowKey = d.email.toLowerCase();
                    d.is_primary = false;
                    d.is_bypassed = !!d.is_bypassed;
                    if (UNHEALTHY_STATUSES.has(d.license_status) || d.license_message || d.unhealthy_at || d.unhealthy_until || d.unhealthy_token_fp || d.action_url || d.error_badge) {
                        _diskHealthDirty.add(lowKey);
                    }
                    if (d.rate_limit_error) {
                        if (!isRateLimitEntryFresh(d.rate_limit_error)) delete d.rate_limit_error;
                        else _diskRateLimitDirty.add(lowKey);
                    }
                    accounts[lowKey] = d;
                }
            }
        }
    } catch (_) {}
    _diskState.bootstrapped = true;

    const extKey = `${os.homedir()}|${process.env.REAL_HOME || ''}|${process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS || ''}|${process.env.ANTIGRAVITY_TEST || ''}`;
    const extTtl = process.env.ANTIGRAVITY_TEST ? 300 : 3000;
    const nowExt = Date.now();
    let primaryFiles, vscdbFiles;
    if (_externalPrimaryCache.key === extKey && (nowExt - _externalPrimaryCache.at) < extTtl) {
        primaryFiles = _externalPrimaryCache.files;
        vscdbFiles = _externalPrimaryCache.vscdb;
    } else {
        primaryFiles = findPrimaryTokenFiles();
        vscdbFiles = findNativeVscdbFiles();
        _externalPrimaryCache = { key: extKey, at: nowExt, files: primaryFiles, vscdb: vscdbFiles };
    }

    for (const f of primaryFiles) {
        try {
            const d = readExternalTokenCached(f);
            if (!d) continue;
            let em = d.email || d.id_token_email || d.token?.email || extractEmailFromIdToken(d.id_token);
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
                        const safe = sanitizeAccountFilename(em);
                        if (safe && safe !== '.' && safe !== '..') {
                            writeJsonAtomic(path.join(getAccountsDir(), `${safe}.json`), accounts[k]);
                        }
                    } catch (_) {}
                } else {
                    const hadPrim = Boolean(accounts[k].is_primary);
                    const curTok = accounts[k].token || {};
                    const newTok = d.token || {};
                    const curExp = getTokenExpiryEpochSec(curTok, accounts[k]);
                    const candExp = getTokenExpiryEpochSec(newTok, d);
                    const candIsFresher = candExp > 0 && (curExp === 0 || candExp > curExp);
                    const wasAuthFailed = accounts[k].license_status === 'auth_failed' || accounts[k].tier === 'Auth Required';
                    const accessChanged = Boolean(newTok.access_token && curTok.access_token !== newTok.access_token);
                    const missingTok = (!curTok.access_token && !curTok.refresh_token && Boolean(newTok.access_token || newTok.refresh_token))
                        || (!curTok.refresh_token && Boolean(newTok.refresh_token) && (candIsFresher || curExp === 0));
                    const prevTokStr = d.token ? JSON.stringify(accounts[k].token) : null;
                    const newTokStr = d.token ? JSON.stringify(d.token) : null;
                    const allowNonPrim = missingTok || (wasAuthFailed && accessChanged && (candIsFresher || curExp === 0));
                    const allowPrim = prevTokStr !== newTokStr && (candIsFresher || curExp === 0 || (!curTok.access_token && Boolean(newTok.access_token)));
                    const tokenChanged = Boolean(d.token && (isPrim ? allowPrim : allowNonPrim));
                    const authChanged = Boolean(d.auth_method && accounts[k].auth_method !== d.auth_method);
                    if (isPrim) accounts[k].is_primary = true;
                    if (tokenChanged) {
                        accounts[k].token = (curExp > 0 && curExp >= candExp)
                            ? { ...newTok, ...curTok }
                            : { ...curTok, ...newTok };
                        if (wasAuthFailed) scrubAccountHealthFields(accounts[k]);
                    }
                    if (d.auth_method && isPrim) accounts[k].auth_method = d.auth_method;
                    if ((isPrim && !hadPrim) || tokenChanged || (isPrim && authChanged)) {
                        try {
                            const safe = sanitizeAccountFilename(em);
                            if (safe && safe !== '.' && safe !== '..') {
                                writeJsonAtomic(path.join(getAccountsDir(), `${safe}.json`), accounts[k]);
                            }
                        } catch (_) {}
                    }
                }
            }
        } catch (_) {}
    }
    for (const dbPath of vscdbFiles) {
        const d = readVscdbCached(dbPath);
        if (!d || !d.email) continue;
        const em = d.email;
        const k = em.toLowerCase();
        if (!accounts[k]) {
            d.is_primary = !Object.values(accounts).some((a) => a && a.is_primary);
            accounts[k] = d;
            try {
                const safe = sanitizeAccountFilename(em);
                if (safe && safe !== '.' && safe !== '..') {
                    writeJsonAtomic(path.join(getAccountsDir(), `${safe}.json`), accounts[k]);
                }
            } catch (_) {}
        } else if (d.token) {
            const curTok = accounts[k].token || {};
            const curExp = getTokenExpiryEpochSec(curTok, accounts[k]);
            const candExp = getTokenExpiryEpochSec(d.token, d);
            const candIsFresher = candExp > 0 && (curExp === 0 || candExp > curExp);
            const needTokens = (!curTok.access_token && !curTok.refresh_token && Boolean(d.token.access_token || d.token.refresh_token))
                || (!curTok.refresh_token && Boolean(d.token.refresh_token) && (candIsFresher || curExp === 0))
                || (!curTok.access_token && Boolean(d.token.access_token) && (candIsFresher || curExp === 0));
            if (needTokens) {
                accounts[k].token = (curExp > 0 && curExp >= candExp)
                    ? { ...d.token, ...curTok }
                    : { ...curTok, ...d.token };
                if (d.name && !accounts[k].name) accounts[k].name = d.name;
                try {
                    const safe = sanitizeAccountFilename(em);
                    if (safe && safe !== '.' && safe !== '..') {
                        writeJsonAtomic(path.join(getAccountsDir(), `${safe}.json`), accounts[k]);
                    }
                } catch (_) {}
            }
        }
    }
    const hasPrimary = Object.values(accounts).some(a => a.is_primary);
    if (!hasPrimary) {
        const kToken = readTokenFromKeyring();
        if (kToken) {
            try {
                const d = JSON.parse(kToken);
                let em = d.email || d.id_token_email || extractEmailFromIdToken(d.id_token);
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
        for (const f of fs.readdirSync(getAccountsDir())) {
            if (isAccountJsonFile(f)) {
                try {
                    const fp = path.join(getAccountsDir(), f);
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
    const fallbackEmail = pickHealthyFallbackAccount(accounts, exclude, null, null, null, null, { sourceProvider: 'google_oauth', allowPaidKeyFailover: false });
    let chosen = fallbackEmail ? accounts[fallbackEmail.toLowerCase()] : null;
    if (!chosen && !hasValidToken) {
        chosen = curAcc || accList.find(a => getAccountProvider(a) === 'google_oauth' && (a.token?.refresh_token || a.refresh_token || a.token?.access_token || a.access_token)) || accList[0];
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
    const fpJson = findAccountJsonPath(cleanEmail) || path.join(getAccountsDir(), `${cleanEmail}.json`);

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
    const hadTokenChange = prevTok.access_token !== cleanTok;
    const wasBadAuth = doc.license_status === 'auth_failed' || doc.license_status === 'verify_required';
    const changed = !fs.existsSync(fpJson)
        || doc.email !== cleanEmail
        || hadTokenChange
        || wasBadAuth
        || (!doc.name && Boolean(cleanName))
        || (!doc.cloudaicompanion_project && Boolean(cleanProj))
        || (!hasPrimary && !doc.is_primary);

    doc.email = cleanEmail;
    if (cleanName && !doc.name) doc.name = cleanName;
    if (!hasPrimary && !doc.is_primary) doc.is_primary = true;
    if (doc.is_bypassed === undefined) doc.is_bypassed = false;
    if (cleanProj && !doc.cloudaicompanion_project) doc.cloudaicompanion_project = cleanProj;
    const nextToken = {
        ...prevTok,
        access_token: cleanTok,
        token_type: prevTok.token_type || 'Bearer',
    };
    if (hadTokenChange || !nextToken.expiry || Date.parse(nextToken.expiry) <= Date.now()) {
        const nextExpMs = Date.now() + 50 * 60 * 1000;
        nextToken.expiry = new Date(nextExpMs).toISOString();
        nextToken.expiry_timestamp = Math.floor(nextExpMs / 1000);
    }
    if (hadTokenChange || wasBadAuth) {
        scrubAccountHealthFields(doc);
        // Drop dead revoked refresh_token from legacy oauth/consumer sessions when App signs in natively
        if ((doc.auth_method === 'oauth' || doc.auth_method === 'consumer') && wasBadAuth) {
            delete nextToken.refresh_token;
            delete doc.refresh_token;
            doc.auth_method = 'native_session';
        } else if (!doc.auth_method) {
            doc.auth_method = 'native_session';
        }
    } else if (!doc.auth_method) {
        doc.auth_method = 'native_session';
    }
    doc.token = nextToken;
    doc.updated_at = new Date().toISOString();

    if (changed) {
        try {
            writeJsonAtomic(fpJson, doc);
            clearAccountUnhealthy(cleanEmail, { force: true });
            clearAccountRateLimit(cleanEmail);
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

function upsertProviderAccount({
    id = '',
    provider = 'gemini_api_key',
    label = '',
    apiKey = '',
    token = null,
    chatgptAccountId = '',
    baseUrl = '',
    apiFormat = '',
    providerPreset = '',
    customHeaders = null,
    allowUnauthorized = undefined,
    paidMetered = undefined,
    contextWindow = undefined,
    modelContextWindows = undefined,
    discoveredModels = null,
    availableModels = null,
} = {}) {
    const cleanProv = ['gemini_api_key', 'codex_oauth', 'openai_api_key', 'custom_endpoint', 'google_oauth'].includes(provider)
        ? provider
        : 'gemini_api_key';
    const rawLabel = String(label || id || '').trim();
    const slugBase = rawLabel.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || String(Date.now());
    const prefix = cleanProv === 'gemini_api_key' ? 'gemini-key-' : (cleanProv === 'codex_oauth' ? 'codex-' : (cleanProv === 'openai_api_key' ? 'openai-key-' : (cleanProv === 'custom_endpoint' ? 'custom-' : '')));
    let cleanId = String(id || '').trim();
    if (!cleanId) {
        cleanId = isValidEmailIdentifier(rawLabel) ? rawLabel : `${prefix}${slugBase}`;
    }
    if (!isValidAccountIdentifier(cleanId)) {
        cleanId = `${prefix || 'acct-'}${slugBase}`;
    }
    ensureAccountsDir();
    const fpJson = findAccountJsonPath(cleanId) || path.join(getAccountsDir(), `${cleanId}.json`);
    let doc = {};
    try {
        if (fs.existsSync(fpJson)) doc = JSON.parse(fs.readFileSync(fpJson, 'utf8')) || {};
    } catch (_) {}
    doc.email = cleanId;
    doc.provider = cleanProv;
    doc.label = rawLabel || doc.label || cleanId;
    if (!doc.name) doc.name = doc.label;
    doc.auth_method = cleanProv;
    doc.is_primary = false;
    doc.is_bypassed = Boolean(doc.is_bypassed);
    doc.paid_metered = paidMetered !== undefined ? Boolean(paidMetered) : (cleanProv === 'gemini_api_key' || cleanProv === 'openai_api_key' || cleanProv === 'custom_endpoint');
    if (cleanProv === 'gemini_api_key') {
        doc.tier = 'Gemini API Key';
        doc.tier_type = 'Gemini API';
        doc.plan = 'Gemini Developer API (BYOK)';
    } else if (cleanProv === 'codex_oauth') {
        doc.tier = 'ChatGPT Codex';
        doc.tier_type = 'Codex';
        doc.plan = 'OpenAI Codex (ChatGPT OAuth)';
    } else if (cleanProv === 'openai_api_key') {
        doc.tier = 'OpenAI API';
        doc.tier_type = 'OpenAI API';
        doc.plan = 'OpenAI Responses API';
    } else if (cleanProv === 'custom_endpoint') {
        doc.tier = 'Custom Endpoint';
        doc.tier_type = 'Custom';
        doc.plan = 'Custom Models Endpoint';
    }
    if (apiKey === 'none') {
        delete doc.api_key;
        delete doc.key_suffix;
    } else if (apiKey && !String(apiKey).startsWith('***')) {
        doc.api_key = String(apiKey).trim();
        doc.key_suffix = maskKeySuffix(doc.api_key);
    }
    if (token && typeof token === 'object') {
        doc.token = { ...(doc.token || {}), ...token };
    }
    if (chatgptAccountId) doc.chatgpt_account_id = String(chatgptAccountId).trim();
    if (baseUrl) {
        doc.base_url = String(baseUrl).trim();
        doc.api_url = doc.base_url;
    }
    if (apiFormat) doc.api_format = String(apiFormat).trim().toLowerCase();
    if (providerPreset) doc.provider_preset = String(providerPreset).trim().toLowerCase();
    if (customHeaders && typeof customHeaders === 'object') doc.custom_headers = customHeaders;
    if (allowUnauthorized !== undefined) doc.allow_unauthorized = Boolean(allowUnauthorized);
    const { sanitizeContextWindow, sanitizeModelContextWindowsMap } = require('./context_limits.js');
    if (contextWindow !== undefined) {
        const cleanCw = sanitizeContextWindow(contextWindow);
        if (cleanCw > 0) doc.context_window = cleanCw;
        else delete doc.context_window;
    }
    if (modelContextWindows !== undefined) {
        const cleanMap = sanitizeModelContextWindowsMap(modelContextWindows);
        if (Object.keys(cleanMap).length > 0) doc.model_context_windows = cleanMap;
        else delete doc.model_context_windows;
    }
    if (Array.isArray(discoveredModels)) {
        doc.discovered_models = discoveredModels
            .filter((m) => m && (m.id || m.name))
            .map((m) => ({
                id: String(m.id || m.name).replace(/^models\//, '').trim(),
                displayName: String(m.displayName || m.id || m.name).trim(),
                ...(m.contextWindow ? { contextWindow: Number(m.contextWindow) } : {}),
                ...(m.maxOutputTokens ? { maxOutputTokens: Number(m.maxOutputTokens) } : {}),
                ...(m.supportsThinking !== undefined ? { supportsThinking: Boolean(m.supportsThinking) } : {}),
                ...(m.supportsVision !== undefined ? { supportsVision: Boolean(m.supportsVision) } : {}),
                enabled: m.enabled !== false,
            }));
        doc.available_models = doc.discovered_models.filter((m) => m.enabled !== false).map((m) => m.id);
        doc.model_count = doc.available_models.length;
    } else if (Array.isArray(availableModels)) {
        doc.available_models = availableModels.map(m => typeof m === 'string' ? m : (m.id || m.name)).filter(Boolean);
        doc.model_count = doc.available_models.length;
    }
    scrubAccountHealthFields(doc);
    doc.updated_at = new Date().toISOString();
    writeJsonAtomic(fpJson, doc);
    clearAccountUnhealthy(cleanId);
    clearAccountRateLimit(cleanId);
    if (cleanProv === 'custom_endpoint') {
        try { syncCustomModelsJsonFromAccounts(); } catch (_) {}
    }
    logTraffic(`[PROVIDER] Saved ${cleanProv} account [${cleanId}] (${doc.label})`);
    return doc;
}

function getCustomModelsFilePath() {
    const customDir = process.env.ANTIGRAVITY_MODEL_PROXY_DIR;
    if (customDir) return path.join(customDir, 'custom_models.json');
    const home = process.env.REAL_HOME || process.env.HOME || require('os').homedir();
    return path.join(home, '.gemini', 'antigravity', 'custom_models.json');
}

function syncCustomModelsJsonFromAccounts() {
    // Strip legacy synced endpoint entries from global custom_models.json so Custom Endpoint accounts
    // stay isolated to their own account and never leak into Google/Codex/Gemini Key model lists.
    const targetFile = getCustomModelsFilePath();
    let existing = [];
    try {
        if (fs.existsSync(targetFile)) {
            const parsed = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
            if (Array.isArray(parsed?.models)) existing = parsed.models;
        }
    } catch (_) {
        return 0;
    }
    const manual = existing.filter((m) => m && !m.endpointId && String(m.provider || '') !== 'custom-endpoint-sync');
    if (manual.length !== existing.length) {
        try {
            fs.mkdirSync(path.dirname(targetFile), { recursive: true });
            writeJsonAtomic(targetFile, { models: manual });
        } catch (_) {}
    }
    return manual.length;
}

module.exports = {
    isValidEmailIdentifier,
    isValidAccountIdentifier,
    sanitizeAccountFilename,
    getAccountProvider,
    resolveDisplayEmail,
    sanitizeAccountForClient,
    findAccountJsonPath,
    saveAccountToDisk,
    writeJsonAtomic,
    findPrimaryTokenFiles,
    loadAllAccounts,
    setPrimaryAccount,
    ensureHealthyPrimaryTokenFile,
    markAccountBypassed,
    upsertObservedNativeAccount,
    upsertProviderAccount,
    maskKeySuffix,
    syncCustomModelsJsonFromAccounts,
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
    getRouterPolicyConfig,
    setRouterPolicyConfig,
    resolveEffectiveBackgroundConfig,
    getRouterFailoverPolicy,
    setRouterFailoverPolicy,
    _unhealthyAccounts,
    _unsupportedModels,
    _rateLimitedAccounts,
};
