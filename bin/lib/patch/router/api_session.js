'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GLOBAL_KEY = '__agyRouterSessionState';

function getState() {
    if (!globalThis[GLOBAL_KEY]) {
        globalThis[GLOBAL_KEY] = {
            sessionToken: '',
            internalGatewayToken: '',
            ownerServer: null,
            port: 0,
        };
    }
    return globalThis[GLOBAL_KEY];
}

function resolveConfigDir() {
    const cfg = String(process.env.ANTIGRAVITY_CONFIG_DIR || '').trim();
    if (cfg) return cfg;
    const rh = String(process.env.REAL_HOME || os.homedir()).trim();
    return path.join(rh, '.config', 'antigravity');
}

function getSessionFilePath() {
    return path.join(resolveConfigDir(), 'router_session.json');
}

function timingSafeEqualStr(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    if (!sa || !sb) return false;
    const ba = Buffer.from(sa, 'utf8');
    const bb = Buffer.from(sb, 'utf8');
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function readTokenFromDisk() {
    try {
        const fp = getSessionFilePath();
        if (!fs.existsSync(fp)) return '';
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        return typeof parsed?.token === 'string' ? parsed.token.trim() : '';
    } catch (_) {
        return '';
    }
}

function writeSessionFileAtomic(token, port) {
    try {
        const fp = getSessionFilePath();
        const dir = path.dirname(fp);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(dir, 0o700); } catch (_) {}
        const tmp = `${fp}.${process.pid}.tmp`;
        const payload = JSON.stringify({
            token,
            port: Number(port || 0),
            pid: process.pid,
            updatedAt: Date.now(),
        }, null, 2) + '\n';
        fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, fp);
    } catch (_) {}
}

function initRouterSessionToken(port, opts = {}, ownerServer = null) {
    const st = getState();
    const explicit = String(opts.sessionToken || '').trim();
    const envTok = String(process.env.AGY_SESSION_TOKEN || '').trim();
    const tok = explicit || st.sessionToken || envTok || crypto.randomBytes(32).toString('hex');
    st.sessionToken = tok;
    st.port = Number(port || st.port || 41999) || 41999;
    if (ownerServer) st.ownerServer = ownerServer;
    if (!st.internalGatewayToken) {
        st.internalGatewayToken = crypto.randomBytes(32).toString('hex');
    }
    if (!opts.skipSessionFile) {
        writeSessionFileAtomic(tok, st.port);
    }
    return tok;
}

function clearRouterSessionIfOwner(ownerServer) {
    const st = getState();
    if (ownerServer && st.ownerServer === ownerServer) {
        st.sessionToken = '';
        st.ownerServer = null;
    }
}

function getRouterSessionToken() {
    const st = getState();
    if (st.sessionToken) return st.sessionToken;
    const envTok = String(process.env.AGY_SESSION_TOKEN || '').trim();
    if (envTok) return envTok;
    return readTokenFromDisk();
}

function getInternalGatewayToken() {
    const st = getState();
    if (!st.internalGatewayToken) {
        st.internalGatewayToken = crypto.randomBytes(32).toString('hex');
    }
    return st.internalGatewayToken;
}

function hasActiveSessionToken() {
    const st = getState();
    return Boolean(st.sessionToken || String(process.env.AGY_SESSION_TOKEN || '').trim());
}

function isSessionAuthorized(req) {
    if (!hasActiveSessionToken()) return true;
    const headers = req?.headers || {};
    const expected = getRouterSessionToken();
    const provided = String(headers['x-agy-session-token'] || headers['x-turbo-token'] || '').trim();
    if (provided && expected && timingSafeEqualStr(provided, expected)) {
        return true;
    }
    if (String(headers['x-agy-remote-gateway'] || '') === '1') {
        const gwTok = String(headers['x-agy-gateway-internal'] || '').trim();
        if (gwTok && timingSafeEqualStr(gwTok, getInternalGatewayToken())) {
            return true;
        }
    }
    return false;
}

function buildRendererSessionBootstrapJS(routerPort) {
    const tok = getRouterSessionToken();
    if (!tok) return '';
    const portNum = Number(routerPort || process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
    return `(() => {
    try {
        window.__ANTIGRAVITY_SESSION_TOKEN = ${JSON.stringify(tok)};
        if (!window.__agySessionFetchWrapped && typeof window.fetch === 'function') {
            window.__agySessionFetchWrapped = true;
            const origFetch = window.fetch.bind(window);
            window.fetch = function(input, init) {
                try {
                    const rawUrl = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');
                    const u = new URL(rawUrl, (window.location && window.location.href) || 'http://127.0.0.1:${portNum}');
                    const host = (u.hostname || '').toLowerCase();
                    const expectedPort = String(new URL(window.__AGY_ROUTER_HOST__ || 'http://127.0.0.1:${portNum}').port || '${portNum}');
                    const curPort = u.port || (u.protocol === 'https:' ? '443' : '80');
                    if ((host === '127.0.0.1' || host === 'localhost') && curPort === expectedPort && u.pathname.startsWith('/api/') && window.__ANTIGRAVITY_SESSION_TOKEN) {
                        const nextInit = init ? { ...init } : {};
                        const baseHeaders = nextInit.headers || (input && typeof input === 'object' && input.headers ? input.headers : undefined);
                        const hdrs = new Headers(baseHeaders);
                        if (!hdrs.has('X-Agy-Session-Token')) hdrs.set('X-Agy-Session-Token', window.__ANTIGRAVITY_SESSION_TOKEN);
                        nextInit.headers = hdrs;
                        return origFetch(input, nextInit);
                    }
                } catch (_) {}
                return origFetch(input, init);
            };
        }
    } catch (_) {}
})();`;
}

module.exports = {
    initRouterSessionToken,
    clearRouterSessionIfOwner,
    getRouterSessionToken,
    getInternalGatewayToken,
    hasActiveSessionToken,
    isSessionAuthorized,
    buildRendererSessionBootstrapJS,
    getSessionFilePath,
};
