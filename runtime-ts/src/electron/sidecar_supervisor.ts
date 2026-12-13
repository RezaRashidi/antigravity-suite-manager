import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

export interface SupervisorOptions {
    binaryPath?: string;
    port?: number;
    maxRestarts?: number;
    env?: Record<string, string | undefined>;
}

export interface DaemonHandle {
    readonly port: number;
    readonly sessionToken: string;
    readonly pid: () => number | undefined;
    stop: () => Promise<void>;
    health: () => Promise<boolean>;
}

export function generateSessionToken(): string {
    return crypto.randomBytes(32).toString('hex');
}

export function resolveTurboBinary(explicit?: string): string {
    if (explicit && fs.existsSync(explicit)) return explicit;
    const rh = process.env['REAL_HOME'] || os.homedir();
    const ext = process.platform === 'win32' ? '.exe' : '';
    const cands = [
        process.env['ANTIGRAVITY_TURBO_BIN'],
        path.join(rh, '.config', 'antigravity', 'bin', `antigravity-turbo${ext}`),
        path.join(rh, '.local', 'bin', `antigravity-turbo${ext}`),
    ].filter((x): x is string => Boolean(x));
    for (const c of cands) {
        try {
            if (fs.existsSync(c)) return c;
        } catch { /* ignore */ }
    }
    return '';
}

function probeHealth(port: number, token: string): Promise<boolean> {
    return new Promise((resolve) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: '/health',
                method: 'GET',
                timeout: 1200,
                headers: { 'X-Agy-Session-Token': token },
            },
            (res) => {
                res.resume();
                resolve(res.statusCode === 200);
            }
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.end();
    });
}

/**
 * Supervises `antigravity-turbo daemon` as an out-of-process sidecar with a 256-bit
 * per-session capability token and bounded exponential auto-restart on unexpected crash.
 */
export async function startGoDaemonSupervisor(opts: SupervisorOptions = {}): Promise<DaemonHandle | null> {
    const bin = resolveTurboBinary(opts.binaryPath);
    if (!bin) return null;

    const port = opts.port ?? 41999;
    const maxRestarts = opts.maxRestarts ?? 5;
    const token = generateSessionToken();
    let child: ChildProcess | null = null;
    let stopped = false;
    let restarts = 0;

    const launch = () => {
        if (stopped) return;
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            ...(opts.env ?? {}),
            AGY_SESSION_TOKEN: token,
            ANTIGRAVITY_ROUTER_PORT: String(port),
        };
        child = spawn(bin, ['daemon', '--port', String(port)], {
            env,
            stdio: ['ignore', 'ignore', 'pipe'],
            windowsHide: true,
        });
        child.on('exit', () => {
            child = null;
            if (stopped || restarts >= maxRestarts) return;
            const backoffMs = Math.min(8000, 300 * Math.pow(2, restarts));
            restarts++;
            setTimeout(launch, backoffMs);
        });
    };

    launch();

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !stopped) {
        if (await probeHealth(port, token)) break;
        await new Promise((r) => setTimeout(r, 80));
    }

    return {
        port,
        sessionToken: token,
        pid: () => child?.pid,
        health: () => probeHealth(port, token),
        stop: async () => {
            stopped = true;
            if (child && !child.killed) {
                child.kill('SIGTERM');
            }
        },
    };
}
