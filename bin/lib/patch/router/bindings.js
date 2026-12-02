// Multi-Account Router: Cascade & Active Account Bindings Repository
const fs = require('fs');
const path = require('path');
const os = require('os');

const ACCOUNTS_DIR = process.env.ANTIGRAVITY_ACCOUNTS_DIR ||
    path.join(process.env.REAL_HOME || os.homedir(), '.config', 'antigravity', 'accounts');
const BINDINGS_FILE = path.join(ACCOUNTS_DIR, 'bindings.json');
const TRAFFIC_LOG = path.join(ACCOUNTS_DIR, 'traffic.log');

let _activeAccountEmail = null;

function ensureAccountsDir() {
    try {
        if (!fs.existsSync(ACCOUNTS_DIR)) fs.mkdirSync(ACCOUNTS_DIR, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(ACCOUNTS_DIR, 0o700); } catch (_) {}
    } catch (_) {}
}

function logTraffic(message) {
    try {
        ensureAccountsDir();
        fs.appendFileSync(TRAFFIC_LOG, `[${new Date().toISOString()}] ${message}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (_) {}
}

function getBindings() {
    try {
        if (fs.existsSync(BINDINGS_FILE)) {
            return JSON.parse(fs.readFileSync(BINDINGS_FILE, 'utf8'));
        }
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
        const tmp = BINDINGS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(b, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch (_) {}
        fs.renameSync(tmp, BINDINGS_FILE);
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
        const tmp = BINDINGS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(b, null, 2), { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch (_) {}
        fs.renameSync(tmp, BINDINGS_FILE);
        logTraffic(`[BIND] Chat: ${cascadeId} bound to account: ${finalEmail}${finalModel ? ' | model: ' + finalModel : ''}`);
    } catch (e) {
        console.error('[MultiAccountRouter] Failed to write bindings:', e.message);
    }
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
};
