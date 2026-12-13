'use strict';

const fs = require('fs');
const path = require('path');
const { resolveModelRate, resolvePlaceholderModel, displayModelName, resolveEffectiveTurnModel } = require('./pricing.js');
const {
    cacheState,
    MAX_PLAUSIBLE_TPS,
    buildSessionAccountMeta,
    cleanTranscriptTitle,
    classifyRateQuality,
    computeSessionRateMetrics,
    classifyCacheStatus,
    parseIsoMs,
    parseToolCompletedMs,
    isLegacyBufferedAfterWaitRow,
} = require('./usage_live_store.js');

/**
 * Reads newly appended complete JSONL lines starting from `prevOffset` when file inode matches.
 * Returns `{ lines, nextOffset, ino, size, mtimeMs, reset }` without loading untouched prefix bytes.
 */
function readIncrementalLines(filePath, prevIno = -1, prevOffset = 0, existingStat = null) {
    let st = existingStat;
    if (!st) {
        try { st = fs.statSync(filePath); } catch (_) { return null; }
    }
    const canAppend = prevIno >= 0 && st.ino === prevIno && prevOffset >= 0 && st.size >= prevOffset;
    const startOffset = canAppend ? prevOffset : 0;
    const reset = !canAppend;
    if (st.size === startOffset) {
        return { lines: [], nextOffset: startOffset, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, reset };
    }
    const byteLen = st.size - startOffset;
    const buf = Buffer.allocUnsafe(byteLen);
    const fd = fs.openSync(filePath, 'r');
    let bytesRead = 0;
    try {
        while (bytesRead < byteLen) {
            const n = fs.readSync(fd, buf, bytesRead, byteLen - bytesRead, startOffset + bytesRead);
            if (n <= 0) break;
            bytesRead += n;
        }
    } finally {
        fs.closeSync(fd);
    }
    const slice = bytesRead === byteLen ? buf : buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);
    let usableEnd = bytesRead;
    if (lastNl < bytesRead - 1) {
        const tailStr = slice.subarray(lastNl + 1).toString('utf8').trim();
        if (tailStr) {
            try {
                JSON.parse(tailStr);
            } catch (_) {
                // Mid-write partial JSON line at EOF; keep offset at last newline until complete
                usableEnd = lastNl >= 0 ? (lastNl + 1) : 0;
            }
        }
    }
    if (usableEnd === 0) {
        return { lines: [], nextOffset: startOffset, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, reset };
    }
    const text = slice.subarray(0, usableEnd).toString('utf8');
    return {
        lines: text.split('\n'),
        nextOffset: startOffset + usableEnd,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        reset,
    };
}

function parseRouterTimingLine(ln) {
    if (!ln || !ln.trim()) return null;
    try {
        const r = JSON.parse(ln);
        const out = Number(r?.outputTokens || 0);
        const hasProv = Boolean(r?.provider && r?.model);
        if (out <= 0 && !hasProv) return null;
        if (out > 0 && isLegacyBufferedAfterWaitRow(r)) {
            const tot = Number(r?.totalMs || 0);
            return {
                ...r,
                genMs: 0,
                tokPerSec: 0,
                e2eTokPerSec: tot >= 150 ? Math.round((out / (tot / 1000)) * 10) / 10 : 0,
                rateQuality: 'buffered-after-wait',
            };
        }
        const genMs = Number(r?.genMs || 0);
        if (out > 0 && genMs >= 150 && (out / (genMs / 1000)) <= MAX_PLAUSIBLE_TPS) {
            return r;
        }
        if (hasProv) {
            return { ...r, genMs: 0, tokPerSec: 0, rateQuality: r.rateQuality || 'nonfinite-rate' };
        }
    } catch (_) {}
    return null;
}

function readRouterTimings(logsDir) {
    const tFile = path.join(logsDir, 'router_timings.jsonl');
    const items = [];
    try {
        if (!fs.existsSync(tFile)) return items;
        for (const ln of fs.readFileSync(tFile, 'utf8').split('\n')) {
            const parsed = parseRouterTimingLine(ln);
            if (parsed) items.push(parsed);
        }
    } catch (_) {}
    return items;
}

function createTranscriptScanState() {
    return {
        ino: -1,
        offset: 0,
        mtimeMs: 0,
        size: 0,
        rtIno: -1,
        rtOffset: 0,
        rtMtime: 0,
        rtSize: 0,
        timings: [],
        timingsByOut: new Map(),
        usedTimingIdx: new Set(),
        turns: [],
        visibleTurns: [],
        curVisibleTurn: null,
        curUserStepIndex: null,
        pendingLookahead: null,
        lastModel: 'unknown',
        lastTurnContext: 0,
        lastTurnCost: 0,
        totalInput: 0,
        totalCache: 0,
        totalOutput: 0,
        totalThoughts: 0,
        sessionCost: 0,
        cacheSavings: 0,
        title: '',
        cacheAnomalies: [],
        compactionDrops: [],
        ttlMisses: [],
        seen: new Set(),
        prevHit: null,
        prevMs: 0,
        prevPromptTot: 0,
    };
}

function indexTimingItem(state, item) {
    const idx = state.timings.length;
    state.timings.push(item);
    const keys = new Set([item.outputTokens]);
    if (item.candidatesTokens > 0) keys.add(item.candidatesTokens);
    for (const k of keys) {
        let arr = state.timingsByOut.get(k);
        if (!arr) {
            arr = [];
            state.timingsByOut.set(k, arr);
        }
        arr.push(idx);
    }
}

function matchTimingFromState(state, tsMs, out) {
    const candidates = state.timingsByOut.get(out);
    const pickBest = (indices) => {
        let bestIdx = -1;
        let bestDiff = Infinity;
        for (let j = 0; j < indices.length; j++) {
            const k = indices[j];
            if (state.usedTimingIdx.has(k)) continue;
            const rt = state.timings[k];
            const startTs = Number(rt.startedAt || 0);
            const endTs = Number(rt.endedAt || rt.ts || 0);
            let diff = Infinity;
            if (tsMs > 0) {
                if (endTs > 0) diff = Math.min(diff, Math.abs(endTs - tsMs));
                if (startTs > 0) diff = Math.min(diff, Math.abs(startTs - tsMs));
                if (startTs > 0 && endTs > 0 && tsMs >= startTs - 15000 && tsMs <= endTs + 180000) {
                    diff = Math.min(diff, Math.abs(endTs - tsMs));
                }
            }
            if (diff <= 180000 && diff < bestDiff) {
                bestIdx = k;
                bestDiff = diff;
            }
        }
        return bestIdx;
    };
    let bestIdx = (candidates && candidates.length) ? pickBest(candidates) : -1;
    // Fallback for zero-output or thoughts-only turns when transcript has output=0.
    if (bestIdx < 0 && out === 0 && state.timings.length) {
        const allIndices = state.timings.map((_, idx) => idx);
        bestIdx = pickBest(allIndices);
    }
    if (bestIdx >= 0) {
        state.usedTimingIdx.add(bestIdx);
        return state.timings[bestIdx];
    }
    return null;
}

function finalizeVisibleTurnObj(vt) {
    const pt = vt.totalInput + vt.totalCache;
    const speed = (vt.timedOutput > 0 && vt.genMs >= 200)
        ? Math.round((vt.timedOutput / (vt.genMs / 1000)) * 10) / 10
        : 0;
    const e2eMs = vt.e2eMs > vt.genMs ? vt.e2eMs : (vt.genMs + vt.ttftMs);
    const e2eOut = vt.timedOutput > 0 ? vt.timedOutput : vt.outputTokens;
    const e2eSpeed = (e2eOut > 0 && e2eMs >= 200)
        ? Math.round((e2eOut / (e2eMs / 1000)) * 10) / 10
        : speed;
    const rq = (vt.bufferedAfterWait && vt.genMs === 0)
        ? 'buffered-after-wait'
        : classifyRateQuality({ genMs: vt.genMs, outputTokens: vt.outputTokens, tokPerSec: speed });
    return {
        stepIndex: vt.lastStepIndex,
        userStepIndex: vt.userStepIndex,
        model: displayModelName(vt.model),
        rawModel: vt.model,
        inputTokens: vt.lastInput,
        cacheReadTokens: vt.lastCache,
        outputTokens: vt.outputTokens,
        thoughtsTokens: vt.thoughtsTokens || 0,
        cacheHitPct: pt > 0 ? Math.round((vt.totalCache / pt) * 1000) / 10 : 0,
        cacheStatus: classifyCacheStatus({ promptTotal: pt, cacheRead: vt.totalCache, usageReported: true, active: false }),
        costUsd: Math.round(vt.costUsd * 1e6) / 1e6,
        genMs: vt.genMs,
        ttftMs: vt.ttftMs,
        e2eMs,
        toolWaitMs: vt.toolWaitMs,
        durationMs: vt.genMs,
        tokPerSec: speed,
        e2eTokPerSec: e2eSpeed,
        rateQuality: rq,
        anomaly: vt.anomaly,
    };
}

function applyPendingLookahead(state, closingTsMs = 0) {
    const p = state.pendingLookahead;
    if (!p) return;
    if (closingTsMs > 0 && p.firstToolTs > 0 && closingTsMs > p.firstToolTs) {
        p.maxToolEndTs = Math.max(p.maxToolEndTs, closingTsMs);
    }
    if (p.firstToolTs > p.tsMs && (p.firstToolTs - p.tsMs) <= 180000) {
        const genMs = Math.max(500, p.firstToolTs - p.tsMs);
        const toolWaitMs = p.maxToolEndTs > p.firstToolTs ? (p.maxToolEndTs - p.firstToolTs) : 0;
        const turn = state.turns[p.turnIdx];
        if (turn && turn.genMs <= 0) {
            const out = turn.outputTokens;
            const ttftMs = turn.ttftMs || 0;
            const stepE2eMs = turn.e2eMs > genMs ? turn.e2eMs : (genMs + ttftMs);
            const tokPerSec = (genMs >= 200 && out > 0) ? Math.round((out / (genMs / 1000)) * 10) / 10 : 0;
            const e2eTokPerSec = (stepE2eMs >= 200 && out > 0) ? Math.round((out / (stepE2eMs / 1000)) * 10) / 10 : tokPerSec;
            turn.genMs = genMs;
            turn.durationMs = genMs;
            turn.e2eMs = stepE2eMs;
            turn.toolWaitMs = toolWaitMs;
            turn.tokPerSec = tokPerSec;
            turn.e2eTokPerSec = e2eTokPerSec;
            turn.rateQuality = classifyRateQuality({ genMs, outputTokens: out, tokPerSec });
            const vt = p.vtRef;
            if (vt && !p.vtApplied) {
                p.vtApplied = true;
                if (genMs >= 200) {
                    vt.genMs += genMs;
                    vt.e2eMs += stepE2eMs;
                    vt.timedOutput += out;
                }
                vt.toolWaitMs += toolWaitMs;
            }
        }
    }
    state.pendingLookahead = null;
}

function resolveTurnAttribution(state, rtMatch, tsMs, opts = {}) {
    const accMetaMap = opts.accountsMetaMap || {};
    const defaultMeta = opts.sessionMeta || { email: 'unbound', provider: 'google_oauth', label: '', discovered_models: [], available_models: [] };
    const rtAccount = (rtMatch && typeof rtMatch.account === 'string' && rtMatch.account.trim() && rtMatch.account !== 'Primary (Native)')
        ? rtMatch.account.trim()
        : '';
    const turnAccount = rtAccount || defaultMeta.email || 'unbound';
    const turnMeta = turnAccount && accMetaMap[turnAccount.toLowerCase()]
        ? accMetaMap[turnAccount.toLowerCase()]
        : buildSessionAccountMeta(turnAccount, accMetaMap);
    const effProvider = (rtMatch && rtMatch.provider) ? rtMatch.provider : (turnMeta.provider || defaultMeta.provider || 'google_oauth');
    const effModel = resolveEffectiveTurnModel({
        rtModel: rtMatch?.model || '',
        transcriptModel: state.lastModel,
        provider: effProvider,
        accountLabel: turnMeta.label || defaultMeta.label || '',
        customModels: (turnMeta.discovered_models && turnMeta.discovered_models.length ? turnMeta.discovered_models : turnMeta.available_models) || [],
    });
    return { turnAccount, effProvider, effModel };
}

function ingestTranscriptLines(state, lines, pricing, opts = {}) {
    const flushVisible = () => {
        if (!state.curVisibleTurn || !state.curVisibleTurn.steps) return;
        state.visibleTurns.push(finalizeVisibleTurnObj(state.curVisibleTurn));
        state.curVisibleTurn = null;
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.length < 4 || !line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch (_) { continue; }
        const tsMs = parseIsoMs(row.timestamp || row.created_at || row.createdAt || '');
        if (typeof row.model === 'string' && row.model.trim()) state.lastModel = resolvePlaceholderModel(row.model.trim());
        const role = String(row.role || '').toLowerCase();
        const rowType = String(row.type || '').toLowerCase();
        const isUser = rowType === 'user_input' || role === 'user' || role === 'user_input' || Boolean(row.user_input);

        if (isUser) {
            applyPendingLookahead(state, tsMs);
            flushVisible();
            state.curUserStepIndex = row.step_index != null ? Number(row.step_index) : null;
            if (!state.title) {
                const rawTxt = String(row.user_input || row.text || row.content || '').trim();
                const cleaned = cleanTranscriptTitle(rawTxt);
                if (cleaned) state.title = cleaned;
            }
            continue;
        }

        const isAssistantRow = !rowType || rowType === 'planner_response' || role === 'assistant' || role === 'model';
        const hasTok = isAssistantRow && (('input_tokens' in row) || ('cache_read_tokens' in row) || ('output_tokens' in row) || ('thoughts_tokens' in row) || (rowType === 'planner_response' && state.timings.length > 0));

        if (!hasTok) {
            if (state.pendingLookahead && tsMs > 0) {
                const p = state.pendingLookahead;
                if (!p.firstToolTs) p.firstToolTs = tsMs;
                const doneTs = parseToolCompletedMs(row) || tsMs;
                if (doneTs > p.maxToolEndTs) p.maxToolEndTs = doneTs;
            }
            continue;
        }

        const stepKey = row.step_index != null ? row.step_index : line;
        if (state.seen.has(stepKey)) continue;
        state.seen.add(stepKey);

        applyPendingLookahead(state, tsMs);

        const rowInp = Math.max(0, Number(row.input_tokens || 0));
        const rowCr = Math.max(0, Number(row.cache_read_tokens || 0));
        const rowOut = Math.max(0, Number(row.output_tokens || 0));
        const rowThink = Math.max(0, Number(row.thoughts_tokens || row.reasoning_tokens || 0));
        const rtPre = (rowInp === 0 && rowCr === 0 && rowOut === 0) ? matchTimingFromState(state, tsMs, 0) : null;
        const rtMatch = rtPre || matchTimingFromState(state, tsMs, rowOut);
        const inp = Math.max(rowInp, Number(rtMatch?.inputTokens || 0));
        const cr = Math.max(rowCr, Number(rtMatch?.cacheReadTokens || 0));
        const out = Math.max(rowOut, Number(rtMatch?.outputTokens || 0));
        const think = Math.max(rowThink, Number(rtMatch?.thoughtsTokens || 0));
        if (inp === 0 && cr === 0 && out === 0 && think === 0) continue;

        const { effModel } = resolveTurnAttribution(state, rtMatch, tsMs, opts);
        state.lastResolvedModel = effModel;
        const rate = resolveModelRate(effModel, pricing);
        const turnCost = ((inp * rate.input) + (cr * (rate.cache_read ?? rate.input)) + (out * rate.output)) / 1e6;
        const savings = Math.max(0, (cr * Math.max(0, rate.input - (rate.cache_read ?? rate.input))) / 1e6);
        const promptTot = inp + cr;
        const hitPct = promptTot > 0 ? Math.round((cr / promptTot) * 1000) / 10 : 0;

        let genMs = Number(row.gen_ms || row.duration_ms || row.latency_ms || 0) || 0;
        let ttftMs = Number(row.ttft_ms || 0) || 0;
        let e2eMs = Number(row.e2e_ms || 0) || 0;
        const toolWaitMs = 0;
        let rtQualityOverride = null;
        if (rtMatch) {
            genMs = Number(rtMatch.genMs || 0);
            ttftMs = Number(rtMatch.ttftMs || 0) || 0;
            e2eMs = Number(rtMatch.totalMs || 0) || (ttftMs + genMs);
            if (rtMatch.rateQuality === 'buffered-after-wait') rtQualityOverride = 'buffered-after-wait';
        }
        const tokPerSec = (genMs >= 200 && out > 0) ? Math.round((out / (genMs / 1000)) * 10) / 10 : 0;
        const stepE2eMs = e2eMs > genMs ? e2eMs : (genMs + ttftMs);
        const e2eTokPerSec = (stepE2eMs >= 200 && out > 0) ? Math.round((out / (stepE2eMs / 1000)) * 10) / 10 : tokPerSec;
        const rateQuality = rtQualityOverride || classifyRateQuality({ genMs, outputTokens: out, tokPerSec });

        let anomaly = false;
        if (state.prevHit !== null && state.prevHit >= 50 && hitPct < state.prevHit - 25 && tsMs > 0 && state.prevMs > 0) {
            const dropPct = Math.round((state.prevHit - hitPct) * 10) / 10;
            const gapMs = tsMs - state.prevMs;
            if (gapMs > 300000) {
                state.ttlMisses.push({
                    stepIndex: row.step_index ?? state.turns.length,
                    prevHitPct: state.prevHit,
                    hitPct,
                    dropPct,
                    gapMs,
                    timestamp: row.timestamp || row.created_at || null,
                });
            } else {
                const isCompaction = state.prevPromptTot > 0 && promptTot <= state.prevPromptTot * 0.65;
                const entry = {
                    stepIndex: row.step_index ?? state.turns.length,
                    prevHitPct: state.prevHit,
                    hitPct,
                    dropPct,
                    cause: isCompaction ? 'compaction' : 'cold_miss',
                    timestamp: row.timestamp || row.created_at || null,
                };
                if (isCompaction) {
                    state.compactionDrops.push(entry);
                } else {
                    anomaly = true;
                }
                state.cacheAnomalies.push(entry);
            }
        }
        state.prevHit = hitPct;
        state.prevPromptTot = promptTot;
        if (tsMs > 0) state.prevMs = tsMs;

        state.totalInput += inp;
        state.totalCache += cr;
        state.totalOutput += out;
        state.totalThoughts += think;
        state.sessionCost += turnCost;
        state.cacheSavings += savings;
        state.lastTurnContext = promptTot;
        state.lastTurnCost = turnCost;

        const turnObj = {
            stepIndex: row.step_index ?? state.turns.length,
            model: displayModelName(effModel),
            rawModel: effModel,
            inputTokens: inp,
            cacheReadTokens: cr,
            outputTokens: out,
            thoughtsTokens: think,
            cacheHitPct: hitPct,
            cacheStatus: classifyCacheStatus({ promptTotal: promptTot, cacheRead: cr, usageReported: true, active: false }),
            costUsd: Math.round(turnCost * 1e6) / 1e6,
            genMs,
            ttftMs,
            e2eMs: stepE2eMs,
            durationMs: genMs,
            toolWaitMs,
            tokPerSec,
            e2eTokPerSec,
            rateQuality,
            timestamp: row.timestamp || row.created_at || null,
            tsMs,
            anomaly,
        };
        state.turns.push(turnObj);

        if (!state.curVisibleTurn) {
            state.curVisibleTurn = {
                steps: 0, lastStepIndex: 0, userStepIndex: state.curUserStepIndex, model: effModel,
                lastInput: 0, lastCache: 0, totalInput: 0, totalCache: 0, outputTokens: 0, thoughtsTokens: 0,
                costUsd: 0, genMs: 0, ttftMs: 0, e2eMs: 0, timedOutput: 0, toolWaitMs: 0,
                anomaly: false, bufferedAfterWait: false,
            };
        }
        const vt = state.curVisibleTurn;
        vt.steps += 1;
        vt.lastStepIndex = row.step_index ?? state.turns.length;
        vt.model = effModel;
        vt.lastInput = inp;
        vt.lastCache = cr;
        vt.totalInput += inp;
        vt.totalCache += cr;
        vt.outputTokens += out;
        vt.thoughtsTokens += think;
        vt.costUsd += turnCost;
        if (genMs >= 200) {
            vt.genMs += genMs;
            vt.e2eMs += stepE2eMs;
            if (ttftMs > 0) vt.ttftMs = ttftMs;
            vt.timedOutput += out;
        } else if (rateQuality === 'buffered-after-wait') {
            vt.bufferedAfterWait = true;
            vt.e2eMs += stepE2eMs;
            if (ttftMs > 0) vt.ttftMs = ttftMs;
        }
        if (anomaly) vt.anomaly = true;

        if (!rtMatch && genMs <= 0 && tsMs > 0) {
            state.pendingLookahead = {
                turnIdx: state.turns.length - 1,
                vtRef: vt,
                vtApplied: false,
                tsMs,
                firstToolTs: 0,
                maxToolEndTs: 0,
            };
        }
    }
}

function buildSummaryFromState(state, pricing, contextOverride = 0) {
    if (state.pendingLookahead && state.pendingLookahead.firstToolTs > 0) {
        applyPendingLookahead(state, 0);
    }
    const visibleTurns = state.curVisibleTurn && state.curVisibleTurn.steps
        ? [...state.visibleTurns, finalizeVisibleTurnObj(state.curVisibleTurn)]
        : [...state.visibleTurns];
    const effLast = (state.lastResolvedModel && state.lastResolvedModel !== 'unknown') ? state.lastResolvedModel : state.lastModel;
    const rate = resolveModelRate(effLast, pricing);
    const contextLimit = contextOverride > 0 ? contextOverride : (rate.context_limit || 1048576);
    const totalPrompt = state.totalInput + state.totalCache;
    const rateMetrics = computeSessionRateMetrics(state.turns);

    return {
        title: state.title,
        lastModel: effLast !== 'unknown' ? effLast : null,
        displayModel: effLast !== 'unknown' ? displayModelName(effLast) : null,
        contextLimit,
        lastTurnContext: state.lastTurnContext,
        lastTurnCost: state.lastTurnCost,
        totalInput: state.totalInput,
        totalCache: state.totalCache,
        totalOutput: state.totalOutput,
        totalThoughts: state.totalThoughts || 0,
        sessionCost: state.sessionCost,
        cacheSavings: state.cacheSavings,
        cacheHitPct: totalPrompt > 0 ? Math.round((state.totalCache / totalPrompt) * 1000) / 10 : 0,
        decodeTokPerSec: rateMetrics.decodeTokPerSec,
        e2eTokPerSec: rateMetrics.e2eTokPerSec,
        ttftMedianMs: rateMetrics.ttftMedianMs,
        quarantinedCount: rateMetrics.quarantinedCount,
        turns: state.turns,
        visibleTurns,
        cacheAnomalies: state.cacheAnomalies,
        coldCacheMisses: state.cacheAnomalies.filter((a) => a.cause !== 'compaction').length,
        compactionDrops: (state.compactionDrops || []).length,
        ttlMisses: (state.ttlMisses || []).length,
        lastTsMs: state.turns.length ? state.turns[state.turns.length - 1].tsMs : parseIsoMs(null),
    };
}

function scanTranscriptSummary(tPath, pricing, contextOverride = 0, opts = {}) {
    let lines;
    try {
        if (!fs.existsSync(tPath)) return null;
        lines = fs.readFileSync(tPath, 'utf8').split('\n');
    } catch (_) {
        return null;
    }
    const state = createTranscriptScanState();
    for (const item of readRouterTimings(path.dirname(tPath))) {
        indexTimingItem(state, item);
    }
    ingestTranscriptLines(state, lines, pricing, opts);
    return buildSummaryFromState(state, pricing, contextOverride);
}

function scanTranscriptSummaryCached(tPath, pricing, contextOverride = 0, opts = {}) {
    let st;
    try { st = fs.statSync(tPath); } catch (_) { return null; }
    const rtPath = path.join(path.dirname(tPath), 'router_timings.jsonl');
    let rtSt = null;
    try { rtSt = fs.statSync(rtPath); } catch (_) {}
    const rtMtime = rtSt ? rtSt.mtimeMs : 0;
    const rtSize = rtSt ? rtSt.size : 0;
    const pricingKey = pricing?.fetchedAt || 0;
    const accKey = String(opts.sessionMeta?.email || '') + ':' + String(opts.sessionMeta?.provider || '');
    const hit = cacheState.activeScanCache.get(tPath);

    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino && hit.rtMtime === rtMtime && hit.rtSize === rtSize && hit.pricingKey === pricingKey && hit.contextOverride === contextOverride && hit.accKey === accKey) {
        return hit.summary;
    }

    const canResume = Boolean(
        hit &&
        hit.state &&
        hit.pricingKey === pricingKey &&
        hit.accKey === accKey &&
        st.ino === hit.state.ino &&
        st.size >= hit.state.offset &&
        (!rtSt || (hit.state.rtIno === -1 && hit.state.rtOffset === 0) || (rtSt.ino === hit.state.rtIno && rtSt.size >= hit.state.rtOffset))
    );

    if (canResume) {
        const state = hit.state;
        let changed = false;
        let rtBackdated = false;
        if (rtSt && (rtSt.ino !== state.rtIno || rtSt.size > state.rtOffset || rtSt.mtimeMs !== state.rtMtime)) {
            const rtDelta = readIncrementalLines(rtPath, state.rtIno === -1 ? -1 : state.rtIno, state.rtOffset, rtSt);
            if (!rtDelta || rtDelta.reset) {
                rtBackdated = true;
            } else {
                for (const ln of rtDelta.lines) {
                    const parsed = parseRouterTimingLine(ln);
                    if (parsed) {
                        const tMs = parseIsoMs(parsed.ts || parsed.timestamp || '');
                        if (tMs > 0 && state.prevMs > 0 && tMs <= state.prevMs) {
                            rtBackdated = true;
                            break;
                        }
                        indexTimingItem(state, parsed);
                        changed = true;
                    }
                }
                state.rtIno = rtDelta.ino;
                state.rtOffset = rtDelta.nextOffset;
                state.rtMtime = rtDelta.mtimeMs;
                state.rtSize = rtDelta.size;
            }
        }
        if (!rtBackdated) {
            const txDelta = readIncrementalLines(tPath, state.ino, state.offset, st);
            if (txDelta && !txDelta.reset) {
                if (txDelta.lines.length) {
                    ingestTranscriptLines(state, txDelta.lines, pricing, opts);
                    changed = true;
                }
                state.offset = txDelta.nextOffset;
                state.mtimeMs = st.mtimeMs;
                state.size = st.size;
                if (changed || hit.contextOverride !== contextOverride) {
                    const summary = buildSummaryFromState(state, pricing, contextOverride);
                    cacheState.activeScanCache.set(tPath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, rtMtime, rtSize, pricingKey, contextOverride, accKey, state, summary });
                    return summary;
                }
                return hit.summary;
            }
        }
    }

    const state = createTranscriptScanState();
    state.ino = st.ino;
    state.mtimeMs = st.mtimeMs;
    state.size = st.size;
    if (rtSt) {
        const rtInit = readIncrementalLines(rtPath, -1, 0, rtSt);
        if (rtInit) {
            for (const ln of rtInit.lines) {
                const parsed = parseRouterTimingLine(ln);
                if (parsed) indexTimingItem(state, parsed);
            }
            state.rtIno = rtInit.ino;
            state.rtOffset = rtInit.nextOffset;
            state.rtMtime = rtInit.mtimeMs;
            state.rtSize = rtInit.size;
        }
    }
    const txInit = readIncrementalLines(tPath, -1, 0, st);
    if (!txInit) return null;
    ingestTranscriptLines(state, txInit.lines, pricing, opts);
    state.offset = txInit.nextOffset;
    const summary = buildSummaryFromState(state, pricing, contextOverride);
    if (cacheState.activeScanCache.size >= 64) {
        const firstKey = cacheState.activeScanCache.keys().next().value;
        cacheState.activeScanCache.delete(firstKey);
    }
    cacheState.activeScanCache.set(tPath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, rtMtime, rtSize, pricingKey, contextOverride, accKey, state, summary });
    return summary;
}

function readSubagentIdsForCascade(brainDir, cid) {
    const subDir = path.join(brainDir, cid, '.system_generated', 'subagents');
    if (!fs.existsSync(subDir)) return [];
    const ids = [];
    try {
        for (const f of fs.readdirSync(subDir)) {
            if (f.endsWith('.json')) ids.push(f.slice(0, -5));
        }
    } catch (_) {}
    return ids;
}

module.exports = {
    readIncrementalLines,
    parseRouterTimingLine,
    readRouterTimings,
    createTranscriptScanState,
    indexTimingItem,
    matchTimingFromState,
    finalizeVisibleTurnObj,
    applyPendingLookahead,
    resolveTurnAttribution,
    ingestTranscriptLines,
    buildSummaryFromState,
    scanTranscriptSummary,
    scanTranscriptSummaryCached,
    readSubagentIdsForCascade,
};
