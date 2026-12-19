'use strict';

/**
 * Race-free Electron relaunch for Linux single-instance apps.
 * Avoids Electron app.relaunch() + app.exit() colliding with requestSingleInstanceLock()
 * by waiting for the exiting PID to terminate before spawning the fresh instance.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function resolveTurboForRelaunch() {
    for (const rel of ['../agy_turbo_client.js', './agy_turbo_client.js']) {
        try {
            const p = path.join(__dirname, rel);
            if (fs.existsSync(p)) {
                const bin = require(p).resolveTurboBinary?.();
                if (bin && fs.existsSync(bin)) return bin;
            }
        } catch (_) {}
    }
    const rh = process.env.REAL_HOME || os.homedir();
    const binName = process.platform === 'win32' ? 'antigravity-turbo.exe' : 'antigravity-turbo';
    const cands = [
        process.env.ANTIGRAVITY_TURBO_BIN,
        path.join(rh, '.local', 'bin', binName),
        path.join(rh, '.config', 'antigravity', 'bin', binName),
        '/usr/local/bin/' + binName,
    ];
    for (const c of cands) {
        if (c && fs.existsSync(c)) return c;
    }
    const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
        const cand = path.join(dir, binName);
        if (fs.existsSync(cand)) return cand;
    }
    return null;
}

function scheduleCleanRelaunch(app, opts = {}) {
    if (!app) return false;
    const delayMs = Number(opts.delayMs || 60);
    const killTimeoutMs = Number(opts.killTimeoutMs || 2000);
    const args = process.argv.slice(1).filter((a) => typeof a === 'string' && !a.startsWith('--type='));
    // Strip Linux " (deleted)" suffix so relaunch works after an in-place app update replaces the binary.
    const cleanExecPath = String(process.execPath || '').replace(/\s*\(deleted\)\s*$/i, '').trim() || process.execPath;
    const childEnv = { ...process.env };
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const turboBin = resolveTurboForRelaunch();
    const script = [
        'pid="$1"; bin="$2"; shift 2;',
        'i=0; while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i+1)); done;',
        'sleep 0.25;',
        'exec "$bin" "$@" >/dev/null 2>&1',
    ].join(' ');

    const spawnShellFallback = () => {
        try {
            const fb = process.platform === 'win32'
                ? spawn(cleanExecPath, args, { detached: true, stdio: 'ignore', env: childEnv })
                : spawn('bash', ['-c', script, 'suite-relaunch', String(process.pid), cleanExecPath, ...args], {
                    detached: true,
                    stdio: 'ignore',
                    env: childEnv,
                });
            fb.unref();
            return true;
        } catch (_) {
            try { app.relaunch({ execPath: cleanExecPath, args }); } catch (_) {}
            return false;
        }
    };

    try {
        if (turboBin) {
            const child = spawn(turboBin, ['relaunch', '--pid', String(process.pid), '--exec', cleanExecPath, '--', ...args], {
                detached: true,
                stdio: 'ignore',
                env: childEnv,
                windowsHide: true,
            });
            child.on('error', () => { spawnShellFallback(); });
            child.unref();
        } else {
            spawnShellFallback();
        }
    } catch (_) {
        spawnShellFallback();
    }

    try {
        if (typeof app.releaseSingleInstanceLock === 'function') {
            app.releaseSingleInstanceLock();
        }
    } catch (_) {}

    setTimeout(() => {
        try { app.quit(); } catch (_) {}
        setTimeout(() => {
            try { app.exit(0); } catch (_) {}
        }, killTimeoutMs).unref?.();
    }, delayMs);
    return true;
}

module.exports = { scheduleCleanRelaunch };
