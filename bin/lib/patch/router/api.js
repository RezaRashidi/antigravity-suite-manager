// Multi-Account Router: Web API and In-Chat Remote Control Interceptor
const { getBindings, setBinding, setActiveAccount, getActiveAccountEmail, isSharedAppIde, setSharedAppIde, logTraffic, requireParentCompat } = require('./bindings.js');
const { loadAllAccounts, isAccountHealthy, pickHealthyFallbackAccount, isValidEmailIdentifier, sanitizeAccountForClient } = require('./accounts.js');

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

    if (url.startsWith('/api/updater')) {
        try {
            const ra = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
            const isLoop = !ra || ra === '127.0.0.1' || ra === '::1';
            if (!isLoop || req.headers?.['x-agy-remote-client'] === '1') {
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

    if (url.startsWith('/api/share')) {
        try {
            const sg = require('./share_gateway.js');
            if (url.startsWith('/api/share/list') && req.method === 'GET') {
                let cid = '', activeCid = '';
                try {
                    const u = new URL(url, 'http://127.0.0.1');
                    cid = u.searchParams.get('cascadeId') || '';
                    activeCid = u.searchParams.get('activeCascadeId') || '';
                } catch (_) {}
                const mar = requireParentCompat('multi_account_router');
                const rawAccs = mar.loadAllAccountsWithQuotasSync ? mar.loadAllAccountsWithQuotasSync() : Object.values(loadAllAccounts());
                const accounts = rawAccs.map(sanitizeAccountForClient).map((a) => ({
                    email: a.email,
                    tier: a.tier_type || a.tier || 'PRO',
                    is_primary: Boolean(a.is_primary),
                }));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ...sg.listShares(cid, { activeCascadeId: activeCid }), server: sg.getServerConfig(), accounts }));
                return true;
            }
            if (url.startsWith('/api/share/create') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = sg.createShare(payload);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
            if (url.startsWith('/api/share/update') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = sg.updateShare(payload.token, payload);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
            if (url.startsWith('/api/share/revoke') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = sg.revokeShare(payload.token);
                res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
            if (url.startsWith('/api/share/ports') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = sg.updateModePorts(payload);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
            if (url.startsWith('/api/share/server/config') && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, server: sg.getServerConfig(), counts: sg.listShares().counts }));
                return true;
            }
            if (url.startsWith('/api/share/server/update') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = sg.updateServerConfig(payload);
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
            if (url.startsWith('/api/share/server/revoke-sessions') && req.method === 'POST') {
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const out = sg.revokeAllServerSessions({}, payload.sessionKey || '');
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
                return true;
            }
            if (url.startsWith('/api/share/register-ls') && req.method === 'POST') {
                const ra = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
                const isLoop = ra === '127.0.0.1' || ra === '::1';
                const hasBrowserHdr = Boolean(req.headers.origin || req.headers.Origin || req.headers.referer || req.headers['sec-fetch-site']);
                if (!isLoop || hasBrowserHdr) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
                    return true;
                }
                const payload = bodyStr ? JSON.parse(bodyStr) : {};
                const ok = sg.setBridgeLsAuth(payload);
                res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok }));
                return true;
            }
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'share api error' }));
            return true;
        }
    }

    if (url.startsWith('/api/experiments')) {
        try {
            const exp = require('./experiments.js');
            if (req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(exp.getPublicExperimentsPayload()));
                return true;
            }
            if (req.method === 'POST') {
                const patch = bodyStr ? JSON.parse(bodyStr) : {};
                const payload = exp.writeExperimentsPatch(patch);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, ...payload }));
                return true;
            }
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'experiments error' }));
            return true;
        }
    }

    if (url.startsWith('/api/usage/pricing')) {
        try {
            const pricing = require('./pricing.js');
            let refresh = false;
            try { refresh = new URL(url, 'http://127.0.0.1').searchParams.get('refresh') === '1'; } catch (_) {}
            if (refresh) void pricing.triggerBackgroundRefresh(true);
            else void pricing.triggerBackgroundRefresh(false);
            const data = pricing.readCachedPrices();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ source: data.source, fetchedAt: data.fetchedAt, table: pricing.buildCompactTable(data), models: data.models }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err && err.message ? err.message : 'pricing error' }));
        }
        return true;
    }

    if (url.startsWith('/api/usage/active')) {
        try {
            const { getActiveCascadeUsage } = require('./usage_live.js');
            const pricing = require('./pricing.js');
            void pricing.triggerBackgroundRefresh(false);
            let cascadeId = null;
            try { cascadeId = new URL(url, 'http://127.0.0.1').searchParams.get('cascadeId'); } catch (_) {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(getActiveCascadeUsage(cascadeId)));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err && err.message ? err.message : 'usage error' }));
        }
        return true;
    }

    if (url.startsWith('/api/usage/dashboard')) {
        try {
            const { getMultiAccountDashboard } = require('./usage_live.js');
            const pricing = require('./pricing.js');
            void pricing.triggerBackgroundRefresh(false);
            const u = new URL(url, 'http://127.0.0.1');
            const range = u.searchParams.get('range') || '7d';
            const account = u.searchParams.get('account') || 'all';
            const from = u.searchParams.get('from') || '';
            const to = u.searchParams.get('to') || '';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(getMultiAccountDashboard({ range, account, from, to })));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err && err.message ? err.message : 'dashboard error' }));
        }
        return true;
    }

    if (url.startsWith('/api/usage/search')) {
        try {
            const { searchAllTranscripts } = require('./usage_live.js');
            const u = new URL(url, 'http://127.0.0.1');
            const q = u.searchParams.get('q') || '';
            const limit = Math.min(50, Math.max(1, Number(u.searchParams.get('limit') || 25)));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(searchAllTranscripts(q, limit)));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err && err.message ? err.message : 'search error' }));
        }
        return true;
    }

    if (url.startsWith('/api/usage/abort-stream') && req.method === 'POST') {
        try {
            const { abortActiveStream } = require('./server.js');
            const parsed = bodyStr ? JSON.parse(bodyStr) : {};
            const cid = parsed && typeof parsed.cascadeId === 'string' ? parsed.cascadeId.trim() : '';
            const out = abortActiveStream(cid || null);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out));
        } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'abort error' }));
        }
        return true;
    }

    if (url.startsWith('/api/usage/audit')) {
        try {
            const { getSessionAudit } = require('./usage_live.js');
            const u = new URL(url, 'http://127.0.0.1');
            const cid = u.searchParams.get('cascadeId') || '';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(getSessionAudit(cid)));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: err && err.message ? err.message : 'audit error' }));
        }
        return true;
    }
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
                try { require('./telemetry.js').forceRefreshLanguageServerQuota(); } catch (_) {}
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
                    try { require('./telemetry.js').forceRefreshLanguageServerQuota(); } catch (_) {}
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
    if (url.startsWith('/api/multi-account/events') && req.method === 'GET') {
        try {
            const q = new URL(url, 'http://localhost').searchParams;
            const el = require('./error_logger.js');
            const since = Number(q.get('since') || 0) || 0;
            const out = el.getRouterUiEvents(since);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true, ...out }));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'events error' }));
        }
        return true;
    }
    if (url.startsWith('/api/multi-account/errors') && req.method === 'GET') {
        try {
            const q = new URL(url, 'http://localhost').searchParams;
            const el = require('./error_logger.js');
            const out = el.readRecentErrors({
                errorId: q.get('errorId') || q.get('id') || '',
                search: q.get('search') || q.get('q') || '',
                model: q.get('model') || '',
                category: q.get('category') || '',
                limit: Number(q.get('limit') || 100) || 100,
            });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(out));
        } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'error log read failed' }));
        }
        return true;
    }
    if (req.url === '/ui_bundle.js' || req.url === '/api/multi-account/bundle.js') {
        try {
            const fs = require('fs'), path = require('path'), b = path.join(__dirname, '..');
            const css = fs.readFileSync(path.join(b, 'ui', 'styles.css'), 'utf8'), fly = fs.readFileSync(path.join(b, 'ui', 'flyout.js'), 'utf8');
            const mnt = fs.readFileSync(path.join(b, 'ui', 'mount.js'), 'utf8'), vpn = fs.existsSync(path.join(b, 'ui', 'vpn_banner.js')) ? fs.readFileSync(path.join(b, 'ui', 'vpn_banner.js'), 'utf8') : '', ui = fs.readFileSync(path.join(b, 'multi_account_ui.js'), 'utf8');
            const out = `(()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s);})();\n${fly}\n${mnt}\n${vpn}\n${ui}`;
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end(out);
        } catch (e) { res.writeHead(500); res.end('// Bundle error'); }
        return true;
    }
    if (req.url.startsWith('/api/multi-account/state')) {
        const mar = requireParentCompat('multi_account_router');
        let wantsRefresh = false, wantsWait = false, wantsForce = false, targetEmail = null;
        try {
            const u = new URL(req.url, 'http://127.0.0.1');
            wantsRefresh = u.searchParams.has('refresh');
            wantsWait = u.searchParams.get('wait') === '1';
            wantsForce = u.searchParams.get('force') === '1';
            targetEmail = u.searchParams.get('email') || null;
        } catch (_) {
            wantsRefresh = req.url.includes('refresh');
            wantsWait = req.url.includes('wait=1');
            wantsForce = req.url.includes('force=1');
        }
        if (wantsRefresh && wantsWait) {
            const waitTimeoutMs = targetEmail ? 7500 : 4500;
            Promise.race([mar.refreshQuotasAsync(wantsForce, targetEmail), new Promise(r => setTimeout(r, waitTimeoutMs))])
                .catch(() => {})
                .finally(() => {
                    const rawAccs = mar.loadAllAccountsWithQuotasSync();
                    const accounts = rawAccs.map(sanitizeAccountForClient), bindings = getBindings();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        accounts,
                        bindings,
                        shared_app_ide: isSharedAppIde(),
                        active_default: getActiveAccountEmail(rawAccs, 'app'),
                        active_app: getActiveAccountEmail(rawAccs, 'app'),
                        active_ide: getActiveAccountEmail(rawAccs, 'ide'),
                    }));
                });
            return true;
        }
        if (wantsRefresh) mar.refreshQuotasAsync(wantsForce, targetEmail).catch(() => {});
        const rawAccs = mar.loadAllAccountsWithQuotasSync();
        const accounts = rawAccs.map(sanitizeAccountForClient), bindings = getBindings();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            accounts,
            bindings,
            shared_app_ide: isSharedAppIde(),
            active_default: getActiveAccountEmail(rawAccs, 'app'),
            active_app: getActiveAccountEmail(rawAccs, 'app'),
            active_ide: getActiveAccountEmail(rawAccs, 'ide'),
        }));
        return true;
    }
    const getSwitchedAccountSummary = (email) => {
        if (!email) return null;
        try {
            const mar = requireParentCompat('multi_account_router');
            const list = typeof mar?.loadAllAccountsWithQuotasSync === 'function'
                ? mar.loadAllAccountsWithQuotasSync()
                : Object.values(loadAllAccounts());
            const found = list.find(a => a && a.email && a.email.toLowerCase() === String(email).toLowerCase());
            if (found && (!found.quotas || !found.quotas.length) && typeof mar?.refreshQuotasAsync === 'function') {
                void mar.refreshQuotasAsync(false, found.email);
            }
            return found ? sanitizeAccountForClient(found) : null;
        } catch (_) {
            return null;
        }
    };
    if (req.url === '/api/multi-account/bind' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            let switchedAccount = null;
            let otherStreaming = false;
            if (data.cascadeId && data.email) {
                const accounts = loadAllAccounts();
                const acc = accounts[data.email.toLowerCase()];
                const fallback = pickHealthyFallbackAccount(accounts);
                if (acc && !isAccountHealthy(acc, accounts) && fallback && !data.force) {
                    logTraffic(`[BIND_SKIP] Ignored bind to unhealthy account [${data.email}] (${acc.license_status || 'unhealthy'})`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        ok: false,
                        skipped: true,
                        unhealthy: true,
                        reason: acc.license_status || 'unhealthy',
                        message: acc.license_message || acc.license_status || 'Account unhealthy',
                        active_account: getActiveAccountEmail(accounts),
                    }));
                    return true;
                }
                setBinding(data.cascadeId, data.email, data.model || null);
                const s = require('./server.js');
                const isDraftTarget = !data.cascadeId || data.cascadeId === 'default' || data.cascadeId === '__default__' || String(data.cascadeId).startsWith('draft_') || String(data.cascadeId).startsWith('chat_');
                otherStreaming = Boolean(s.hasOtherActiveGenStream && s.hasOtherActiveGenStream(data.cascadeId));
                if (isDraftTarget || data.setGlobalActive === true) {
                    setActiveAccount(data.email);
                } else if (data.rememberDefault === true && !otherStreaming) {
                    setActiveAccount(data.email, 'app');
                }
                if (s.setLastCascadeId && !otherStreaming) {
                    s.setLastCascadeId(data.cascadeId, data.email);
                }
                try { require('./telemetry.js').forceRefreshLanguageServerQuota(); } catch (_) {}
                switchedAccount = getSwitchedAccountSummary(data.email);
            }
            const accountsAfter = loadAllAccounts();
            const activeDefAfter = getActiveAccountEmail(accountsAfter, 'app');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                account: switchedAccount,
                active_default: activeDefAfter,
                active_default_skipped: Boolean(data.rememberDefault && otherStreaming),
            }));
        } catch (_) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        return true;
    }
    if (req.url === '/api/multi-account/set-active' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            const targetScope = (data.target === 'app' || data.target === 'ide') ? data.target : 'both';
            let skipped = false, skipReason = null;
            if (data.email) {
                const accounts = loadAllAccounts();
                const acc = accounts[data.email.toLowerCase()];
                if (!acc || isAccountHealthy(acc, accounts) || !pickHealthyFallbackAccount(accounts)) {
                    setActiveAccount(data.email, targetScope);
                } else {
                    skipped = true;
                    skipReason = acc.license_status || 'unhealthy';
                    logTraffic(`[ACTIVE_SKIP] Ignored set-active for unhealthy account [${data.email}]`);
                }
            }
            if (data.cascadeId && !skipped) {
                if (data.model) {
                    setBinding(data.cascadeId, data.email, data.model);
                }
                const s = require('./server.js');
                if (s.setLastCascadeId && (!s.hasOtherActiveGenStream || !s.hasOtherActiveGenStream(data.cascadeId))) {
                    s.setLastCascadeId(data.cascadeId, data.email);
                }
            }
            let switchedAccount = null;
            if (!skipped) {
                try { require('./telemetry.js').forceRefreshLanguageServerQuota(); } catch (_) {}
                switchedAccount = getSwitchedAccountSummary(data.email);
            }
            const accountsNow = loadAllAccounts();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(skipped ? { ok: false, skipped: true, unhealthy: true, reason: skipReason } : {
                ok: true,
                account: switchedAccount,
                shared_app_ide: isSharedAppIde(),
                active_default: getActiveAccountEmail(accountsNow, 'app'),
                active_app: getActiveAccountEmail(accountsNow, 'app'),
                active_ide: getActiveAccountEmail(accountsNow, 'ide'),
            }));
        } catch (_) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        return true;
    }
    if (req.url === '/api/multi-account/set-shared' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            const shared = setSharedAppIde(Boolean(data.shared));
            const accountsNow = loadAllAccounts();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                shared_app_ide: shared,
                active_default: getActiveAccountEmail(accountsNow, 'app'),
                active_app: getActiveAccountEmail(accountsNow, 'app'),
                active_ide: getActiveAccountEmail(accountsNow, 'ide'),
            }));
        } catch (_) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        return true;
    }
    if (req.url === '/api/multi-account/smart-switch' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            const targetScope = (data.target === 'app' || data.target === 'ide') ? data.target : 'both';
            const accounts = loadAllAccounts();
            const prevEmail = getActiveAccountEmail(accounts, targetScope === 'ide' ? 'ide' : 'app');
            const picked = pickHealthyFallbackAccount(accounts, [], null, data.model || null);
            if (!picked) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'No healthy account with remaining quota available' }));
                return true;
            }
            setActiveAccount(picked, targetScope);
            try { require('./telemetry.js').forceRefreshLanguageServerQuota(); } catch (_) {}
            try {
                const { recordRouterUiEvent } = require('./error_logger.js');
                if (typeof recordRouterUiEvent === 'function' && picked !== prevEmail) {
                    recordRouterUiEvent({ type: 'failover', fromAccount: prevEmail, toAccount: picked, reason: 'smart_switch' });
                }
            } catch (_) {}
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                email: picked,
                from: prevEmail,
                shared_app_ide: isSharedAppIde(),
                active_default: getActiveAccountEmail(accounts, 'app'),
                active_app: getActiveAccountEmail(accounts, 'app'),
                active_ide: getActiveAccountEmail(accounts, 'ide'),
            }));
        } catch (_) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        return true;
    }
    if (req.url === '/api/multi-account/set-primary' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            if (data.email) {
                const { setPrimaryAccount } = require('./accounts.js');
                setPrimaryAccount(data.email);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
        } catch (_) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        return true;
    }
    if (req.url === '/api/multi-account/reorder' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr || '{}');
            if (!Array.isArray(data.order)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'order array required' }));
                return true;
            }
            const mar = requireParentCompat('multi_account_router');
            const order = mar.setAccountOrder
                ? mar.setAccountOrder(data.order)
                : require('./accounts.js').setAccountOrder(data.order);
            const accounts = mar.loadAllAccountsWithQuotasSync().map(sanitizeAccountForClient);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, order, accounts }));
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad json' }));
        }
        return true;
    }
    if (req.url === '/api/multi-account/remove' && req.method === 'POST') {
        try {
            const data = JSON.parse(bodyStr);
            if (!isValidEmailIdentifier(data.email)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'invalid email' }));
                return true;
            }
            requireParentCompat('multi_account_router').removeAccount?.(data.email);
            res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
        } catch (_) { res.writeHead(400); res.end(JSON.stringify({ error: 'bad json' })); }
        return true;
    }
    if (req.url === '/api/multi-account/login' && req.method === 'POST') {
        let payload = {};
        try { payload = bodyStr ? JSON.parse(bodyStr) : {}; } catch (_) {}
        const wantsRemote = payload?.remote === true || (payload?.remote !== false && req.headers?.['x-agy-remote-client'] === '1');
        const wantsUrl = wantsRemote || payload?.copyUrl === true || payload?.returnUrl === true;
        if (wantsUrl) {
            const oauth = require('./oauth.js');
            oauth.startRemoteOAuthSession({
                remote: wantsRemote,
                openBrowser: !wantsRemote,
                copyToClipboard: true,
            }).then((out) => {
                res.writeHead(out.ok ? 200 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'login init failed' }));
            });
            return true;
        }
        try {
            const oauth = require('./oauth.js');
            oauth.startRemoteOAuthSession({ openBrowser: true, copyToClipboard: true }).then((out) => {
                res.writeHead(out.ok ? 200 : 500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
            }).catch((err) => {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'login init failed' }));
            });
        } catch (_) { res.writeHead(500); res.end(JSON.stringify({ error: 'login init failed' })); }
        return true;
    }
    if (req.url.startsWith('/api/multi-account/login-status') && req.method === 'GET') {
        try {
            const u = new URL(req.url, 'http://127.0.0.1');
            const sid = u.searchParams.get('sessionId') || '';
            const out = require('./oauth.js').getRemoteOAuthStatus(sid);
            res.writeHead(out.ok ? 200 : 404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out));
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad request' }));
        }
        return true;
    }
    if (req.url === '/api/multi-account/login-complete' && req.method === 'POST') {
        try {
            const payload = bodyStr ? JSON.parse(bodyStr) : {};
            const oauth = require('./oauth.js');
            oauth.completeRemoteOAuthSession(payload.sessionId, payload.callbackInput || payload.url || payload.code).then((out) => {
                res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(out));
            }).catch((err) => {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'oauth complete error' }));
            });
        } catch (_) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad json' }));
        }
        return true;
    }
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
