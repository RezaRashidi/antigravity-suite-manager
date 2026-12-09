'use strict';

/**
 * Runtime environment injector for Antigravity IDE v2.10+ (`extensions/agy`).
 * Ensures spawned `agy --hub` backend processes route CloudCode and AI Code
 * requests through the local multi-account router (`127.0.0.1:41999`).
 */

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_ROUTER_PORT = 41999;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const CLOUD_CODE_GOOGLE_RE = /^https?:\/\/(?:daily-|autopush-|preprod-daily-)?cloudcode-pa(?:\.sandbox)?\.googleapis\.com(?:$|[/?#])/i;
const AICODE_GOOGLE_RE = /^https?:\/\/(?:autopush-|daily-)?aicode(?:\.sandbox)?\.googleapis\.com(?:$|[/?#])/i;

/**
 * Parses and bounds a TCP port number, falling back to DEFAULT_ROUTER_PORT.
 */
function parseRouterPort(rawPort) {
    const num = Number(rawPort);
    if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
    return DEFAULT_ROUTER_PORT;
}

/**
 * Resolves the target multi-account router endpoint, host, port, and loopback flag.
 */
function resolveRouterTarget(env, fallbackEnv = process.env) {
    const srcEnv = env || {};
    const fbEnv = fallbackEnv || {};
    const port = parseRouterPort(srcEnv.ANTIGRAVITY_ROUTER_PORT || fbEnv.ANTIGRAVITY_ROUTER_PORT);
    const rawEndpoint = srcEnv.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || fbEnv.ANTIGRAVITY_CLOUD_CODE_ENDPOINT || '';
    const trimmed = typeof rawEndpoint === 'string' ? rawEndpoint.trim() : '';

    if (trimmed) {
        try {
            const parsed = new URL(trimmed);
            const resolvedPort = parsed.port
                ? parseRouterPort(parsed.port)
                : (parsed.protocol === 'https:' ? 443 : 80);
            const host = parsed.hostname || '127.0.0.1';
            return {
                endpoint: trimmed.replace(/\/+$/, ''),
                host,
                port: resolvedPort,
                isLoopback: LOOPBACK_HOSTS.has(host.toLowerCase()),
            };
        } catch (_) {}
    }

    return {
        endpoint: `http://127.0.0.1:${port}`,
        host: '127.0.0.1',
        port,
        isLoopback: true,
    };
}

/**
 * Ensures localhost addresses bypass any upstream HTTP(S) proxy in NO_PROXY / no_proxy.
 */
function ensureLoopbackNoProxy(env) {
    if (!env || typeof env !== 'object') return env;
    for (const key of ['NO_PROXY', 'no_proxy']) {
        const cur = String(env[key] || '').trim();
        if (cur === '*') continue;
        const parts = cur ? cur.split(',').map((s) => s.trim()).filter(Boolean) : [];
        const seen = new Set(parts.map((s) => s.toLowerCase()));
        let changed = false;
        for (const host of ['localhost', '127.0.0.1', '::1']) {
            if (!seen.has(host)) {
                seen.add(host);
                parts.push(host);
                changed = true;
            }
        }
        if (changed) env[key] = parts.join(',');
    }
    return env;
}

/**
 * Converts `socks5h://` to `socks5://` because Go `agy` rejects `socks5h://`.
 */
function normalizeGoProxyScheme(urlStr) {
    if (typeof urlStr !== 'string') return urlStr;
    return urlStr.replace(/^socks5h:\/\//i, 'socks5://');
}

/**
 * Reads suite `proxy.json` if enabled, returning a Go-compatible proxy URL or null.
 */
function readConfiguredProxyUrl(env, fsModule = fs) {
    const srcEnv = env || {};
    const home = srcEnv.REAL_HOME || srcEnv.HOME || process.env.REAL_HOME || process.env.HOME || os.homedir();
    const proxyFile = srcEnv.ANTIGRAVITY_PROXY_FILE || path.join(home, '.config', 'antigravity', 'proxy.json');
    try {
        if (!proxyFile || !fsModule.existsSync(proxyFile)) return null;
        const cfg = JSON.parse(fsModule.readFileSync(proxyFile, 'utf8'));
        if (!cfg || cfg.enabled !== true) return null;
        const mode = String(cfg.mode || '').trim().toLowerCase();
        if (mode === 'off' || mode === 'direct' || mode === 'tun' || mode === 'none') return null;
        const rawUrl = typeof cfg.url === 'string' ? cfg.url.trim() : '';
        if (!rawUrl) return null;
        return normalizeGoProxyScheme(rawUrl);
    } catch (_) {
        return null;
    }
}

/**
 * Normalizes proxy env schemes for Go and applies suite proxy.json when no proxy is active.
 */
function injectGoProxyIfConfigured(env, fsModule = fs) {
    if (!env || typeof env !== 'object') return env;
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
        if (typeof env[key] === 'string' && /^socks5h:\/\//i.test(env[key].trim())) {
            env[key] = normalizeGoProxyScheme(env[key].trim());
        }
    }
    const noProxy = String(env.NO_PROXY || env.no_proxy || '').trim();
    if (noProxy === '*') return env;

    const hasExplicitProxy = Boolean(
        (env.HTTPS_PROXY && String(env.HTTPS_PROXY).trim()) ||
        (env.https_proxy && String(env.https_proxy).trim()) ||
        (env.ALL_PROXY && String(env.ALL_PROXY).trim()) ||
        (env.all_proxy && String(env.all_proxy).trim())
    );
    if (hasExplicitProxy) return env;

    const cfgUrl = readConfiguredProxyUrl(env, fsModule);
    if (cfgUrl) {
        env.HTTP_PROXY = cfgUrl;
        env.http_proxy = cfgUrl;
        env.HTTPS_PROXY = cfgUrl;
        env.https_proxy = cfgUrl;
    }
    return env;
}

/**
 * Returns true if endpointVar should be updated to route through local multi-account router.
 */
function shouldOverrideEndpoint(curVal, googleRe) {
    const trimmed = typeof curVal === 'string' ? curVal.trim() : '';
    return !trimmed || googleRe.test(trimmed);
}

/**
 * Returns a cloned env object with active router endpoint overrides applied.
 */
function applyRouterEnv(env, target, fsModule = fs) {
    const out = { ...(env || {}) };
    out.ANTIGRAVITY_ROUTER_PORT = String(target.port);
    out.ANTIGRAVITY_CLOUD_CODE_ENDPOINT = target.endpoint;
    out.ANTIGRAVITY_ROUTER_ALIVE = '1';
    if (shouldOverrideEndpoint(out.CLOUD_CODE_URL, CLOUD_CODE_GOOGLE_RE)) {
        out.CLOUD_CODE_URL = target.endpoint;
    }
    if (shouldOverrideEndpoint(out.AICODE_ENDPOINT_URL, AICODE_GOOGLE_RE)) {
        out.AICODE_ENDPOINT_URL = target.endpoint;
    }
    ensureLoopbackNoProxy(out);
    injectGoProxyIfConfigured(out, fsModule);
    return out;
}

/**
 * Synchronous helper for `buildServerEnvironment`: applies router env if already marked alive.
 */
function applySync(env, options = {}) {
    const baseEnv = options.baseProcessEnv || process.env;
    const fsModule = options.fsModule || fs;
    const out = { ...(env || {}) };
    const isMarkedAlive =
        out.ANTIGRAVITY_ROUTER_ALIVE === '1' ||
        baseEnv.ANTIGRAVITY_ROUTER_ALIVE === '1' ||
        Boolean(baseEnv.CLOUD_CODE_URL && String(baseEnv.CLOUD_CODE_URL).trim()) ||
        Boolean(out.ANTIGRAVITY_CLOUD_CODE_ENDPOINT && String(out.ANTIGRAVITY_CLOUD_CODE_ENDPOINT).trim());

    if (isMarkedAlive) {
        const target = resolveRouterTarget(out, baseEnv);
        return applyRouterEnv(out, target, fsModule);
    }
    ensureLoopbackNoProxy(out);
    injectGoProxyIfConfigured(out, fsModule);
    return out;
}

/**
 * Probes whether a TCP host:port is accepting connections within timeoutMs.
 */
function probeTcpPort(host, port, timeoutMs = 150, netModule = net) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            try { sock.destroy(); } catch (_) {}
            resolve(ok);
        };
        try {
            const sock = netModule.createConnection({ host, port });
            sock.setTimeout(timeoutMs);
            sock.once('connect', () => finish(true));
            sock.once('timeout', () => finish(false));
            sock.once('error', () => finish(false));
        } catch (_) {
            finish(false);
        }
    });
}

/**
 * Finds the packaged CommonJS router entrypoint relative to `extensions/agy/vscode`.
 */
function resolveRouterScriptPath(extensionDir, candidates, fsModule = fs) {
    const baseDir = extensionDir || __dirname;
    const searchList = [
        ...(Array.isArray(candidates) ? candidates : []),
        path.resolve(baseDir, '../../../out/multi_account_router.cjs'),
        path.resolve(baseDir, '../../out/multi_account_router.cjs'),
    ];
    for (const cand of searchList) {
        if (cand && fsModule.existsSync(cand)) return cand;
    }
    return null;
}

/**
 * Ensures the multi-account router is listening on target.host:target.port, spawning fallback if needed.
 */
async function ensureRouterListening(target, options = {}) {
    const netModule = options.netModule || net;
    const fsModule = options.fsModule || fs;
    const probeFn = options.probeFn || ((h, p, t) => probeTcpPort(h, p, t, netModule));
    const spawnFn = options.spawnFn || spawn;

    if (await probeFn(target.host, target.port, 150)) {
        return true;
    }
    if (!target.isLoopback) {
        return false;
    }

    const routerScript = resolveRouterScriptPath(options.extensionDir, options.routerCandidates, fsModule);
    if (!routerScript) {
        return false;
    }

    try {
        const execPath = options.nodePath || process.execPath;
        const childEnv = {
            ...process.env,
            ...(options.env || {}),
            ELECTRON_RUN_AS_NODE: '1',
            ANTIGRAVITY_ROUTER_PORT: String(target.port),
        };
        const child = spawnFn(
            execPath,
            ['-e', 'require(process.argv[1]).startMultiAccountRouter(Number(process.argv[2]) || 41999)', '--', routerScript, String(target.port)],
            { detached: true, stdio: 'ignore', env: childEnv }
        );
        if (child && typeof child.unref === 'function') {
            child.unref();
        }
    } catch (_) {
        return false;
    }

    const maxWaitMs = typeof options.waitMs === 'number' ? options.waitMs : 1500;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 75));
        if (await probeFn(target.host, target.port, 120)) {
            return true;
        }
    }
    return await probeFn(target.host, target.port, 120);
}

/**
 * Asynchronous pre-spawn hook: guarantees the router is listening and injects endpoint env vars.
 */
async function prepareServerEnv(serverEnv, options = {}) {
    const baseProcessEnv = options.baseProcessEnv || process.env;
    const fsModule = options.fsModule || fs;
    const target = resolveRouterTarget(serverEnv, baseProcessEnv);
    const alive = await ensureRouterListening(target, { ...options, env: serverEnv, baseProcessEnv });

    if (alive) {
        const prepared = applyRouterEnv(serverEnv, target, fsModule);
        if (!options.skipProcessEnv) {
            baseProcessEnv.ANTIGRAVITY_ROUTER_ALIVE = '1';
            baseProcessEnv.ANTIGRAVITY_ROUTER_PORT = String(target.port);
            baseProcessEnv.ANTIGRAVITY_CLOUD_CODE_ENDPOINT = target.endpoint;
        }
        return prepared;
    }

    const fallback = { ...(serverEnv || {}) };
    ensureLoopbackNoProxy(fallback);
    injectGoProxyIfConfigured(fallback, fsModule);
    return fallback;
}

module.exports = {
    DEFAULT_ROUTER_PORT,
    parseRouterPort,
    resolveRouterTarget,
    ensureLoopbackNoProxy,
    normalizeGoProxyScheme,
    readConfiguredProxyUrl,
    injectGoProxyIfConfigured,
    applyRouterEnv,
    applySync,
    probeTcpPort,
    resolveRouterScriptPath,
    ensureRouterListening,
    prepareServerEnv,
};
