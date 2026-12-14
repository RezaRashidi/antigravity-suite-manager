'use strict';

/**
 * Unified Pure-JS Thin Client for Go Antigravity Daemon (:41999).
 * Replaces legacy Node router and proxy modules.
 */

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function getEffectiveHome() {
    if (process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1') return os.homedir();
    return process.env.REAL_HOME || os.homedir();
}

function getConfigDir() {
    if (process.env.ANTIGRAVITY_CONFIG_DIR) return process.env.ANTIGRAVITY_CONFIG_DIR;
    return path.join(getEffectiveHome(), '.config', 'antigravity');
}

function getRouterSessionToken() {
    if (process.env.AGY_SESSION_TOKEN) return String(process.env.AGY_SESSION_TOKEN).trim();
    if (process.env.AGY_ROUTER_SESSION_TOKEN) return String(process.env.AGY_ROUTER_SESSION_TOKEN).trim();
    try {
        const fp = path.join(getConfigDir(), 'router_session.json');
        if (!fs.existsSync(fp)) return '';
        const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
        return raw && raw.token ? String(raw.token).trim() : '';
    } catch (_) {
        return '';
    }
}

function buildRendererSessionBootstrapJS(routerPort = 41999) {
    const port = Number(process.env.ANTIGRAVITY_ROUTER_PORT || routerPort) || 41999;
    const host = `http://127.0.0.1:${port}`;
    const tok = getRouterSessionToken();
    const hostLit = JSON.stringify(host);
    const tokLit = JSON.stringify(tok);
    return [
        `window.__AGY_ROUTER_HOST__ = ${hostLit};`,
        `window.__AGY_SESSION_TOKEN__ = ${tokLit};`,
        `window.__ANTIGRAVITY_SESSION_TOKEN__ = ${tokLit};`,
        `window.__ANTIGRAVITY_SESSION_TOKEN = ${tokLit};`,
    ].join(' ');
}

function resolveDaemonBinary() {
    const home = getEffectiveHome();
    const binName = process.platform === 'win32' ? 'antigravity-daemon.exe' : 'antigravity-daemon';
    const cands = [
        process.env.ANTIGRAVITY_DAEMON_BIN,
        process.env.ANTIGRAVITY_TURBO_BIN ? path.join(path.dirname(process.env.ANTIGRAVITY_TURBO_BIN), binName) : '',
        path.join(home, '.local', 'bin', binName),
        path.join(home, '.config', 'antigravity', 'bin', binName),
        path.join(getConfigDir(), 'bin', binName),
        binName,
    ].filter(Boolean);
    for (const c of cands) {
        if (c === binName) continue;
        if (fs.existsSync(c)) return c;
    }
    return '';
}

function resolveTurboBinary() {
    const home = getEffectiveHome();
    const binName = process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo';
    const cands = [
        process.env.ANTIGRAVITY_TURBO_BIN,
        path.join(home, '.local', 'bin', binName),
        path.join(home, '.config', 'antigravity', 'bin', binName),
        path.join(getConfigDir(), 'bin', binName),
        binName,
    ].filter(Boolean);
    for (const c of cands) {
        if (c === binName || fs.existsSync(c)) return c;
    }
    return '';
}

function probeTcpPort(port, timeoutMs = 150) {
    return new Promise((resolve) => {
        let doneFlag = false;
        const finish = (ok) => {
            if (doneFlag) return;
            doneFlag = true;
            try { sock.destroy(); } catch (_) {}
            resolve(ok);
        };
        try {
            const sock = net.createConnection({ host: '127.0.0.1', port });
            sock.setTimeout(timeoutMs);
            sock.once('connect', () => finish(true));
            sock.once('timeout', () => finish(false));
            sock.once('error', () => finish(false));
        } catch (_) {
            finish(false);
        }
    });
}

async function ensureGoDaemonRunning(routerPort = 41999, waitMs = 2500) {
    const port = Number(process.env.ANTIGRAVITY_ROUTER_PORT || routerPort) || 41999;
    if (await probeTcpPort(port, 150)) return { ok: true, port };
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return { ok: false, port };
    const daemonBin = resolveDaemonBinary();
    const bin = daemonBin || resolveTurboBinary();
    if (!bin) return { ok: false, port, error: 'antigravity-turbo binary not found' };
    const spawnArgs = daemonBin
        ? ['--port', String(port), '--auto-exit']
        : ['daemon', '--port', String(port), '--auto-exit'];
    try {
        const child = spawn(bin, spawnArgs, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, ANTIGRAVITY_ROUTER_PORT: String(port) },
        });
        if (child && typeof child.unref === 'function') child.unref();
    } catch (_) {
        return { ok: false, port };
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
        if (await probeTcpPort(port, 150)) return { ok: true, port };
        await new Promise((r) => setTimeout(r, 120));
    }
    return { ok: await probeTcpPort(port, 150), port };
}

function daemonFetch(reqPath, bodyObj = undefined, routerPort = 41999) {
    const port = Number(process.env.ANTIGRAVITY_ROUTER_PORT || routerPort) || 41999;
    const method = bodyObj !== undefined ? 'POST' : 'GET';
    const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const tok = getRouterSessionToken();
    const headers = {};
    if (tok) headers['X-Agy-Session-Token'] = tok;
    if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
    }
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers, timeout: 6000 }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const txt = Buffer.concat(chunks).toString('utf8');
                try { resolve(JSON.parse(txt || '{}')); } catch (_) { resolve({ ok: res.statusCode < 400, raw: txt }); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (_) {} });
        if (payload !== null) req.write(payload);
        req.end();
    });
}

function recordLsRuntimeInfo({ port, csrf, pid } = {}) {
    if (!port || !csrf) return false;
    try {
        const dir = getConfigDir();
        fs.mkdirSync(dir, { recursive: true });
        const fp = path.join(dir, 'ls_runtime.json');
        const tmp = fp + '.tmp.' + process.pid;
        fs.writeFileSync(tmp, JSON.stringify({ port: Number(port), csrf: String(csrf), pid: Number(pid || process.pid), updatedAt: Date.now() }) + '\n', { mode: 0o600 });
        fs.renameSync(tmp, fp);
        return true;
    } catch (_) {
        return false;
    }
}

function notifyHostExit(routerPort = 41999) {
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return;
    const port = Number(process.env.ANTIGRAVITY_ROUTER_PORT || routerPort) || 41999;
    try {
        const payload = JSON.stringify({ pid: process.pid });
        const tok = getRouterSessionToken();
        const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
        if (tok) headers['X-Agy-Session-Token'] = tok;
        const req = http.request({ hostname: '127.0.0.1', port, path: '/api/turbo/host-exit', method: 'POST', headers, timeout: 400 });
        req.on('error', () => {});
        req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
        req.write(payload);
        req.end();
    } catch (_) {}
}

module.exports = {
    getRouterSessionToken,
    buildRendererSessionBootstrapJS,
    resolveDaemonBinary,
    resolveTurboBinary,
    ensureGoDaemonRunning,
    daemonFetch,
    recordLsRuntimeInfo,
    notifyHostExit,
};
