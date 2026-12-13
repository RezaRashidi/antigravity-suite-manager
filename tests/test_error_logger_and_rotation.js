const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy_errlog_test_'));
const accountsDir = path.join(tmpDir, 'accounts');
const errLogDir = path.join(tmpDir, 'logs');
fs.mkdirSync(accountsDir, { recursive: true });
fs.mkdirSync(errLogDir, { recursive: true });

const prevEnv = {
    ANTIGRAVITY_TEST: process.env.ANTIGRAVITY_TEST,
    REAL_HOME: process.env.REAL_HOME,
    ANTIGRAVITY_ACCOUNTS_DIR: process.env.ANTIGRAVITY_ACCOUNTS_DIR,
    ANTIGRAVITY_ERROR_LOG_DIR: process.env.ANTIGRAVITY_ERROR_LOG_DIR,
    ANTIGRAVITY_PROXY_CONFIG: process.env.ANTIGRAVITY_PROXY_CONFIG,
};

process.env.ANTIGRAVITY_TEST = '1';
process.env.REAL_HOME = tmpDir;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = accountsDir;
process.env.ANTIGRAVITY_ERROR_LOG_DIR = errLogDir;
process.env.ANTIGRAVITY_PROXY_CONFIG = path.join(tmpDir, 'proxy.json');

const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
fs.writeFileSync(path.join(accountsDir, 'paid@example.com.json'), JSON.stringify({
    email: 'paid@example.com',
    is_primary: false,
    license_status: 'ok',
    tier_type: 'Paid Pro',
    token: { access_token: 'tok-paid-example', refresh_token: 'rt-paid', expiry: futureIso },
}, null, 2));

const errorLogger = require('../bin/lib/patch/router/error_logger.js');
const { startMultiAccountRouter } = require('../bin/lib/patch/router/server.js');
const { setActiveAccount } = require('../bin/lib/patch/router/bindings.js');

const cleanups = [];

function closeServerSafe(srv) {
    return new Promise((resolve) => {
        try {
            if (!srv || !srv.listening) return resolve();
            try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch (_) {}
            srv.close(() => resolve());
        } catch (_) {
            resolve();
        }
    });
}

after(async () => {
    for (const fn of cleanups.reverse()) {
        try { await fn(); } catch (_) {}
    }
    for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function httpReq(urlStr, opts = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const body = opts.body !== undefined
            ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
            : null;
        const headers = {
            ...(opts.headers || {}),
            ...(body !== null ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        };
        const req = http.request({
            hostname: u.hostname,
            port: Number(u.port),
            path: u.pathname + u.search,
            method: opts.method || 'GET',
            headers,
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(raw); } catch (_) {}
                resolve({ status: res.statusCode, raw, json });
            });
        });
        req.on('error', reject);
        if (body !== null) req.write(body);
        req.end();
    });
}

describe('Error Logger Redaction & 7-Day / 200MB Rotation', () => {
    it('isolates log dir when ANTIGRAVITY_TEST=1 even if ANTIGRAVITY_ACCOUNTS_DIR is set', () => {
        const prevDir = process.env.ANTIGRAVITY_ERROR_LOG_DIR;
        const prevHome = process.env.REAL_HOME;
        delete process.env.ANTIGRAVITY_ERROR_LOG_DIR;
        delete process.env.REAL_HOME;
        try {
            const isolated = errorLogger.getErrorLogDir();
            assert.ok(isolated.startsWith(accountsDir), `Test mode must isolate under accountsDir, got ${isolated}`);
        } finally {
            if (prevDir !== undefined) process.env.ANTIGRAVITY_ERROR_LOG_DIR = prevDir;
            if (prevHome !== undefined) process.env.REAL_HOME = prevHome;
        }
    });

    it('redacts tokens and proxy credentials before writing errors.jsonl', () => {
        errorLogger.resetErrorLoggerStateForTest();
        const activePath = errorLogger.getActiveErrorLogPath();
        try { fs.unlinkSync(activePath); } catch (_) {}

        const rec = errorLogger.logModelError({
            source: 'router',
            category: 'http_error',
            statusCode: 503,
            model: 'gemini-4-neon-high',
            cascadeId: 'chat-redaction-test',
            account: 'user1@example.com',
            proxy: 'socks5://proxyuser:secretpass@127.0.0.1:1080',
            error: 'Authorization: Bearer ya29.super_secret_token_abc failed',
            bodySnippet: '{"refresh_token":"rt_secret_123","message":"Capacity exhausted"}',
        });

        assert.ok(rec, 'Record must be written');
        const raw = fs.readFileSync(activePath, 'utf8');
        assert.strictEqual(raw.includes('secretpass'), false, 'Proxy password must be redacted');
        assert.strictEqual(raw.includes('ya29.super_secret_token_abc'), false, 'Bearer token must be redacted');
        assert.strictEqual(raw.includes('rt_secret_123'), false, 'JSON token fields must be redacted');
        assert.ok(raw.includes('gemini-4-neon-high'));
        const st = fs.statSync(activePath);
        assert.strictEqual(st.mode & 0o077, 0, 'Error log file must have 0600 permissions');
    });

    it('rotates daily, uses 200MB default cap, and purges logs older than 7 days', () => {
        assert.strictEqual(errorLogger.RETENTION_DAYS, 7);
        assert.strictEqual(errorLogger.MAX_SINGLE_FILE_BYTES, 200 * 1024 * 1024);

        const rotDir = path.join(tmpDir, 'rot_test');
        fs.mkdirSync(rotDir, { recursive: true });
        process.env.ANTIGRAVITY_ERROR_LOG_DIR = rotDir;
        errorLogger.resetErrorLoggerStateForTest();

        const day0 = new Date(2026, 11, 1, 10, 0, 0).getTime(); // 2026-12-01
        const day6 = new Date(2026, 11, 7, 10, 0, 0).getTime(); // 2026-12-07
        const day7 = new Date(2026, 11, 8, 10, 0, 0).getTime(); // 2026-12-08

        const activePath = path.join(rotDir, 'errors.jsonl');

        // Write day 0 error and set mtime to day 0
        errorLogger.logModelError({ model: 'gemini-4-neon-high', error: 'day0-err' }, day0);
        fs.utimesSync(activePath, new Date(day0), new Date(day0));

        // Write day 6 error -> rolls day 0 to errors-2026-12-01.jsonl and keeps it (within 7 days)
        errorLogger.resetErrorLoggerStateForTest();
        errorLogger.logModelError({ model: 'gemini-4-neon-high', error: 'day6-err' }, day6);
        const arc0 = path.join(rotDir, 'errors-2026-12-01.jsonl');
        assert.ok(fs.existsSync(arc0), 'Day 0 log must rotate to errors-2026-12-01.jsonl and stay within 7 days');
        fs.utimesSync(arc0, new Date(day0), new Date(day0));
        fs.utimesSync(activePath, new Date(day6), new Date(day6));

        // Write day 7 error -> rolls day 6 to errors-2026-12-07.jsonl AND deletes errors-2026-12-01.jsonl (>= 7 days old)
        errorLogger.resetErrorLoggerStateForTest();
        errorLogger.logModelError({ model: 'gemini-4-neon-high', error: 'day7-err' }, day7);
        fs.utimesSync(activePath, new Date(day7), new Date(day7));

        const arc1 = path.join(rotDir, 'errors-2026-12-07.jsonl');
        assert.strictEqual(fs.existsSync(arc0), false, '7-day-old errors-2026-12-01.jsonl must be deleted');
        assert.ok(fs.existsSync(arc1), '1-day-old errors-2026-12-07.jsonl must be kept');
        assert.ok(fs.existsSync(activePath), 'Today active errors.jsonl must exist');

        const res = errorLogger.readRecentErrors({ nowMs: day7, model: 'neon' });
        assert.strictEqual(res.retentionDays, 7);
        assert.strictEqual(res.totalMatched, 2, 'Only day6 and day7 errors remain within 7-day retention');
        assert.strictEqual(res.errors[0].error, 'day7-err');
        assert.strictEqual(res.errors[1].error, 'day6-err');

        // Size-based intra-day rotation test
        errorLogger.resetErrorLoggerStateForTest();
        const rotRes = errorLogger.rotateErrorLogsIfNeeded(day7, { maxSingleFileBytes: 10 });
        assert.ok(rotRes.rotatedFiles.includes('errors-2026-12-08.jsonl'), 'Oversized active log must rotate with unique suffix');

        // Restore default test dir
        process.env.ANTIGRAVITY_ERROR_LOG_DIR = errLogDir;
        errorLogger.resetErrorLoggerStateForTest();
    });
});

describe('Router Neon Error Capture & /api/multi-account/errors', () => {
    it('captures 503 capacity, 200 SSE empty output, inline SSE error, and network failure with model metadata', async () => {
        const cleanDir = path.join(tmpDir, 'router_errs');
        fs.mkdirSync(cleanDir, { recursive: true });
        process.env.ANTIGRAVITY_ERROR_LOG_DIR = cleanDir;
        errorLogger.resetErrorLoggerStateForTest();

        let mode = '503';
        const mockUp = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                if (mode === '503') {
                    res.writeHead(503, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        error: {
                            code: 503,
                            status: 'UNAVAILABLE',
                            message: 'No capacity available for model gemini-4-neon-high on the server',
                        },
                    }));
                    return;
                }
                if (mode === 'empty_sse') {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ thought: true, text: 'analyzing...' }] }, finishReason: 'STOP' }] } })}\n\n`);
                    res.end('data: [DONE]\n\n');
                    return;
                }
                if (mode === 'sse_error') {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.end(`data: ${JSON.stringify({ error: { code: 500, status: 'INTERNAL', message: 'Neon internal backend error' } })}\n\n`);
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
            });
        });

        await new Promise((r) => mockUp.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(mockUp));

        setActiveAccount('paid@example.com');
        const srv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            upstreamHost: '127.0.0.1',
            upstreamPort: mockUp.address().port,
            upstreamProtocol: 'http:',
            thinkingWatchdogMs: 0,
            streamIdleTimeoutMs: 0,
        });
        await new Promise((r) => (srv.listening ? r() : srv.once('listening', r)));
        cleanups.push(() => closeServerSafe(srv));

        const base = `http://127.0.0.1:${srv.address().port}`;

        // 1. HTTP 503 No capacity on gemini-4-neon-high
        mode = '503';
        const r503 = await httpReq(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            body: { cascadeId: 'neon-chat-1', model: 'gemini-4-neon-high' },
        });
        assert.strictEqual(r503.status, 503);

        // 2. HTTP 200 SSE with thought-only + empty visible output (root cause of model output error)
        mode = 'empty_sse';
        const rEmpty = await httpReq(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            body: { cascadeId: 'neon-chat-2', model: 'gemini-4-neon-high' },
        });
        assert.strictEqual(rEmpty.status, 200);

        // 3. HTTP 200 SSE with inline error payload
        mode = 'sse_error';
        const rSseErr = await httpReq(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            body: { cascadeId: 'neon-chat-3', model: 'gemini-4-neon-xhigh' },
        });
        assert.strictEqual(rSseErr.status, 200);

        // 4. Upstream TCP ECONNREFUSED failure
        await closeServerSafe(mockUp);
        const rNet = await httpReq(`${base}/v1internal:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            body: { cascadeId: 'neon-chat-4', model: 'gemini-4-neon-medium' },
        });
        assert.strictEqual(rNet.status, 502);

        // Query GET /api/multi-account/errors?model=neon
        const apiRes = await httpReq(`${base}/api/multi-account/errors?model=neon&limit=20`, {
            headers: { 'X-Agy-Session-Token': srv.sessionToken },
        });
        assert.strictEqual(apiRes.status, 200);
        assert.strictEqual(apiRes.json.ok, true);
        assert.strictEqual(apiRes.json.retentionDays, 7);
        assert.strictEqual(apiRes.json.totalMatched, 4);

        const cats = new Set(apiRes.json.errors.map((e) => e.category));
        assert.ok(cats.has('http_error'), 'Must capture HTTP 503 capacity error');
        assert.ok(cats.has('empty_model_output'), 'Must capture 200 OK SSE empty model output');
        assert.ok(cats.has('sse_error'), 'Must capture inline SSE JSON error');
        assert.ok(cats.has('network_error'), 'Must capture upstream TCP/TLS error');

        const err503 = apiRes.json.errors.find((e) => e.category === 'http_error');
        assert.strictEqual(err503.statusCode, 503);
        assert.strictEqual(err503.model, 'gemini-4-neon-high');
        assert.ok(err503.error.includes('No capacity available'));
    });

    it('decodes gzip non-failover HTTP >=400 error responses in server.js without ReferenceError', async () => {
        const zlib = require('zlib');
        errorLogger.resetErrorLoggerStateForTest();

        const mockUp = http.createServer((req, res) => {
            req.resume();
            req.on('end', () => {
                const payload = zlib.gzipSync(Buffer.from(JSON.stringify({
                    error: {
                        code: 400,
                        status: 'INVALID_ARGUMENT',
                        message: 'Gzip bad request body field',
                    },
                }), 'utf8'));
                res.writeHead(400, {
                    'Content-Type': 'application/json',
                    'Content-Encoding': 'gzip',
                });
                res.end(payload);
            });
        });

        await new Promise((r) => mockUp.listen(0, '127.0.0.1', r));
        cleanups.push(() => closeServerSafe(mockUp));

        setActiveAccount('paid@example.com');
        const srv = startMultiAccountRouter(0, {
            allowNewInstance: true,
            upstreamHost: '127.0.0.1',
            upstreamPort: mockUp.address().port,
            upstreamProtocol: 'http:',
            thinkingWatchdogMs: 0,
            streamIdleTimeoutMs: 0,
        });
        await new Promise((r) => (srv.listening ? r() : srv.once('listening', r)));
        cleanups.push(() => closeServerSafe(srv));

        const base = `http://127.0.0.1:${srv.address().port}`;
        const r400 = await httpReq(`${base}/v1internal:fetchAvailableModels`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer dummy' },
            body: { cascadeId: 'gzip-err-chat-1' },
        });
        assert.strictEqual(r400.status, 400);

        // Give upRes.on('end') callback a tick to flush error_logger.
        await new Promise((r) => setTimeout(r, 30));
        const apiRes = await httpReq(`${base}/api/multi-account/errors?limit=20`, {
            headers: { 'X-Agy-Session-Token': srv.sessionToken },
        });
        assert.strictEqual(apiRes.status, 200);
        const err400 = apiRes.json.errors.find((e) => e.statusCode === 400);
        assert.ok(err400, 'Expected HTTP 400 error decoded and logged via server.js upRes.on("end")');
        assert.ok(err400.error.includes('Gzip bad request body field'));
    });

    it('exports all cross-module symbols imported by router modules (no missing ReferenceError)', () => {
        const accountsMod = require('../bin/lib/patch/router/accounts.js');
        assert.strictEqual(typeof accountsMod.maskKeySuffix, 'function');
        assert.strictEqual(accountsMod.maskKeySuffix('AIzaSy1234567890'), '7890');
    });
});
