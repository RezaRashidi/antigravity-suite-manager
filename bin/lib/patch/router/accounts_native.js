'use strict';
/**
 * Native Antigravity IDE/App token discovery: token files, SQLite state.vscdb, protobuf, and keyring.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

let _keyringCache = { key: '', at: 0, raw: null, inflight: null };

function findTurboBinaryPath(rh) {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const cands = [
        process.env.ANTIGRAVITY_TURBO_BIN,
        path.join(rh, '.config', 'antigravity', 'bin', 'antigravity-turbo' + ext),
        path.join(rh, '.local', 'bin', 'antigravity-turbo' + ext),
        path.join(os.homedir(), '.local', 'bin', 'antigravity-turbo' + ext),
    ].filter(Boolean);
    for (const c of cands) {
        try {
            if (fs.existsSync(c)) return c;
        } catch (_) {}
    }
    return '';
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

function refreshKeyringTokenAsync(rh) {
    if (_keyringCache.inflight) return _keyringCache.inflight;
    if (process.platform === 'win32') return Promise.resolve(null);
    const unavailablePath = path.join(rh, '.gemini', 'cache', 'antigravity-keyring-unavailable');
    try {
        if (fs.existsSync(unavailablePath)) return Promise.resolve(null);
    } catch (_) {}
    const turboBin = findTurboBinaryPath(rh);
    if (!turboBin) return Promise.resolve(null);
    const env = { ...process.env, REAL_HOME: rh };
    const p = new Promise((resolve) => {
        try {
            execFile(turboBin, ['keyring', 'get-token'], { env, timeout: 2000, encoding: 'utf8', windowsHide: true }, (err, stdout) => {
                const raw = !err && stdout ? stdout.trim() : '';
                if (raw && raw.startsWith('{')) {
                    try {
                        const targetPath = path.join(rh, '.gemini', 'jetski-standalone-oauth-token');
                        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
                        if (!fs.existsSync(targetPath)) {
                            fs.writeFileSync(targetPath, raw, { encoding: 'utf8', mode: 0o600 });
                        }
                        if (fs.existsSync(unavailablePath)) fs.unlinkSync(unavailablePath);
                    } catch (_) {}
                    _keyringCache = { key: rh, at: Date.now(), raw, inflight: null };
                    return resolve(raw);
                }
                if (!err && !raw) {
                    try {
                        const cacheDir = path.dirname(unavailablePath);
                        fs.mkdirSync(cacheDir, { recursive: true });
                        if (!fs.existsSync(unavailablePath)) fs.writeFileSync(unavailablePath, '', 'utf8');
                    } catch (_) {}
                }
                _keyringCache = { key: rh, at: Date.now(), raw: _keyringCache.key === rh ? _keyringCache.raw : null, inflight: null };
                resolve(null);
            });
        } catch (_) {
            _keyringCache.inflight = null;
            resolve(null);
        }
    });
    _keyringCache.inflight = p;
    return p;
}

function readTokenFromKeyring() {
    if (process.env.ANTIGRAVITY_TEST || process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1') return null;
    if (process.platform === 'win32') return null;
    const rh = process.env.REAL_HOME || os.homedir();
    const now = Date.now();
    if (_keyringCache.key === rh && (now - _keyringCache.at) < 60000) {
        return _keyringCache.raw;
    }
    void refreshKeyringTokenAsync(rh);
    return _keyringCache.key === rh ? _keyringCache.raw : null;
}

module.exports = {
    findPrimaryTokenFiles,
    decodeUnifiedOAuthProtobuf,
    findNativeVscdbFiles,
    readAccountsFromVscdb,
    readTokenFromKeyring,
};
