'use strict';

/**
 * In-App / In-IDE Auto-Updater Backend Engine.
 * Discovers latest official Antigravity releases & suite patch updates,
 * verifies cache/downloads, and spawns detached non-blocking updater worker.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getProxyAgent } = require('./proxy_agent.js');

const APP_RELEASES_URL = 'https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases';
const IDE_RELEASES_URL = 'https://antigravity-ide-auto-updater-974169037036.us-central1.run.app/releases';
const IDE_DOWNLOAD_URL = 'https://antigravity.google/download';
const REMOTE_PATCH_REGISTRY_URL = 'https://raw.githubusercontent.com/RezaRashidi/antigravity-suite-manager/main/bin/lib/patch/patch_versions.json';
const CACHE_TTL_MS = 30 * 60 * 1000;
const ALLOWED_UPDATER_HOSTS = new Set([
    'github.com',
    'api.github.com',
    'raw.githubusercontent.com',
    'objects.githubusercontent.com',
    'github-releases.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'codeload.github.com',
    'antigravity.google',
    'edgedl.me.gvt1.com',
    'storage.googleapis.com',
    'antigravity-hub-auto-updater-974169037036.us-central1.run.app',
    'antigravity-ide-auto-updater-974169037036.us-central1.run.app',
]);

function isAllowedUpdaterUrl(u, isRedirect = false) {
    if (!u) return false;
    const host = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    const isTestLoop = (process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT))
        && (host === '127.0.0.1' || host === 'localhost' || host === '::1');
    if (u.protocol !== 'https:' && !(isTestLoop && u.protocol === 'http:')) {
        return false;
    }
    if (isRedirect) {
        return isTestLoop || ALLOWED_UPDATER_HOSTS.has(host);
    }
    return isTestLoop || ALLOWED_UPDATER_HOSTS.has(host);
}

let _discoveryCache = {
    app: { at: 0, data: null },
    ide: { at: 0, data: null },
};
let _remotePatchCache = { at: 0, patches: null, error: null };

function getRealHome() {
    return process.env.REAL_HOME || os.homedir();
}

function getSuiteDir() {
    const rh = getRealHome();
    const cands = [
        process.env.ANTIGRAVITY_SUITE_DIR,
        path.join(rh, '.antigravity-suite-manager'),
        path.join(rh, 'PhpstormProjects', 'antigravity-suite-manager'),
        path.resolve(__dirname, '..', '..', '..', '..'),
    ].filter(Boolean);
    for (const c of cands) {
        if (fs.existsSync(path.join(c, 'bin', 'manage-antigravity.sh'))) return c;
    }
    return path.join(rh, '.antigravity-suite-manager');
}

function parsePathsConf(realHome = getRealHome()) {
    const conf = path.join(realHome, '.config', 'antigravity', 'paths.conf');
    const out = { appDir: '', ideDir: '' };
    try {
        if (!fs.existsSync(conf)) return out;
        for (const raw of fs.readFileSync(conf, 'utf8').split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#') || !line.includes('=')) continue;
            const idx = line.indexOf('=');
            const k = line.slice(0, idx).trim();
            const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
            if (k === 'APP_INSTALL_DIR' && v) out.appDir = v;
            if (k === 'IDE_INSTALL_DIR' && v) out.ideDir = v;
        }
    } catch (_) {}
    return out;
}

function resolveInstallDir(target, overrideDir = '') {
    if (overrideDir && fs.existsSync(overrideDir)) return overrideDir;
    const rh = getRealHome();
    const conf = parsePathsConf(rh);
    if (target === 'ide') {
        const cands = [
            process.env.ANTIGRAVITY_IDE_DIR,
            conf.ideDir,
            '/opt/antigravity-ide',
            '/usr/share/antigravity',
            '/opt/antigravity',
            path.join(rh, '.local', 'share', 'antigravity-ide'),
        ].filter(Boolean);
        for (const c of cands) {
            if (fs.existsSync(path.join(c, 'resources', 'app', 'product.json'))) return c;
        }
        return conf.ideDir || '/opt/antigravity-ide';
    }
    const cands = [
        process.env.ANTIGRAVITY_APP_DIR,
        conf.appDir,
        '/opt/Antigravity-x64',
        '/opt/antigravity2',
        '/opt/antigravity',
        path.join(rh, '.local', 'share', 'antigravity'),
    ].filter(Boolean);
    for (const c of cands) {
        if (fs.existsSync(path.join(c, 'resources', 'app.asar'))) return c;
    }
    return conf.appDir || '/opt/Antigravity-x64';
}

function getRawFs() {
    try {
        return require('original-fs');
    } catch (_) {
        return fs;
    }
}

function readAsarEntryBuffer(asarPath, parts) {
    const rawFs = getRawFs();
    if (!asarPath || !rawFs.existsSync(asarPath)) return null;
    try {
        const fd = rawFs.openSync(asarPath, 'r');
        try {
            const prefix = Buffer.alloc(16);
            if (rawFs.readSync(fd, prefix, 0, 16, 0) !== 16) return null;
            const headerSize = prefix.readUInt32LE(4);
            const jsonLen = prefix.readUInt32LE(12);
            if (jsonLen <= 0 || jsonLen > 32 * 1024 * 1024) return null;
            const hdrBuf = Buffer.alloc(jsonLen);
            if (rawFs.readSync(fd, hdrBuf, 0, jsonLen, 16) !== jsonLen) return null;
            let node = JSON.parse(hdrBuf.toString('utf8'));
            for (const part of parts) {
                if (!node || !node.files || !node.files[part]) return null;
                node = node.files[part];
            }
            if (node.offset === undefined || node.size === undefined) return null;
            const buf = Buffer.alloc(Number(node.size));
            rawFs.readSync(fd, buf, 0, buf.length, 8 + headerSize + Number(node.offset));
            return buf;
        } finally {
            rawFs.closeSync(fd);
        }
    } catch (_) {
        try {
            const vpath = path.join(asarPath, ...parts);
            if (fs.existsSync(vpath)) return fs.readFileSync(vpath);
        } catch (__) {}
        return null;
    }
}

function readAsarPackageVersion(asarPath) {
    const buf = readAsarEntryBuffer(asarPath, ['package.json']);
    if (!buf) return null;
    const raw = buf.toString('utf8');
    try {
        const pkg = JSON.parse(raw);
        if (pkg?.version) return String(pkg.version);
    } catch (_) {
        const m = raw.match(/"version"\s*:\s*"([^"]+)"/);
        if (m) return m[1];
    }
    return null;
}

function readInstalledVersion(target, installDir) {
    if (!installDir || !fs.existsSync(installDir)) return null;
    if (target === 'ide') {
        try {
            const prodPath = path.join(installDir, 'resources', 'app', 'product.json');
            if (fs.existsSync(prodPath)) {
                const prod = JSON.parse(fs.readFileSync(prodPath, 'utf8'));
                if (prod.ideVersion || prod.version) return String(prod.ideVersion || prod.version);
            }
            const pkgPath = path.join(installDir, 'resources', 'app', 'package.json');
            if (fs.existsSync(pkgPath)) {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                if (pkg.version) return String(pkg.version);
            }
        } catch (_) {}
        return null;
    }
    const asarVer = readAsarPackageVersion(path.join(installDir, 'resources', 'app.asar'));
    if (asarVer) return asarVer;
    try {
        const electron = require('electron');
        if (electron?.app && typeof electron.app.getVersion === 'function') {
            const v = electron.app.getVersion();
            if (v) return String(v);
        }
    } catch (_) {}
    return null;
}

function compareVersions(a, b) {
    const clean = (v) => String(v || '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
    const pa = clean(a);
    const pb = clean(b);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const av = pa[i] || 0;
        const bv = pb[i] || 0;
        if (av > bv) return 1;
        if (av < bv) return -1;
    }
    return 0;
}

function defaultFetchText(urlStr, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        let u;
        try {
            u = new URL(urlStr);
        } catch (err) {
            reject(err);
            return;
        }
        if (!isAllowedUpdaterUrl(u, false)) {
            reject(new Error(`Blocked update URL: ${u.protocol}//${u.hostname}`));
            return;
        }
        let settled = false;
        const finishOk = (val) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };
        const finishErr = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
        };
        const mod = u.protocol === 'https:' ? https : http;
        let agent;
        try { agent = getProxyAgent(urlStr); } catch (_) {}
        const MAX_FETCH_BYTES = 4 * 1024 * 1024;
        const req = mod.request(urlStr, {
            method: 'GET',
            headers: { 'User-Agent': 'Mozilla/5.0' },
            agent,
            timeout: 8000,
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.on('error', finishErr);
                res.on('close', () => {
                    if (!settled && !res.complete) finishErr(new Error('Redirect response closed prematurely'));
                });
                res.resume();
                if (redirectsLeft <= 0) {
                    finishErr(new Error('Too many redirects'));
                    return;
                }
                let nextUrl;
                try {
                    nextUrl = new URL(res.headers.location, urlStr);
                } catch (err) {
                    finishErr(err);
                    return;
                }
                if (!isAllowedUpdaterUrl(nextUrl, true)) {
                    finishErr(new Error(`Blocked redirect target: ${nextUrl.protocol}//${nextUrl.hostname}`));
                    return;
                }
                defaultFetchText(nextUrl.toString(), redirectsLeft - 1).then(finishOk, finishErr);
                return;
            }
            const chunks = [];
            let totalBytes = 0;
            res.on('error', finishErr);
            res.on('close', () => {
                if (!settled && !res.complete) finishErr(new Error('Response closed prematurely'));
            });
            res.on('data', (c) => {
                if (settled) return;
                totalBytes += c.length;
                if (totalBytes > MAX_FETCH_BYTES) {
                    try { req.destroy(new Error('Response exceeded 4MB limit')); } catch (_) {}
                    finishErr(new Error('Response exceeded 4MB limit'));
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => {
                if (settled) return;
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    finishErr(new Error(`HTTP ${res.statusCode}`));
                    return;
                }
                finishOk(Buffer.concat(chunks).toString('utf8'));
            });
        });
        req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (_) {} });
        req.on('error', finishErr);
        req.end();
    });
}

async function discoverLatestRelease(target, options = {}) {
    const t = target === 'ide' ? 'ide' : 'app';
    const now = Date.now();
    if (!options.force && _discoveryCache[t].data && (now - _discoveryCache[t].at) < CACHE_TTL_MS) {
        return _discoveryCache[t].data;
    }
    const fetchText = options.fetchTextFn || ((process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT)
        ? async () => ''
        : defaultFetchText);

    let out = { version: null, url: null, error: null };
    const isWin = process.platform === 'win32';
    try {
        if (t === 'app') {
            const raw = await fetchText(APP_RELEASES_URL);
            if (raw) {
                const data = JSON.parse(raw);
                if (Array.isArray(data) && data.length > 0 && data[0].version) {
                    const ver = String(data[0].version);
                    const eid = String(data[0].execution_id || '');
                    const appPlat = isWin ? 'windows-x64/Antigravity-x64.exe' : 'linux-x64/Antigravity.tar.gz';
                    const dl = eid
                        ? `https://storage.googleapis.com/antigravity-public/antigravity-hub/${ver}-${eid}/${appPlat}`
                        : '';
                    out = { version: ver, url: dl, error: null };
                }
            }
        } else {
            const raw = await fetchText(IDE_RELEASES_URL);
            if (raw) {
                try {
                    const data = JSON.parse(raw);
                    if (Array.isArray(data) && data.length > 0 && data[0].version) {
                        const ver = String(data[0].version);
                        const eid = String(data[0].execution_id || '');
                        const idePlat = isWin ? 'windows-x64/Antigravity%20IDE.exe' : 'linux-x64/Antigravity%20IDE.tar.gz';
                        const dl = eid
                            ? `https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/stable/${ver}-${eid}/${idePlat}`
                            : '';
                        out = { version: ver, url: dl, error: null };
                    }
                } catch (_) {}
            }
            if (!out.version) {
                const html = await fetchText(IDE_DOWNLOAD_URL);
                if (html) {
                    const re = isWin
                        ? /(https:\/\/edgedl\.me\.gvt1\.com\/edgedl\/release2\/[^"'\s]+\/stable\/([0-9]+\.[0-9]+\.[0-9]+[^/]*)\/windows-x64\/Antigravity%20IDE\.exe)/
                        : /(https:\/\/edgedl\.me\.gvt1\.com\/edgedl\/release2\/[^"'\s]+\/stable\/([0-9]+\.[0-9]+\.[0-9]+[^/]*)\/linux-x64\/Antigravity%20IDE\.tar\.gz)/;
                    const m = html.match(re);
                    if (m) {
                        out = { version: m[2].split('-')[0], url: m[1], error: null };
                    }
                }
            }
        }
    } catch (err) {
        out = { version: null, url: null, error: err && err.message ? err.message : 'Discovery failed' };
    }
    if (out.version) {
        _discoveryCache[t] = { at: now, data: out };
    }
    return out;
}

async function discoverRemotePatchRegistry(options = {}) {
    const now = Date.now();
    if (!options.force && _remotePatchCache.patches && (now - _remotePatchCache.at) < CACHE_TTL_MS) {
        return { patches: _remotePatchCache.patches, error: null };
    }
    const url = String(options.patchRegistryUrl || process.env.ANTIGRAVITY_PATCH_REGISTRY_URL || REMOTE_PATCH_REGISTRY_URL).trim();
    const isTest = (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT);
    if (isTest && !options.fetchTextFn && !options.patchRegistryUrl && !process.env.ANTIGRAVITY_PATCH_REGISTRY_URL) {
        return { patches: null, error: null };
    }
    const fetchText = options.fetchTextFn || defaultFetchText;
    try {
        const raw = await fetchText(url);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed.patches === 'object' && parsed.patches) {
                _remotePatchCache = { at: now, patches: parsed.patches, error: null };
                return { patches: parsed.patches, error: null };
            }
        }
        return { patches: _remotePatchCache.patches || null, error: 'Empty patch registry' };
    } catch (err) {
        return { patches: _remotePatchCache.patches || null, error: err && err.message ? err.message : 'Remote patch check failed' };
    }
}

function loadRegistryAndPatches(target, installDir, remoteRegistry = null) {
    const suiteDir = getSuiteDir();
    const regCands = [
        path.join(__dirname, '..', 'patch_versions.json'),
        path.join(suiteDir, 'bin', 'lib', 'patch', 'patch_versions.json'),
    ];
    let reg = {};
    for (const rc of regCands) {
        try {
            if (fs.existsSync(rc)) {
                reg = JSON.parse(fs.readFileSync(rc, 'utf8')).patches || {};
                break;
            }
        } catch (_) {}
    }

    const mergedReg = { ...reg };
    if (remoteRegistry && typeof remoteRegistry === 'object') {
        for (const [id, rInfo] of Object.entries(remoteRegistry)) {
            if (!rInfo || typeof rInfo !== 'object') continue;
            const localInfo = mergedReg[id];
            if (!localInfo) {
                mergedReg[id] = rInfo;
            } else if (rInfo.version && compareVersions(rInfo.version, localInfo.version) > 0) {
                mergedReg[id] = { ...localInfo, ...rInfo, version: rInfo.version };
            }
        }
    }

    let manifestPatches = {};
    if (target === 'ide') {
        const mp = path.join(installDir || '', 'resources', 'app', 'out', 'suite_patches.json');
        try {
            if (fs.existsSync(mp)) manifestPatches = JSON.parse(fs.readFileSync(mp, 'utf8')).patches || {};
        } catch (_) {}
    } else {
        const asar = path.join(installDir || '', 'resources', 'app.asar');
        try {
            const buf = readAsarEntryBuffer(asar, ['dist', 'suite_patches.json']);
            if (buf) manifestPatches = JSON.parse(buf.toString('utf8')).patches || {};
        } catch (_) {}
        try {
            const extMp = path.join(installDir || '', 'resources', 'suite_patches.json');
            if (fs.existsSync(extMp)) {
                const ext = JSON.parse(fs.readFileSync(extMp, 'utf8')).patches || {};
                manifestPatches = { ...ext, ...manifestPatches };
            }
        } catch (_) {}
    }

    const outdatedPatches = [];
    const missingPatches = [];
    let patchedCount = 0;
    let totalSupported = 0;
    const curPlatform = process.platform === 'win32' ? 'windows' : (process.platform === 'darwin' ? 'darwin' : 'linux');
    for (const [id, info] of Object.entries(mergedReg)) {
        if (!Array.isArray(info.targets) || !info.targets.includes(target)) continue;
        const plats = Array.isArray(info.platforms) && info.platforms.length ? info.platforms : ['linux', 'windows'];
        if (!plats.includes(curPlatform)) continue;
        totalSupported++;
        const rec = manifestPatches[id];
        if (!rec || !rec.version) {
            missingPatches.push({ id, label: info.label || id, latestVersion: info.version });
            continue;
        }
        patchedCount++;
        const localVer = reg[id]?.version || '';
        const needsUpdate = Boolean(rec && rec.version && compareVersions(info.version, rec.version) > 0);
        if (needsUpdate) {
            outdatedPatches.push({
                id,
                label: info.label || id,
                installedVersion: rec.version,
                latestVersion: info.version,
                remoteNewer: Boolean(localVer && compareVersions(info.version, localVer) > 0),
            });
        }
    }
    return { registry: mergedReg, manifestPatches, outdatedPatches, missingPatches, patchedCount, totalSupported };
}

function getStatusFilePath(target) {
    const rh = getRealHome();
    const cacheDir = process.env.ANTIGRAVITY_CACHE_DIR || path.join(rh, '.cache', 'antigravity-suite');
    return path.join(cacheDir, `updater_status_${target === 'ide' ? 'ide' : 'app'}.json`);
}

function readUpdaterStatus(target = 'app') {
    const fp = getStatusFilePath(target);
    const def = { updating: false, stage: 'idle', message: '', progress: 0, error: '', updatedAt: null };
    try {
        if (!fs.existsSync(fp)) return def;
        const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
        return { ...def, ...data };
    } catch (_) {
        return def;
    }
}

async function checkForUpdates(options = {}) {
    const target = options.target === 'ide' ? 'ide' : 'app';
    const installDir = resolveInstallDir(target, options.installDir);
    if (!installDir || typeof installDir !== 'string' || installDir.startsWith('-') || installDir.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(installDir)) {
        return { ok: false, error: 'Invalid install directory' };
    }
    if ((options.version && String(options.version).startsWith('-'))
        || (options.url && String(options.url).startsWith('-'))
        || (options.exec && String(options.exec).startsWith('-'))) {
        return { ok: false, error: 'Invalid updater parameter' };
    }
    const currentVersion = readInstalledVersion(target, installDir);
    const [release, remotePatchRes] = await Promise.all([
        discoverLatestRelease(target, options),
        discoverRemotePatchRegistry(options),
    ]);
    const latestVersion = release.version || currentVersion;
    const updateAvailable = Boolean(currentVersion && release.version && compareVersions(release.version, currentVersion) > 0);
    const { outdatedPatches, missingPatches, patchedCount, totalSupported } = loadRegistryAndPatches(target, installDir, remotePatchRes.patches);
    const status = readUpdaterStatus(target);
    return {
        ok: true,
        target,
        installDir,
        currentVersion: currentVersion || 'Unknown',
        latestVersion: latestVersion || 'Unknown',
        downloadUrl: release.url || '',
        updateAvailable,
        patchedCount,
        totalSupported,
        missingPatches,
        patchUpdateAvailable: outdatedPatches.length > 0,
        outdatedPatches,
        remotePatchError: remotePatchRes.error || null,
        discoveryError: release.error || null,
        status,
    };
}

function triggerDetachedUpdate(options = {}) {
    const target = options.target === 'ide' ? 'ide' : 'app';
    const mode = options.mode === 'patches' ? 'patches' : 'full';
    const force = Boolean(options.force);
    const curStatus = readUpdaterStatus(target);
    if (curStatus.updating && curStatus.updatedAt && (Date.now() - Date.parse(curStatus.updatedAt)) < 15 * 60 * 1000) {
        return { ok: false, error: 'Update already in progress', status: curStatus };
    }
    const installDir = resolveInstallDir(target, options.installDir);
    if (!installDir || typeof installDir !== 'string' || installDir.startsWith('-') || installDir.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(installDir)) {
        return { ok: false, error: 'Invalid install directory' };
    }
    if ((options.version && String(options.version).startsWith('-'))
        || (options.url && String(options.url).startsWith('-'))
        || (options.exec && String(options.exec).startsWith('-'))) {
        return { ok: false, error: 'Invalid updater parameter' };
    }
    if (mode === 'patches' && !force && installDir && fs.existsSync(installDir)) {
        const regCheck = loadRegistryAndPatches(target, installDir, _remotePatchCache.patches || null);
        if (regCheck.patchedCount > 0 && regCheck.outdatedPatches.length === 0 && regCheck.missingPatches.length === 0) {
            const upToDateMsg = `Already up to date (${target.toUpperCase()} ${regCheck.patchedCount}/${regCheck.totalSupported} patches active). Use Force Re-Patch in Patches tab to re-apply.`;
            return { ok: true, alreadyUpToDate: true, target, mode, installDir, message: upToDateMsg, status: readUpdaterStatus(target) };
        }
    }
    const suiteDir = getSuiteDir();
    const scriptCands = [
        path.join(suiteDir, 'bin', 'run_detached_update.sh'),
        path.join(getRealHome(), '.local', 'bin', 'run_detached_update.sh'),
    ];
    const workerScript = scriptCands.find((p) => fs.existsSync(p));
    let turboBin = null;
    try { turboBin = require('./turbo_bin.js').findTurboBinary(); } catch (_) {}
    if (!workerScript && !turboBin) {
        return { ok: false, error: 'Detached updater script not found' };
    }
    const useTurbo = Boolean(turboBin) && (
        Boolean(options.preferTurbo)
        || Boolean(options.version)
        || Boolean(options.url)
        || process.platform === 'win32'
        || !workerScript
    );

    const statusFile = getStatusFilePath(target);
    try {
        fs.mkdirSync(path.dirname(statusFile), { recursive: true });
        fs.writeFileSync(statusFile, JSON.stringify({
            updating: true,
            stage: 'starting',
            message: `Starting ${mode === 'patches' ? 'patch update' : 'update'} for ${target.toUpperCase()}...`,
            progress: 5,
            error: '',
            updatedAt: new Date().toISOString(),
        }, null, 2), 'utf8');
    } catch (_) {}

    const runSpawn = options.spawnFn || spawn;
    if ((process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) && typeof options.spawnFn !== 'function') {
        return { ok: true, target, mode, installDir, workerScript, turboBin, via: useTurbo ? 'turbo' : 'script', status: readUpdaterStatus(target), dryTest: true };
    }
    const env = {
        ...process.env,
        REAL_HOME: getRealHome(),
        ANTIGRAVITY_SUITE_DIR: suiteDir,
        ANTIGRAVITY_CACHE_DIR: path.dirname(statusFile),
        [target === 'ide' ? 'ANTIGRAVITY_IDE_DIR' : 'ANTIGRAVITY_APP_DIR']: installDir,
    };
    const hostHint = `${process.execPath || ''} ${process.resourcesPath || ''}`.toLowerCase();
    const hostIsIde = /antigravity[\s_-]*ide/.test(hostHint);
    const sameHost = (target === 'ide') === hostIsIde;
    const waitPid = options.waitPid === false
        ? 0
        : (typeof options.waitPid === 'number' ? options.waitPid : ((process.platform === 'win32' && sameHost) ? process.pid : 0));
    const args = ['detached-update', '--target', target, '--mode', mode, '--dir', installDir];
    if (waitPid > 0) args.push('--pid', String(waitPid));
    if (options.version) args.push('--version', String(options.version));
    if (options.url) args.push('--url', String(options.url));
    if (options.exec) args.push('--exec', String(options.exec));
    if (force) args.push('--force');
    const child = useTurbo
        ? runSpawn(turboBin, args, {
            detached: true,
            stdio: 'ignore',
            env,
            windowsHide: true,
        })
        : runSpawn('bash', [workerScript, target, mode, installDir], {
            detached: true,
            stdio: 'ignore',
            env,
        });
    child?.on?.('error', () => {});
    child?.unref?.();
    return { ok: true, target, mode, installDir, via: useTurbo ? 'turbo' : 'script', status: readUpdaterStatus(target) };
}

function clearUpdaterCacheForTest() {
    _discoveryCache = { app: { at: 0, data: null }, ide: { at: 0, data: null } };
}

module.exports = {
    compareVersions,
    resolveInstallDir,
    readInstalledVersion,
    discoverLatestRelease,
    checkForUpdates,
    readUpdaterStatus,
    triggerDetachedUpdate,
    clearUpdaterCacheForTest,
};
