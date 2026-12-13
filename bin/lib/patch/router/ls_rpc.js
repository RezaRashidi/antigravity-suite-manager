'use strict';

// Core local Language Server runtime discovery and Connect-RPC helper (shipped with base selector).
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');

const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService';

function getLsRuntimeFilePath() {
    if (process.env.ANTIGRAVITY_LS_RUNTIME_PATH) return process.env.ANTIGRAVITY_LS_RUNTIME_PATH;
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'ls_runtime.json');
}

function recordLsRuntimeInfo({ port, csrf, pid }) {
    try {
        const p = Number(port) || 0;
        const c = String(csrf || '').trim();
        if (p <= 0 || !c) return false;
        const filePath = getLsRuntimeFilePath();
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
        fs.writeFileSync(tmp, JSON.stringify({ port: p, csrf: c, pid: Number(pid) || process.pid, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, filePath);
        return true;
    } catch (_) {
        return false;
    }
}

function discoverLocalLanguageServer() {
    try {
        const lsPort = Number(globalThis.__agyLsLastPort || 0);
        const lsCsrf = String(globalThis.__agyLsLastCsrf || '').trim();
        if (lsPort > 0 && lsCsrf) return { port: lsPort, csrf: lsCsrf, source: 'in_process' };
    } catch (_) {}

    if (process.env.ANTIGRAVITY_TEST === '1' && !process.env.ANTIGRAVITY_LS_RUNTIME_PATH) return null;
    try {
        const filePath = getLsRuntimeFilePath();
        if (fs.existsSync(filePath)) {
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            const port = Number(raw?.port) || 0;
            const csrf = String(raw?.csrf || '').trim();
            if (port > 0 && csrf) return { port, csrf, pid: raw?.pid || 0, source: 'runtime_file' };
        }
    } catch (_) {}

    if (process.env.ANTIGRAVITY_TEST === '1') return null;
    if (process.platform === 'linux' && fs.existsSync('/proc')) {
        try {
            const entries = fs.readdirSync('/proc');
            for (const ent of entries) {
                if (!/^\d+$/.test(ent)) continue;
                let cmdline = '';
                try { cmdline = fs.readFileSync(path.join('/proc', ent, 'cmdline'), 'utf8'); } catch (_) { continue; }
                if (!cmdline.includes('language_server') || !cmdline.includes('--csrf_token')) continue;
                const args = cmdline.split('\0').filter(Boolean);
                let csrf = '';
                let port = 0;
                for (let i = 0; i < args.length; i++) {
                    if (args[i] === '--csrf_token' && args[i + 1]) csrf = args[i + 1];
                    else if (args[i].startsWith('--csrf_token=')) csrf = args[i].split('=', 2)[1];
                    if ((args[i] === '--server_port' || args[i] === '--random_port') && args[i + 1]) {
                        port = Number(args[i + 1]) || port;
                    }
                }
                if (csrf && port > 0) return { port, csrf, pid: Number(ent), source: 'proc' };
            }
        } catch (_) {}
    }

    return null;
}

const _lsProtoByPort = new Map();

function callLanguageServerRpc(method, bodyObj, options = {}) {
    return new Promise((resolve) => {
        const ls = options.port && options.csrf
            ? { port: Number(options.port), csrf: String(options.csrf) }
            : discoverLocalLanguageServer();
        if (!ls || !ls.port || !ls.csrf) {
            return resolve({ ok: false, supported: false, error: 'Language server is not running' });
        }

        const payload = JSON.stringify(bodyObj || {});
        const explicitProto = options.protocol === 'http:' || options.protocol === 'https:' ? options.protocol : '';
        const initialProto = explicitProto || _lsProtoByPort.get(ls.port) || 'https:';

        const sendOnce = (protoStr, retried) => {
            const proto = protoStr === 'http:' ? http : https;
            const reqOpts = {
                hostname: '127.0.0.1',
                port: ls.port,
                path: `${LS_SERVICE_PREFIX}/${method}`,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Connect-Protocol-Version': '1',
                    'x-codeium-csrf-token': ls.csrf,
                    'Content-Length': Buffer.byteLength(payload),
                },
                timeout: Number(options.timeoutMs || 4500),
            };
            if (proto === https) reqOpts.rejectUnauthorized = false;

            const req = proto.request(reqOpts, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('error', (err) => {
                    resolve({ ok: false, supported: true, error: err?.message || 'LS RPC stream error' });
                });
                res.on('end', () => {
                    _lsProtoByPort.set(ls.port, protoStr);
                    const rawText = Buffer.concat(chunks).toString('utf8');
                    let parsed = {};
                    try { parsed = rawText ? JSON.parse(rawText) : {}; } catch (_) {}
                    if (res.statusCode === 404 || parsed?.code === 'unimplemented') {
                        return resolve({ ok: false, supported: false, statusCode: res.statusCode, error: parsed?.message || 'BYOK RPC unsupported in this version' });
                    }
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        return resolve({ ok: true, supported: true, statusCode: res.statusCode, data: parsed });
                    }
                    return resolve({
                        ok: false,
                        supported: true,
                        statusCode: res.statusCode,
                        error: parsed?.message || rawText || `LS RPC HTTP ${res.statusCode}`,
                    });
                });
            });
            req.on('timeout', () => {
                try { req.destroy(new Error('LS RPC timeout')); } catch (_) {}
            });
            req.on('error', (err) => {
                const msg = String(err && err.message || '');
                const code = String(err && err.code || '').toUpperCase();
                if (!retried && !explicitProto && (code === 'ERR_SSL_WRONG_VERSION_NUMBER' || code === 'EPROTO' || /WRONG_VERSION_NUMBER|http request to an https server|ssl routines|socket disconnected before secure tls connection/i.test(msg))) {
                    const altProto = protoStr === 'https:' ? 'http:' : 'https:';
                    _lsProtoByPort.set(ls.port, altProto);
                    return sendOnce(altProto, true);
                }
                resolve({ ok: false, supported: false, error: msg || 'LS connection error' });
            });
            req.write(payload);
            req.end();
        };

        sendOnce(initialProto, false);
    });
}

module.exports = {
    getLsRuntimeFilePath,
    recordLsRuntimeInfo,
    discoverLocalLanguageServer,
    callLanguageServerRpc,
};
