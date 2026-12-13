'use strict';

const fs = require('fs');
const path = require('path');
const { readCachedPrices, resolveModelRate, resolvePlaceholderModel, displayModelName } = require('./pricing.js');
const { resolveEffectiveContextWindow } = require('./context_limits.js');
const {
    cacheState,
    MAX_PLAUSIBLE_TPS,
    MAX_ACTIVE_CHUNK_GAP_MS,
    loadAccountsMetaMap,
    buildSessionAccountMeta,
    getHome,
    readContextTargetOverride,
    loadCascadeBindingsMap,
    computeStreamTiming,
    classifyCacheStatus,
    normalizeStreamMeta,
    isLegacyBufferedAfterWaitRow,
    isValidCascadeId,
    invalidateSessionListCache,
    resetUsageLiveCaches,
} = require('./usage_live_store.js');
const {
    scanTranscriptSummary,
    scanTranscriptSummaryCached,
} = require('./usage_live_transcripts.js');
const {
    scanTranscriptForDashboard,
    readSubagentStats,
    getRangeBounds,
} = require('./usage_live_sessions.js');
const { getMultiAccountDashboard } = require('./usage_live_dashboard.js');
const {
    getSessionAudit,
    searchAllTranscripts,
    searchAllTranscriptsAsync,
} = require('./usage_live_search.js');
const { loadConversationTitlesMap } = require('./usage_live_store.js');

// Reset shared in-memory caches when callers evict usage_live.js from require.cache (e.g. unit tests switching HOME).
resetUsageLiveCaches();

function setBoundedLiveTurnStat(cascadeId, entry, now = Date.now()) {
    if (!cascadeId) return;
    if (!cacheState.liveTurnStats.has(cascadeId) && cacheState.liveTurnStats.size >= 200) {
        const cutoff = now - 30 * 60 * 1000;
        for (const [k, v] of cacheState.liveTurnStats.entries()) {
            if (!v || (!v.active && Number(v.updatedAt || 0) < cutoff)) cacheState.liveTurnStats.delete(k);
        }
        while (cacheState.liveTurnStats.size >= 200) {
            const oldestKey = cacheState.liveTurnStats.keys().next().value;
            if (oldestKey === undefined) break;
            cacheState.liveTurnStats.delete(oldestKey);
        }
    }
    cacheState.liveTurnStats.set(cascadeId, entry);
}

let _timingsAppendQueue = Promise.resolve();
function queueRouterTimingAppend(logsDir, rtPath, line) {
    _timingsAppendQueue = _timingsAppendQueue
        .then(async () => {
            try {
                await fs.promises.access(logsDir);
                await fs.promises.appendFile(rtPath, line, 'utf8');
            } catch (_) {}
        })
        .catch(() => {});
}

function recordStreamStart(cascadeId, requestedModel, meta = {}) {
    if (!cascadeId) return;
    const now = Date.now();
    const prev = cacheState.liveTurnStats.get(cascadeId) || {};
    const info = normalizeStreamMeta(requestedModel, meta);
    setBoundedLiveTurnStat(cascadeId, {
        model: info.model || prev.model || null,
        account: info.account || prev.account || '',
        provider: info.provider || prev.provider || '',
        reasoningEffort: info.reasoningEffort || prev.reasoningEffort || '',
        startedAt: now,
        firstTokenAt: null,
        firstAnswerAt: null,
        lastChunkAt: now,
        lastContentChunkAt: null,
        endedAt: null,
        ttftMs: 0,
        tokPerSec: 0,
        e2eTokPerSec: 0,
        rateQuality: 'pending',
        bufferedAfterWait: false,
        phase: 'waiting',
        activeGenMs: 0,
        stallMs: 0,
        consecutiveStalls: prev.consecutiveStalls || 0,
        watchdogExtendedMs: prev.watchdogExtendedMs || 0,
        stallLoopDetected: Boolean(prev.stallLoopDetected),
        lastTurnDurationMs: prev.lastTurnDurationMs || 0,
        promptTotal: 0,
        cacheRead: 0,
        uncachedInput: 0,
        candidatesTokens: 0,
        thoughtsTokens: 0,
        output: 0,
        usageReported: false,
        cacheStatus: 'pending',
        cacheKeyEnabled: Boolean(info.cacheKeyEnabled),
        tokenChunks: 0,
        _tail: '',
        active: true,
        updatedAt: now,
    });
}

function recordStreamUsageChunk(cascadeId, chunkStr, requestedModel, meta = {}) {
    if (!cascadeId || !chunkStr) return;
    const now = Date.now();
    const cur = cacheState.liveTurnStats.get(cascadeId) || {
        startedAt: now, candidatesTokens: 0, thoughtsTokens: 0, output: 0, tokenChunks: 0, activeGenMs: 0, stallMs: 0, lastContentChunkAt: null, phase: 'waiting', _tail: '', account: '', provider: '', reasoningEffort: '',
    };
    const info = normalizeStreamMeta(requestedModel, meta);
    const scanStr = (cur._tail || '') + chunkStr;
    cur._tail = scanStr.length > 256 ? scanStr.slice(-256) : scanStr;

    const flagScan = chunkStr.length > 64 ? chunkStr : ((cur._phaseTail || '') + chunkStr);
    cur._phaseTail = chunkStr.length > 48 ? chunkStr.slice(-48) : flagScan.slice(-48);
    const hasThoughtFlag = /"thought"\s*:\s*true/.test(chunkStr);
    const hasFunctionCall = /"functionCall"\s*:/.test(chunkStr);
    const hasAnswerToken = hasFunctionCall || (!hasThoughtFlag && /"text"\s*:\s*"[^"]/.test(chunkStr)) || (/"thought"\s*:\s*false/.test(chunkStr) && /"text"\s*:/.test(chunkStr));
    const hasContentToken =
        scanStr.includes('"text"') ||
        scanStr.includes('"thought"') ||
        scanStr.includes('"functionCall"') ||
        scanStr.includes('"parts"');
    const hasUsageMeta =
        scanStr.includes('"candidatesTokenCount"') ||
        scanStr.includes('"thoughtsTokenCount"') ||
        scanStr.includes('"completion_tokens"') ||
        scanStr.includes('"output_tokens"');

    if (hasContentToken) {
        if (cur.lastContentChunkAt) {
            const gap = Math.max(0, now - cur.lastContentChunkAt);
            if (gap <= MAX_ACTIVE_CHUNK_GAP_MS) {
                cur.activeGenMs = (cur.activeGenMs || 0) + gap;
            } else {
                cur.stallMs = (cur.stallMs || 0) + gap;
            }
        }
        cur.lastContentChunkAt = now;
        cur.tokenChunks = (cur.tokenChunks || 0) + 1;
    }
    if (hasAnswerToken) {
        if (!cur.firstAnswerAt) cur.firstAnswerAt = now;
        cur.phase = 'streaming';
        cur.consecutiveStalls = 0;
        cur.watchdogExtendedMs = 0;
        cur.stallLoopDetected = false;
    } else if (hasThoughtFlag && cur.phase !== 'streaming') {
        cur.phase = 'thinking';
    }

    if (!cur.firstTokenAt && (hasContentToken || hasUsageMeta)) {
        cur.firstTokenAt = now;
        if (cur.startedAt) cur.ttftMs = Math.max(1, now - cur.startedAt);
    }
    cur.lastChunkAt = now;

    const lastMatchNum = (re) => {
        let last = null;
        let m;
        while ((m = re.exec(scanStr)) !== null) last = Number(m[1]);
        return last;
    };
    const gemPrompt = lastMatchNum(/"promptTokenCount"\s*:\s*(\d+)/g);
    const gemCache = lastMatchNum(/"cachedContentTokenCount"\s*:\s*(\d+)/g);
    const gemCand = lastMatchNum(/"candidatesTokenCount"\s*:\s*(\d+)/g);
    const gemThink = lastMatchNum(/"thoughtsTokenCount"\s*:\s*(\d+)/g);

    const oaiPrompt = lastMatchNum(/"prompt_tokens"\s*:\s*(\d+)/g);
    const oaiCache = lastMatchNum(/"cached_tokens"\s*:\s*(\d+)/g);
    const oaiComp = lastMatchNum(/"completion_tokens"\s*:\s*(\d+)/g);
    const oaiThink = lastMatchNum(/"reasoning_tokens"\s*:\s*(\d+)/g);

    const antInput = lastMatchNum(/"input_tokens"\s*:\s*(\d+)/g);
    const antCache = lastMatchNum(/"cache_read_input_tokens"\s*:\s*(\d+)/g);
    const antOut = lastMatchNum(/"output_tokens"\s*:\s*(\d+)/g);

    const hasGemini = gemPrompt !== null || gemCache !== null || gemCand !== null || gemThink !== null;
    const hasOpenAi = !hasGemini && (oaiPrompt !== null || oaiCache !== null || oaiComp !== null || oaiThink !== null);

    if (hasGemini) {
        cur.usageReported = true;
        if (gemPrompt !== null) cur.promptTotal = Math.max(cur.promptTotal || 0, gemPrompt);
        if (gemCache !== null) cur.cacheRead = Math.max(cur.cacheRead || 0, gemCache);
        if (gemCand !== null) cur.candidatesTokens = Math.max(cur.candidatesTokens || 0, gemCand);
        if (gemThink !== null) cur.thoughtsTokens = Math.max(cur.thoughtsTokens || 0, gemThink);
        if (gemPrompt !== null || gemCache !== null) {
            cur.uncachedInput = Math.max(0, (cur.promptTotal || 0) - (cur.cacheRead || 0));
        }
        if (gemCand !== null || gemThink !== null) {
            const totalOut = (cur.candidatesTokens || 0) + (cur.thoughtsTokens || 0);
            if (totalOut > (cur.output || 0)) cur.output = totalOut;
        }
    } else if (hasOpenAi) {
        cur.usageReported = true;
        if (oaiPrompt !== null) cur.promptTotal = Math.max(cur.promptTotal || 0, oaiPrompt);
        if (oaiCache !== null) cur.cacheRead = Math.max(cur.cacheRead || 0, oaiCache);
        if (oaiThink !== null) cur.thoughtsTokens = Math.max(cur.thoughtsTokens || 0, oaiThink);
        if (oaiComp !== null) {
            const candOnly = Math.max(0, oaiComp - (cur.thoughtsTokens || 0));
            cur.candidatesTokens = Math.max(cur.candidatesTokens || 0, candOnly);
            if (oaiComp > (cur.output || 0)) cur.output = oaiComp;
        }
        if (oaiPrompt !== null || oaiCache !== null) {
            cur.uncachedInput = Math.max(0, (cur.promptTotal || 0) - (cur.cacheRead || 0));
        }
    } else if (antInput !== null || antCache !== null || antOut !== null) {
        // Anthropic input_tokens excludes cache_read_input_tokens.
        cur.usageReported = true;
        if (antInput !== null) cur.uncachedInput = Math.max(cur.uncachedInput || 0, antInput);
        if (antCache !== null) cur.cacheRead = Math.max(cur.cacheRead || 0, antCache);
        cur.promptTotal = Math.max(cur.promptTotal || 0, (cur.uncachedInput || 0) + (cur.cacheRead || 0));
        if (antOut !== null) {
            cur.candidatesTokens = Math.max(cur.candidatesTokens || 0, antOut);
            if (antOut > (cur.output || 0)) cur.output = antOut;
        }
    }
    if (info.cacheKeyEnabled) cur.cacheKeyEnabled = true;
    cur.cacheStatus = classifyCacheStatus({
        promptTotal: cur.promptTotal || 0,
        cacheRead: cur.cacheRead || 0,
        usageReported: Boolean(cur.usageReported),
        active: Boolean(cur.active),
    });

    if (gemCand !== null || gemThink !== null || oaiComp !== null || oaiThink !== null || antOut !== null) {
        const timing = computeStreamTiming(cur, now);
        cur.rateQuality = timing.rateQuality;
        cur.bufferedAfterWait = timing.bufferedAfterWait;
        if (cur.output > 0 && timing.e2eMs >= 200) {
            cur.e2eTokPerSec = Math.round((cur.output / (timing.e2eMs / 1000)) * 10) / 10;
        }
        if (cur.output > 0 && timing.genMs >= 200 && !timing.bufferedAfterWait) {
            const tps = Math.round((cur.output / (timing.genMs / 1000)) * 10) / 10;
            if (tps > 0 && tps <= MAX_PLAUSIBLE_TPS) cur.tokPerSec = tps;
        } else if (timing.bufferedAfterWait) {
            cur.tokPerSec = 0;
        }
    }
    if (info.model) cur.model = info.model;
    if (info.account) cur.account = info.account;
    if (info.provider) cur.provider = info.provider;
    if (info.reasoningEffort) cur.reasoningEffort = info.reasoningEffort;
    cur.updatedAt = now;
    setBoundedLiveTurnStat(cascadeId, cur, now);
}

function recordStreamEnd(cascadeId, meta = null) {
    if (!cascadeId) return;
    const cur = cacheState.liveTurnStats.get(cascadeId);
    if (!cur) return;
    const now = Date.now();
    if (meta && typeof meta === 'object') {
        if (typeof meta.model === 'string' && meta.model.trim()) cur.model = resolvePlaceholderModel(meta.model.trim());
        if (typeof meta.account === 'string' && meta.account.trim()) cur.account = meta.account.trim();
        if (typeof meta.provider === 'string' && meta.provider.trim()) cur.provider = meta.provider.trim().toLowerCase();
        if (typeof meta.reasoningEffort === 'string' && meta.reasoningEffort.trim()) cur.reasoningEffort = meta.reasoningEffort.trim();
    }
    cur.endedAt = now;
    cur.active = false;
    cur.phase = 'idle';
    cur._tail = '';
    if (meta && typeof meta === 'object' && meta.cacheKeyEnabled !== undefined) {
        cur.cacheKeyEnabled = Boolean(meta.cacheKeyEnabled);
    }
    cur.cacheStatus = classifyCacheStatus({
        promptTotal: cur.promptTotal || 0,
        cacheRead: cur.cacheRead || 0,
        usageReported: Boolean(cur.usageReported),
        active: false,
    });
    if (meta && meta.aborted) {
        cur.lastAbortReason = meta.reason || 'aborted';
        cur.lastAbortAt = now;
        if (typeof meta.consecutiveStalls === 'number') cur.consecutiveStalls = meta.consecutiveStalls;
        if (typeof meta.watchdogExtendedMs === 'number') cur.watchdogExtendedMs = meta.watchdogExtendedMs;
        if (typeof meta.stallLoopDetected === 'boolean') cur.stallLoopDetected = meta.stallLoopDetected;
    } else {
        cur.lastAbortReason = null;
        if (!meta || meta.resetStalls !== false) {
            cur.consecutiveStalls = 0;
            cur.watchdogExtendedMs = 0;
            cur.stallLoopDetected = false;
        }
    }
    const totalMs = cur.startedAt ? Math.max(1, now - cur.startedAt) : 0;
    if (totalMs > 0) cur.lastTurnDurationMs = totalMs;
    const timing = computeStreamTiming(cur, now);
    cur.rateQuality = timing.rateQuality;
    cur.bufferedAfterWait = timing.bufferedAfterWait;
    const genMs = timing.genMs;
    const e2eMs = timing.e2eMs || totalMs;
    if (cur.output > 0 && e2eMs >= 150) {
        cur.e2eTokPerSec = Math.round((cur.output / (e2eMs / 1000)) * 10) / 10;
    }
    let validDecodeTps = 0;
    if (cur.output > 0 && genMs >= 150 && !timing.bufferedAfterWait) {
        const tps = Math.round((cur.output / (genMs / 1000)) * 10) / 10;
        if (tps > 0 && tps <= MAX_PLAUSIBLE_TPS) {
            validDecodeTps = tps;
            cur.tokPerSec = tps;
        }
    } else if (timing.bufferedAfterWait) {
        cur.tokPerSec = 0;
    }

    const hasProvenance = Boolean(cur.provider && cur.model);
    if ((cur.output > 0 || hasProvenance) && (validDecodeTps > 0 || timing.bufferedAfterWait || hasProvenance)) {
        try {
            const logsDir = path.join(getHome(), '.gemini', 'antigravity', 'brain', cascadeId, '.system_generated', 'logs');
            const entry = {
                ts: now,
                startedAt: cur.startedAt || 0,
                firstTokenAt: cur.firstTokenAt || 0,
                firstAnswerAt: cur.firstAnswerAt || 0,
                endedAt: now,
                ttftMs: cur.ttftMs || 0,
                stallMs: timing.stallMs || 0,
                genMs: timing.bufferedAfterWait ? 0 : genMs,
                totalMs: e2eMs || genMs,
                inputTokens: cur.uncachedInput || 0,
                cacheReadTokens: cur.cacheRead || 0,
                candidatesTokens: cur.candidatesTokens || 0,
                thoughtsTokens: cur.thoughtsTokens || 0,
                outputTokens: cur.output || 0,
                tokPerSec: validDecodeTps,
                e2eTokPerSec: cur.e2eTokPerSec || 0,
                rateQuality: timing.rateQuality,
                ...(cur.account ? { account: cur.account } : {}),
                ...(cur.provider ? { provider: cur.provider } : {}),
                ...(cur.model ? { model: cur.model } : {}),
                ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}),
            };
            const rtPath = path.join(logsDir, 'router_timings.jsonl');
            const line = JSON.stringify(entry) + '\n';
            if (process.env.NODE_TEST_CONTEXT) {
                if (fs.existsSync(logsDir)) fs.appendFileSync(rtPath, line, 'utf8');
            } else {
                queueRouterTimingAppend(logsDir, rtPath, line);
            }
        } catch (_) {}
    }
    cur.updatedAt = now;
    setBoundedLiveTurnStat(cascadeId, cur, now);
    invalidateSessionListCache();
    return cur;
}

function getActiveCascadeUsage(cascadeId) {
    const pricing = readCachedPrices();
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    const contextOverride = readContextTargetOverride();
    const bindingsMap = loadCascadeBindingsMap();
    const accountsMetaMap = loadAccountsMetaMap();
    const acctEmail = (cascadeId && bindingsMap[cascadeId]) || null;
    const sessionMeta = buildSessionAccountMeta(acctEmail || '', accountsMetaMap);
    const activeProv = String(sessionMeta?.provider || 'google_oauth').toLowerCase();
    const isGoogleProvider = activeProv === 'google_oauth';
    const effectiveContextOverride = isGoogleProvider ? contextOverride : 0;

    const summary = {
        cascadeId: cascadeId || null,
        accountEmail: acctEmail,
        provider: activeProv,
        model: null,
        displayModel: null,
        contextLimit: effectiveContextOverride || (activeProv === 'gemini_api_key' ? 1048576 : 200000),
        contextTarget: effectiveContextOverride,
        contextTargetApplicable: isGoogleProvider,
        currentContextTokens: 0,
        contextPct: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 0,
        totalThoughtsTokens: 0,
        cacheHitPct: 0,
        lastTurnCacheStatus: 'unknown',
        lastTurnPromptTokens: 0,
        lastTurnCacheReadTokens: 0,
        lastTurnCacheHitPct: 0,
        lastTurnCacheModel: null,
        promptCacheKeyActive: false,
        sessionCostUsd: 0,
        lastTurnCostUsd: 0,
        cacheSavingsUsd: 0,
        turns: 0,
        ttftMs: 0,
        ttftMedianMs: 0,
        tokPerSec: 0,
        avgTokPerSec: 0,
        decodeTokPerSec: 0,
        e2eTokPerSec: 0,
        quarantinedCount: 0,
        lastTurnDurationMs: 0,
        isStreaming: false,
        streamPhase: 'idle',
        liveElapsedMs: 0,
        liveOutputTokens: 0,
        lastChunkAtMs: 0,
        lastTranscriptMtimeMs: 0,
        hasAliveSubagent: false,
        stallMs: 0,
        rateQuality: null,
        lastAbortReason: null,
        consecutiveStalls: 0,
        watchdogExtendedMs: 0,
        stallLoopDetected: false,
        cacheAnomalies: [],
        turnsList: [],
        subagents: [],
        pricingSource: pricing.source,
    };

    const live = cascadeId ? cacheState.liveTurnStats.get(cascadeId) : null;
    if (!cascadeId || cascadeId === 'default' || cascadeId === '__default__') {
        if (live) {
            const rate = resolveModelRate(live.model || '', pricing);
            summary.model = live.model;
            summary.displayModel = live.model ? displayModelName(live.model) : null;
            summary.contextLimit = isGoogleProvider
                ? (effectiveContextOverride || rate.context_limit || 200000)
                : resolveEffectiveContextWindow(sessionMeta, live.model || '', rate.context_limit || (activeProv === 'gemini_api_key' ? 1048576 : 200000));
            summary.currentContextTokens = live.promptTotal || 0;
            summary.contextPct = Math.min(100, Math.round((summary.currentContextTokens / summary.contextLimit) * 1000) / 10);
            summary.totalInputTokens = live.uncachedInput || 0;
            summary.totalCacheReadTokens = live.cacheRead || 0;
            summary.totalOutputTokens = live.output || 0;
            summary.totalThoughtsTokens = live.thoughtsTokens || 0;
            summary.cacheHitPct = live.promptTotal > 0 ? Math.round(((live.cacheRead || 0) / live.promptTotal) * 1000) / 10 : 0;
            summary.lastTurnPromptTokens = live.promptTotal || 0;
            summary.lastTurnCacheReadTokens = live.cacheRead || 0;
            summary.lastTurnCacheHitPct = summary.cacheHitPct;
            summary.lastTurnCacheModel = summary.displayModel || summary.model || null;
            summary.lastTurnCacheStatus = classifyCacheStatus({
                promptTotal: live.promptTotal || 0,
                cacheRead: live.cacheRead || 0,
                usageReported: Boolean(live.usageReported),
                active: Boolean(live.active),
            });
            summary.promptCacheKeyActive = Boolean(live.cacheKeyEnabled);
            summary.ttftMs = live.ttftMs || 0;
            summary.ttftMedianMs = live.ttftMs || 0;
            summary.tokPerSec = live.tokPerSec || 0;
            summary.decodeTokPerSec = live.tokPerSec || 0;
            summary.e2eTokPerSec = live.e2eTokPerSec || ((live.output > 0 && live.lastTurnDurationMs >= 200)
                ? Math.round((live.output / (live.lastTurnDurationMs / 1000)) * 10) / 10
                : (live.tokPerSec || 0));
            summary.lastTurnDurationMs = live.lastTurnDurationMs || 0;
            summary.isStreaming = Boolean(live.active);
            summary.streamPhase = live.active ? (live.phase || 'waiting') : 'idle';
            summary.liveElapsedMs = live.active && live.startedAt ? Math.max(0, Date.now() - live.startedAt) : 0;
            summary.liveOutputTokens = live.output || 0;
            summary.lastChunkAtMs = live.lastContentChunkAt || live.lastChunkAt || 0;
            summary.stallMs = live.stallMs || 0;
            summary.rateQuality = live.rateQuality || null;
            summary.lastAbortReason = live.lastAbortReason || null;
            summary.consecutiveStalls = live.consecutiveStalls || 0;
            summary.watchdogExtendedMs = live.watchdogExtendedMs || 0;
            summary.stallLoopDetected = Boolean(live.stallLoopDetected);
        }
        return summary;
    }

    if (!isValidCascadeId(cascadeId)) return summary;
    const baseBrain = path.resolve(brainDir);
    const tPath = path.resolve(brainDir, cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!tPath.startsWith(baseBrain + path.sep)) return summary;
    try { summary.lastTranscriptMtimeMs = fs.statSync(tPath).mtimeMs || 0; } catch (_) {}
    const scanned = scanTranscriptSummaryCached(tPath, pricing, effectiveContextOverride, { sessionMeta, accountsMetaMap });
    if (scanned) {
        summary.turns = scanned.turns.length;
        summary.totalInputTokens = scanned.totalInput;
        summary.totalCacheReadTokens = scanned.totalCache;
        summary.totalOutputTokens = scanned.totalOutput;
        summary.totalThoughtsTokens = scanned.totalThoughts || 0;
        summary.sessionCostUsd = Math.round(scanned.sessionCost * 1e6) / 1e6;
        summary.lastTurnCostUsd = Math.round(scanned.lastTurnCost * 1e6) / 1e6;
        summary.cacheSavingsUsd = Math.round(scanned.cacheSavings * 1e6) / 1e6;
        summary.cacheHitPct = scanned.cacheHitPct;
        summary.currentContextTokens = scanned.lastTurnContext;
        summary.model = scanned.lastModel;
        summary.displayModel = scanned.displayModel || null;
        summary.contextLimit = scanned.contextLimit;
        summary.cacheAnomalies = scanned.cacheAnomalies;
        summary.turnsList = (scanned.visibleTurns && scanned.visibleTurns.length ? scanned.visibleTurns : scanned.turns).slice(-40);
        summary.decodeTokPerSec = scanned.decodeTokPerSec || 0;
        summary.avgTokPerSec = scanned.decodeTokPerSec || 0;
        summary.e2eTokPerSec = scanned.e2eTokPerSec || 0;
        summary.ttftMedianMs = scanned.ttftMedianMs || 0;
        summary.quarantinedCount = scanned.quarantinedCount || 0;
    }

    if (live) {
        if (!summary.model && live.model) {
            summary.model = live.model;
            summary.displayModel = displayModelName(live.model);
            const rate = resolveModelRate(live.model, pricing);
            summary.contextLimit = effectiveContextOverride || rate.context_limit || 1048576;
        }
        if (live.promptTotal > 0 && (summary.currentContextTokens === 0 || live.updatedAt > Date.now() - 120000)) {
            summary.currentContextTokens = Math.max(summary.currentContextTokens, live.promptTotal);
        }
        summary.ttftMs = live.ttftMs || 0;
        if (!summary.ttftMedianMs && live.ttftMs > 0) summary.ttftMedianMs = live.ttftMs;
        summary.isStreaming = Boolean(live.active);
        summary.streamPhase = live.active ? (live.phase || 'waiting') : 'idle';
        summary.liveElapsedMs = live.active && live.startedAt ? Math.max(0, Date.now() - live.startedAt) : 0;
        summary.liveOutputTokens = live.output || 0;
        summary.lastChunkAtMs = live.lastContentChunkAt || live.lastChunkAt || 0;
        summary.stallMs = live.stallMs || 0;
        summary.rateQuality = live.rateQuality || null;
        summary.lastAbortReason = live.lastAbortReason || null;
        summary.consecutiveStalls = live.consecutiveStalls || 0;
        summary.watchdogExtendedMs = live.watchdogExtendedMs || 0;
        summary.stallLoopDetected = Boolean(live.stallLoopDetected);
        if (live.active) {
            summary.tokPerSec = live.tokPerSec || 0;
        } else if (live.bufferedAfterWait) {
            summary.tokPerSec = summary.decodeTokPerSec || 0;
            if (live.e2eTokPerSec > 0) summary.e2eTokPerSec = live.e2eTokPerSec;
        } else {
            summary.tokPerSec = live.tokPerSec || summary.decodeTokPerSec || 0;
        }
        summary.lastTurnDurationMs = live.lastTurnDurationMs || 0;
        if (live.usageReported || live.active) {
            const livePt = Number(live.promptTotal || 0);
            const liveCr = Number(live.cacheRead || 0);
            summary.lastTurnPromptTokens = livePt;
            summary.lastTurnCacheReadTokens = liveCr;
            summary.lastTurnCacheHitPct = livePt > 0 ? Math.round((liveCr / livePt) * 1000) / 10 : 0;
            summary.lastTurnCacheModel = live.model ? displayModelName(live.model) : (summary.displayModel || summary.model || null);
            summary.lastTurnCacheStatus = classifyCacheStatus({
                promptTotal: livePt,
                cacheRead: liveCr,
                usageReported: Boolean(live.usageReported),
                active: Boolean(live.active),
            });
            summary.promptCacheKeyActive = Boolean(live.cacheKeyEnabled);
            if (summary.turns === 0 && live.usageReported) {
                summary.totalInputTokens = live.uncachedInput || 0;
                summary.totalCacheReadTokens = liveCr;
                summary.totalOutputTokens = live.output || 0;
                summary.totalThoughtsTokens = live.thoughtsTokens || 0;
                summary.cacheHitPct = summary.lastTurnCacheHitPct;
            }
        }
    } else if (summary.turnsList.length) {
        const lastT = summary.turnsList[summary.turnsList.length - 1];
        summary.tokPerSec = lastT.tokPerSec || summary.decodeTokPerSec || 0;
        summary.ttftMs = lastT.ttftMs || summary.ttftMedianMs || 0;
        summary.lastTurnDurationMs = lastT.durationMs || 0;
    }

    if (summary.lastTurnCacheStatus === 'unknown' && summary.turnsList.length) {
        const lastT = summary.turnsList[summary.turnsList.length - 1];
        const pt = Number(lastT.inputTokens || 0) + Number(lastT.cacheReadTokens || 0);
        const cr = Number(lastT.cacheReadTokens || 0);
        summary.lastTurnPromptTokens = pt;
        summary.lastTurnCacheReadTokens = cr;
        summary.lastTurnCacheHitPct = lastT.cacheHitPct || (pt > 0 ? Math.round((cr / pt) * 1000) / 10 : 0);
        summary.lastTurnCacheModel = lastT.model || summary.displayModel || summary.model || null;
        summary.lastTurnCacheStatus = lastT.cacheStatus || classifyCacheStatus({ promptTotal: pt, cacheRead: cr, usageReported: pt > 0, active: false });
    }

    if (!isGoogleProvider) {
        const nativeFallback = activeProv === 'gemini_api_key' ? 1048576 : (summary.contextLimit || 200000);
        summary.contextLimit = resolveEffectiveContextWindow(sessionMeta, summary.model || '', nativeFallback);
    }
    summary.contextPct = summary.contextLimit > 0 ? Math.min(100, Math.round((summary.currentContextTokens / summary.contextLimit) * 1000) / 10) : 0;
    summary.subagents = readSubagentStats(brainDir, cascadeId, pricing, bindingsMap, accountsMetaMap);
    summary.hasAliveSubagent = summary.subagents.some((s) => /ALIVE|RUNNING|WORKING|PENDING/i.test(String(s.state || '')));
    return summary;
}
module.exports = {
    computeStreamTiming,
    isLegacyBufferedAfterWaitRow,
    recordStreamStart,
    recordStreamUsageChunk,
    recordStreamEnd,
    getActiveCascadeUsage,
    getMultiAccountDashboard,
    getRangeBounds,
    getSessionAudit,
    searchAllTranscripts,
    searchAllTranscriptsAsync,
    loadConversationTitlesMap,
    scanTranscriptSummary,
    scanTranscriptSummaryCached,
    scanTranscriptForDashboard,
};
