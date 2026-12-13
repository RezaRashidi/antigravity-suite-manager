'use strict';
/**
 * Share gateway, experiments, live usage, error log, and UI bundle API routes.
 */
const fs = require('fs');
const path = require('path');
const { requireParentCompat } = require('./bindings.js');
const { loadAllAccounts, sanitizeAccountForClient } = require('./accounts.js');

function handleUsageAndShareRoutes(req, res, url, bodyStr) {
    if (url.startsWith('/api/share')) {
        try {
            const sgPath = path.join(__dirname, 'share_gateway.js');
            if (!fs.existsSync(sgPath)) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'LAN Share patch module is not installed' }));
                return true;
            }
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
            const expPath = path.join(__dirname, 'experiments.js');
            if (!fs.existsSync(expPath)) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'Experiments patch module is not installed' }));
                return true;
            }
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
        (async () => {
            try {
                const { searchAllTranscriptsAsync } = require('./usage_live.js');
                const u = new URL(url, 'http://127.0.0.1');
                const q = u.searchParams.get('q') || '';
                const limit = Math.min(50, Math.max(1, Number(u.searchParams.get('limit') || 25)));
                const out = await searchAllTranscriptsAsync(q, limit);
                if (!res.headersSent) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(out));
                }
            } catch (err) {
                if (!res.headersSent) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err && err.message ? err.message : 'search error' }));
                }
            }
        })();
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
            const b = path.join(__dirname, '..');
            const pathsList = [
                path.join(b, 'ui', 'styles.css'),
                path.join(b, 'ui', 'flyout.js'),
                path.join(b, 'ui', 'mount.js'),
                path.join(b, 'ui', 'vpn_banner.js'),
                path.join(b, 'multi_account_ui.js'),
            ];
            const { BUNDLE_SPECS, loadUiSource } = require('../ui_parts_loader.js');
            const stampParts = pathsList.map((p) => {
                try { const st = fs.statSync(p); return `${st.mtimeMs}:${st.size}`; } catch (_) { return '0'; }
            });
            try {
                const spec = BUNDLE_SPECS && BUNDLE_SPECS.multi_account_ui;
                if (spec && spec.partsRel) {
                    const partsDir = path.join(b, spec.partsRel);
                    if (fs.existsSync(partsDir) && fs.statSync(partsDir).isDirectory()) {
                        for (const f of fs.readdirSync(partsDir).filter((x) => x.endsWith('.js') && !x.startsWith('.')).sort()) {
                            const pst = fs.statSync(path.join(partsDir, f));
                            stampParts.push(`${f}:${pst.mtimeMs}:${pst.size}`);
                        }
                    }
                }
            } catch (_) {}
            const stamp = stampParts.join('|');
            if (!handleUsageAndShareRoutes._uiBundleCache || handleUsageAndShareRoutes._uiBundleCache.stamp !== stamp) {
                const css = fs.readFileSync(pathsList[0], 'utf8');
                const fly = fs.readFileSync(pathsList[1], 'utf8');
                const mnt = fs.readFileSync(pathsList[2], 'utf8');
                const vpn = fs.existsSync(pathsList[3]) ? fs.readFileSync(pathsList[3], 'utf8') : '';
                const ui = loadUiSource(pathsList[4]);
                const out = `(()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s);})();\n${fly}\n${mnt}\n${vpn}\n${ui}`;
                handleUsageAndShareRoutes._uiBundleCache = { stamp, out };
            }
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end(handleUsageAndShareRoutes._uiBundleCache.out);
        } catch (e) { if (!res.headersSent) { res.writeHead(500); res.end('// Bundle error'); } }
        return true;
    }

    return false;
}

module.exports = { handleUsageAndShareRoutes };
