'use strict';

/**
 * Antigravity Turbo In-App / In-IDE HTTP API handler (/api/turbo/*).
 * Delegates heavy native operations (ASAR patching, checksums, shortcuts,
 * upstream release discovery, self-update, detached install/downgrade) to `antigravity-turbo`.
 */

const dns = require('dns');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { findTurboBinary, getRealHome } = require('./turbo_bin.js');
let _apiSession = null;
try { _apiSession = require('./api_session.js'); } catch (_) {}

const _singlePatchQueues = new Map();
function enqueueSinglePatch(targetKey, taskFn) {
    const prev = _singlePatchQueues.get(targetKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(taskFn);
    _singlePatchQueues.set(targetKey, run);
    run.finally(() => {
        if (_singlePatchQueues.get(targetKey) === run) _singlePatchQueues.delete(targetKey);
    });
    return run;
}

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
    if (!res || res.headersSent || res.writableEnded) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
}

function isLoopbackRequest(req) {
    const ra = String(req?.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    const isLoop = ra === '127.0.0.1' || ra === '::1';
    return isLoop && req.headers?.['x-agy-remote-client'] !== '1' && req.headers?.['x-agy-remote-gateway'] !== '1';
}

function isTestEnv() {
    return process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
}

function isPrivateOrBlockedIp(rawIp) {
    const ip = String(rawIp || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!ip) return true;
    const mapped = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
    if (net.isIPv4(mapped)) {
        const parts = mapped.split('.').map(Number);
        if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
        if (a === 169 && b === 254) return true; // Link-local / cloud metadata
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a >= 224) return true; // Multicast / reserved
        return false;
    }
    if (net.isIPv6(ip)) {
        if (ip === '::' || ip === '::1') return true;
        if (/^(?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}|ff[0-9a-f]{2})/i.test(ip)) return true;
        return false;
    }
    return false;
}

function validateSafeOutboundUrlSync(rawUrl, opts = {}) {
    let u;
    try {
        u = new URL(String(rawUrl || '').trim());
    } catch (_) {
        return { ok: false, error: 'Invalid URL' };
    }
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const isTestLoop = Boolean(process.env.NODE_TEST_CONTEXT && opts.allowTestLoopback === true) && isLoopbackHost;
    const isAllowedLoopback = isTestLoop || Boolean(opts.allowLoopbackEndpoint === true && isLoopbackHost);
    if (opts.allowHttp) {
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return { ok: false, error: 'URL must use http:// or https://' };
        }
    } else if (u.protocol !== 'https:' && !(isTestLoop && u.protocol === 'http:')) {
        return { ok: false, error: 'Custom download URL must use https://' };
    }
    if (opts.allowedHosts) {
        if (!isTestLoop && !opts.allowedHosts.has(host)) {
            return { ok: false, error: `Host not in allowlist: ${host}` };
        }
    }
    if (!isAllowedLoopback) {
        if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
            return { ok: false, error: 'Forbidden private or loopback host' };
        }
        if (net.isIP(host) !== 0 && isPrivateOrBlockedIp(host)) {
            return { ok: false, error: 'Forbidden private, loopback, or link-local IP' };
        }
    }
    return { ok: true, url: u, host, isTestLoop, isAllowedLoopback };
}

async function validateSafeOutboundUrlWithDns(rawUrl, opts = {}) {
    const syncRes = validateSafeOutboundUrlSync(rawUrl, opts);
    if (!syncRes.ok) return syncRes;
    if (syncRes.isTestLoop || syncRes.isAllowedLoopback || net.isIP(syncRes.host) !== 0) return syncRes;
    try {
        const addrs = await dns.promises.lookup(syncRes.host, { all: true });
        for (const a of addrs) {
            if (isPrivateOrBlockedIp(a?.address)) {
                return { ok: false, error: 'Forbidden resolved private or loopback IP' };
            }
        }
    } catch (_) {
        // Let upstream connection fail naturally if DNS is offline in unit tests or transient
    }
    return syncRes;
}

function normalizeEndpointComparableUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
    } catch (_) {
        return '';
    }
}

const ALLOWED_APPLY_RELEASE_HOSTS = new Set([
    'github.com',
    'objects.githubusercontent.com',
    'github-releases.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'raw.githubusercontent.com',
    'storage.googleapis.com',
    'edgedl.me.gvt1.com',
]);

const ALLOWED_PATCH_IDS = new Set(['models', 'codex', 'gemini_key', 'rtl', 'selector', 'experiments', 'fork', 'open_ide', 'context_cost', 'share', 'window_bounds', 'auto_updater']);
const GITHUB_REPO_URL = 'https://github.com/RezaRashidi/antigravity-suite-manager';

function openExternalUrlSafe(rawUrl) {
    const clean = String(rawUrl || GITHUB_REPO_URL).trim();
    if (clean !== GITHUB_REPO_URL && !clean.startsWith(GITHUB_REPO_URL + '/')) {
        return { ok: false, error: 'URL not in Turbo allowlist' };
    }
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) {
        return { ok: true, url: clean, dryTest: true };
    }
    try {
        const electron = require('electron');
        if (electron?.shell?.openExternal) {
            void electron.shell.openExternal(clean);
            return { ok: true, url: clean, via: 'electron' };
        }
    } catch (_) {}
    try {
        const cmd = process.platform === 'win32'
            ? ['rundll32', ['url.dll,FileProtocolHandler', clean]]
            : (process.platform === 'darwin' ? ['open', ['--', clean]] : ['xdg-open', ['--', clean]]);
        const child = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => {});
        child.unref();
        return { ok: true, url: clean, via: cmd[0] };
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'failed to open URL' };
    }
}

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
    return typeof v === 'string' && v.length > 0 && v.length <= 128
        && !v.startsWith('-') && !v.includes('..')
        && /^[A-Za-z0-9._:@/+=-]+$/.test(v);
}

function isSafeDirArg(dir) {
    if (!dir) return true;
    if (typeof dir !== 'string' || dir.startsWith('-') || dir.includes('\0')) return false;
    return !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dir);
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
    const MAX_TAIL_BYTES = 128 * 1024;
    for (const file of ['router.log', 'traffic.log', 'ui_debug.log']) {
        const fp = path.join(cfgDir, file);
        try {
            if (!fs.existsSync(fp)) continue;
            const st = fs.statSync(fp);
            if (!st.isFile() || st.size <= 0) continue;
            const readLen = Math.min(st.size, MAX_TAIL_BYTES);
            const startOff = Math.max(0, st.size - readLen);
            const buf = Buffer.allocUnsafe(readLen);
            const fd = fs.openSync(fp, 'r');
            let nRead = 0;
            try {
                nRead = fs.readSync(fd, buf, 0, readLen, startOff);
            } finally {
                fs.closeSync(fd);
            }
            let text = buf.subarray(0, nRead).toString('utf8');
            if (startOff > 0) {
                const nl = text.indexOf('\n');
                if (nl !== -1) text = text.slice(nl + 1);
            }
            let lines = text.trim().split('\n');
            if (q) lines = lines.filter((l) => l.toLowerCase().includes(q));
            if (lines.length) out.push(`=== ${file} ===\n` + lines.slice(-60).join('\n'));
        } catch (_) {}
    }
    return out.join('\n\n');
}

function resolveSharedRtlHost() {
    for (const rel of ['../rtl/rtl_host_shared.cjs', './rtl_host_shared.cjs']) {
        try { return require(rel); } catch (_) {}
    }
    return null;
}

function readRtlConfigLocal() {
    const shared = resolveSharedRtlHost();
    if (shared && typeof shared.loadRtlConfig === 'function') {
        return shared.loadRtlConfig();
    }
    const defaults = { isRTL: true, forceRTL: false, faFont: '', enFont: '', codeFont: '', lh: '1.6', fs: '16', fw: '' };
    const fp = path.join(getRealHome(), '.config', 'antigravity', 'rtl_config.json');
    const legacy = path.join(getRealHome(), '.antigravity-rtl.json');
    for (const cand of [fp, legacy]) {
        try {
            if (fs.existsSync(cand)) {
                const parsed = JSON.parse(fs.readFileSync(cand, 'utf8'));
                if (parsed && typeof parsed === 'object') return { ...defaults, ...parsed };
            }
        } catch (_) {}
    }
    return defaults;
}

function writeRtlConfigLocal(patch) {
    const shared = resolveSharedRtlHost();
    const cleanPatch = (shared && typeof shared.sanitizeConfigPatch === 'function')
        ? shared.sanitizeConfigPatch(patch)
        : (patch && typeof patch === 'object' ? patch : {});
    const cfgDir = path.join(getRealHome(), '.config', 'antigravity');
    fs.mkdirSync(cfgDir, { recursive: true });
    const fp = path.join(cfgDir, 'rtl_config.json');
    const next = { ...readRtlConfigLocal(), ...cleanPatch };
    if (shared && typeof shared.atomicWriteJsonSync === 'function') {
        shared.atomicWriteJsonSync(fp, next);
    } else {
        fs.writeFileSync(fp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    }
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
            paths: [path.join(geminiAnti, 'conversations'), path.join(geminiAnti, 'brain'), path.join(cfg, 'accounts'), path.join(cfg, 'proxy.json'), path.join(cfg, 'proxy_config.json'), path.join(cfg, 'experiments.json'), path.join(ideData, 'User', 'settings.json'), path.join(rh, '.gemini', 'config')],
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
            summary: 'Google accounts JSON, proxy, experiments, rtl_config, paths.conf & skills',
            paths: [path.join(cfg, 'accounts'), path.join(cfg, 'proxy.json'), path.join(cfg, 'proxy_config.json'), path.join(cfg, 'experiments.json'), path.join(cfg, 'rtl_config.json'), path.join(cfg, 'paths.conf'), path.join(rh, '.gemini', 'config')],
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
    if (_apiSession && typeof _apiSession.isSessionAuthorized === 'function' && !_apiSession.isSessionAuthorized(req)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid X-Agy-Session-Token' });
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
            Promise.resolve(proxyDiscovery.discoverProxyCandidates ? proxyDiscovery.discoverProxyCandidates() : []).catch(() => []),
        ]).then(([appUpd, ideUpd, turboStatus, discoveredCands]) => {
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
            const rawProxyCfg = proxyAgent.readProxyConfig ? proxyAgent.readProxyConfig() : { mode: 'auto', url: '' };
            const proxyCfg = proxyAgent.sanitizeProxyConfigForClient ? proxyAgent.sanitizeProxyConfigForClient(rawProxyCfg) : { mode: rawProxyCfg.mode || 'auto', url: '' };
            const rawCandidates = Array.isArray(discoveredCands) ? discoveredCands : [];
            const redactUrl = proxyAgent.redactProxyCredentials || ((s) => s);
            const netCandidates = rawCandidates.map((c) => (c && c.url ? { ...c, url: redactUrl(c.url) } : c));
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

    if (pathname === '/api/turbo/rtl-fonts' && req.method === 'GET') {
        const force = /[?&]refresh=1\b/.test(String(req.url || ''));
        const shared = resolveSharedRtlHost();
        if (shared && typeof shared.getSystemFontsAsync === 'function') {
            shared.getSystemFontsAsync(force).then((fonts) => {
                sendJson(res, 200, { ok: true, fonts });
            }).catch(() => {
                sendJson(res, 200, { ok: true, fonts: { all: [], fa: [], en: [], code: [], weights: {} } });
            });
            return true;
        }
        execTurboJson(['fonts', '--json'], 5000).then((data) => {
            const fonts = (data && Array.isArray(data.all)) ? data : { all: [], fa: [], en: [], code: [], weights: {} };
            sendJson(res, 200, { ok: true, fonts });
        }).catch(() => {
            sendJson(res, 200, { ok: true, fonts: { all: [], fa: [], en: [], code: [], weights: {} } });
        });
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
        const installDir = payload?.installDir ? String(payload.installDir).trim() : '';
        const force = Boolean(payload?.force);
        if (ver && ver.startsWith('-')) {
            sendJson(res, 400, { ok: false, error: 'Invalid version format' });
            return true;
        }
        if (!isSafeDirArg(installDir)) {
            sendJson(res, 400, { ok: false, error: 'Invalid installDir' });
            return true;
        }
        if (dlUrl) {
            const chk = validateSafeOutboundUrlSync(dlUrl, { allowedHosts: ALLOWED_APPLY_RELEASE_HOSTS });
            if (!chk.ok) {
                sendJson(res, 400, { ok: false, error: chk.error });
                return true;
            }
        }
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
            const out = updaterMod.triggerDetachedUpdate({
                target: tgt,
                mode,
                installDir,
                version: ver,
                url: dlUrl,
                force,
                preferTurbo: true,
            });
            sendJson(res, out.ok ? 200 : 409, out);
        })().catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'apply failed' });
        });
        return true;
    }

    if (pathname === '/api/turbo/checksums' && req.method === 'POST') {
        const args = ['checksums', '--json'];
        if (payload?.dir) {
            const d = String(payload.dir).trim();
            if (d.startsWith('-')) {
                sendJson(res, 400, { ok: false, error: 'Invalid directory path' });
                return true;
            }
            args.push('--', d);
        }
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
            const safeCfg = proxyAgent.sanitizeProxyConfigForClient ? proxyAgent.sanitizeProxyConfigForClient(nextCfg) : { mode: nextCfg.mode || 'auto', url: '' };
            sendJson(res, 200, { ok: true, proxyConfig: safeCfg });
        } catch (err) {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'proxy update failed' });
        }
        return true;
    }

    if (pathname === '/api/turbo/open-url' && req.method === 'POST') {
        const out = openExternalUrlSafe(payload?.url || GITHUB_REPO_URL);
        sendJson(res, out.ok ? 200 : 400, out);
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
            child.on('error', () => {});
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
        enqueueSinglePatch(tgt, async () => {
            const manifest = require('../patch_manifest.js');
            const reg = manifest.loadPatchRegistry();
            if (rawAct === 'update' && payload?.remoteNewer) {
                try { await execTurboJson(['self-update', '--json'], 90000); } catch (_) {}
            }
            const beforeSt = await execTurboJson(['status', '--json'], 5000).catch(() => null);
            const curList = (tgt === 'ide' ? beforeSt?.patches?.ide : beforeSt?.patches?.app) || [];
            const installedIds = curList.filter((p) => p?.installed).map((p) => p.id);
            const action = rawAct === 'unpatch' ? 'unpatch' : 'patch';
            const purgeData = action === 'unpatch' && Boolean(payload?.purgeData);
            const plan = action === 'unpatch'
                ? manifest.resolveUnpatchPlan(reg, installedIds, [patchId])
                : manifest.resolveApplyPlan(reg, installedIds, [patchId]);
            const args = [action, tgt, '--only', patchId];
            if (purgeData) {
                args.push('--purge-data');
            }
            if (action === 'patch' && (rawAct === 'update' || installedIds.includes(patchId))) {
                args.push('--force');
            }
            await execTurboJson(args, 45000);
            if (purgeData) {
                try { require('./usage_live_store.js').resetUsageLiveCaches(); } catch (_) {}
            }
            const status = await execTurboJson(['status', '--json'], 5000).catch(() => null);
            sendJson(res, 200, {
                ok: true,
                target: tgt,
                patchId,
                action: rawAct || action,
                purgedData: purgeData,
                appliedIds: plan.ordered || [patchId],
                autoAddedPrereqs: plan.autoAdded || [],
                cascadeRemoved: plan.cascadeAdded || [],
                patches: status?.patches || null,
            });
        }).catch((err) => {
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
                const { loadAllAccounts, sanitizeAccountForClient } = require('./accounts.js');
                return { ok: true, action, data: { accounts: Object.values(loadAllAccounts()).map((a) => sanitizeAccountForClient(a)) } };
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
                            resp.on('error', (err) => done({ ok: false, error: err?.message || 'response error' }));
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
                const redactedUrl = proxyCfg.url && pa.redactProxyCredentials ? pa.redactProxyCredentials(proxyCfg.url) : '';
                const lines = [`Mode: ${String(proxyCfg.mode || 'auto').toUpperCase()}  |  Configured Proxy: ${redactedUrl || 'None (Direct / System)'}`];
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
            const out = await execCommandText('bash', ['--', script, ...cmdArgs], 45000);
            return { ok: true, action, output: out };
        })().then((result) => {
            sendJson(res, result.ok === false ? 400 : 200, result);
        }).catch((err) => {
            sendJson(res, 500, { ok: false, error: err && err.message ? err.message : 'cli-action failed' });
        });
        return true;
    }

    if (pathname.startsWith('/api/turbo/custom-models')) {
        const addonGate = require('./addon_gate.js');
        if (req.method !== 'GET' && !addonGate.isAddonPatchEnabled('models')) {
            sendJson(res, 403, { ok: false, error: 'Custom Models patch is disabled. Enable it in Patches & Updates first.' });
            return true;
        }
        const resolveMp = (rel) => {
            const p1 = path.join(__dirname, '..', 'modelPatch', rel);
            if (fs.existsSync(p1)) return p1;
            const p2 = path.join(__dirname, '..', '..', '..', '..', 'vendor', 'antigravity-model-proxy', 'dist', rel);
            return fs.existsSync(p2) ? p2 : null;
        };
        const getManager = () => {
            const mp = resolveMp('modelManagement.js');
            if (!mp) return null;
            const { createModelManager } = require(mp);
            let cryptoStore;
            try {
                const csPath = resolveMp('cryptoStore.js');
                cryptoStore = csPath ? require(csPath) : { encryptString: (s) => s, decryptString: (s) => s };
            } catch (_) {
                cryptoStore = { encryptString: (s) => s, decryptString: (s) => s };
            }
            const dataDir = process.env.ANTIGRAVITY_MODEL_PROXY_DIR || path.join(getRealHome(), '.gemini', 'antigravity');
            return createModelManager(dataDir, cryptoStore, (u) => openExternalUrlSafe(u));
        };

        (async () => {
            const mgr = getManager();
            const accountsMod = require('./accounts.js');
            const { getRouterPolicyConfig, setRouterPolicyConfig, loadAllAccounts, upsertProviderAccount, getAccountProvider, sanitizeAccountForClient, syncCustomModelsJsonFromAccounts } = accountsMod;
            const bindingsMod = require('./bindings.js');
            const listEndpoints = () => Object.values(loadAllAccounts())
                .filter((a) => getAccountProvider(a) === 'custom_endpoint')
                .map((a) => sanitizeAccountForClient(a));

            if (pathname === '/api/turbo/custom-models' && req.method === 'GET') {
                return {
                    ok: true,
                    endpoints: listEndpoints(),
                    models: mgr ? mgr.store.list() : [],
                    presets: mgr ? mgr.presets() : [],
                    policy: getRouterPolicyConfig(),
                    patches_enabled: addonGate.getEnabledAddonsSnapshot(),
                };
            }
            if (!mgr) {
                return { ok: false, error: 'Custom Models runtime is not installed. Enable Custom Models in Patches & Updates.' };
            }
            if (pathname === '/api/turbo/custom-models/endpoint' && req.method === 'POST') {
                const apiUrl = String(payload?.apiUrl || payload?.baseUrl || '').trim();
                if (!apiUrl) return { ok: false, error: 'Endpoint URL is required' };
                const urlChk = await validateSafeOutboundUrlWithDns(apiUrl, { allowHttp: true, allowLoopbackEndpoint: true });
                if (!urlChk.ok) return { ok: false, error: `Invalid endpoint URL: ${urlChk.error}` };
                const parsedUrl = urlChk.url;
                const apiFormat = String(payload?.apiFormat || 'openai').trim().toLowerCase();
                const discovered = Array.isArray(payload?.discoveredModels)
                    ? payload.discoveredModels
                    : (Array.isArray(payload?.models) ? payload.models : []);
                if (!discovered.length) {
                    return { ok: false, error: 'Load models from the URL first (at least 1 model required)' };
                }
                const saved = upsertProviderAccount({
                    id: payload?.id || '',
                    provider: 'custom_endpoint',
                    label: String(payload?.label || '').trim() || parsedUrl.host,
                    baseUrl: apiUrl,
                    apiFormat,
                    providerPreset: String(payload?.provider || payload?.providerPreset || 'custom').trim().toLowerCase(),
                    apiKey: payload?.apiKey !== undefined ? String(payload.apiKey).trim() : '',
                    customHeaders: payload?.customHeaders && typeof payload.customHeaders === 'object' ? payload.customHeaders : undefined,
                    allowUnauthorized: Boolean(payload?.allowUnauthorized),
                    paidMetered: true,
                    contextWindow: payload?.contextWindow !== undefined ? payload.contextWindow : payload?.defaultContextWindow,
                    discoveredModels: discovered,
                });
                if (!saved) return { ok: false, error: 'Failed saving custom endpoint account' };
                if (payload?.activate !== false) {
                    const scope = (payload?.target === 'app' || payload?.target === 'ide') ? payload.target : 'both';
                    bindingsMod.setActiveAccount(saved.email, scope);
                }
                return {
                    ok: true,
                    endpoint: sanitizeAccountForClient(saved),
                    endpoints: listEndpoints(),
                    models: mgr.store.list(),
                };
            }
            if (pathname === '/api/turbo/custom-models/endpoint/models' && req.method === 'POST') {
                const id = String(payload?.id || payload?.email || '').trim().toLowerCase();
                const all = loadAllAccounts();
                const acc = all[id];
                if (!acc || getAccountProvider(acc) !== 'custom_endpoint') {
                    return { ok: false, error: 'Custom endpoint account not found' };
                }
                const nextList = Array.isArray(payload?.discoveredModels)
                    ? payload.discoveredModels
                    : (Array.isArray(acc.discovered_models)
                        ? acc.discovered_models.map((m) => ({ ...m }))
                        : (Array.isArray(acc.available_models)
                            ? acc.available_models.map((mid) => ({ id: mid, displayName: mid, enabled: true }))
                            : []));
                if (payload?.toggleModelId && !Array.isArray(payload?.discoveredModels)) {
                    const tId = String(payload.toggleModelId).replace(/^models\//, '').trim().toLowerCase();
                    for (const item of nextList) {
                        if (String(item.id || '').toLowerCase() === tId) {
                            item.enabled = payload.enabled !== undefined ? Boolean(payload.enabled) : (item.enabled === false);
                        }
                    }
                }
                if (payload?.modelContextId && payload?.contextWindow !== undefined) {
                    const targetMid = String(payload.modelContextId).replace(/^models\//, '').trim().toLowerCase();
                    const { sanitizeContextWindow } = require('./context_limits.js');
                    const cleanCw = sanitizeContextWindow(payload.contextWindow);
                    for (const item of nextList) {
                        if (String(item.id || '').toLowerCase() === targetMid) {
                            if (cleanCw > 0) item.contextWindow = cleanCw;
                            else delete item.contextWindow;
                        }
                    }
                }
                if (payload?.enableAll === true || payload?.enableAll === false) {
                    for (const item of nextList) item.enabled = Boolean(payload.enableAll);
                }
                const saved = upsertProviderAccount({
                    id: acc.email,
                    provider: 'custom_endpoint',
                    label: payload?.label ? String(payload.label).trim() : acc.label,
                    baseUrl: acc.base_url || acc.api_url || '',
                    apiFormat: acc.api_format || 'openai',
                    providerPreset: acc.provider_preset || 'custom',
                    apiKey: '',
                    contextWindow: payload?.contextWindow !== undefined && !payload?.modelContextId ? payload.contextWindow : undefined,
                    discoveredModels: nextList,
                });
                return {
                    ok: true,
                    endpoint: sanitizeAccountForClient(saved),
                    endpoints: listEndpoints(),
                    models: mgr.store.list(),
                };
            }
            if (pathname === '/api/turbo/custom-models/endpoint/delete' && req.method === 'POST') {
                const id = String(payload?.id || payload?.email || '').trim();
                if (!id) return { ok: false, error: 'Endpoint id required' };
                const allAcc = loadAllAccounts();
                const existingAcc = allAcc[id.toLowerCase()];
                if (!existingAcc || getAccountProvider(existingAcc) !== 'custom_endpoint') {
                    return { ok: false, error: 'Custom endpoint account not found' };
                }
                try {
                    const mar = bindingsMod.requireParentCompat('multi_account_router');
                    if (mar && typeof mar.removeAccount === 'function') {
                        mar.removeAccount(existingAcc.email || id);
                    } else {
                        const fp = accountsMod.findAccountJsonPath ? accountsMod.findAccountJsonPath(id) : '';
                        if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
                    }
                } catch (_) {
                    const fp = accountsMod.findAccountJsonPath ? accountsMod.findAccountJsonPath(id) : '';
                    if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
                }
                syncCustomModelsJsonFromAccounts();
                return { ok: true, endpoints: listEndpoints(), models: mgr.store.list() };
            }
            if (pathname === '/api/turbo/custom-models' && req.method === 'POST') {
                if (payload?.policy && typeof payload.policy === 'object') {
                    setRouterPolicyConfig(payload.policy);
                }
                if (payload?.model && typeof payload.model === 'object') {
                    const saved = await mgr.saveModel(payload.model);
                    return { ok: true, saved, models: mgr.store.list(), endpoints: listEndpoints() };
                }
                if (payload?.name && payload?.provider) {
                    const saved = await mgr.saveModel(payload);
                    return { ok: true, saved, models: mgr.store.list(), endpoints: listEndpoints() };
                }
                return { ok: true, models: mgr.store.list(), endpoints: listEndpoints(), policy: getRouterPolicyConfig() };
            }
            if (pathname === '/api/turbo/custom-models/delete' && req.method === 'POST') {
                if (!payload?.name) return { ok: false, error: 'Model name required' };
                mgr.store.delete(payload.name);
                return { ok: true, models: mgr.store.list(), endpoints: listEndpoints() };
            }
            if (pathname === '/api/turbo/custom-models/test' && req.method === 'POST') {
                const bodyTest = { ...(payload || {}) };
                const testUrl = String(bodyTest.apiUrl || bodyTest.baseUrl || bodyTest.url || '').trim();
                if (testUrl) {
                    const urlChk = await validateSafeOutboundUrlWithDns(testUrl, { allowHttp: true, allowLoopbackEndpoint: true });
                    if (!urlChk.ok) return { ok: false, error: `Forbidden test URL: ${urlChk.error}` };
                }
                const resTest = await mgr.testModel(bodyTest);
                return { ok: Boolean(resTest?.success), ...resTest };
            }
            if (pathname === '/api/turbo/custom-models/discover' && req.method === 'POST') {
                const bodyDisc = { ...(payload || {}) };
                const callerSuppliedUrl = String(bodyDisc.apiUrl || bodyDisc.baseUrl || '').trim();
                const stored = bodyDisc.id ? loadAllAccounts()[String(bodyDisc.id).toLowerCase()] : null;
                const storedUrl = String(stored?.base_url || stored?.api_url || '').trim();
                const matchesStoredUrl = !callerSuppliedUrl || (storedUrl && normalizeEndpointComparableUrl(callerSuppliedUrl) === normalizeEndpointComparableUrl(storedUrl));
                if (String(bodyDisc.apiKey || '').trim().toLowerCase() === 'none') {
                    bodyDisc.apiKey = '';
                } else if (bodyDisc.id && !bodyDisc.apiKey && stored) {
                    // Never attach a stored api_key to a caller-supplied apiUrl that differs from stored base_url (prevents SSRF key theft)
                    if (matchesStoredUrl && stored.api_key) {
                        bodyDisc.apiKey = stored.api_key;
                    }
                }
                if (stored) {
                    if (!bodyDisc.apiUrl && storedUrl) bodyDisc.apiUrl = storedUrl;
                    if (!bodyDisc.apiFormat && stored.api_format) bodyDisc.apiFormat = stored.api_format;
                    if (!bodyDisc.provider && stored.provider_preset) bodyDisc.provider = stored.provider_preset;
                }
                const discUrl = String(bodyDisc.apiUrl || bodyDisc.baseUrl || '').trim();
                if (discUrl) {
                    const urlChk = await validateSafeOutboundUrlWithDns(discUrl, { allowHttp: true, allowLoopbackEndpoint: true });
                    if (!urlChk.ok) return { ok: false, error: `Forbidden discovery URL: ${urlChk.error}` };
                }
                const resDisc = await mgr.discoverModels(bodyDisc);
                return { ok: Boolean(resDisc?.success), ...resDisc };
            }
            return { ok: false, error: `Unsupported custom-models route: ${pathname}` };
        })().then((out) => {
            sendJson(res, out?.ok === false ? 400 : 200, out);
        }).catch((err) => {
            sendJson(res, 400, { ok: false, error: err && err.message ? err.message : 'custom-models error' });
        });
        return true;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown turbo endpoint' });
    return true;
}

module.exports = {
    handleTurboApiRequest,
};
