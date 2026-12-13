// Multi-Account Router: Go Transparent HTTP/2 Egress Sidecar Manager
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

let _child = null;
let _state = null; // { port, token, binPath }
let _startPromise = null;
let _lastFailAt = 0;
let _loopbackAgent = null;
let _stagedBinCache = null;

function getPlatformBinaryName() {
    const plat = process.platform;
    const arch = process.arch;
    const ext = plat === 'win32' ? '.exe' : '';
    return `go_egress-${plat}-${arch}${ext}`;
}

function isGoEgressDisabled() {
    if (process.env.ANTIGRAVITY_DISABLE_GO_EGRESS === '1') return true;
    const isTest = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
    if (isTest && process.env.ANTIGRAVITY_FORCE_GO_EGRESS !== '1') return true;
    return false;
}

function getStagedBinDir() {
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'bin');
}

function resolveExecutableBinaryPath() {
    if (_stagedBinCache && fs.existsSync(_stagedBinCache)) return _stagedBinCache;

    const binName = getPlatformBinaryName();
    const bundled = path.join(__dirname, 'bin', binName);
    const insideAsar = bundled.includes('.asar');

    if (!insideAsar && fs.existsSync(bundled)) {
        try {
            if (process.platform !== 'win32') fs.chmodSync(bundled, 0o755);
            _stagedBinCache = bundled;
            return bundled;
        } catch (_) {}
    }

    const stagedDir = getStagedBinDir();
    const stagedPath = path.join(stagedDir, binName);

    if (fs.existsSync(bundled)) {
        try {
            const buf = fs.readFileSync(bundled);
            const srcHash = crypto.createHash('sha256').update(buf).digest('hex');
            let needsWrite = true;
            if (fs.existsSync(stagedPath)) {
                try {
                    const curBuf = fs.readFileSync(stagedPath);
                    if (curBuf.length === buf.length && crypto.createHash('sha256').update(curBuf).digest('hex') === srcHash) {
                        needsWrite = false;
                    }
                } catch (_) {}
            }
            if (needsWrite) {
                fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
                const tmp = `${stagedPath}.tmp.${process.pid}.${Date.now()}`;
                fs.writeFileSync(tmp, buf, { mode: 0o700 });
                fs.renameSync(tmp, stagedPath);
            } else if (process.platform !== 'win32') {
                fs.chmodSync(stagedPath, 0o700);
            }
            _stagedBinCache = stagedPath;
            return stagedPath;
        } catch (_) {}
    }

    if (fs.existsSync(stagedPath)) {
        _stagedBinCache = stagedPath;
        return stagedPath;
    }

    // Check unified multi-call antigravity-turbo binary first (non-blocking)
    try {
        const turboBin = require('./turbo_bin.js').findTurboBinary();
        if (turboBin && fs.existsSync(turboBin)) {
            _stagedBinCache = turboBin;
            return turboBin;
        }
    } catch (_) {}

    // Trigger asynchronous background build from go_egress.go so event loop never freezes
    const srcGo = path.join(__dirname, 'go_egress.go');
    if (!insideAsar && fs.existsSync(srcGo) && !resolveExecutableBinaryPath._building) {
        resolveExecutableBinaryPath._building = true;
        try {
            fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
            const { execFile } = require('child_process');
            execFile('go', ['build', '-ldflags=-s -w', '-o', stagedPath, srcGo], { timeout: 15000, windowsHide: true }, () => {
                resolveExecutableBinaryPath._building = false;
                if (fs.existsSync(stagedPath)) {
                    try { if (process.platform !== 'win32') fs.chmodSync(stagedPath, 0o700); } catch (_) {}
                    _stagedBinCache = stagedPath;
                }
            });
        } catch (_) {
            resolveExecutableBinaryPath._building = false;
        }
    }

    return null;
}

function getLoopbackAgent() {
    if (!_loopbackAgent) {
        _loopbackAgent = new http.Agent({
            keepAlive: true,
            keepAliveMsecs: 15000,
            maxSockets: 64,
            maxFreeSockets: 16,
        });
    }
    return _loopbackAgent;
}

function ensureGoEgress() {
    if (isGoEgressDisabled()) return Promise.resolve(null);
    if (_state && _child && !_child.killed && _child.exitCode === null) {
        return Promise.resolve(_state);
    }
    if (_startPromise) return _startPromise;
    if (_lastFailAt && (Date.now() - _lastFailAt < 10000)) {
        return Promise.resolve(null);
    }

    _startPromise = new Promise((resolve) => {
        const binPath = resolveExecutableBinaryPath();
        if (!binPath) {
            _lastFailAt = Date.now();
            _startPromise = null;
            return resolve(null);
        }

        const args = [];
        const baseName = path.basename(binPath).toLowerCase();
        if (baseName.startsWith('antigravity-turbo')) {
            args.push('egress');
        }
        if (process.env.ANTIGRAVITY_GO_EGRESS_ALLOW_TEST === '1') {
            args.push('-allow-test-hosts');
        }

        let child;
        try {
            child = spawn(binPath, args, {
                stdio: ['pipe', 'pipe', 'ignore'],
                env: {
                    ...process.env,
                    ...(process.env.ANTIGRAVITY_GO_EGRESS_ALLOW_TEST === '1' ? { ANTIGRAVITY_GO_EGRESS_ALLOW_TEST: '1' } : {}),
                },
            });
        } catch (_) {
            _lastFailAt = Date.now();
            _startPromise = null;
            return resolve(null);
        }

        let settled = false;
        let outBuf = '';
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            _lastFailAt = Date.now();
            _startPromise = null;
            try { child.kill('SIGKILL'); } catch (_) {}
            resolve(null);
        }, 2500);
        if (typeof timer.unref === 'function') timer.unref();

        child.stdout.on('data', (chunk) => {
            if (settled) return;
            outBuf += chunk.toString('utf8');
            const nl = outBuf.indexOf('\n');
            if (nl === -1) return;
            const line = outBuf.slice(0, nl).trim();
            try {
                const parsed = JSON.parse(line);
                if (parsed && Number(parsed.port) > 0 && parsed.token) {
                    settled = true;
                    clearTimeout(timer);
                    _child = child;
                    _state = { port: Number(parsed.port), token: String(parsed.token), binPath };
                    _lastFailAt = 0;
                    _startPromise = null;
                    try { child.stdout.resume(); } catch (_) {}
                    return resolve(_state);
                }
            } catch (_) {}
            settled = true;
            clearTimeout(timer);
            _lastFailAt = Date.now();
            _startPromise = null;
            try { child.kill('SIGKILL'); } catch (_) {}
            resolve(null);
        });

        child.on('exit', () => {
            if (_child === child) {
                _child = null;
                _state = null;
            }
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                _lastFailAt = Date.now();
                _startPromise = null;
                resolve(null);
            }
        });

        child.on('error', () => {
            if (_child === child) {
                _child = null;
                _state = null;
            }
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                _lastFailAt = Date.now();
                _startPromise = null;
                resolve(null);
            }
        });
    });

    return _startPromise;
}

function getReadyGoEgressSync() {
    if (isGoEgressDisabled()) return null;
    if (_state && _child && !_child.killed && _child.exitCode === null) {
        return _state;
    }
    return null;
}

function createGoEgressClientRequest(state, opts, callback) {
    const targetHost = opts.port && Number(opts.port) !== 443 && Number(opts.port) !== 80
        ? `${opts.hostname || opts.host}:${opts.port}`
        : (opts.hostname || opts.host || 'daily-cloudcode-pa.googleapis.com');
    const targetScheme = opts.protocol === 'http:' ? 'http' : 'https';
    const fwdHeaders = { ...(opts.headers || {}) };
    fwdHeaders['x-agy-egress-token'] = state.token;
    fwdHeaders['x-agy-target-host'] = targetHost;
    fwdHeaders['x-agy-target-scheme'] = targetScheme;
    if (opts.accountKey) fwdHeaders['x-agy-account-key'] = String(opts.accountKey);
    if (opts.proxyUrl) fwdHeaders['x-agy-proxy-url'] = String(opts.proxyUrl);
    else delete fwdHeaders['x-agy-proxy-url'];
    fwdHeaders.host = `127.0.0.1:${state.port}`;

    const reqOpts = {
        hostname: '127.0.0.1',
        port: state.port,
        path: opts.path || '/',
        method: opts.method || 'GET',
        headers: fwdHeaders,
        agent: getLoopbackAgent(),
        ...(typeof opts.timeout === 'number' && opts.timeout > 0 ? { timeout: opts.timeout } : {}),
    };
    return http.request(reqOpts, callback);
}

async function openGoEgressRequestAsync(opts, callback) {
    const state = await ensureGoEgress();
    if (!state) return null;
    return createGoEgressClientRequest(state, opts, callback);
}

function openGoEgressRequestSync(opts, callback) {
    const state = getReadyGoEgressSync();
    if (!state) return null;
    return createGoEgressClientRequest(state, opts, callback);
}

function resetGoEgressConnections(accountKey = '') {
    const state = getReadyGoEgressSync();
    if (!state) return;
    try {
        const req = http.request({
            hostname: '127.0.0.1',
            port: state.port,
            path: '/_egress/reset',
            method: 'POST',
            headers: {
                'x-agy-egress-token': state.token,
                ...(accountKey ? { 'x-agy-account-key': String(accountKey) } : {}),
                'content-length': '0',
            },
            timeout: 1000,
        }, (res) => {
            res.on('error', () => {});
            res.on('close', () => {});
            res.resume();
        });
        req.on('timeout', () => { try { req.destroy(); } catch (_) {} });
        req.on('error', () => {});
        req.end();
    } catch (_) {}
}

function shutdownGoEgress() {
    const child = _child;
    _child = null;
    _state = null;
    _startPromise = null;
    if (child) {
        try { child.stdin?.end(); } catch (_) {}
        try { child.kill('SIGTERM'); } catch (_) {}
    }
    if (_loopbackAgent) {
        try { _loopbackAgent.destroy(); } catch (_) {}
        _loopbackAgent = null;
    }
}

module.exports = {
    getPlatformBinaryName,
    resolveExecutableBinaryPath,
    ensureGoEgress,
    getReadyGoEgressSync,
    openGoEgressRequestAsync,
    openGoEgressRequestSync,
    resetGoEgressConnections,
    shutdownGoEgress,
};
