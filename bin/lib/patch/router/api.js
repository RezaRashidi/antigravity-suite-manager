// Multi-Account Router: Web API and In-Chat Remote Control Interceptor
const { getBindings, setBinding, setActiveAccount, getActiveAccountEmail, logTraffic } = require('./bindings.js');
const { loadAllAccounts, isAccountHealthy, pickHealthyFallbackAccount } = require('./accounts.js');
for (const _sub of ['./api_usage.js', './api_accounts.js', './api_providers.js']) {
    try { delete require.cache[require.resolve(_sub)]; } catch (_) {}
}
const { handleUsageAndShareRoutes } = require('./api_usage.js');
const { handleAccountRoutes } = require('./api_accounts.js');
const { handleProviderRoutes } = require('./api_providers.js');

function getAppRestartHook() {
    try {
        const ls = require('../languageServer.js');
        if (typeof ls.restartLanguageServer === 'function') return ls.restartLanguageServer;
    } catch (_) {}
    return null;
}

function isLocalLsLive() {
    try { return Boolean(require('./ls_rpc.js').discoverLocalLanguageServer()); } catch (_) { return false; }
}

let _lsRefreshPromise = null;
let _lsRefreshLastAt = 0;

async function refreshLsAvailableModelsIfLive(force = false) {
    const now = Date.now();
    if (!force && _lsRefreshPromise) return _lsRefreshPromise;
    if (!force && (now - _lsRefreshLastAt) < 350) return true;
    const lsRpc = require('./ls_rpc.js');
    if (!lsRpc.discoverLocalLanguageServer()) return false;
    const p = Promise.race([
        lsRpc.callLanguageServerRpc('GetAvailableModels', { forceRefresh: true }, { timeoutMs: 4500 }),
        new Promise((resolve) => setTimeout(() => resolve({ ok: false }), 4200)),
    ]).then((r) => {
        const ok = Boolean(r && r.ok);
        if (ok) _lsRefreshLastAt = Date.now();
        return ok;
    }).catch(() => false).finally(() => {
        if (_lsRefreshPromise === p) _lsRefreshPromise = null;
    });
    _lsRefreshPromise = p;
    return p;
}

function isAllowedOrigin(origin) {
    if (!origin) return true;
    const o = String(origin).trim();
    if (!o || o.toLowerCase() === 'null') return false;
    return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(o)
        || /^vscode-(?:file|webview):\/\//i.test(o)
        || /^app:\/\//i.test(o);
}

function isOriginRequestBlocked(req) {
    const headers = req && req.headers ? req.headers : {};
    const origin = headers.origin || headers.Origin || '';
    if (origin && !isAllowedOrigin(origin)) return true;
    const secFetchSite = String(headers['sec-fetch-site'] || '').toLowerCase();
    if (secFetchSite === 'cross-site' && (!origin || !isAllowedOrigin(origin))) return true;
    return false;
}

function applyCorsHeaders(req, res) {
    const headers = req && req.headers ? req.headers : {};
    const origin = headers.origin || headers.Origin || '';
    if (origin && isAllowedOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
}

function handleApiRequest(req, res, bodyStr) {
    const url = req.url || '';
    if (!url.startsWith('/api/multi-account') && !url.startsWith('/api/experiments') && !url.startsWith('/api/usage') && !url.startsWith('/api/share') && !url.startsWith('/api/updater') && !url.startsWith('/api/turbo') && url !== '/ui_bundle.js') return false;
    if (isOriginRequestBlocked(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
        return true;
    }
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }

    if (url.startsWith('/api/turbo/')) {
        return require('./turbo_api.js').handleTurboApiRequest(req, res, bodyStr);
    }

    const reqPathOnly = String(url || '').split('?')[0];
    const isAdminHostRoute = reqPathOnly === '/api/multi-account/proxy-config'
        || reqPathOnly === '/api/multi-account/proxy-test'
        || reqPathOnly === '/api/multi-account/proxy-scan'
        || reqPathOnly === '/api/multi-account/remove'
        || reqPathOnly === '/api/multi-account/add-provider'
        || reqPathOnly === '/api/multi-account/native-gemini-key'
        || reqPathOnly === '/api/multi-account/provider-context'
        || reqPathOnly === '/api/multi-account/ls-restart'
        || reqPathOnly === '/api/multi-account/set-primary'
        || reqPathOnly === '/api/multi-account/reorder'
        || reqPathOnly === '/api/multi-account/set-shared'
        || reqPathOnly === '/api/multi-account/errors'
        || reqPathOnly.startsWith('/api/multi-account/codex-')
        || reqPathOnly.startsWith('/api/multi-account/login')
        || reqPathOnly === '/api/usage/audit'
        || reqPathOnly === '/api/usage/search'
        || (reqPathOnly === '/api/multi-account/failover-policy' && req.method === 'POST')
        || (reqPathOnly.startsWith('/api/experiments') && req.method === 'POST');
    if (isAdminHostRoute && req.headers?.['x-agy-remote-gateway'] === '1' && req.headers?.['x-agy-share-scope'] !== 'server') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Host administration route requires Server Mode session or direct local access' }));
        return true;
    }

    if (url.startsWith('/api/updater')) {
        try {
            const ra = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
            const isLoop = !ra || ra === '127.0.0.1' || ra === '::1';
            if (!isLoop || req.headers?.['x-agy-remote-gateway'] === '1' || req.headers?.['x-agy-remote-client'] === '1') {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Loopback access required' }));
                return true;
            }
            const updater = require('./updater.js');
            const u = new URL(url, 'http://127.0.0.1');
            const qTarget = u.searchParams.get('target') === 'ide' ? 'ide' : 'app';
            if (u.pathname === '/api/updater/check' && req.method === 'GET') {
                const force = u.searchParams.get('force') === '1' || u.searchParams.get('force') === 'true';
                updater.checkForUpdates({ target: qTarget, force }).then((out) => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(out));
                }).catch((err) => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'check failed' }));
                });
                return true;
            }
            if (u.pathname === '/api/updater/status' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(updater.readUpdaterStatus(qTarget)));
                return true;
            }
            if (u.pathname === '/api/updater/apply' && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = updater.triggerDetachedUpdate({
                    target: payload?.target === 'ide' ? 'ide' : 'app',
                    mode: payload?.mode === 'patches' ? 'patches' : 'full',
                    installDir: payload?.installDir || '',
                    force: Boolean(payload?.force),
                });
                res.writeHead(out.ok ? 200 : 409, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'updater api error' }));
            return true;
        }
    }

    if (handleUsageAndShareRoutes(req, res, url, bodyStr)) return true;
    if (url.startsWith('/api/multi-account/proxy-status') && req.method === 'GET') {
        try {
            const pd = require('./proxy_discovery.js');
            const st = pd.getProxyStatus();
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(st));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'proxy status error' }));
        }
        return true;
    }
    if (url === '/api/multi-account/proxy-scan' && req.method === 'POST') {
        const pd = require('./proxy_discovery.js');
        let opts = {};
        try { opts = bodyStr ? JSON.parse(bodyStr) : {}; } catch (_) {}
        pd.scanAndSelectWorkingProxy({
            allowDirect: opts.allowDirect !== false,
            includeSystem: true,
            switchToAuto: opts.switchToAuto !== false,
            endpointUrl: opts.endpointUrl,
            extraCandidates: Array.isArray(opts.extraCandidates) ? opts.extraCandidates : undefined,
        }).then((out) => {
            if (out.ok) {
                try { void require('./telemetry.js').forceRefreshLanguageServerQuota().catch(() => {}); } catch (_) {}
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...out, status: pd.getProxyStatus() }));
        }).catch((err) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'proxy scan failed' }));
        });
        return true;
    }
    if (url === '/api/multi-account/proxy-test' && req.method === 'POST') {
        try {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const pa = require('./proxy_agent.js');
            const pd = require('./proxy_discovery.js');
            const mode = String(payload.mode || 'socks5').toLowerCase();
            let testUrl = null;
            if (mode !== 'direct' && mode !== 'tun') {
                testUrl = payload.url
                    ? pa.normalizeProxyUrl(payload.url, mode === 'socks5' ? 'socks5' : 'http')
                    : pa.buildUrlFromConfig({
                        mode: mode === 'http' || mode === 'https' ? 'http' : 'socks5',
                        protocol: payload.protocol || (mode === 'https' ? 'https' : mode),
                        host: payload.host || '127.0.0.1',
                        port: Number(payload.port || 0),
                        username: payload.username || '',
                        password: payload.password || '',
                    });
                if (!testUrl) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Invalid proxy host, port, or URL' }));
                    return true;
                }
            }
            pd.probeAntigravityEndpoint(testUrl, {
                endpointUrl: payload.endpointUrl,
                timeoutMs: Number(payload.timeoutMs || 4000) || 4000,
            }).then((out) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err?.message || 'probe failed' }));
            });
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad json' }));
        }
        return true;
    }
    if (url === '/api/multi-account/proxy-config' && req.method === 'POST') {
        try {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const pa = require('./proxy_agent.js');
            const pd = require('./proxy_discovery.js');
            const mode = String(payload.mode || 'auto').toLowerCase();
            if (!['auto', 'http', 'socks5', 'direct', 'tun'].includes(mode)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Unsupported proxy mode' }));
                return true;
            }
            const curCfg = pa.readProxyConfig();
            const nextPatch = {
                mode,
                protocol: String(payload.protocol || (mode === 'socks5' ? 'socks5' : 'http')).toLowerCase(),
                host: String(payload.host !== undefined ? payload.host : (curCfg.host || '127.0.0.1')).trim(),
                port: Number(payload.port !== undefined ? payload.port : (curCfg.port || 1080)) || 1080,
                username: payload.username !== undefined ? String(payload.username) : (curCfg.username || ''),
                password: payload.password !== undefined ? String(payload.password) : (curCfg.password || ''),
                url: payload.url !== undefined ? String(payload.url).trim() : '',
            };
            if (mode === 'http' || mode === 'socks5') {
                const checkUrl = pa.buildUrlFromConfig(nextPatch);
                if (!checkUrl) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Invalid host/port or URL for selected proxy mode' }));
                    return true;
                }
            }
            if (mode === 'auto') pa.setAutoDiscoveredProxyUrl(null);
            pa.writeProxyConfig(nextPatch);
            const scanPromise = mode === 'auto'
                ? pd.scanAndSelectWorkingProxy({ allowDirect: true, includeSystem: true, endpointUrl: payload.endpointUrl })
                : pd.probeAntigravityEndpoint(pa.buildUrlFromConfig(nextPatch), { endpointUrl: payload.endpointUrl }).then((r) => {
                    pd.recordUpstreamOutcome({ statusCode: r.statusCode, errorMsg: r.error, bodyStr: r.blocked403 ? 'location forbidden' : '' });
                    return r;
                });
            scanPromise.then((probeRes) => {
                if (probeRes?.ok) {
                    try { void require('./telemetry.js').forceRefreshLanguageServerQuota().catch(() => {}); } catch (_) {}
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, probeResult: probeRes, status: pd.getProxyStatus() }));
            }).catch((err) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, probeResult: { ok: false, error: err?.message }, status: pd.getProxyStatus() }));
            });
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad json' }));
        }
        return true;
    }
    const helpers = { getAppRestartHook, isLocalLsLive, refreshLsAvailableModelsIfLive };
    if (handleAccountRoutes(req, res, url, bodyStr, helpers)) return true;
    if (handleProviderRoutes(req, res, url, bodyStr, helpers)) return true;
    return false;
}

function tryInterceptCommand(req, res, bodyStr, cascadeId) {
    if (!req.url.includes('streamGenerateContent')) return false;
    let text = '';
    try {
        const parsed = JSON.parse(bodyStr);
        for (const p of parsed?.contents?.[0]?.parts || []) if (p.text) text += p.text;
    } catch (_) {}
    const cmd = text.trim();
    if (!cmd.startsWith('/accounts') && !cmd.startsWith('/switch') && !cmd.startsWith('/whoami')) return false;

    const accountsMap = loadAllAccounts(), accounts = Object.values(accountsMap), bindings = getBindings();
    const curEmail = (cascadeId && bindings[cascadeId]?.email) || getActiveAccountEmail(accountsMap) || 'Primary (Native)';
    let reply = '';

    if (cmd.startsWith('/switch')) {
        const arg = cmd.replace('/switch', '').trim();
        const target = accounts.find((a, i) => String(i + 1) === arg || (a.email && a.email.toLowerCase().includes(arg.toLowerCase())));
        if (target) {
            if (!isAccountHealthy(target, accountsMap) && pickHealthyFallbackAccount(accountsMap)) {
                reply = `⚠️ Account \`${target.email}\` is unhealthy (\`${target.license_status || 'unhealthy'}\`) and cannot be selected.`;
                logTraffic(`[REMOTE_CMD] Blocked /switch to unhealthy account [${target.email}]`);
            } else {
                setBinding(cascadeId, target.email);
                if (!cascadeId || cascadeId === '__default__' || cascadeId === 'default' || cascadeId.startsWith('draft_') || cascadeId.startsWith('chat_')) setActiveAccount(target.email);
                reply = `✓ **Switched conversation to:** \`${target.email}\`\n\nAll subsequent messages in this session will use this account.`;
                logTraffic(`[REMOTE_CMD] Switched cascade [${cascadeId}] to [${target.email}]`);
            }
        } else { reply = `❌ Account not found for: \`${arg}\`\n\nType \`/accounts\` to view available accounts.`; }
    } else {
        reply = `### 👤 Antigravity Accounts (Remote Control)\n\n**Current Chat Bound To:** \`${curEmail}\`\n\n**Available Accounts:**\n` +
            accounts.map((a, i) => `${i + 1}. **${a.email.split('@')[0]}** (\`${a.email}\`)${a.email.toLowerCase() === curEmail.toLowerCase() ? ' *(Current)*' : ''}`).join('\n') +
            `\n\n*To switch account, send:* \`/switch <number or email>\``;
    }

    const sse = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: reply }] }, finishReason: 'STOP' }] })}\n\ndata: [DONE]\n\n`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.end(sse);
    return true;
}

module.exports = { handleApiRequest, tryInterceptCommand, isAllowedOrigin, isOriginRequestBlocked };
