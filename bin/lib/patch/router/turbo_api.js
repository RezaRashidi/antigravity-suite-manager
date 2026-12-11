'use strict';

/**
 * Antigravity Turbo In-App / In-IDE HTTP API handler (/api/turbo/*).
 * Delegates heavy native operations (ASAR patching, checksums, shortcuts,
 * upstream release discovery, self-update, detached install/downgrade) to `antigravity-turbo`.
 */

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { findTurboBinary, getRealHome } = require('./turbo_bin.js');

function execTurboJson(args, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const bin = findTurboBinary();
        if (!bin) {
            reject(new Error('antigravity-turbo binary not found'));
            return;
        }
        execFile(bin, args, {
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, REAL_HOME: getRealHome() },
        }, (err, stdout, stderr) => {
            if (err) {
                reject(new Error((stderr && stderr.trim()) || err.message || 'turbo command failed'));
                return;
            }
            const trimmed = String(stdout || '').trim();
            if (!trimmed) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(trimmed));
            } catch (_) {
                resolve({ raw: trimmed });
            }
        });
    });
}

function sendJson(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
}

function isLoopbackRequest(req) {
    const ra = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    const isLoop = !ra || ra === '127.0.0.1' || ra === '::1';
    return isLoop && req.headers?.['x-agy-remote-client'] !== '1';
}

const ALLOWED_PATCH_IDS = new Set(['models', 'rtl', 'selector', 'experiments', 'fork', 'open_ide', 'context_cost', 'share', 'window_bounds', 'auto_updater']);

function findSuiteScript() {
    const rh = getRealHome();
    const cands = [
        process.env.ANTIGRAVITY_SUITE_DIR ? path.join(process.env.ANTIGRAVITY_SUITE_DIR, 'bin', 'manage-antigravity.sh') : '',
        path.join(rh, '.antigravity-suite-manager', 'bin', 'manage-antigravity.sh'),
        path.resolve(__dirname, '..', '..', '..', 'manage-antigravity.sh'),
    ];
    for (const p of cands) {
        try {
            if (p && fs.existsSync(p)) return p;
        } catch (_) {}
    }
    return null;
}

function execCommandText(cmd, args, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, {
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            env: { ...process.env, REAL_HOME: getRealHome(), TERM: 'dumb', NO_COLOR: '1' },
        }, (err, stdout, stderr) => {
            const out = [stdout, stderr].filter(Boolean).join('\n').replace(/\x1b\[[0-9;]*m/g, '').trim();
            if (err) {
                reject(new Error(out || err.message || 'command failed'));
                return;
            }
            resolve(out);
        });
    });
}

function isSafeToken(v) {
    return typeof v === 'string' && v.length > 0 && v.length <= 128 && /^[A-Za-z0-9._:@/+=-]+$/.test(v);
}

function listBackupsLocal() {
    const rh = getRealHome();
    const dirs = [
        path.join(rh, '.config', 'antigravity', 'backups'),
        path.join(rh, '.antigravity-suite-backups'),
    ];
    const items = [];
    for (const d of dirs) {
        try {
            if (!fs.existsSync(d)) continue;
            for (const name of fs.readdirSync(d)) {
                const full = path.join(d, name);
                const st = fs.statSync(full);
                items.push({ name, path: full, size: st.size, mtime: new Date(st.mtimeMs).toISOString() });
            }
        } catch (_) {}
    }
    items.sort((a, b) => b.mtime.localeCompare(a.mtime));
    return items;
}

function readTailLogs(filterText = '') {
    const cfgDir = path.join(getRealHome(), '.config', 'antigravity');
    const q = String(filterText || '').trim().toLowerCase();
    const out = [];
    for (const file of ['router.log', 'traffic.log', 'ui_debug.log']) {
        const fp = path.join(cfgDir, file);
        try {
            if (!fs.existsSync(fp)) continue;
            let lines = fs.readFileSync(fp, 'utf8').trim().split('\n');
            if (q) lines = lines.filter((l) => l.toLowerCase().includes(q));
            if (lines.length) out.push(`=== ${file} ===\n` + lines.slice(-60).join('\n'));
        } catch (_) {}
    }
    return out.join('\n\n');
}

function readRtlConfigLocal() {
    const fp = path.join(getRealHome(), '.config', 'antigravity', 'rtl_config.json');
    const defaults = { isRTL: true, forceRTL: false, faFont: '', enFont: '', codeFont: '', lh: '1.6', fs: '16', fw: '' };
    try {
        if (fs.existsSync(fp)) {
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (parsed && typeof parsed === 'object') return { ...defaults, ...parsed };
        }
    } catch (_) {}
    return defaults;
}

function writeRtlConfigLocal(patch) {
    const cfgDir = path.join(getRealHome(), '.config', 'antigravity');
    fs.mkdirSync(cfgDir, { recursive: true });
    const fp = path.join(cfgDir, 'rtl_config.json');
    const next = { ...readRtlConfigLocal(), ...(patch && typeof patch === 'object' ? patch : {}) };
    fs.writeFileSync(fp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return next;
}

function getBackupCategoryManifest() {
    const rh = getRealHome();
    const isWin = process.platform === 'win32';
    const appData = isWin ? path.join(process.env.APPDATA || path.join(rh, 'AppData', 'Roaming'), 'Antigravity') : path.join(rh, '.config', 'Antigravity');
    const ideData = isWin ? path.join(process.env.APPDATA || path.join(rh, 'AppData', 'Roaming'), 'Antigravity IDE') : path.join(rh, '.config', 'Antigravity IDE');
    const geminiAnti = path.join(rh, '.gemini', 'antigravity');
    const cfg = path.join(rh, '.config', 'antigravity');
    return [
        {
            id: 'all',
            label: 'All Data (Full Snapshot)',
            summary: 'Chats/Brain + Accounts + Proxy/Flags + IDE Settings + Gemini Config',
            paths: [path.join(geminiAnti, 'conversations'), path.join(geminiAnti, 'brain'), path.join(cfg, 'accounts'), path.join(cfg, 'proxy_config.json'), path.join(cfg, 'experiments.json'), path.join(ideData, 'User', 'settings.json'), path.join(rh, '.gemini', 'config')],
        },
        {
            id: 'history',
            label: 'Chat History Only',
            summary: 'Conversations, Brain artifacts & Annotations',
            paths: [path.join(geminiAnti, 'conversations'), path.join(geminiAnti, 'brain'), path.join(geminiAnti, 'annotations')],
        },
        {
            id: 'suite',
            label: 'Suite Configs & Accounts',
            summary: 'Google accounts JSON, proxy_config, experiments, rtl_config, paths.conf & skills',
            paths: [path.join(cfg, 'accounts'), path.join(cfg, 'proxy_config.json'), path.join(cfg, 'experiments.json'), path.join(cfg, 'rtl_config.json'), path.join(cfg, 'paths.conf'), path.join(rh, '.gemini', 'config')],
        },
        {
            id: 'app',
            label: 'App Profile Data',
            summary: 'Antigravity Electron app settings, state & local cache folder',
            paths: [appData],
        },
        {
            id: 'ide',
            label: 'IDE Settings',
            summary: 'Antigravity IDE User/settings.json and keybindings.json',
            paths: [path.join(ideData, 'User', 'settings.json'), path.join(ideData, 'User', 'keybindings.json')],
        },
    ];
}

function handleTurboApiRequest(req, res, bodyStr) {
    const url = req.url || '';
    if (!url.startsWith('/api/turbo/')) return false;

    if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, error: 'Loopback access required' });
        return true;
    }

    const u = new URL(url, 'http://127.0.0.1');
    const pathname = u.pathname;
    const target = u.searchParams.get('target') === 'ide' ? 'ide' : 'app';
    let payload = {};
    if (bodyStr) {
        try { payload = JSON.parse(bodyStr); } catch (_) {
            sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
            return true;
        }
    }

    if (pathname === '/api/turbo/state' && req.method === 'GET') {
        const force = u.searchParams.get('force') === '1';
        const updater = require('./updater.js');
        const proxyAgent = require('./proxy_agent.js');
        const proxyDiscovery = require('./proxy_discovery.js');
        const accountsMod = require('./accounts.js');
        const turboBin = findTurboBinary();

        Promise.all([
            updater.checkForUpdates({ target: 'app', force }).catch(() => ({ ok: false, target: 'app' })),
            updater.checkForUpdates({ target: 'ide', force }).catch(() => ({ ok: false, target: 'ide' })),
            turboBin ? execTurboJson(['status', '--json'], 3500).catch(() => null) : Promise.resolve(null),
        ]).then(([appUpd, ideUpd, turboStatus]) => {
            const mergeRemoteOutdated = (list, upd) => {
                if (!Array.isArray(list)) return list;
                const map = new Map((upd?.outdatedPatches || []).map((o) => [o.id, o]));
                return list.map((p) => {
                    const m = map.get(p.id);
                    if (!m) return p;
                    return {
                        ...p,
                        latestVersion: m.latestVersion || p.latestVersion,
                        outdated: true,
                        remoteNewer: Boolean(m.remoteNewer),
                    };
                });
            };
            const mergedPatches = turboStatus?.patches ? {
                app: mergeRemoteOutdated(turboStatus.patches.app, appUpd),
                ide: mergeRemoteOutdated(turboStatus.patches.ide, ideUpd),
            } : null;
            const proxyCfg = proxyAgent.readProxyConfig ? proxyAgent.readProxyConfig() : { mode: 'auto', url: '' };
            const netCandidates = proxyDiscovery.discoverProxyCandidates ? proxyDiscovery.discoverProxyCandidates() : [];
            let usageSummary = null;
            let todayUsage = null;
            try {
                const ul = require('./usage_live.js');
                usageSummary = ul.getMultiAccountDashboard({ range: '7d', account: 'all' });
                todayUsage = ul.getMultiAccountDashboard({ range: 'today', account: 'all' });
            } catch (_) {}
            sendJson(res, 200, {
                ok: true,
                target,
                turboAvailable: Boolean(turboBin),
                turboBin: turboBin || '',
                turbo: turboStatus?.turbo || null,
                app: turboStatus?.app || null,
                ide: turboStatus?.ide || null,
                patches: mergedPatches,
                net: turboStatus?.net || { tunActive: false, tunNames: [], candidates: [] },
                updater: target === 'ide' ? ideUpd : appUpd,
                updaters: { app: appUpd, ide: ideUpd },
                proxyConfig: proxyCfg,
                proxyCandidates: netCandidates,
                failoverPolicy: accountsMod.getRouterFailoverPolicy ? accountsMod.getRouterFailoverPolicy() : 'smart',
                rtlConfig: readRtlConfigLocal(),
                usageSummary,
                todayUsage,
                backupManifest: getBackupCategoryManifest(),
            });
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'state failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/rtl' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, config: readRtlConfigLocal() });
        return true;
    }

    if (pathname === '/api/turbo/rtl' && req.method === 'POST') {
        try {
            const next = writeRtlConfigLocal(payload);
            sendJson(res, 200, { ok: true, config: next });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err?.message || 'failed to save rtl config' });
        }
        return true;
    }

    if (pathname === '/api/turbo/failover-policy' && req.method === 'POST') {
        try {
            const accountsMod = require('./accounts.js');
            const pol = accountsMod.setRouterFailoverPolicy ? accountsMod.setRouterFailoverPolicy(payload?.policy) : 'smart';
            sendJson(res, 200, { ok: true, failoverPolicy: pol });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err?.message || 'failed to set policy' });
        }
        return true;
    }

    if (pathname === '/api/turbo/releases' && req.method === 'GET') {
        execTurboJson(['releases', target, '--json'], 12000).then((rels) => {
            sendJson(res, 200, { ok: true, target, releases: Array.isArray(rels) ? rels : [] });
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'releases failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/self-update' && req.method === 'GET') {
        execTurboJson(['self-update', '--check', '--json'], 10000).then((out) => {
            sendJson(res, 200, { ok: true, ...out });
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'self-update check failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/self-update' && req.method === 'POST') {
        execTurboJson(['self-update', '--json'], 120000).then((out) => {
            sendJson(res, 200, { ok: true, ...out });
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'self-update failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/apply' && req.method === 'POST') {
        const tgt = payload?.target === 'ide' ? 'ide' : 'app';
        const mode = payload?.mode === 'patches' ? 'patches' : 'full';
        const ver = String(payload?.version || '').trim();
        const dlUrl = String(payload?.url || '').trim();
        const force = Boolean(payload?.force);
        const updaterMod = require('./updater.js');
        (async () => {
            if (mode === 'patches' && !force && !ver && !dlUrl) {
                try {
                    const checkRes = await updaterMod.checkForUpdates({ target: tgt, force: true });
                    if (checkRes && checkRes.patchedCount > 0 && checkRes.outdatedPatches?.length === 0 && checkRes.missingPatches?.length === 0) {
                        sendJson(res, 200, {
                            ok: true,
                            alreadyUpToDate: true,
                            target: tgt,
                            mode,
                            message: `Already up to date (${tgt.toUpperCase()} ${checkRes.patchedCount}/${checkRes.totalSupported} patches active). Use Force Re-Patch in Patches tab to re-apply.`,
                        });
                        return;
                    }
                } catch (_) {}
            }
            const bin = findTurboBinary();

            if (bin && (ver || dlUrl || process.platform === 'win32')) {
                const args = ['detached-update', '--target', tgt, '--mode', mode, '--pid', String(process.pid)];
                if (payload?.installDir) args.push('--dir', String(payload.installDir));
                if (ver) args.push('--version', ver);
                if (dlUrl) args.push('--url', dlUrl);
                if (force) args.push('--force');
                try {
                    const child = spawn(bin, args, {
                        detached: true,
                        stdio: 'ignore',
                        windowsHide: true,
                        env: { ...process.env, REAL_HOME: getRealHome() },
                    });
                    child.unref();
                    sendJson(res, 200, { ok: true, target: tgt, mode, via: 'turbo' });
                } catch (err) {
                    sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'spawn failed' });
                }
                return;
            }
            const out = updaterMod.triggerDetachedUpdate({
                target: tgt,
                mode,
                installDir: payload?.installDir || '',
                force,
            });
            sendJson(res, out.ok ? 200 : 409, out);
        })().catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'apply failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/checksums' && req.method === 'POST') {
        const args = ['checksums', '--json'];
        if (payload?.dir) args.push(String(payload.dir));
        execTurboJson(args, 15000).then((out) => {
            sendJson(res, 200, { ok: true, ...out });
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'checksums failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/shortcut' && req.method === 'POST') {
        const args = ['shortcut', '--desktop', '--menu'];
        if (payload?.remove) args.push('--remove');
        execTurboJson(args, 10000).then((out) => {
            sendJson(res, 200, { ok: true, ...out });
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'shortcut failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/proxy' && req.method === 'POST') {
        try {
            const proxyAgent = require('./proxy_agent.js');
            const nextCfg = proxyAgent.writeProxyConfig({
                mode: payload?.mode || 'auto',
                url: payload?.url || '',
            });
            proxyAgent.resetProxyAgent();
            sendJson(res, 200, { ok: true, proxyConfig: nextCfg });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'proxy update failed' });
        }
        return true;
    }

    if (pathname === '/api/turbo/open-gui' && req.method === 'POST') {
        const bin = findTurboBinary();
        if (!bin) {
            sendJson(res, 404, { ok: false, error: 'antigravity-turbo binary not installed yet' });
            return true;
        }
        try {
            const child = spawn(bin, ['gui'], {
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
                env: { ...process.env, REAL_HOME: getRealHome() },
            });
            child.unref();
            sendJson(res, 200, { ok: true });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'failed to launch Turbo GUI' });
        }
        return true;
    }

    if (pathname === '/api/turbo/logs' && req.method === 'GET') {
        const q = u.searchParams.get('q') || u.searchParams.get('search') || '';
        sendJson(res, 200, { ok: true, text: readTailLogs(q) });
        return true;
    }

    if (pathname === '/api/turbo/errors' && req.method === 'GET') {
        try {
            const el = require('./error_logger.js');
            const idQ = u.searchParams.get('id') || u.searchParams.get('errorId') || '';
            const searchQ = u.searchParams.get('search') || u.searchParams.get('q') || '';
            const limit = Number(u.searchParams.get('limit') || 50) || 50;
            const out = el.readRecentErrors({ errorId: idQ, search: searchQ, limit });
            const logText = idQ ? readTailLogs(idQ) : '';
            sendJson(res, 200, { ...out, logText });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'failed reading errors' });
        }
        return true;
    }

    if (pathname === '/api/turbo/patch-single' && req.method === 'POST') {
        const tgt = payload?.target === 'ide' ? 'ide' : 'app';
        const patchId = String(payload?.patchId || '').trim();
        const rawAct = String(payload?.action || '').trim();
        const action = rawAct === 'unpatch' ? 'unpatch' : 'patch';
        if (!ALLOWED_PATCH_IDS.has(patchId)) {
            sendJson(res, 400, { ok: false, error: `Invalid patchId: ${patchId}` });
            return true;
        }
        if (tgt === 'ide' && patchId === 'window_bounds') {
            sendJson(res, 400, { ok: false, error: 'window_bounds only targets App' });
            return true;
        }
        (async () => {
            if (rawAct === 'update' && payload?.remoteNewer) {
                try { await execTurboJson(['self-update', '--json'], 90000); } catch (_) {}
            }
            const args = [action, tgt, '--only', patchId];
            await execTurboJson(args, 45000);
            const status = await execTurboJson(['status', '--json'], 5000).catch(() => null);
            sendJson(res, 200, { ok: true, target: tgt, patchId, action: rawAct || action, patches: status?.patches || null });
        })().catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'single patch action failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/cli-action' && req.method === 'POST') {
        const action = String(payload?.action || '').trim();
        const opt = payload?.args && typeof payload.args === 'object' ? payload.args : {};
        (async () => {
            if (action === 'net-probe') {
                const rep = await execTurboJson(['net-probe', '--json'], 8000);
                return { ok: true, action, data: rep };
            }
            if (action === 'accounts') {
                if (findTurboBinary()) {
                    const snap = await execTurboJson(['accounts', '--json'], 5000);
                    return { ok: true, action, data: snap };
                }
                const { loadAllAccounts } = require('./accounts.js');
                return { ok: true, action, data: { accounts: Object.values(loadAllAccounts()) } };
            }
            if (action === 'set-shared') {
                const { setSharedAppIde, getActiveAccountEmail } = require('./bindings.js');
                const { loadAllAccounts } = require('./accounts.js');
                const shared = setSharedAppIde(Boolean(opt.shared));
                const accs = loadAllAccounts();
                return {
                    ok: true,
                    action,
                    shared_app_ide: shared,
                    active_default: getActiveAccountEmail(accs, 'app'),
                    active_app: getActiveAccountEmail(accs, 'app'),
                    active_ide: getActiveAccountEmail(accs, 'ide'),
                };
            }
            if (action === 'latency-bench') {
                const https = require('https');
                const pa = require('./proxy_agent.js');
                const proxyCfg = pa.readProxyConfig ? pa.readProxyConfig() : { mode: 'auto', url: '' };
                const activeAgent = pa.getProxyAgent ? pa.getProxyAgent() : null;
                const hosts = [
                    'https://daily-cloudcode-pa.googleapis.com/v1internal',
                    'https://aicode.googleapis.com/',
                    'https://oauth2.googleapis.com/token',
                ];
                const probe = (urlStr, agent) => new Promise((resolve) => {
                    const t0 = Date.now();
                    let settled = false;
                    const done = (r) => { if (!settled) { settled = true; resolve({ ...r, ms: Date.now() - t0 }); } };
                    try {
                        const r = https.request(urlStr, { method: 'HEAD', timeout: 5000, agent: agent || undefined }, (resp) => {
                            resp.resume();
                            done({ ok: true, status: resp.statusCode || 200 });
                        });
                        r.on('timeout', () => { r.destroy(); done({ ok: false, error: 'timeout' }); });
                        r.on('error', (err) => done({ ok: false, error: err?.message || 'error' }));
                        r.end();
                    } catch (err) {
                        done({ ok: false, error: err?.message || 'error' });
                    }
                });
                const lines = [`Mode: ${String(proxyCfg.mode || 'auto').toUpperCase()}  |  Configured Proxy: ${proxyCfg.url || 'None (Direct / System)'}`];
                for (const u of hosts) {
                    const hostName = u.replace(/^https:\/\//, '').split('/')[0];
                    const resP = await probe(u, activeAgent);
                    const tag = activeAgent ? 'via Proxy' : 'Direct';
                    lines.push(`${hostName.padEnd(36)} -> ${resP.ok ? `HTTP ${resP.status}` : `ERR (${resP.error})`} in ${resP.ms}ms [${tag}]`);
                }
                return { ok: true, action, output: lines.join('\n') };
            }
            if (action === 'usage') {
                const ul = require('./usage_live.js');
                const dash = ul.getMultiAccountDashboard({ range: opt.range || '7d', account: opt.account || 'all' });
                return { ok: true, action, data: dash };
            }
            if (action === 'clean-cache') {
                const cacheDirs = ['/tmp/antigravity-cache', path.join(getRealHome(), '.cache', 'antigravity-suite')];
                const cleaned = [];
                for (const cd of cacheDirs) {
                    try {
                        if (!fs.existsSync(cd)) continue;
                        for (const entry of fs.readdirSync(cd)) {
                            if (entry.endsWith('.tar.gz') || entry.endsWith('.zip') || entry.endsWith('.exe')) {
                                fs.rmSync(path.join(cd, entry), { force: true });
                                cleaned.push(path.join(cd, entry));
                            }
                        }
                    } catch (_) {}
                }
                return { ok: true, action, cleaned, output: `Cleaned ${cleaned.length} cached archive(s).` };
            }
            if (action === 'backups-list') {
                if (findTurboBinary()) {
                    const out = await execTurboJson(['backups', 'list', '--json'], 8000);
                    return { ok: true, action, backups: out.backups || [] };
                }
                return { ok: true, action, backups: listBackupsLocal() };
            }
            if (action === 'backups-create' && findTurboBinary()) {
                const args = ['backups', 'create', '--json'];
                if (isSafeToken(opt.category)) args.push('--category', String(opt.category));
                if (isSafeToken(opt.label)) args.push('--label', String(opt.label));
                const out = await execTurboJson(args, 30000);
                return { ok: true, action, data: out, output: out.backup ? `Created ${out.backup.name}` : 'Backup created' };
            }
            const script = findSuiteScript();
            if (!script) {
                return { ok: false, error: 'Suite management script unavailable on this platform; use standalone CLI commands.' };
            }
            let cmdArgs = null;
            if (action === 'list-instances') cmdArgs = ['list-instances'];
            else if (action === 'create-instance') {
                const name = String(opt.name || '').trim();
                const kind = opt.type === 'ide' ? 'ide' : 'app';
                const hist = opt.history === 'isolated' ? 'isolated' : 'shared';
                if (!isSafeToken(name)) return { ok: false, error: 'Invalid instance name' };
                cmdArgs = ['create-instance', name, kind, hist];
            } else if (action === 'set-history') {
                const name = String(opt.name || '').trim();
                const hist = opt.history === 'isolated' ? 'isolated' : 'shared';
                if (!isSafeToken(name)) return { ok: false, error: 'Invalid instance name' };
                cmdArgs = ['set-history', name, hist];
            } else if (action === 'remove-instance') {
                const name = String(opt.name || '').trim();
                if (!isSafeToken(name)) return { ok: false, error: 'Invalid instance name' };
                cmdArgs = ['remove-instance', name, '--yes'];
            } else if (action === 'keyring-status') {
                cmdArgs = ['keyring', 'status'];
            } else if (action === 'keyring-set') {
                const mode = opt.mode === 'gnome' ? 'gnome' : 'file';
                cmdArgs = ['keyring', mode];
            } else if (action === 'set-icons') {
                const acc1 = opt.acc1 === 'white' ? 'white' : 'black';
                const acc2 = opt.acc2 === 'white' ? 'white' : 'black';
                const ideIc = opt.ide === 'black' ? 'black' : 'white';
                const recolor = opt.recolor === false ? 'false' : 'true';
                cmdArgs = ['set-icons', '--acc1-icon', acc1, '--acc2-icon', acc2, '--ide-icon', ideIc, '--acc2-recolor', recolor, '--yes'];
            } else if (action === 'backups-create') {
                cmdArgs = ['backups', 'create'];
                if (isSafeToken(opt.label)) cmdArgs.push('--label', String(opt.label));
            } else if (action === 'backups-restore') {
                if (!isSafeToken(opt.file)) return { ok: false, error: 'Invalid backup file' };
                cmdArgs = ['backups', 'restore', String(opt.file), '--yes'];
            } else if (action === 'clean-data') {
                const scope = ['app', 'ide', 'history', 'all'].includes(opt.scope) ? opt.scope : 'all';
                if (!opt.confirm) return { ok: false, error: 'Confirmation required for clean-data' };
                cmdArgs = ['clean-data', scope, '--yes'];
            } else if (action === 'benchmark') {
                cmdArgs = ['benchmark'];
            } else if (action === 'migrate-chats') {
                cmdArgs = ['migrate-chats', '--yes'];
            } else if (action === 'export-history' || action === 'export-suite' || action === 'export-all') {
                cmdArgs = [action];
                if (isSafeToken(opt.out)) cmdArgs.push(String(opt.out));
            } else if (action === 'cloud-status' || action === 'cloud-push' || action === 'cloud-pull') {
                cmdArgs = ['cloud', action.replace('cloud-', '')];
            } else if (action === 'restart-services') {
                cmdArgs = ['restart-services'];
            } else if (action === 'detect') {
                cmdArgs = ['detect'];
            } else if (action === 'paths-status') {
                cmdArgs = ['status'];
            } else {
                return { ok: false, error: `Unsupported CLI action: ${action}` };
            }
            const out = await execCommandText('bash', [script, ...cmdArgs], 45000);
            return { ok: true, action, output: out };
        })().then((result) => {
            sendJson(res, result.ok === false ? 400 : 200, result);
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'cli-action failed' });
        });
        return true;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown turbo endpoint' });
    return true;
}

module.exports = {
    handleTurboApiRequest,
};
