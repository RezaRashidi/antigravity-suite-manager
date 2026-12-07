// Multi-Account Router: Cascade & Active Account Bindings Repository
const fs = require('fs');
const path = require('path');
const os = require('os');

const ACCOUNTS_DIR = process.env.ANTIGRAVITY_ACCOUNTS_DIR ||
    path.join(process.env.REAL_HOME || os.homedir(), '.config', 'antigravity', 'accounts');
const BINDINGS_FILE = path.join(ACCOUNTS_DIR, 'bindings.json');
const TRAFFIC_LOG = path.join(ACCOUNTS_DIR, 'traffic.log');

let _activeAccountEmail = null;
let _ensuredDirPath = null;
let _bindingsCache = { file: null, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
let _trafficWriteCount = 0;
const TRAFFIC_LOG_MAX_BYTES = 2 * 1024 * 1024;

function ensureAccountsDir() {
    if (_ensuredDirPath === ACCOUNTS_DIR && fs.existsSync(ACCOUNTS_DIR)) return;
    try {
        if (!fs.existsSync(ACCOUNTS_DIR)) fs.mkdirSync(ACCOUNTS_DIR, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(ACCOUNTS_DIR, 0o700); } catch (_) {}
        _ensuredDirPath = ACCOUNTS_DIR;
    } catch (_) {}
}

function logTraffic(message) {
    try {
        ensureAccountsDir();
        _trafficWriteCount++;
        if (_trafficWriteCount === 1 || (_trafficWriteCount % 50) === 0) {
            try {
                const st = fs.statSync(TRAFFIC_LOG);
                if (st.size >= TRAFFIC_LOG_MAX_BYTES) {
                    try { fs.renameSync(TRAFFIC_LOG, `${TRAFFIC_LOG}.1`); } catch (_) {}
                }
            } catch (_) {}
        }
        fs.appendFileSync(TRAFFIC_LOG, `[${new Date().toISOString()}] ${message}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}
}

function getBindings() {
    try {
        if (!fs.existsSync(BINDINGS_FILE)) {
            _bindingsCache = { file: BINDINGS_FILE, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
            return {};
        }
        const st = fs.statSync(BINDINGS_FILE);
        if (
            _bindingsCache.data &&
            _bindingsCache.file === BINDINGS_FILE &&
            _bindingsCache.mtimeMs === st.mtimeMs &&
            _bindingsCache.ctimeMs === st.ctimeMs &&
            _bindingsCache.size === st.size
        ) {
            return { ..._bindingsCache.data };
        }
        const parsed = JSON.parse(fs.readFileSync(BINDINGS_FILE, 'utf8'));
        const clean = (parsed && typeof parsed === 'object') ? parsed : {};
        _bindingsCache = { file: BINDINGS_FILE, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, data: clean };
        return { ...clean };
    } catch (_) {}
    return {};
}

function setActiveAccount(email) {
    if (!email || email === 'Primary (Native)') return;
    _activeAccountEmail = email;
    ensureAccountsDir();
    const b = getBindings();
    b.__active_account = email;
    try {
        const tmp = `${BINDINGS_FILE}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(b, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch (_) {}
        fs.renameSync(tmp, BINDINGS_FILE);
        _bindingsCache = { file: BINDINGS_FILE, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
        logTraffic(`[ACTIVE] Active account set to: ${email}`);
    } catch (_) {}
}

function getActiveAccountEmail(accountsMap = {}) {
    const normalizedMap = Array.isArray(accountsMap)
        ? Object.fromEntries(accountsMap.filter(a => a && a.email).map(a => [a.email.toLowerCase(), a]))
        : (accountsMap || {});
    const hasAccounts = Object.keys(normalizedMap).length > 0;
    let health = null;
    const isHealthy = (email) => {
        if (!hasAccounts) return true;
        const acc = normalizedMap[email.toLowerCase()];
        if (!acc) return false;
        if (!health) {
            try { health = require('./accounts.js'); } catch (_) { health = {}; }
        }
        return typeof health.isAccountHealthy === 'function' ? health.isAccountHealthy(acc, normalizedMap) : true;
    };

    if (_activeAccountEmail && _activeAccountEmail !== 'Primary (Native)') {
        if (!hasAccounts || isHealthy(_activeAccountEmail)) {
            return _activeAccountEmail;
        }
    }
    const b = getBindings();
    if (b.__active_account && b.__active_account !== 'Primary (Native)') {
        if (!hasAccounts || isHealthy(b.__active_account)) {
            _activeAccountEmail = b.__active_account;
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
    ensureAccountsDir();
    const b = getBindings();
    const existing = b[cascadeId] || {};
    const existingEmail = typeof existing === 'object' ? existing.email : existing;
    const existingModel = typeof existing === 'object' ? existing.model : '';
    const finalEmail = (email && email !== 'Primary (Native)')
        ? email
        : ((existingEmail && existingEmail !== 'Primary (Native)') ? existingEmail : (email || ''));
    const finalModel = (model !== null && model !== undefined && model !== '') ? model : (existingModel || '');
    b[cascadeId] = { cascade_id: cascadeId, email: finalEmail, model: finalModel, updated_at: new Date().toISOString() };
    if ((cascadeId === '__default__' || cascadeId === 'default') && finalEmail && finalEmail !== 'Primary (Native)') {
        b.__active_account = finalEmail;
        _activeAccountEmail = finalEmail;
    }
    try {
        const tmp = `${BINDINGS_FILE}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(b, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch (_) {}
        fs.renameSync(tmp, BINDINGS_FILE);
        _bindingsCache = { file: BINDINGS_FILE, mtimeMs: -1, ctimeMs: -1, size: -1, data: null };
        logTraffic(`[BIND] Chat: ${cascadeId} bound to account: ${finalEmail}${finalModel ? ' | model: ' + finalModel : ''}`);
    } catch (e) {
        console.error('[MultiAccountRouter] Failed to write bindings:', e.message);
    }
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
    ACCOUNTS_DIR,
    BINDINGS_FILE,
    TRAFFIC_LOG,
    ensureAccountsDir,
    logTraffic,
    getBindings,
    setBinding,
    setActiveAccount,
    getActiveAccountEmail,
    requireParentCompat,
};
