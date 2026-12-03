'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const http = require('http');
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
                headers: { 'Content-Type': 'application/json' },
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
