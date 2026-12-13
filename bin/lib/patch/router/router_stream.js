'use strict';
/**
 * Upstream SSE/JSON generation response streaming, gzip/usage tapping, and adaptive stall watchdogs.
 */
const zlib = require('zlib');
const { logTraffic } = require('./bindings.js');
const { loadAllAccounts, clearAccountUnhealthy, recordAccountRateLimit, clearAccountRateLimit } = require('./accounts.js');
const { logModelError, recordRouterUiEvent } = require('./error_logger.js');
const { recordStreamUsageChunk, recordStreamEnd } = require('./usage_live.js');
const {
    routerState,
    recordCascadeStallAbort,
    clearCascadeStallState,
    resolveAdaptiveWatchdogTimeouts,
    createThinkingLoopMonitor,
} = require('./router_watchdog.js');
const { extractRateLimitResetTime } = require('./router_routing.js');

function handleGenStreamResponse(ctx) {
    const {
        options, req, res, upReq, upRes, upReqRef,
        currentEmail, currentToken, attemptNum, attemptStartMs,
        cascadeId, isGen, requestedModel, effectiveModel, effectiveProxy, initialRequestedEmail,
        failoverChain, streamRegKey, watchdogCfg,
        attemptState, reqState, finishInFlight, sendAttempt,
    } = ctx;
    const isGenOk = isGen && upRes.statusCode === 200;
    const resHeaders = { ...upRes.headers };
    if (resHeaders['content-length']) {
        delete resHeaders['transfer-encoding'];
    }
    delete resHeaders['connection'];
    delete resHeaders['keep-alive'];

    if (isGenOk) {
        if (currentEmail && currentEmail !== 'Primary (Native)') {
            try { clearAccountUnhealthy(currentEmail, { force: true }); } catch (_) {}
        } else {
            try {
                const prim = Object.values(loadAllAccounts()).find(a => a && a.is_primary);
                if (prim?.email) clearAccountUnhealthy(prim.email, { force: true });
            } catch (_) {}
        }
        let hasVisibleAnswer = false;
        let hasMeaningfulChunk = false;
        let sawAnyThought = false;
        const adaptiveCfg = resolveAdaptiveWatchdogTimeouts(cascadeId, watchdogCfg, options);
        const canDeferHeaders = Boolean(watchdogCfg.enabled && attemptNum === 1 && !res.headersSent && !reqState.aborted);
        let headersFlushed = !canDeferHeaders;
        const pendingRawChunks = [];
        let pendingRawBytes = 0;
        const loopMonitor = createThinkingLoopMonitor();

        const flushResponseHeaders = () => {
            if (headersFlushed || reqState.aborted || attemptState.retryingTtfb || attemptState.settled) return;
            headersFlushed = true;
            if (attemptState.zeroTokenTimer) { clearTimeout(attemptState.zeroTokenTimer); attemptState.zeroTokenTimer = null; }
            if (!res.headersSent) {
                res.writeHead(upRes.statusCode, resHeaders);
            }
            if (pendingRawChunks.length > 0 && !res.destroyed && !res.writableEnded) {
                for (let ci = 0; ci < pendingRawChunks.length; ci++) {
                    res.write(pendingRawChunks[ci]);
                }
            }
            pendingRawChunks.length = 0;
            pendingRawBytes = 0;
        };

        if (headersFlushed && !res.headersSent) {
            res.writeHead(upRes.statusCode, resHeaders);
        }

        const abortGenStream = (reason, msg) => {
            if (attemptState.settled) return;
            attemptState.settled = true;
            const isWatchdogAbort = reason === 'thinking_stall_watchdog' || reason === 'stream_idle_timeout' || reason === 'repetitive_thought_loop';
            const stallInfo = isWatchdogAbort ? recordCascadeStallAbort(cascadeId, adaptiveCfg.baseMs) : null;
            logTraffic(`Chat: [${cascadeId || 'general'}] !! ${msg} on ${req.url}${stallInfo ? ` (stall#${stallInfo.count})` : ''}`);
            logModelError({
                source: 'router',
                category: 'stream_abort',
                statusCode: 504,
                reason,
                model: effectiveModel,
                cascadeId,
                account: currentEmail,
                path: req.url,
                proxy: effectiveProxy,
                latencyMs: Date.now() - attemptStartMs,
                attempt: attemptNum,
                error: msg,
            });
            try {
                recordStreamEnd(cascadeId, {
                    aborted: true,
                    reason,
                    ...(stallInfo ? {
                        consecutiveStalls: stallInfo.count,
                        watchdogExtendedMs: stallInfo.nextTimeoutMs,
                        stallLoopDetected: stallInfo.stallLoopDetected,
                    } : {}),
                });
            } catch (_) {}
            finishInFlight();
            try { upReq.destroy(new Error(msg)); } catch (_) {}
            if (!res.headersSent) {
                try {
                    res.writeHead(504, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 504, message: msg, status: 'DEADLINE_EXCEEDED', reason } }));
                } catch (_) {}
            } else {
                try {
                    if (!res.destroyed && !res.writableEnded) {
                        res.write(`data: ${JSON.stringify({ error: { code: 504, message: msg, status: 'DEADLINE_EXCEEDED', reason } })}\n\n`);
                        res.end();
                    }
                } catch (_) {}
            }
        };
        routerState.activeGenStreams.set(streamRegKey, { owner: upReqRef, startedAt: Date.now(), abort: abortGenStream });

        const resetStreamIdle = () => {
            if (attemptState.streamTimer) clearTimeout(attemptState.streamTimer);
            const idleWindowMs = hasVisibleAnswer ? adaptiveCfg.postAnswerIdleMs : adaptiveCfg.preAnswerIdleMs;
            if (idleWindowMs > 0) {
                attemptState.streamTimer = setTimeout(() => {
                    abortGenStream('stream_idle_timeout', `Stream Idle Timeout (${Math.round(idleWindowMs / 1000)}s without tokens)`);
                }, idleWindowMs);
            }
        };
        resetStreamIdle();

        const zeroTokenMs = adaptiveCfg.zeroTokenMs;
        if (canDeferHeaders && zeroTokenMs > 0) {
            attemptState.zeroTokenTimer = setTimeout(() => {
                if (attemptState.settled || reqState.aborted || headersFlushed || hasMeaningfulChunk || res.headersSent) return;
                attemptState.retryingTtfb = true;
                attemptState.settled = true;
                finishInFlight();
                try { upReq.destroy(); } catch (_) {}
                if (reqState.aborted) return;
                // Stay sticky on same account to preserve prompt KV cache across retries
                logTraffic(`Chat: [${cascadeId || 'general'}] !! Zero-Token Stall (${Math.round(zeroTokenMs / 1000)}s post-200) — sticky same-account retry [${currentEmail}] (cache preserved)`);
                logModelError({
                    source: 'router',
                    category: 'zero_token_stall',
                    statusCode: 504,
                    reason: 'zero_token_stall',
                    model: effectiveModel,
                    cascadeId,
                    account: currentEmail,
                    path: req.url,
                    proxy: effectiveProxy,
                    latencyMs: Date.now() - attemptStartMs,
                    attempt: attemptNum,
                    error: `Zero-Token Stall (${Math.round(zeroTokenMs / 1000)}s post-200)`,
                });
                sendAttempt(currentEmail, currentToken, attemptNum + 1);
            }, zeroTokenMs);
        }

        if (watchdogCfg.enabled && adaptiveCfg.effectiveThinkingMs > 0) {
            const effMs = adaptiveCfg.effectiveThinkingMs;
            const effSec = Math.round(effMs / 1000);
            const hardCapMs = adaptiveCfg.thinkingHardCapMs || effMs;
            const hardSec = Math.round(hardCapMs / 1000);
            const armThinkingIdle = () => {
                if (attemptState.thinkingTimer) clearTimeout(attemptState.thinkingTimer);
                attemptState.thinkingTimer = setTimeout(() => {
                    if (!hasVisibleAnswer) {
                        abortGenStream(
                            'thinking_stall_watchdog',
                            `Thinking Stall Watchdog (${effSec}s${adaptiveCfg.escalated ? ' adaptive' : ''} without thinking/answer progress, streams=${routerState.activeGenStreams.size})`
                        );
                    }
                }, effMs);
            };
            attemptState.armThinkingIdle = armThinkingIdle;
            armThinkingIdle();
            if (hardCapMs > effMs) {
                attemptState.thinkingHardTimer = setTimeout(() => {
                    if (!hasVisibleAnswer) {
                        abortGenStream(
                            'thinking_stall_watchdog',
                            `Thinking Hard-Cap Watchdog (${hardSec}s without visible answer/tool output, streams=${routerState.activeGenStreams.size})`
                        );
                    }
                }, hardCapMs);
            }
        }

        const handleDecodedText = (decodedStr, isFinal = false) => {
            try {
                if (decodedStr) {
                    recordStreamUsageChunk(cascadeId, decodedStr, requestedModel, { account: currentEmail, provider: 'google_oauth' });
                }
            } catch (_) {}
            const sig = loopMonitor.feed(decodedStr, isFinal);
            if (sig.hasThought) sawAnyThought = true;
            if (sig.hasMeaningful) {
                hasMeaningfulChunk = true;
                resetStreamIdle();
                if (!headersFlushed) flushResponseHeaders();
            }
            if (!hasVisibleAnswer) {
                if (sig.hasAnswer) {
                    hasVisibleAnswer = true;
                    clearCascadeStallState(cascadeId);
                    if (attemptState.thinkingTimer) { clearTimeout(attemptState.thinkingTimer); attemptState.thinkingTimer = null; }
                    if (attemptState.thinkingHardTimer) { clearTimeout(attemptState.thinkingHardTimer); attemptState.thinkingHardTimer = null; }
                    resetStreamIdle();
                } else if (watchdogCfg.enabled && sig.loopDetected) {
                    abortGenStream('repetitive_thought_loop', 'Thinking Stall Watchdog (repetitive thought loop detected)');
                } else if (sig.hasThought && typeof attemptState.armThinkingIdle === 'function' && (adaptiveCfg.thinkingHardCapMs || 0) > (adaptiveCfg.effectiveThinkingMs || 0)) {
                    // Reset idle stall window while upstream actively streams distinct thought chunks (production headroom >= 30s)
                    attemptState.armThinkingIdle();
                }
            }
        };

        const enc = String(upRes.headers['content-encoding'] || '').toLowerCase();
        let usageTap = null;
        if (enc.includes('gzip')) {
            usageTap = zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH });
        } else if (enc.includes('deflate')) {
            usageTap = zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH });
        } else if (enc.includes('br') && typeof zlib.createBrotliDecompress === 'function') {
            usageTap = zlib.createBrotliDecompress();
        }
        if (usageTap) {
            usageTap.on('data', (dec) => {
                handleDecodedText(dec.toString('utf8'), false);
            });
            usageTap.on('error', () => {});
        }
        upRes.on('data', (chunk) => {
            if (attemptState.retryingTtfb || attemptState.settled || reqState.aborted) return;
            if (usageTap) {
                try { usageTap.write(chunk); } catch (_) {}
            } else if (!enc || enc === 'identity') {
                handleDecodedText(chunk.toString('utf8'), false);
            } else {
                // Unknown encoding: flush cleanly and keep idle timer alive
                hasMeaningfulChunk = true;
                resetStreamIdle();
                if (!headersFlushed) flushResponseHeaders();
            }
            if (!headersFlushed) {
                pendingRawChunks.push(chunk);
                pendingRawBytes += chunk.length;
                if (hasMeaningfulChunk || pendingRawBytes >= 524288) {
                    flushResponseHeaders();
                }
            } else if (!res.destroyed && !res.writableEnded) {
                if (!res.write(chunk)) {
                    upRes.pause();
                    res.once('drain', () => { try { upRes.resume(); } catch (_) {} });
                }
            }
        });
        upRes.on('error', (err) => {
            if (attemptState.retryingTtfb || attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream Stream Error: ${err.message}`);
            logModelError({
                source: 'router',
                category: 'network_error',
                statusCode: 0,
                reason: 'stream_error',
                model: effectiveModel,
                cascadeId,
                account: currentEmail,
                path: req.url,
                proxy: effectiveProxy,
                latencyMs: Date.now() - attemptStartMs,
                attempt: attemptNum,
                error: err.message,
            });
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            } else if (!res.destroyed && !res.writableEnded) {
                res.destroy(err);
            }
        });
        upRes.on('end', () => {
            if (attemptState.retryingTtfb || attemptState.settled) return;
            if (usageTap) { try { usageTap.end(); } catch (_) {} }
            handleDecodedText('', true);
            if (!headersFlushed) flushResponseHeaders();
            attemptState.settled = true;
            const diag = loopMonitor.getDiagnostics();
            if (diag.lastSseError) {
                if ((Number(diag.lastSseError.code) === 429 || String(diag.lastSseError.status || '').toUpperCase() === 'RESOURCE_EXHAUSTED') && currentEmail) {
                    recordAccountRateLimit(currentEmail, {
                        statusCode: 429,
                        model: effectiveModel,
                        message: diag.lastSseError.message || 'Resource Exhausted (HTTP 429)',
                        resetTime: extractRateLimitResetTime(JSON.stringify(diag.lastSseError)),
                        source: 'sse',
                    });
                }
                const sseErrRec = logModelError({
                    source: 'router',
                    category: 'sse_error',
                    statusCode: Number(diag.lastSseError.code || 200) || 200,
                    reason: String(diag.lastSseError.status || 'SSE_ERROR'),
                    model: effectiveModel,
                    cascadeId,
                    account: currentEmail,
                    requestedAccount: initialRequestedEmail,
                    actualAccount: currentEmail,
                    failoverChain: [...failoverChain],
                    path: req.url,
                    proxy: effectiveProxy,
                    latencyMs: Date.now() - attemptStartMs,
                    attempt: attemptNum,
                    error: diag.lastSseError.message || 'Upstream SSE returned error payload',
                    bodySnippet: JSON.stringify(diag.lastSseError),
                });
                if (Number(diag.lastSseError.code) === 429 || String(diag.lastSseError.status || '').toUpperCase() === 'RESOURCE_EXHAUSTED') {
                    recordRouterUiEvent({
                        type: 'model_error',
                        statusCode: 429,
                        account: currentEmail,
                        requestedAccount: initialRequestedEmail,
                        model: effectiveModel,
                        cascadeId,
                        errorId: sseErrRec?.errorId || '',
                        message: diag.lastSseError.message || 'Resource Exhausted (HTTP 429)',
                    });
                }
            } else if (!hasVisibleAnswer && !reqState.aborted) {
                logTraffic(`Chat: [${cascadeId || 'general'}] !! Empty Model Output on ${effectiveModel} (finishReasons=${diag.finishReasons.join(',') || 'none'}, hasThought=${sawAnyThought})`);
                logModelError({
                    source: 'router',
                    category: 'empty_model_output',
                    statusCode: 200,
                    reason: diag.finishReasons.join(',') || 'empty_output',
                    model: effectiveModel,
                    cascadeId,
                    account: currentEmail,
                    requestedAccount: initialRequestedEmail,
                    actualAccount: currentEmail,
                    failoverChain: [...failoverChain],
                    path: req.url,
                    proxy: effectiveProxy,
                    latencyMs: Date.now() - attemptStartMs,
                    attempt: attemptNum,
                    error: 'Model stream ended without output text or tool calls',
                    bodySnippet: JSON.stringify({ hasThought: sawAnyThought, finishReasons: diag.finishReasons }),
                });
            }
            if (hasVisibleAnswer) clearCascadeStallState(cascadeId);
            if (hasVisibleAnswer && !diag.lastSseError && currentEmail) {
                clearAccountRateLimit(currentEmail, effectiveModel);
            }
            try { recordStreamEnd(cascadeId, { aborted: false, resetStalls: hasVisibleAnswer }); } catch (_) {}
            finishInFlight();
            if (!res.destroyed && !res.writableEnded) res.end();
        });
        upRes.on('close', () => {
            if (attemptState.retryingTtfb || attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            if (res.headersSent && !res.destroyed && !res.writableEnded) {
                res.end();
            }
        });
        return true;
    }
    return true;
}

module.exports = {
    handleGenStreamResponse,
};
