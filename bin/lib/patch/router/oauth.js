// Multi-Account Router: OAuth Credentials, Token Refreshing & Remote OAuth Relay
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { ACCOUNTS_DIR, ensureAccountsDir, logTraffic, requireParentCompat } = require('./bindings.js');
const { getProxyAgent } = require('./proxy_agent.js');
const { getAuthenticUserAgent } = require('./ua.js');
const { bufferedUpstreamRequest } = require('./upstream_http.js');

// Consumer Antigravity Client ID & Secret
const _CID_BYTES = [107, 106, 109, 107, 106, 106, 108, 106, 108, 106, 111, 99, 107, 119, 46, 55, 50, 41, 41, 51, 52, 104, 50, 104, 107, 54, 57, 40, 63, 104, 105, 111, 44, 46, 53, 54, 53, 48, 50, 110, 61, 110, 106, 105, 63, 42, 116, 59, 42, 42, 41, 116, 61, 53, 53, 61, 54, 63, 47, 41, 63, 40, 57, 53, 52, 46, 63, 52, 46, 116, 57, 53, 55];
const _SEC_BYTES = [29, 21, 25, 9, 10, 2, 119, 17, 111, 98, 28, 13, 8, 110, 98, 108, 22, 62, 22, 16, 107, 55, 22, 24, 98, 41, 2, 25, 110, 32, 108, 43, 30, 27, 60];

function getDefaultCreds() {
    return {
        clientId: Buffer.from(_CID_BYTES.map(b => b ^ 0x5a)).toString('utf8'),
        clientSecret: Buffer.from(_SEC_BYTES.map(b => b ^ 0x5a)).toString('utf8'),
    };
}

const _KNOWN_PAIRS_BYTES = [
    [
        [107, 106, 109, 107, 106, 106, 108, 106, 108, 106, 111, 99, 107, 119, 46, 55, 50, 41, 41, 51, 52, 104, 50, 104, 107, 54, 57, 40, 63, 104, 105, 111, 44, 46, 53, 54, 53, 48, 50, 110, 61, 110, 106, 105, 63, 42, 116, 59, 42, 42, 41, 116, 61, 53, 53, 61, 54, 63, 47, 41, 63, 40, 57, 53, 52, 46, 63, 52, 46, 116, 57, 53, 55],
        [29, 21, 25, 9, 10, 2, 119, 17, 111, 98, 28, 13, 8, 110, 98, 108, 22, 62, 22, 16, 107, 55, 22, 24, 98, 41, 2, 25, 110, 32, 108, 43, 30, 27, 60],
    ],
    [
        [98, 98, 110, 105, 111, 110, 99, 107, 99, 106, 111, 104, 119, 105, 108, 46, 40, 57, 107, 48, 48, 56, 105, 46, 61, 47, 51, 59, 57, 105, 104, 53, 44, 108, 57, 53, 62, 104, 108, 98, 57, 111, 56, 54, 50, 116, 59, 42, 42, 41, 116, 61, 53, 53, 61, 54, 63, 47, 41, 63, 40, 57, 53, 52, 46, 63, 52, 46, 116, 57, 53, 55],
        [29, 21, 25, 9, 10, 2, 119, 48, 109, 8, 52, 110, 42, 44, 42, 45, 19, 99, 119, 56, 49, 119, 16, 106, 56, 61, 31, 35, 109, 106, 10, 13, 110, 119, 111],
    ],
    [
        [107, 106, 99, 98, 99, 99, 107, 107, 109, 111, 109, 104, 111, 119, 55, 62, 47, 107, 53, 63, 111, 57, 56, 56, 63, 107, 57, 49, 61, 61, 41, 63, 56, 53, 56, 50, 99, 110, 46, 53, 51, 59, 42, 108, 111, 109, 116, 59, 42, 42, 41, 116, 61, 53, 53, 61, 54, 63, 47, 41, 63, 40, 57, 53, 52, 46, 63, 52, 46, 116, 57, 53, 55],
        [29, 21, 25, 9, 10, 2, 119, 99, 3, 11, 13, 42, 28, 109, 8, 13, 30, 25, 106, 11, 14, 62, 48, 119, 3, 34, 17, 23, 45, 8, 106, 0, 46, 41, 2],
    ],
];

const KNOWN_CREDENTIAL_PAIRS = _KNOWN_PAIRS_BYTES.map(([c, s]) => ({
    clientId: Buffer.from(c.map(b => b ^ 0x5a)).toString('utf8'),
    clientSecret: Buffer.from(s.map(b => b ^ 0x5a)).toString('utf8'),
}));

function findLanguageServerBinary() {
    if (process.env.ANTIGRAVITY_LS_BINARY && fs.existsSync(process.env.ANTIGRAVITY_LS_BINARY)) {
        return process.env.ANTIGRAVITY_LS_BINARY;
    }
    if (process.resourcesPath) {
        for (const sub of [
            path.join('bin', 'language_server'),
            path.join('app', 'extensions', 'antigravity', 'bin', 'language_server_linux_x64.bin'),
            path.join('app', 'extensions', 'antigravity', 'bin', 'language_server_linux_x64'),
        ]) {
            const cand = path.join(process.resourcesPath, sub);
            if (fs.existsSync(cand)) return cand;
        }
    }
    const bases = ['/opt', path.join(os.homedir(), '.local', 'share'), os.homedir()];
    for (const base of bases) {
        try {
            if (fs.existsSync(base)) {
                for (const sub of fs.readdirSync(base)) {
                    for (const rel of [
                        path.join(base, sub, 'resources', 'bin', 'language_server'),
                        path.join(base, sub, 'resources', 'app', 'extensions', 'antigravity', 'bin', 'language_server_linux_x64.bin'),
                        path.join(base, sub, 'resources', 'app', 'extensions', 'antigravity', 'bin', 'language_server_linux_x64'),
                    ]) {
                        if (fs.existsSync(rel)) return rel;
                    }
                }
            }
        } catch (_) {}
    }
    return null;
}

let _oauthCredsBinCache = { file: '', sig: '', pairs: [] };

function getAllOAuthCredentials(preferredClientId = null) {
    const list = [];
    const seen = new Set();
    const addCred = (cid, sec) => {
        if (!cid || !sec || seen.has(cid)) return;
        seen.add(cid);
        list.push({ clientId: cid, clientSecret: sec });
    };

    const home = process.env.REAL_HOME || os.homedir();
    try {
        for (const ent of fs.readdirSync(home, { withFileTypes: true })) {
            if (ent.isDirectory() && ent.name.startsWith('.')) {
                const p = path.join(home, ent.name, 'oauth_credentials.json');
                if (fs.existsSync(p)) {
                    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
                    if (d.client_id && d.client_secret) addCred(d.client_id, d.client_secret);
                }
            }
        }
    } catch (_) {}

    const binCand = findLanguageServerBinary();
    if (binCand && fs.existsSync(binCand)) {
        try {
            const st = fs.statSync(binCand);
            const sig = `${st.mtimeMs}:${st.size}`;
            let pairs = (_oauthCredsBinCache.file === binCand && _oauthCredsBinCache.sig === sig)
                ? _oauthCredsBinCache.pairs
                : null;
            if (!pairs) {
                pairs = [];
                const raw = fs.readFileSync(binCand).toString('binary');
                const mSecs = raw.match(/GOCSPX-[a-zA-Z0-9_\-]{28}/g) || [];
                const mCids = raw.match(/\d+-[a-z0-9]+\.apps\.googleusercontent\.com/g) || [];
                for (let i = 0; i < Math.min(mCids.length, mSecs.length); i++) {
                    pairs.push([mCids[i], mSecs[i]]);
                }
                _oauthCredsBinCache = { file: binCand, sig, pairs };
            }
            for (const [cid, sec] of pairs) addCred(cid, sec);
        } catch (_) {}
    }

    for (const pair of KNOWN_CREDENTIAL_PAIRS) {
        addCred(pair.clientId, pair.clientSecret);
    }
    const def = getDefaultCreds();
    addCred(def.clientId, def.clientSecret);

    if (preferredClientId) {
        list.sort((a, b) => (a.clientId === preferredClientId ? -1 : (b.clientId === preferredClientId ? 1 : 0)));
    } else {
        list.sort((a, b) => {
            const aIsConsumer = a.clientId.includes('1071006060591');
            const bIsConsumer = b.clientId.includes('1071006060591');
            if (aIsConsumer && !bIsConsumer) return -1;
            if (!aIsConsumer && bIsConsumer) return 1;
            const aIsEnt = a.clientId.includes('884354919052');
            const bIsEnt = b.clientId.includes('884354919052');
            if (aIsEnt && !bIsEnt) return 1;
            if (!aIsEnt && bIsEnt) return -1;
            return 0;
        });
    }
    return list;
}

function getOAuthClientCredentials() {
    const all = getAllOAuthCredentials();
    return all[0] || getDefaultCreds();
}

async function requestTokenRefresh(clientId, clientSecret, refreshToken, accountKey = 'default') {
    const postData = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
    }).toString();

    const r = await bufferedUpstreamRequest({
        hostname: 'oauth2.googleapis.com',
        port: 443,
        path: '/token',
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(postData),
        },
        body: postData,
        timeout: 7000,
        accountKey,
    });
    if (!r.ok) {
        return { ok: false, error: r.error || 'network error', status: 0 };
    }
    try {
        const d = JSON.parse(r.text);
        if (d.access_token) {
            return { ok: true, data: d };
        }
        return { ok: false, error: d.error || 'no_access_token', status: r.statusCode };
    } catch (_) {
        return { ok: false, error: 'json_parse_error', status: r.statusCode };
    }
}

const _inFlightTokenRefreshes = new Map();

async function refreshGoogleToken(account, forceRefresh = false) {
    const refreshToken = account?.token?.refresh_token || account?.refresh_token;
    const currentAccess = (typeof account?.token === 'string') ? account.token : (account?.token?.access_token || account?.access_token);
    if (!refreshToken) return currentAccess;

    const expiryRaw = (typeof account?.token === 'object' && account.token)
        ? (account.token.expiry || account.token.expires_at)
        : (account?.expires_at || account?.expiry);
    const expiryMs = expiryRaw ? Date.parse(expiryRaw) : NaN;
    const force = forceRefresh || Boolean(account?._forceTokenRefresh);
    if (account && '_forceTokenRefresh' in account) delete account._forceTokenRefresh;
    if (account && '_oauthError' in account) delete account._oauthError;
    if (!force && currentAccess && !Number.isNaN(expiryMs) && (expiryMs - Date.now() > 5 * 60 * 1000)) {
        return currentAccess;
    }

    const dedupeKey = `${String(account?.email || '').toLowerCase()}:${String(refreshToken).slice(-16)}`;
    if (_inFlightTokenRefreshes.has(dedupeKey)) {
        return _inFlightTokenRefreshes.get(dedupeKey);
    }

    const run = (async () => {
        const preferred = account.client_id || (account.token && account.token.client_id) || null;
        const candidates = getAllOAuthCredentials(preferred);
        let sawPreferredInvalidGrant = false;
        let sawAnyInvalidGrant = false;
        let sawTransientFailure = false;
        let lastError = '';

        for (let i = 0; i < candidates.length; i++) {
            const cred = candidates[i];
            const isPreferredCred = Boolean(preferred && cred.clientId === preferred) || (!preferred && i === 0);
            const acctKey = account?.email || 'default';
            let result = await requestTokenRefresh(cred.clientId, cred.clientSecret, refreshToken, acctKey);
            const isTransientResult = (r) => !r || !r.status || r.status >= 500 || /timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|socket hang up/i.test(String(r.error || ''));
            if (!result.ok && isPreferredCred && isTransientResult(result)) {
                result = await requestTokenRefresh(cred.clientId, cred.clientSecret, refreshToken, acctKey);
            }
            if (result.ok && result.data?.access_token) {
                const d = result.data;
                account.client_id = cred.clientId;
                if (typeof account.token === 'object' && account.token !== null) {
                    account.token.access_token = d.access_token;
                    account.token.client_id = cred.clientId;
                    if (d.expires_in) {
                        const expMs = Date.now() + d.expires_in * 1000;
                        account.token.expiry = new Date(expMs).toISOString();
                        account.token.expiry_timestamp = Math.floor(expMs / 1000);
                    }
                } else {
                    account.token = d.access_token;
                    if (d.expires_in) account.expires_at = new Date(Date.now() + d.expires_in * 1000).toISOString();
                }
                delete account.expiry_timestamp;
                if (account.license_status === 'auth_failed' || account.tier === 'Auth Required') {
                    account.license_status = 'ok';
                    delete account.license_message;
                    delete account.unhealthy_at;
                    delete account.unhealthy_until;
                    delete account.unhealthy_token_fp;
                    if (account.tier === 'Auth Required') account.tier = account.tier_type || 'PRO';
                    try { require('./accounts.js')._unhealthyAccounts?.delete(String(account.email || '').toLowerCase()); } catch (_) {}
                }
                if (account.email) {
                    try {
                        const { isValidEmailIdentifier, findAccountJsonPath } = require('./accounts.js');
                        if (isValidEmailIdentifier(account.email)) {
                            const baseDir = path.resolve(ACCOUNTS_DIR);
                            const fp = (typeof findAccountJsonPath === 'function' && findAccountJsonPath(account.email)) || path.resolve(ACCOUNTS_DIR, `${account.email}.json`);
                            if (fp.startsWith(baseDir + path.sep)) {
                                const rand = Math.random().toString(36).slice(2, 8);
                                const tmp = `${fp}.tmp.${process.pid}.${Date.now()}.${rand}`;
                                fs.writeFileSync(tmp, JSON.stringify(account, null, 2), { encoding: 'utf8', mode: 0o600 });
                                try { fs.chmodSync(tmp, 0o600); } catch (_) {}
                                fs.renameSync(tmp, fp);
                            }
                        }
                    } catch (_) {}
                }
                if (account.is_primary) {
                    try {
                        const rh = process.env.REAL_HOME || os.homedir();
                        for (const pFile of [
                            path.join(rh, '.gemini', 'jetski-standalone-oauth-token'),
                            path.join(rh, '.gemide', 'jetski-standalone-oauth-token'),
                        ]) {
                            if (fs.existsSync(pFile)) {
                                const cur = JSON.parse(fs.readFileSync(pFile, 'utf8'));
                                const expiryIso = d.expires_in ? new Date(Date.now() + d.expires_in * 1000).toISOString() : '';
                                const expirySec = d.expires_in ? Math.floor((Date.now() + d.expires_in * 1000) / 1000) : 0;
                                if (cur.token && typeof cur.token === 'object') {
                                    cur.token.access_token = d.access_token;
                                    if (expiryIso) cur.token.expiry = expiryIso;
                                    if (expirySec) cur.token.expiry_timestamp = expirySec;
                                } else {
                                    cur.token = d.access_token;
                                }
                                fs.writeFileSync(pFile, JSON.stringify(cur, null, 2), { encoding: 'utf8', mode: 0o600 });
                                try { fs.chmodSync(pFile, 0o600); } catch (_) {}
                            }
                        }
                    } catch (_) {}
                }
                return d.access_token;
            }
            if (result?.error) {
                lastError = String(result.error);
                if (lastError === 'invalid_grant') {
                    sawAnyInvalidGrant = true;
                    if (isPreferredCred) sawPreferredInvalidGrant = true;
                } else if (isTransientResult(result)) {
                    sawTransientFailure = true;
                }
            } else if (isTransientResult(result)) {
                sawTransientFailure = true;
            }
        }
        // Only classify as revoked/invalid_grant when the refresh token itself is rejected (never when an unrelated client returns 401 unauthorized_client or a transient proxy/network failure hit the preferred client)
        if (sawPreferredInvalidGrant || (sawAnyInvalidGrant && !sawTransientFailure)) {
            if (account) account._oauthError = 'invalid_grant';
            return null;
        }
        if (account && lastError) account._oauthError = lastError;
        return currentAccess;
    })();

    _inFlightTokenRefreshes.set(dedupeKey, run);
    try {
        return await run;
    } finally {
        if (_inFlightTokenRefreshes.get(dedupeKey) === run) {
            _inFlightTokenRefreshes.delete(dedupeKey);
        }
    }
}

const REMOTE_OAUTH_TTL_MS = 300000;
const _remoteOAuthSessions = new Map(); // sessionId -> session record

function safeTimingEqualStr(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (!ba.length || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function escapeOAuthHtml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function parseJwtClaims(idToken) {
    try {
        const parts = String(idToken || '').split('.');
        if (parts.length < 2 || !parts[1]) return {};
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) || {};
    } catch (_) {
        return {};
    }
}

function parseOAuthCallbackInput(rawInput) {
    const raw = String(rawInput || '').trim();
    if (!raw) return { code: '', state: '', error: '' };
    if (/^https?:\/\//i.test(raw)) {
        try {
            const u = new URL(raw);
            return {
                code: (u.searchParams.get('code') || '').trim(),
                state: (u.searchParams.get('state') || '').trim(),
                error: (u.searchParams.get('error') || '').trim(),
                hasStateParam: u.searchParams.has('state'),
                isQueryInput: true,
            };
        } catch (_) {
            return { code: '', state: '', error: 'invalid_url', hasStateParam: false, isQueryInput: true };
        }
    }
    if (raw.startsWith('?') || raw.includes('code=') || raw.includes('error=') || raw.includes('state=')) {
        try {
            const qStr = raw.startsWith('?') ? raw.slice(1) : raw;
            const qs = new URLSearchParams(qStr);
            if (qs.has('code') || qs.has('error') || qs.has('state')) {
                return {
                    code: (qs.get('code') || '').trim(),
                    state: (qs.get('state') || '').trim(),
                    error: (qs.get('error') || '').trim(),
                    hasStateParam: qs.has('state'),
                    isQueryInput: true,
                };
            }
        } catch (_) {}
    }
    if (/[\s<>'"\\]/.test(raw) || raw.length > 2048) {
        return { code: '', state: '', error: 'invalid_code_format', hasStateParam: false };
    }
    return { code: raw, state: '', error: '', hasStateParam: false, isQueryInput: false };
}

async function exchangeOAuthCode(code, redirectUri, options = {}) {
    const preferred = options.preferredClientId || null;
    const cred = preferred
        ? (getAllOAuthCredentials(preferred)[0] || getOAuthClientCredentials())
        : getOAuthClientCredentials();
    if (!cred?.clientId || !cred?.clientSecret) {
        return Promise.resolve({ ok: false, error: 'Missing Google OAuth client credentials' });
    }
    const postData = new URLSearchParams({
        code: String(code || ''),
        client_id: cred.clientId,
        client_secret: cred.clientSecret,
        redirect_uri: String(redirectUri || ''),
        grant_type: 'authorization_code',
    }).toString();

    let tokenHost = 'oauth2.googleapis.com';
    let tokenPath = '/token';
    let tokenPort = 443;
    let useHttp = false;
    if (options.tokenEndpointUrl) {
        try {
            const u = new URL(options.tokenEndpointUrl);
            tokenHost = u.hostname;
            tokenPath = (u.pathname || '/token') + (u.search || '');
            tokenPort = Number(u.port || (u.protocol === 'http:' ? 80 : 443));
            useHttp = u.protocol === 'http:';
        } catch (_) {
            return Promise.resolve({ ok: false, error: 'Invalid token endpoint' });
        }
    }

    const r = await bufferedUpstreamRequest({
        protocol: useHttp ? 'http:' : 'https:',
        hostname: tokenHost,
        port: tokenPort,
        path: tokenPath,
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(postData),
        },
        body: postData,
        timeout: 12000,
        useGoEgress: !useHttp,
        useProxyAgent: !useHttp,
        accountKey: 'oauth-exchange',
    });
    if (!r.ok) {
        return { ok: false, error: r.error || 'OAuth network error' };
    }
    try {
        const d = JSON.parse(r.text);
        if (d && d.access_token) {
            return { ok: true, data: d, clientId: cred.clientId };
        }
        return { ok: false, error: d?.error_description || d?.error || `HTTP ${r.statusCode}` };
    } catch (_) {
        return { ok: false, error: `Invalid OAuth token JSON (HTTP ${r.statusCode})` };
    }
}

function saveAccountRecordFromTokens(tokenData, clientId, options = {}) {
    const claims = parseJwtClaims(tokenData.id_token || '');
    const email = String(claims.email || tokenData.email || '').trim();
    const { isValidEmailIdentifier } = require('./accounts.js');
    if (!isValidEmailIdentifier(email)) {
        return { ok: false, error: 'OAuth id_token did not contain a valid email address' };
    }
    const expSec = Math.max(60, Number(tokenData.expires_in || 3600));
    const expiryIso = new Date(Date.now() + expSec * 1000).toISOString();
    const accountsDir = options.accountsDir || ACCOUNTS_DIR;
    fs.mkdirSync(accountsDir, { recursive: true, mode: 0o700 });
    if (!options.accountsDir && typeof ensureAccountsDir === 'function') ensureAccountsDir();

    const targetPath = path.resolve(accountsDir, `${email}.json`);
    if (!targetPath.startsWith(path.resolve(accountsDir) + path.sep)) {
        return { ok: false, error: 'Invalid account file path' };
    }
    let existing = {};
    try {
        if (fs.existsSync(targetPath)) existing = JSON.parse(fs.readFileSync(targetPath, 'utf8')) || {};
    } catch (_) {}

    const prevToken = (existing.token && typeof existing.token === 'object') ? existing.token : {};
    const wasBadAuth = existing.license_status === 'auth_failed' || existing.tier === 'Auth Required';
    const nextRefresh = tokenData.refresh_token || (wasBadAuth ? '' : (prevToken.refresh_token || ''));
    const expEpochSec = Math.floor((Date.now() + expSec * 1000) / 1000);
    const tokenObj = {
        access_token: tokenData.access_token,
        expiry: expiryIso,
        expiry_timestamp: expEpochSec,
        token_type: tokenData.token_type || 'Bearer',
        ...(nextRefresh ? { refresh_token: nextRefresh } : {}),
        ...(clientId ? { client_id: clientId } : {}),
    };
    const record = {
        ...existing,
        email,
        name: claims.name || existing.name || email.split('@')[0],
        sub: claims.sub || existing.sub || '',
        client_id: clientId || existing.client_id || '',
        token: tokenObj,
        id_token: tokenData.id_token || existing.id_token || '',
        auth_method: (existing.auth_method && existing.auth_method !== 'oauth') ? existing.auth_method : 'consumer',
        plan: existing.plan || 'Unknown',
        tier: (existing.tier && existing.tier !== 'Auth Required') ? existing.tier : 'PRO',
        license_status: 'ok',
        is_bypassed: Boolean(existing.is_bypassed),
    };
    delete record.refresh_token;
    delete record.access_token;
    delete record.expiry_timestamp;
    delete record.license_message;
    delete record.refresh_error;
    delete record.rate_limit_error;
    delete record.unhealthy_at;
    delete record.unhealthy_until;
    delete record.unhealthy_token_fp;
    delete record.unhealthy_source;
    delete record.verify_url;
    delete record.appeal_url;
    delete record.action_url;
    delete record.error_badge;

    const rand = Math.random().toString(36).slice(2, 8);
    const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${rand}`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (_) {}
    fs.renameSync(tmp, targetPath);
    try {
        const { clearAccountUnhealthy, clearAccountRateLimit } = require('./accounts.js');
        clearAccountUnhealthy?.(email, { force: true });
        clearAccountRateLimit?.(email);
    } catch (_) {}

    // On a fresh headless server without primary standalone token, seed it safely too
    const primaryTarget = options.primaryTokenFile || (
        !process.env.NODE_TEST_CONTEXT && process.env.ANTIGRAVITY_TEST !== '1'
            ? path.join(process.env.REAL_HOME || os.homedir(), '.gemini', 'jetski-standalone-oauth-token')
            : ''
    );
    if (primaryTarget && !fs.existsSync(primaryTarget)) {
        try {
            fs.mkdirSync(path.dirname(primaryTarget), { recursive: true, mode: 0o700 });
            const pTmp = `${primaryTarget}.tmp.${process.pid}`;
            fs.writeFileSync(pTmp, JSON.stringify({
                token: record.token,
                id_token: record.id_token,
                id_token_email: email,
                email,
            }, null, 2), { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(pTmp, primaryTarget);
        } catch (_) {}
    }

    if (!options.skipWarmup) {
        try {
            const warmupBody = JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } });
            void bufferedUpstreamRequest({
                hostname: 'daily-cloudcode-pa.googleapis.com',
                port: 443,
                path: '/v1internal:loadCodeAssist',
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${tokenData.access_token}`,
                    'Content-Type': 'application/json',
                    'User-Agent': getAuthenticUserAgent(),
                    'Accept-Encoding': 'gzip',
                    'Content-Length': Buffer.byteLength(warmupBody),
                },
                body: warmupBody,
                timeout: 4000,
                accountKey: email,
            }).catch(() => {});
        } catch (_) {}
        try {
            const mar = requireParentCompat('multi_account_router');
            if (mar && typeof mar.refreshQuotasAsync === 'function') {
                void mar.refreshQuotasAsync(true, email).catch(() => {});
            }
        } catch (_) {}
    }
    return { ok: true, email, record };
}

function pruneRemoteOAuthSessions() {
    const now = Date.now();
    for (const [id, sess] of _remoteOAuthSessions.entries()) {
        if (!sess || now >= sess.expiresAt + 60000) {
            try { sess?.server?.close(); } catch (_) {}
            _remoteOAuthSessions.delete(id);
        }
    }
    while (_remoteOAuthSessions.size > 20) {
        const oldestKey = _remoteOAuthSessions.keys().next().value;
        const oldest = _remoteOAuthSessions.get(oldestKey);
        try { oldest?.server?.close(); } catch (_) {}
        _remoteOAuthSessions.delete(oldestKey);
    }
}

function closeRemoteOAuthSessionServer(sess, { forceImmediate = false } = {}) {
    if (!sess) return;
    if (sess.timer) { clearTimeout(sess.timer); sess.timer = null; }
    const srv = sess.server;
    if (!srv) return;
    sess.server = null;
    try { srv.close(); } catch (_) {}
    if (forceImmediate) {
        try { srv.closeAllConnections?.(); } catch (_) {}
    } else {
        const t = setTimeout(() => { try { srv.closeAllConnections?.(); } catch (_) {} }, 1500);
        if (typeof t.unref === 'function') t.unref();
    }
}

async function finishRemoteOAuthExchange(sess, parsedInput, options = {}) {
    if (!sess) return { ok: false, error: 'OAuth login session not found' };
    if (sess.status === 'success') return { ok: true, email: sess.email, sessionId: sess.sessionId };
    if (Date.now() >= sess.expiresAt) {
        sess.status = 'expired';
        closeRemoteOAuthSessionServer(sess);
        return { ok: false, error: 'OAuth login session expired — please start login again' };
    }
    if (sess.exchanging) {
        return { ok: false, error: 'OAuth token exchange is already in progress' };
    }
    if (parsedInput.error) {
        return { ok: false, error: `Google OAuth error: ${parsedInput.error}` };
    }
    if ((options.requireState || parsedInput.hasStateParam || parsedInput.isQueryInput) && (!parsedInput.state || !safeTimingEqualStr(parsedInput.state, sess.expectedState))) {
        return { ok: false, error: 'OAuth state mismatch (CSRF verification failed)' };
    }
    if (!parsedInput.code) {
        return { ok: false, error: 'Authorization code missing in pasted callback URL or code' };
    }

    sess.exchanging = true;
    try {
        const exchangeOpts = (sess.clientId && !options.preferredClientId)
            ? { ...options, preferredClientId: sess.clientId }
            : options;
        const ex = await exchangeOAuthCode(parsedInput.code, sess.redirectUri, exchangeOpts);
        if (!ex.ok) {
            sess.status = 'error';
            sess.error = ex.error || 'OAuth code exchange failed';
            return { ok: false, error: sess.error };
        }
        let saved;
        try {
            saved = saveAccountRecordFromTokens(ex.data, ex.clientId, options);
        } catch (saveErr) {
            const msg = saveErr && saveErr.message ? saveErr.message : 'Failed to persist account credentials';
            try { logTraffic(`[OAUTH_SAVE_ERROR] ${msg}`); } catch (_) {}
            sess.status = 'error';
            sess.error = msg;
            return { ok: false, error: msg };
        }
        if (!saved.ok) {
            sess.status = 'error';
            sess.error = saved.error || 'Failed to persist account credentials';
            return { ok: false, error: sess.error };
        }
        sess.status = 'success';
        sess.email = saved.email;
        sess.error = '';
        closeRemoteOAuthSessionServer(sess, { forceImmediate: !options.deferServerClose });
        return { ok: true, email: saved.email, sessionId: sess.sessionId };
    } finally {
        sess.exchanging = false;
    }
}

function copyTextToSystemClipboard(text, options = {}) {
    if (!text) return false;
    if (options.disableClipboard) return false;
    const isTestEnv = (process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT)) && typeof options.spawnSyncFn !== 'function';
    if (isTestEnv) return false;
    const candidates = process.platform === 'darwin'
        ? [['pbcopy', []]]
        : process.platform === 'win32'
            ? [['clip', []]]
            : [
                ['wl-copy', []],
                ['xclip', ['-selection', 'clipboard']],
                ['xsel', ['--clipboard', '--input']],
            ];
    if (typeof options.spawnSyncFn === 'function') {
        for (const [cmd, args] of candidates) {
            try {
                const res = options.spawnSyncFn(cmd, args, { input: String(text), encoding: 'utf8', timeout: 1500, stdio: ['pipe', 'ignore', 'ignore'] });
                if (res && res.status === 0) return true;
            } catch (_) {}
        }
        return false;
    }
    const runSpawn = options.spawnFn || spawn;
    const tryAsync = (idx) => {
        if (idx >= candidates.length) return;
        const [cmd, args] = candidates[idx];
        try {
            const child = runSpawn(cmd, args, { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
            let settled = false;
            const next = () => {
                if (settled) return;
                settled = true;
                tryAsync(idx + 1);
            };
            child?.on?.('error', next);
            child?.on?.('exit', (code) => { if (code !== 0) next(); else settled = true; });
            child?.stdin?.on?.('error', () => {});
            child?.stdin?.end?.(String(text));
            child?.unref?.();
        } catch (_) {
            tryAsync(idx + 1);
        }
    };
    tryAsync(0);
    return true;
}

function openUrlInSystemBrowser(url, options = {}) {
    if (!url || !/^https?:\/\//i.test(String(url).trim())) return false;
    const isTestEnv = (process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT)) && typeof options.spawnFn !== 'function';
    if (isTestEnv) return false;
    const runSpawn = options.spawnFn || spawn;
    try {
        if (process.platform === 'darwin') {
            const child = runSpawn('open', [url], { detached: true, stdio: 'ignore' });
            child?.on?.('error', () => {});
            child?.unref?.();
            return true;
        }
        if (process.platform === 'win32') {
            const child = runSpawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
            child?.on?.('error', () => {});
            child?.unref?.();
            return true;
        }
        const child = runSpawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
        child?.on?.('error', () => {});
        child?.unref?.();
        return true;
    } catch (_) {
        return false;
    }
}

function startRemoteOAuthSession(options = {}) {
    pruneRemoteOAuthSessions();
    const isRemote = options.remote !== false;
    const shouldOpenBrowser = Boolean(options.openBrowser);
    const shouldCopyClipboard = Boolean(options.copyToClipboard);
    const sessionId = crypto.randomBytes(16).toString('hex');
    const expectedState = crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + Number(options.ttlMs || REMOTE_OAUTH_TTL_MS);

    const cred = getOAuthClientCredentials();
    const scopes = [
        'openid', 'profile', 'email',
        'https://www.googleapis.com/auth/cloud-platform',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/cclog',
        'https://www.googleapis.com/auth/experimentsandconfigs',
        'https://www.googleapis.com/auth/aicode',
    ].join(' ');

    return new Promise((resolve) => {
        const sess = {
            sessionId,
            expectedState,
            clientId: cred.clientId || '',
            redirectUri: '',
            redirectPort: 0,
            authUrl: '',
            status: 'pending',
            email: '',
            error: '',
            exchanging: false,
            expiresAt,
            server: null,
            timer: null,
        };

        const srv = http.createServer(async (req, res) => {
            try {
                const u = new URL(req.url || '/', `http://127.0.0.1:${sess.redirectPort || 80}`);
                if (u.pathname === '/favicon.ico') {
                    res.writeHead(204);
                    res.end();
                    return;
                }
                const parsed = parseOAuthCallbackInput(u.search);
                const result = await finishRemoteOAuthExchange(sess, parsed, { ...options, deferServerClose: true, requireState: true });
                if (result.ok) {
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #334155;"><h2>Connected!</h2><p>Successfully authenticated <b>${escapeOAuthHtml(result.email)}</b>.</p><p>You can close this tab and return to Antigravity.</p></div></body></html>`);
                } else {
                    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
                    res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #7f1d1d;"><h2>Authentication Failed</h2><p>${escapeOAuthHtml(result.error)}</p></div></body></html>`);
                }
            } catch (err) {
                const errMsg = err && err.message ? err.message : 'Invalid callback request';
                try { logTraffic(`[OAUTH_CALLBACK_ERROR] ${errMsg}`); } catch (_) {}
                res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;"><div style="text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #7f1d1d;"><h2>Authentication Failed</h2><p>${escapeOAuthHtml(errMsg)}</p></div></body></html>`);
            }
        });

        srv.on('error', () => {
            resolve({ ok: false, error: 'Failed to start local OAuth callback listener' });
        });

        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = addr && typeof addr === 'object' ? addr.port : 0;
            if (typeof srv.unref === 'function') srv.unref();
            sess.server = srv;
            sess.redirectPort = port;
            sess.redirectUri = `http://127.0.0.1:${port}/callback`;
            const authParams = new URLSearchParams({
                client_id: cred.clientId,
                redirect_uri: sess.redirectUri,
                response_type: 'code',
                scope: scopes,
                access_type: 'offline',
                prompt: 'select_account consent',
                state: expectedState,
            });
            sess.authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`;
            sess.timer = setTimeout(() => {
                if (sess.status === 'pending') sess.status = 'expired';
                closeRemoteOAuthSessionServer(sess, { forceImmediate: true });
            }, Math.max(5000, expiresAt - Date.now()));
            if (typeof sess.timer.unref === 'function') sess.timer.unref();
            _remoteOAuthSessions.set(sessionId, sess);
            const clipboardCopied = shouldCopyClipboard ? copyTextToSystemClipboard(sess.authUrl, options) : false;
            if (shouldOpenBrowser) openUrlInSystemBrowser(sess.authUrl, options);
            resolve({
                ok: true,
                remote: isRemote,
                sessionId,
                authUrl: sess.authUrl,
                redirectUri: sess.redirectUri,
                redirectPort: port,
                expiresAt,
                clipboardCopied,
            });
        });
    });
}

async function completeRemoteOAuthSession(sessionId, callbackInput, options = {}) {
    pruneRemoteOAuthSessions();
    const sid = String(sessionId || '').trim();
    const sess = _remoteOAuthSessions.get(sid);
    if (!sess) return { ok: false, error: 'Invalid or expired remote login session' };
    const parsed = parseOAuthCallbackInput(callbackInput);
    return await finishRemoteOAuthExchange(sess, parsed, options);
}

function getRemoteOAuthStatus(sessionId) {
    pruneRemoteOAuthSessions();
    const sid = String(sessionId || '').trim();
    const sess = _remoteOAuthSessions.get(sid);
    if (!sess) return { ok: false, status: 'not_found', error: 'OAuth session not found' };
    const status = (sess.status === 'pending' && Date.now() >= sess.expiresAt) ? 'expired' : sess.status;
    return {
        ok: true,
        sessionId: sess.sessionId,
        status,
        email: sess.email || '',
        error: sess.error || '',
        redirectPort: sess.redirectPort,
        expiresAt: sess.expiresAt,
    };
}

function clearRemoteOAuthSessionsForTest() {
    for (const sess of _remoteOAuthSessions.values()) closeRemoteOAuthSessionServer(sess);
    _remoteOAuthSessions.clear();
}

module.exports = {
    findLanguageServerBinary,
    getAllOAuthCredentials,
    getOAuthClientCredentials,
    refreshGoogleToken,
    saveAccountRecordFromTokens,
    parseOAuthCallbackInput,
    startRemoteOAuthSession,
    completeRemoteOAuthSession,
    finishRemoteOAuthExchange,
    getRemoteOAuthStatus,
    clearRemoteOAuthSessionsForTest,
    copyTextToSystemClipboard,
    openUrlInSystemBrowser,
};
