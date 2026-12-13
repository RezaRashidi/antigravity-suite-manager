'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const http = require('http');
const _isolatedStallDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stall-test-'));
process.env.REAL_HOME = _isolatedStallDir;
process.env.ANTIGRAVITY_ACCOUNTS_DIR = path.join(_isolatedStallDir, 'accounts');
process.env.ANTIGRAVITY_TEST = '1';
test.after(() => { try { fs.rmSync(_isolatedStallDir, { recursive: true, force: true }); } catch (_) {} });
const usageLive = require('../bin/lib/patch/router/usage_live.js');
const catalog = require('../bin/lib/patch/experiments_catalog.js');
const routerServer = require('../bin/lib/patch/router/server.js');

test('computeStreamTiming marks buffered burst after 5-min thinking wait as buffered-after-wait (not 0.3 tok/s)', () => {
    const start = 1_700_000_000_000;
    const now = start + 300_180; // 5 min wait + 180ms buffered flush
    const cur = {
        startedAt: start,
        firstTokenAt: start + 300_000,
        ttftMs: 300_000,
        tokenChunks: 1,
        activeGenMs: 0,
        stallMs: 0,
        output: 80,
    };
    const res = usageLive.computeStreamTiming(cur, now);
    assert.equal(res.bufferedAfterWait, true);
    assert.equal(res.rateQuality, 'buffered-after-wait');
    assert.equal(res.genMs, 0);
    assert.equal(res.e2eMs, 300_180);
});

test('computeStreamTiming strips mid-stream 5-minute thinking stall gap from active decode genMs', () => {
    const start = 1_700_000_000_000;
    const firstTok = start + 2_000;
    const now = firstTok + 305_000; // 300s stall gap + 5s active streaming of 1000 tokens
    const cur = {
        startedAt: start,
        firstTokenAt: firstTok,
        ttftMs: 2_000,
        tokenChunks: 45,
        activeGenMs: 5_000,
        stallMs: 300_000,
        output: 1000,
    };
    const res = usageLive.computeStreamTiming(cur, now);
    assert.equal(res.bufferedAfterWait, false);
    assert.equal(res.genMs, 5_000);
    assert.equal(res.stallMs, 300_000);
    const tps = cur.output / (res.genMs / 1000);
    assert.ok(tps >= 190 && tps <= 210, `Expected ~200 tok/s, got ${tps}`);
});

test('legacy buffered-after-wait router_timings rows are quarantined and 5-min turns match transcript', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-speed-test-'));
    const prevRealHome = process.env.REAL_HOME;
    const prevIsoChats = process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS;
    try {
        process.env.REAL_HOME = tmp;
        delete process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS;
        const cid = '11111111-2222-3333-4444-555555555555';
        const logsDir = path.join(tmp, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });

        const t0 = Date.parse('2026-12-03T10:00:00.000Z');
        // Turn 1: Real 5-minute (300s) turn that decoded 2000 tokens in 10s (200 tok/s)
        const t1End = t0 + 310_000;
        // Turn 2: Legacy polluted buffered-after-wait row (30.7s TTFT, 195ms flush, genMs==totalMs, 1.9 tok/s)
        const t2Start = t1End + 5_000;
        const t2End = t2Start + 30_905;

        const timingsLines = [
            JSON.stringify({
                ts: t1End,
                startedAt: t0,
                firstTokenAt: t0 + 300_000,
                endedAt: t1End,
                ttftMs: 300_000,
                genMs: 10_000,
                totalMs: 310_000,
                outputTokens: 2000,
                tokPerSec: 200,
                rateQuality: 'ok',
            }),
            JSON.stringify({
                ts: t2End,
                startedAt: t2Start,
                firstTokenAt: t2Start + 30_710,
                endedAt: t2End,
                ttftMs: 30_710,
                genMs: 30_905,
                totalMs: 30_905,
                outputTokens: 60,
                tokPerSec: 1.9,
                rateQuality: 'ok',
            }),
        ];
        fs.writeFileSync(path.join(logsDir, 'router_timings.jsonl'), timingsLines.join('\n') + '\n', 'utf8');

        const transcriptLines = [
            JSON.stringify({ type: 'USER_INPUT', step_index: 0, user_input: 'Analyze', timestamp: new Date(t0).toISOString() }),
            JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 1,
                model: 'gemini-3-pro',
                input_tokens: 500,
                cache_read_tokens: 1500,
                output_tokens: 2000,
                timestamp: new Date(t1End + 1000).toISOString(),
            }),
            JSON.stringify({ type: 'USER_INPUT', step_index: 2, user_input: 'Short reply', timestamp: new Date(t2Start).toISOString() }),
            JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 3,
                model: 'gemini-3-pro',
                input_tokens: 500,
                cache_read_tokens: 1500,
                output_tokens: 60,
                timestamp: new Date(t2End + 500).toISOString(),
            }),
        ];
        fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n') + '\n', 'utf8');

        const usage = usageLive.getActiveCascadeUsage(cid);
        assert.equal(usage.turns, 2);
        // Turn 1 (5 min long) MUST have matched router_timings and reported 200 tok/s
        assert.equal(usage.turnsList[0].tokPerSec, 200);
        // Turn 2 (legacy buffered-after-wait) MUST be quarantined (0 decode tok/s, not 1.9!)
        assert.equal(usage.turnsList[1].tokPerSec, 0);
        assert.equal(usage.turnsList[1].rateQuality, 'buffered-after-wait');
        // Session decodeTokPerSec stays clean at 200 tok/s (unpolluted by 1.9 tok/s)
        assert.equal(usage.decodeTokPerSec, 200);
        assert.equal(usage.tokPerSec, 200);
    } finally {
        if (prevRealHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = prevRealHome;
        if (prevIsoChats === undefined) delete process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS;
        else process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS = prevIsoChats;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('isolated accounts flag prevents accounts.js from leaking REAL_HOME native token', () => {
    const realHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-real-'));
    const cloneHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-clone-'));
    const prevRealHome = process.env.REAL_HOME;
    const prevHome = process.env.HOME;
    const prevIso = process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS;
    const prevTest = process.env.ANTIGRAVITY_TEST;
    try {
        fs.mkdirSync(path.join(realHome, '.gemini'), { recursive: true });
        fs.writeFileSync(path.join(realHome, '.gemini', 'jetski-standalone-oauth-token'), '{"access_token":"real"}', 'utf8');
        process.env.REAL_HOME = realHome;
        process.env.HOME = cloneHome;
        process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS = '1';
        process.env.ANTIGRAVITY_TEST = '1';

        const accountsModPath = require.resolve('../bin/lib/patch/router/accounts.js');
        delete require.cache[accountsModPath];
        const accounts = require('../bin/lib/patch/router/accounts.js');
        const files = accounts.findPrimaryTokenFiles ? accounts.findPrimaryTokenFiles() : [];
        for (const f of files) {
            assert.ok(!f.startsWith(realHome), `Isolated clone leaked REAL_HOME token: ${f}`);
        }
    } finally {
        if (prevRealHome === undefined) delete process.env.REAL_HOME;
        else process.env.REAL_HOME = prevRealHome;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevIso === undefined) delete process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS;
        else process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS = prevIso;
        if (prevTest === undefined) delete process.env.ANTIGRAVITY_TEST;
        else process.env.ANTIGRAVITY_TEST = prevTest;
        fs.rmSync(realHome, { recursive: true, force: true });
        fs.rmSync(cloneHome, { recursive: true, force: true });
    }
});

test('thinking stall watchdog catalog defaults to 100s and sanitizes custom values', () => {
    const def = catalog.sanitizeExperimentsPayload(null);
    assert.equal(def.flags['enable-thinking-stall-watchdog'], true);
    assert.equal(def.config.thinkingStallTimeoutSec, 100);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { thinkingStallTimeoutSec: 0 } }).config.thinkingStallTimeoutSec, 0);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { thinkingStallTimeoutSec: 15 } }).config.thinkingStallTimeoutSec, 30);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { thinkingStallTimeoutSec: 999 } }).config.thinkingStallTimeoutSec, 600);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { thinkingStallTimeoutSec: 150 } }).config.thinkingStallTimeoutSec, 150);
});

test('createThinkingLoopMonitor detects repetitive thoughts and recognizes visible answers', () => {
    const mon = routerServer.createThinkingLoopMonitor();
    const para = 'Let me re-evaluate this exact dependency graph and double-check every single step carefully.';
    for (let i = 0; i < 3; i++) {
        const s = mon.feed(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: para + '\n\n' }] } }] })}\n\n`);
        assert.equal(s.hasAnswer, false);
        assert.equal(s.loopDetected, false);
    }
    const fourth = mon.feed(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: para + '\n\n' }] } }] })}\n\n`);
    assert.equal(fourth.loopDetected, true);

    const mon2 = routerServer.createThinkingLoopMonitor();
    const ans = mon2.feed(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Final answer' }] } }] })}\n\n`);
    assert.equal(ans.hasAnswer, true);
});

test('router thinking stall watchdog aborts thought-only stream, allows normal answer, retries TTFB, and supports manual abort', async () => {
    let mode = 'stall';
    let ttfbAttempts = 0;
    const upstream = http.createServer((req, res) => {
        if (mode === 'ttfb_retry') {
            ttfbAttempts += 1;
            if (ttfbAttempts === 1) {
                // Stay silent to trigger TTFB timeout + retry
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Recovered after retry' }] } }] })}\n\n`);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Still thinking...' }] } }] })}\n\n`);
        if (mode === 'normal') {
            setTimeout(() => {
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Actual answer!' }] } }] })}\n\n`);
                res.end();
            }, 60);
        } else if (mode === 'stall' || mode === 'manual') {
            const iv = setInterval(() => {
                if (res.destroyed || res.writableEnded) { clearInterval(iv); return; }
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Still thinking...' }] } }] })}\n\n`);
            }, 40);
            res.on('close', () => clearInterval(iv));
        }
    });

    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const upPort = upstream.address().port;

    const routerSrv = routerServer.startMultiAccountRouter(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        upstreamHost: '127.0.0.1',
        upstreamPort: upPort,
        thinkingWatchdogMs: 220,
        ttfbTimeoutMs: 120,
    });
    await new Promise((r) => routerSrv.once('listening', r));
    const rPort = routerSrv.address().port;

    const postGen = (cid) => new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port: rPort,
            path: '/v1internal:streamGenerateContent?alt=sse',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c.toString('utf8'); });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ cascadeId: cid, model: 'gemini-3-pro' }));
    });

    try {
        // 1. Stalled thinking stream gets aborted cleanly by watchdog (~220ms)
        mode = 'stall';
        const cidStall = 'aaaa1111-2222-3333-4444-555555555555';
        const t0 = Date.now();
        const r1 = await postGen(cidStall);
        const dt = Date.now() - t0;
        assert.equal(r1.status, 200);
        assert.ok(dt < 2000, `Expected watchdog abort within 2s, took ${dt}ms`);
        const u1 = usageLive.getActiveCascadeUsage(cidStall);
        assert.equal(u1.lastAbortReason, 'thinking_stall_watchdog');

        // 2. Normal stream with answer completes cleanly without abort
        mode = 'normal';
        const cidOk = 'bbbb1111-2222-3333-4444-555555555555';
        const r2 = await postGen(cidOk);
        assert.equal(r2.status, 200);
        assert.ok(r2.body.includes('Actual answer!'));
        const u2 = usageLive.getActiveCascadeUsage(cidOk);
        assert.equal(u2.lastAbortReason, null);

        // 3. Silent TTFB timeout automatically retries once and recovers
        mode = 'ttfb_retry';
        ttfbAttempts = 0;
        const cidRetry = 'cccc1111-2222-3333-4444-555555555555';
        const r3 = await postGen(cidRetry);
        assert.equal(r3.status, 200);
        assert.equal(ttfbAttempts, 2);
        assert.ok(r3.body.includes('Recovered after retry'));

        // 4. Manual POST /api/usage/abort-stream stops an active stream immediately
        mode = 'manual';
        const cidManual = 'dddd1111-2222-3333-4444-555555555555';
        const genPromise = postGen(cidManual);
        await new Promise((r) => setTimeout(r, 60));
        const abortRes = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port: rPort,
                path: '/api/usage/abort-stream',
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Agy-Session-Token': routerSrv.sessionToken },
            }, (res) => {
                let b = '';
                res.on('data', (c) => { b += c.toString('utf8'); });
                res.on('end', () => resolve(JSON.parse(b)));
            });
            req.on('error', reject);
            req.end(JSON.stringify({ cascadeId: cidManual }));
        });
        assert.equal(abortRes.aborted, true);
        await genPromise;
        const u4 = usageLive.getActiveCascadeUsage(cidManual);
        assert.equal(u4.lastAbortReason, 'manual_abort');
    } finally {
        routerSrv.close();
        upstream.close();
    }
});

test('router header-deferred retry recovers 200-OK 0-token stalls, empty keepalives do not extend idle timeout, and single-chat abort isolates parallel chats', async () => {
    let scenario = 'zero_token';
    let zeroTokenAttempts = 0;

    const upstream = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c.toString('utf8'); });
        req.on('end', () => {
            if (scenario === 'zero_token') {
                zeroTokenAttempts += 1;
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (zeroTokenAttempts === 1) {
                    // Send empty SSE keepalives with 0 meaningful tokens -> should buffer headers and transparently retry
                    res.write(':\n\n');
                    res.write('data: {"candidates":[]}\n\n');
                    return;
                }
                res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Transparent retry succeeded!' }] }, finishReason: 'STOP' }] })}\n\n`);
                return;
            }

            if (scenario === 'keepalive_idle') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Partial answer...' }] } }] })}\n\n`);
                const iv = setInterval(() => {
                    if (res.destroyed || res.writableEnded) { clearInterval(iv); return; }
                    // Empty keepalives must NOT reset meaningful streamIdleTimeout
                    res.write(':\n\n');
                }, 40);
                res.on('close', () => clearInterval(iv));
                return;
            }

            if (scenario === 'parallel_isolation') {
                const isStallChat = body.includes('stall-parallel-a');
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                if (isStallChat) {
                    const iv = setInterval(() => {
                        if (res.destroyed || res.writableEnded) { clearInterval(iv); return; }
                        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Thinking forever...' }] } }] })}\n\n`);
                    }, 35);
                    res.on('close', () => clearInterval(iv));
                } else {
                    res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Part 1 ' }] } }] })}\n\n`);
                    setTimeout(() => {
                        if (!res.destroyed && !res.writableEnded) {
                            res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Part 2 ' }] } }] })}\n\n`);
                        }
                    }, 90);
                    setTimeout(() => {
                        if (!res.destroyed && !res.writableEnded) {
                            res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Healthy chat B unaffected!' }] }, finishReason: 'STOP' }] })}\n\n`);
                            res.end();
                        }
                    }, 220);
                }
            }
        });
    });

    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const routerSrv = routerServer.startMultiAccountRouter(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        upstreamHost: '127.0.0.1',
        upstreamPort: upstream.address().port,
        thinkingWatchdogMs: 160,
        streamIdleTimeoutMs: 160,
        zeroTokenTimeoutMs: 120,
        ttfbTimeoutMs: 500,
    });
    await new Promise((r) => routerSrv.once('listening', r));
    const rPort = routerSrv.address().port;

    const postGen = (cid, marker) => new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port: rPort,
            path: '/v1internal:streamGenerateContent?alt=sse',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        }, (res) => {
            let b = '';
            res.on('data', (c) => { b += c.toString('utf8'); });
            res.on('end', () => resolve({ status: res.statusCode, body: b }));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ cascadeId: cid, model: 'gemini-4-hydrogen-high', contents: [{ parts: [{ text: marker || cid }] }] }));
    });

    try {
        // 1. Zero-token post-200 hang retries transparently on attempt 2
        scenario = 'zero_token';
        const rZero = await postGen('1111aaaa-2222-3333-4444-555555555555');
        assert.equal(rZero.status, 200);
        assert.equal(zeroTokenAttempts, 2);
        assert.ok(rZero.body.includes('Transparent retry succeeded!'));

        // 2. Empty SSE keepalives do NOT keep streamIdleTimeoutMs alive forever
        scenario = 'keepalive_idle';
        const cidIdle = '2222aaaa-2222-3333-4444-555555555555';
        const rIdle = await postGen(cidIdle);
        assert.equal(rIdle.status, 200);
        assert.ok(rIdle.body.includes('DEADLINE_EXCEEDED'), 'Idle abort must emit explicit SSE DEADLINE_EXCEEDED error frame');
        assert.equal(usageLive.getActiveCascadeUsage(cidIdle).lastAbortReason, 'stream_idle_timeout');

        // 3. Aborting stuck chat A never resets/drops parallel healthy chat B
        scenario = 'parallel_isolation';
        const cidA = '3333aaaa-2222-3333-4444-555555555555';
        const cidB = '4444aaaa-2222-3333-4444-555555555555';
        const [rA, rB] = await Promise.all([
            postGen(cidA, 'stall-parallel-a'),
            postGen(cidB, 'healthy-parallel-b'),
        ]);
        assert.ok(rA.body.includes('DEADLINE_EXCEEDED'));
        assert.equal(rB.status, 200);
        assert.ok(rB.body.includes('Healthy chat B unaffected!'), 'Parallel healthy chat B must survive chat A watchdog abort');
    } finally {
        routerSrv.close();
        upstream.close();
    }
});

test('auto-recover stall catalog defaults, proxy half-open socket cleanup, and UI recovery safety guards hold', () => {
    const def = catalog.sanitizeExperimentsPayload(null);
    assert.equal(def.flags['enable-auto-recover-stall'], true);
    assert.equal(def.config.workingStallTimeoutSec, 90);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { workingStallTimeoutSec: 0 } }).config.workingStallTimeoutSec, 0);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { workingStallTimeoutSec: 12 } }).config.workingStallTimeoutSec, 30);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { workingStallTimeoutSec: 999 } }).config.workingStallTimeoutSec, 600);
    assert.equal(catalog.sanitizeExperimentsPayload({ config: { workingStallTimeoutSec: 120 } }).config.workingStallTimeoutSec, 120);

    const proxySrc = [
        fs.readFileSync(path.join(__dirname, '../vendor/antigravity-model-proxy/dist/proxy.js'), 'utf8'),
        fs.readFileSync(path.join(__dirname, '../vendor/antigravity-model-proxy/dist/proxy/googleUpstream.js'), 'utf8'),
    ].join('\n');
    assert.ok(proxySrc.includes('else if (!res.destroyed && !res.writableEnded)'), 'proxyToGoogle must close half-open downstream res when upstream errors or times out post-headers');

    const vm = require('vm');
    const uiSrc = require(path.join(__dirname, '../bin/lib/patch/ui_parts_loader.js')).loadUiSource(path.join(__dirname, '../bin/lib/patch/experiments/suite_features_ui.js'));
    const win = {
        addEventListener: () => {},
        dispatchEvent: () => {},
        location: { pathname: '/', hash: '', href: 'http://127.0.0.1/' },
    };
    const doc = {
        hidden: false,
        documentElement: { dataset: {} },
        body: { dataset: {} },
        head: { appendChild: () => {} },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {}, remove: () => {} }),
    };
    win.document = doc;
    vm.runInNewContext(uiSrc, {
        window: win,
        document: doc,
        globalThis: win,
        CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        console,
    });
    const evalStall = win.__antigravitySuiteFeatures.evaluateStallRecoveryState;
    assert.equal(typeof evalStall, 'function');

    const now = 1_700_000_200_000;
    const baseCtx = {
        enabled: true,
        timeoutMs: 90_000,
        isWorking: true,
        hasPendingApproval: false,
        hasAliveSubagent: false,
        hasDraft: false,
        hidden: false,
        isStreaming: false,
        liveOutputTokens: 0,
        lastChunkAtMs: 0,
        lastTranscriptMtimeMs: 0,
        lastProgressAtMs: now - 95_000,
        routerAbortAtMs: 0,
        routerAbortReason: '',
        recoveryAttempts: 0,
        maxAttempts: 2,
        suppressed: false,
        now,
    };

    assert.equal(evalStall(baseCtx).action, 'trigger');
    assert.equal(evalStall({ ...baseCtx, hasPendingApproval: true }).action, 'blocked_approval');
    assert.equal(evalStall({ ...baseCtx, hasAliveSubagent: true }).action, 'blocked_subagent');
    assert.equal(evalStall({ ...baseCtx, hasDraft: true }).action, 'blocked_draft');
    assert.equal(evalStall({ ...baseCtx, hidden: true }).action, 'idle');
    assert.equal(evalStall({ ...baseCtx, recoveryAttempts: 2 }).action, 'max_attempts');
    assert.equal(evalStall({ ...baseCtx, isStreaming: true, liveOutputTokens: 42, lastChunkAtMs: now - 5_000 }).action, 'wait');
    // Post router watchdog abort escalates cleanly at >=10s even before 90s full working timeout
    assert.equal(evalStall({
        ...baseCtx,
        lastProgressAtMs: now - 15_000,
        routerAbortReason: 'thinking_stall_watchdog',
        routerAbortAtMs: now - 11_000,
    }).action, 'trigger');
    // Never collide with active router watchdog (100s) or its adaptive 1.5x (150s) window during streaming
    assert.equal(evalStall({
        ...baseCtx,
        isStreaming: true,
        thinkingTimeoutMs: 100_000,
        lastProgressAtMs: now - 110_000,
    }).action, 'wait');
    assert.equal(evalStall({
        ...baseCtx,
        isStreaming: true,
        thinkingTimeoutMs: 100_000,
        watchdogExtendedMs: 150_000,
        lastProgressAtMs: now - 155_000,
    }).action, 'wait');
    // Circuit breaker halts auto-retry loop after repeated stalls
    assert.equal(evalStall({ ...baseCtx, stallLoopDetected: true }).action, 'circuit_open');
});

test('router sticky zero-token retry preserves same account and adaptive 1.5x escalation breaks stall loops across gzip streams', async () => {
    const zlib = require('zlib');
    let phase = 'adaptive_stall';
    let attemptCount = 0;

    const upstream = http.createServer((req, res) => {
        attemptCount += 1;
        if (phase === 'adaptive_stall') {
            // Stream gzip-compressed SSE so Z_SYNC_FLUSH path is also exercised
            const gz = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip' });
            gz.pipe(res);
            gz.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Deep reasoning...' }] } }] })}\n\n`);
            if (attemptCount === 1) {
                // Keep thinking beyond base 220ms -> hits thinking_stall_watchdog (stall#1)
                const iv = setInterval(() => {
                    if (res.destroyed || res.writableEnded) { clearInterval(iv); return; }
                    gz.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ thought: true, text: 'Still reasoning...' }] } }] })}\n\n`);
                }, 60);
                res.on('close', () => clearInterval(iv));
                return;
            }
            // On attempt 2 (adaptive 1.5x = 330ms window), pause 260ms (> base 220ms, < escalated 330ms!) then emit final answer
            setTimeout(() => {
                if (!res.destroyed && !res.writableEnded) {
                    gz.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Resolved inside 1.5x adaptive window!' }] }, finishReason: 'STOP' }] })}\n\n`);
                    gz.end();
                }
            }, 260);
            return;
        }

        if (phase === 'sticky_zero_tok') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (attemptCount === 1) {
                res.write(':\n\n');
                return;
            }
            res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Sticky retry answer!' }] }, finishReason: 'STOP' }] })}\n\n`);
        }
    });

    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const routerSrv = routerServer.startMultiAccountRouter(0, {
        allowNewInstance: true,
        host: '127.0.0.1',
        upstreamProtocol: 'http:',
        upstreamHost: '127.0.0.1',
        upstreamPort: upstream.address().port,
        thinkingWatchdogMs: 220,
        zeroTokenTimeoutMs: 110,
        ttfbTimeoutMs: 500,
    });
    await new Promise((r) => routerSrv.once('listening', r));
    const rPort = routerSrv.address().port;

    const postGen = (cid) => new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port: rPort,
            path: '/v1internal:streamGenerateContent?alt=sse',
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                let raw = Buffer.concat(chunks);
                if (String(res.headers['content-encoding'] || '').includes('gzip')) {
                    try { raw = zlib.gunzipSync(raw); } catch (_) {}
                }
                resolve({ status: res.statusCode, body: raw.toString('utf8') });
            });
        });
        req.on('error', reject);
        req.end(JSON.stringify({ cascadeId: cid, model: 'gemini-4-neon-high', contents: [{ parts: [{ text: 'test' }] }] }));
    });

    try {
        // 1. First request stalls at base 220ms -> sets consecutiveStalls = 1 and watchdogExtendedMs = 330
        const cidAdapt = '5555aaaa-2222-3333-4444-555555555555';
        const r1 = await postGen(cidAdapt);
        assert.equal(r1.status, 200);
        assert.ok(r1.body.includes('DEADLINE_EXCEEDED'));
        const uAfterStall = usageLive.getActiveCascadeUsage(cidAdapt);
        assert.equal(uAfterStall.consecutiveStalls, 1);
        assert.equal(uAfterStall.watchdogExtendedMs, 330);

        // 2. Immediate retry uses 1.5x window (330ms), survives 260ms pause cleanly, and resets stall state to 0
        const r2 = await postGen(cidAdapt);
        assert.equal(r2.status, 200);
        assert.ok(r2.body.includes('Resolved inside 1.5x adaptive window!'), '2nd attempt must survive 260ms pause via 1.5x adaptive escalation');
        const uRecovered = usageLive.getActiveCascadeUsage(cidAdapt);
        assert.equal(uRecovered.consecutiveStalls, 0);
        assert.equal(uRecovered.stallLoopDetected, false);

        // 3. Zero-token retry resets attemptCount cleanly and succeeds transparently
        phase = 'sticky_zero_tok';
        attemptCount = 0;
        const rZero = await postGen('6666aaaa-2222-3333-4444-555555555555');
        assert.equal(attemptCount, 2);
        assert.ok(rZero.body.includes('Sticky retry answer!'));
    } finally {
        routerSrv.close();
        upstream.close();
    }
});

test('production adaptive watchdog scales zeroToken/hardCap timeouts for deep thinking & concurrent streams', () => {
    const rw = require('../bin/lib/patch/router/router_watchdog.js');
    const prevSize = rw.routerState.activeGenStreams.size;
    try {
        const single = rw.resolveAdaptiveWatchdogTimeouts('cid-prod-single', { enabled: true, timeoutSec: 100, timeoutMs: 100000 });
        assert.equal(single.effectiveThinkingMs, 100000);
        assert.ok(single.thinkingHardCapMs >= 240000, 'Production thinking hard-cap must allow >=240s when thought tokens stream');
        assert.ok(single.zeroTokenMs >= 75000, 'Production zeroTokenMs baseline must be >=75s');

        rw.routerState.activeGenStreams.set('sub-1', { abort: () => {} });
        rw.routerState.activeGenStreams.set('sub-2', { abort: () => {} });
        const conc = rw.resolveAdaptiveWatchdogTimeouts('cid-prod-conc', { enabled: true, timeoutSec: 100, timeoutMs: 100000 });
        assert.ok(conc.zeroTokenMs > single.zeroTokenMs, 'Concurrent streams must boost zeroToken timeout');
        assert.ok(conc.thinkingHardCapMs > single.thinkingHardCapMs, 'Concurrent streams must boost thinkingHardCapMs');
    } finally {
        rw.routerState.activeGenStreams.delete('sub-1');
        rw.routerState.activeGenStreams.delete('sub-2');
        assert.equal(rw.routerState.activeGenStreams.size, prevSize);
    }
});
