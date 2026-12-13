// Multi-Account Router: Cascade & Active Account Bindings Repository
const fs = require('fs');
const path = require('path');
const os = require('os');

function getAccountsDir() {
    return process.env.ANTIGRAVITY_ACCOUNTS_DIR ||
        path.join(process.env.REAL_HOME || os.homedir(), '.config', 'antigravity', 'accounts');
}
function getBindingsFile() {
    return path.join(getAccountsDir(), 'bindings.json');
}
function getTrafficLog() {
    return path.join(getAccountsDir(), 'traffic.log');
}

let _activeAccountEmail = null;
const _catalogTargetOverrides = { app: { email: '', ts: 0 }, ide: { email: '', ts: 0 } };
let _ensuredDirPath = null;
let _bindingsCache = { file: null, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
let _trafficWriteCount = 0;
const TRAFFIC_LOG_MAX_BYTES = 2 * 1024 * 1024;

function ensureAccountsDir() {
    const accountsDir = getAccountsDir();
    if (_ensuredDirPath === accountsDir && fs.existsSync(accountsDir)) return;
    try {
        if (!fs.existsSync(accountsDir)) fs.mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(accountsDir, 0o700); } catch (_) {}
        _ensuredDirPath = accountsDir;
    } catch (_) {}
}

function logTraffic(message) {
    try {
        ensureAccountsDir();
        const trafficLog = getTrafficLog();
        _trafficWriteCount++;
        if (_trafficWriteCount === 1 || (_trafficWriteCount % 50) === 0) {
            try {
                const st = fs.statSync(trafficLog);
                if (st.size >= TRAFFIC_LOG_MAX_BYTES) {
                    try { fs.renameSync(trafficLog, `${trafficLog}.1`); } catch (_) {}
                }
            } catch (_) {}
        }
        fs.appendFileSync(trafficLog, `[${new Date().toISOString()}] ${message}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}
}

function isValidBindingEmail(email) {
    if (!email || typeof email !== 'string') return false;
    const trimmed = email.trim();
    if (!trimmed || trimmed === 'Account' || trimmed === 'Primary (Native)' || trimmed.length > 254) return false;
    if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes(':') || trimmed.includes('\0')) return false;
    return trimmed.includes('@') || /^(?:gemini-key|codex|openai-key|custom)-[A-Za-z0-9._-]{1,120}$/.test(trimmed);
}

function getBindings() {
    const bindingsFile = getBindingsFile();
    try {
        if (!fs.existsSync(bindingsFile)) {
            _bindingsCache = { file: bindingsFile, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
            return {};
        }
        const st = fs.statSync(bindingsFile);
        if (
            _bindingsCache.data &&
            _bindingsCache.file === bindingsFile &&
            _bindingsCache.mtimeMs === st.mtimeMs &&
            _bindingsCache.ctimeMs === st.ctimeMs &&
            _bindingsCache.size === st.size
        ) {
            return { ..._bindingsCache.data };
        }
        const parsed = JSON.parse(fs.readFileSync(bindingsFile, 'utf8'));
        const clean = (parsed && typeof parsed === 'object') ? parsed : {};
        if ('default' in clean) delete clean.default;
        for (const [cid, val] of Object.entries(clean)) {
            if (cid.startsWith('__')) continue;
            if (val && typeof val === 'object' && val.email && !isValidBindingEmail(val.email)) {
                delete val.email;
                if (!val.model) delete clean[cid];
            } else if (typeof val === 'string' && !isValidBindingEmail(val)) {
                delete clean[cid];
            }
        }
        _bindingsCache = { file: bindingsFile, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, data: clean };
        return { ...clean };
    } catch (_) {}
    return {};
}

function isSharedAppIde() {
    const b = getBindings();
    return b.__shared_app_ide !== false;
}

function setSharedAppIde(shared) {
    ensureAccountsDir();
    const b = getBindings();
    const isShared = Boolean(shared);
    b.__shared_app_ide = isShared;
    if (isShared) {
        const cur = b.__active_app_account || b.__active_account || b.__active_ide_account || '';
        if (cur) {
            b.__active_account = cur;
            b.__active_app_account = cur;
            b.__active_ide_account = cur;
        }
    } else {
        if (!b.__active_app_account && b.__active_account) b.__active_app_account = b.__active_account;
        if (!b.__active_ide_account && b.__active_account) b.__active_ide_account = b.__active_account;
    }
    return saveBindings(b, `[SCOPE] Shared App & IDE account mode set to: ${isShared ? 'SHARED' : 'SEPARATE'}`) ? isShared : isShared;
}

function saveBindings(data, logMsg = '') {
    if (!data || typeof data !== 'object') return false;
    ensureAccountsDir();
    try {
        const bindingsFile = getBindingsFile();
        const rand = Math.random().toString(36).slice(2, 8);
        const tmp = `${bindingsFile}.tmp.${process.pid}.${Date.now()}.${rand}`;
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch (_) {}
        fs.renameSync(tmp, bindingsFile);
        _bindingsCache = { file: bindingsFile, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
        if (logMsg) logTraffic(logMsg);
        return true;
    } catch (e) {
        console.error('[MultiAccountRouter] Failed to write bindings:', e?.message || e);
        return false;
    }
}

function setActiveAccount(email, target = 'both') {
    if (!isValidBindingEmail(email)) return;
    ensureAccountsDir();
    const b = getBindings();
    const tgt = (target === 'app' || target === 'ide') ? target : 'both';
    const shared = b.__shared_app_ide !== false;
    if (shared || tgt !== 'ide') {
        _activeAccountEmail = email;
    }
    if (shared || tgt === 'both') {
        b.__active_account = email;
        b.__active_app_account = email;
        b.__active_ide_account = email;
    } else if (tgt === 'ide') {
        b.__active_ide_account = email;
    } else {
        b.__active_app_account = email;
        b.__active_account = email;
    }
    saveBindings(b, `[ACTIVE] Active account (${tgt}${shared ? '/shared' : ''}) set to: ${email}`);
    setCatalogTargetEmail(email, tgt);
}

function setCatalogTargetEmail(email, target = 'both') {
    const clean = typeof email === 'string' ? email.trim() : '';
    const now = Date.now();
    if (!clean || clean === 'Primary (Native)' || clean === 'Account' || !isValidBindingEmail(clean)) {
        if (target === 'ide') _catalogTargetOverrides.ide = { email: '', ts: 0 };
        else if (target === 'app') _catalogTargetOverrides.app = { email: '', ts: 0 };
        else {
            _catalogTargetOverrides.app = { email: '', ts: 0 };
            _catalogTargetOverrides.ide = { email: '', ts: 0 };
        }
        return;
    }
    const tgt = (target === 'app' || target === 'ide') ? target : 'both';
    if (tgt === 'ide') {
        _catalogTargetOverrides.ide = { email: clean, ts: now };
    } else if (tgt === 'app') {
        _catalogTargetOverrides.app = { email: clean, ts: now };
    } else {
        _catalogTargetOverrides.app = { email: clean, ts: now };
        _catalogTargetOverrides.ide = { email: clean, ts: now };
    }
}

function getCatalogTargetEmail(target = 'app', maxAgeMs = 10 * 60 * 1000) {
    const tgt = target === 'ide' ? 'ide' : 'app';
    const entry = _catalogTargetOverrides[tgt];
    if (!entry?.email) return '';
    if (maxAgeMs > 0 && (Date.now() - entry.ts) > maxAgeMs) return '';
    return entry.email;
}

function getActiveAccountEmail(accountsMap = {}, target = 'auto') {
    const normalizedMap = Array.isArray(accountsMap)
        ? Object.fromEntries(accountsMap.filter(a => a && a.email).map(a => [a.email.toLowerCase(), a]))
        : (accountsMap || {});
    const hasAccounts = Object.keys(normalizedMap).length > 0;
    const HARD_BLOCKED = new Set(['verify_required', 'tos_violation', 'auth_failed', 'no_license', 'google_blocked']);
    let health = null;
    const isHardBlocked = (acc) => {
        if (!acc) return false;
        if (HARD_BLOCKED.has(acc.license_status)) return true;
        if (acc.tier === 'Verify Required' || acc.tier === 'TOS Disabled' || acc.tier === 'No License' || acc.tier === 'Auth Required' || acc.tier === 'Google Blocked') return true;
        return false;
    };
    const isHealthy = (email) => {
        if (!hasAccounts) return true;
        const acc = normalizedMap[email.toLowerCase()];
        if (!acc) return false;
        if (!health) {
            try { health = require('./accounts.js'); } catch (_) { health = {}; }
        }
        return typeof health.isAccountHealthy === 'function' ? health.isAccountHealthy(acc, normalizedMap) : true;
    };

    const b = getBindings();
    const shared = b.__shared_app_ide !== false;
    let preferred = b.__active_account;
    if (!shared && target === 'ide' && b.__active_ide_account) {
        preferred = b.__active_ide_account;
    } else if (!shared && target === 'app' && b.__active_app_account) {
        preferred = b.__active_app_account;
    }
    if (preferred && preferred !== 'Primary (Native)') {
        if (!hasAccounts) {
            if (target === 'auto' || target === 'app' || shared) _activeAccountEmail = preferred;
            return preferred;
        }
        const pinnedAcc = normalizedMap[preferred.toLowerCase()];
        if (pinnedAcc && !isHardBlocked(pinnedAcc)) {
            const resolved = pinnedAcc.email || preferred;
            if (target === 'auto' || target === 'app' || shared) _activeAccountEmail = resolved;
            return resolved;
        }
    }
    if ((shared || target !== 'ide') && _activeAccountEmail && _activeAccountEmail !== 'Primary (Native)') {
        if (!hasAccounts) return _activeAccountEmail;
        const memAcc = normalizedMap[_activeAccountEmail.toLowerCase()];
        if (memAcc && !isHardBlocked(memAcc) && (!b.__active_account || b.__active_account === 'Primary (Native)')) {
            return _activeAccountEmail;
        }
    }
    for (const [em, acc] of Object.entries(normalizedMap)) {
        if (acc && acc.is_primary && isHealthy(acc.email || em)) {
            _activeAccountEmail = acc.email || em;
            return _activeAccountEmail;
        }
    }
    if (hasAccounts) {
        if (!health) {
            try { health = require('./accounts.js'); } catch (_) { health = {}; }
        }
        if (typeof health.pickHealthyFallbackAccount === 'function') {
            const fallback = health.pickHealthyFallbackAccount(normalizedMap);
            if (fallback) {
                _activeAccountEmail = fallback;
                return _activeAccountEmail;
            }
        }
    }
    return 'Primary (Native)';
}

function setBinding(cascadeId, email = null, model = null) {
    if (!cascadeId) return;
    if (cascadeId === 'default' || cascadeId === '__default__') {
        if (email && email !== 'Primary (Native)') setActiveAccount(email, 'both');
        return;
    }
    ensureAccountsDir();
    const b = getBindings();
    delete b.default;
    delete b.__default__;
    const existing = b[cascadeId] || {};
    const rawExistingEmail = typeof existing === 'object' ? existing.email : existing;
    const existingEmail = isValidBindingEmail(rawExistingEmail) ? rawExistingEmail : '';
    const existingModel = typeof existing === 'object' ? existing.model : '';
    const finalEmail = isValidBindingEmail(email) ? email.trim() : existingEmail;
    const finalModel = (model !== null && model !== undefined && model !== '') ? model : (existingModel || '');
    if (!finalEmail && !finalModel) return;
    b[cascadeId] = { cascade_id: cascadeId, ...(finalEmail ? { email: finalEmail } : {}), model: finalModel, updated_at: new Date().toISOString() };
    saveBindings(b, `[BIND] Chat: ${cascadeId} bound to account: ${finalEmail}${finalModel ? ' | model: ' + finalModel : ''}`);
}

/**
 * Loads a sibling module from the parent directory preferring `.cjs` over `.js`
 * so CommonJS `router/` modules never hit ESM resolution errors when `..` uses `"type": "module"`.
 */
function requireParentCompat(baseName) {
    for (const ext of ['.cjs', '.js']) {
        const candidate = path.join(__dirname, '..', `${baseName}${ext}`);
        if (fs.existsSync(candidate)) return require(candidate);
    }
    return require(path.join(__dirname, '..', `${baseName}.js`));
}

module.exports = {
    get ACCOUNTS_DIR() { return getAccountsDir(); },
    get BINDINGS_FILE() { return getBindingsFile(); },
    get TRAFFIC_LOG() { return getTrafficLog(); },
    getAccountsDir,
    getBindingsFile,
    getTrafficLog,
    ensureAccountsDir,
    logTraffic,
    isValidBindingEmail,
    getBindings,
    saveBindings,
    setBinding,
    setActiveAccount,
    getActiveAccountEmail,
    setCatalogTargetEmail,
    getCatalogTargetEmail,
    isSharedAppIde,
    setSharedAppIde,
    requireParentCompat,
};
