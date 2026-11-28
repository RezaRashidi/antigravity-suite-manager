'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readCachedPrices, resolveModelRate } = require('./pricing.js');

const _liveTurnStats = new Map();
const _activeScanCache = new Map();
let _sessionIndexHome = null;
let _sessionIndex = new Map();
let _sessionIndexLoaded = false;
let _dirScanAt = 0;
let _cachedSessionList = null;
let _indexSaveTimer = null;

const MAX_PLAUSIBLE_TPS = 600;
const INDEX_CACHE_VERSION = 3;

function getHome() {
    return process.env.REAL_HOME || os.homedir();
}

function resolveIndexCachePath() {
    return path.join(getHome(), '.config', 'antigravity', 'usage_index_cache.json');
}

function ensureSessionIndexLoaded() {
    const home = getHome();
    if (_sessionIndexLoaded && _sessionIndexHome === home) return;
    _sessionIndexHome = home;
    _sessionIndex = new Map();
    _cachedSessionList = null;
    _dirScanAt = 0;
    _sessionIndexLoaded = true;
    try {
        const p = resolveIndexCachePath();
        if (!fs.existsSync(p)) return;
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (raw && raw.version === INDEX_CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
            for (const [cid, entry] of Object.entries(raw.entries)) {
                if (entry && typeof entry.mtimeMs === 'number' && typeof entry.size === 'number' && entry.data) {
                    _sessionIndex.set(cid, entry);
                }
            }
        }
    } catch (_) {}
}

function scheduleIndexSave() {
    if (_indexSaveTimer) return;
    const homeSnap = _sessionIndexHome;
    _indexSaveTimer = setTimeout(() => {
        _indexSaveTimer = null;
        if (homeSnap !== getHome()) return;
        try {
            const p = resolveIndexCachePath();
            const entries = {};
            for (const [cid, entry] of _sessionIndex.entries()) entries[cid] = entry;
            const payload = JSON.stringify({ version: INDEX_CACHE_VERSION, entries });
            fs.promises.mkdir(path.dirname(p), { recursive: true })
                .then(() => {
                    const tmp = `${p}.${process.pid}.tmp`;
                    return fs.promises.writeFile(tmp, payload, 'utf8')
                        .then(() => fs.promises.rename(tmp, p));
                })
                .catch(() => {});
        } catch (_) {}
    }, 800);
    if (_indexSaveTimer.unref) _indexSaveTimer.unref();
}

function readContextTargetOverride() {
    try {
        const expPath = path.join(getHome(), '.config', 'antigravity', 'experiments.json');
        if (fs.existsSync(expPath)) {
            const raw = JSON.parse(fs.readFileSync(expPath, 'utf8'));
            const t = Number(raw?.config?.contextTarget || 0);
            if ([256000, 500000, 1000000].includes(t)) return t;
        }
    } catch (_) {}
    return 0;
}

function loadCascadeBindingsMap() {
    const home = getHome();
    const out = {};
    for (const p of [
        path.join(home, '.config', 'antigravity', 'accounts', 'bindings.json'),
        path.join(home, '.config', 'antigravity', 'multi_account_bindings.json'),
    ]) {
        if (!fs.existsSync(p)) continue;
        try {
            const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (!raw || typeof raw !== 'object') continue;
            for (const [k, v] of Object.entries(raw)) {
                if (k.startsWith('__')) continue;
                if (v && typeof v === 'object' && v.email) out[k] = String(v.email);
                else if (typeof v === 'string' && v) out[k] = v;
            }
            if (Object.keys(out).length) break;
        } catch (_) {}
    }
    return out;
}

function computeSafeGenMs(cur, now) {
    const totalMs = cur.startedAt ? Math.max(1, now - cur.startedAt) : 0;
    const decodeMs = cur.firstTokenAt ? Math.max(1, now - cur.firstTokenAt) : totalMs;
    const output = Number(cur.output || 0);
    if (output <= 0) return totalMs;
    // Upstream often buffers short responses until headers arrive; if flushed in <350ms or <2 chunks
    // or implied decode rate exceeds physical model throughput, use full LLM request duration (zero tool wait).
    const impliedDecodeTps = decodeMs > 0 ? output / (decodeMs / 1000) : Infinity;
    const isBufferedBurst = cur.tokenChunks < 2 || decodeMs < 350 || impliedDecodeTps > MAX_PLAUSIBLE_TPS;
    return isBufferedBurst ? Math.max(decodeMs, totalMs) : decodeMs;
}

function recordStreamStart(cascadeId, requestedModel) {
    if (!cascadeId) return;
    const now = Date.now();
    const prev = _liveTurnStats.get(cascadeId) || {};
    _liveTurnStats.set(cascadeId, {
        model: requestedModel || prev.model || null,
        startedAt: now,
        firstTokenAt: null,
        lastChunkAt: now,
        endedAt: null,
        ttftMs: prev.ttftMs || 0,
        tokPerSec: prev.tokPerSec || 0,
        lastTurnDurationMs: prev.lastTurnDurationMs || 0,
        promptTotal: 0,
        cacheRead: 0,
        uncachedInput: 0,
        candidatesTokens: 0,
        thoughtsTokens: 0,
        output: 0,
        tokenChunks: 0,
        _tail: '',
        active: true,
        updatedAt: now,
    });
}

function recordStreamUsageChunk(cascadeId, chunkStr, requestedModel) {
    if (!cascadeId || !chunkStr) return;
    const now = Date.now();
    const cur = _liveTurnStats.get(cascadeId) || {
        startedAt: now, candidatesTokens: 0, thoughtsTokens: 0, output: 0, tokenChunks: 0, _tail: '',
    };
    const scanStr = (cur._tail || '') + chunkStr;
    cur._tail = scanStr.length > 256 ? scanStr.slice(-256) : scanStr;

    const hasContentToken =
        scanStr.includes('"text"') ||
        scanStr.includes('"thought"') ||
        scanStr.includes('"functionCall"') ||
        scanStr.includes('"parts"');
    const hasUsageMeta =
        scanStr.includes('"candidatesTokenCount"') ||
        scanStr.includes('"thoughtsTokenCount"');

    if (hasContentToken) cur.tokenChunks = (cur.tokenChunks || 0) + 1;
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
    const pVal = lastMatchNum(/"promptTokenCount"\s*:\s*(\d+)/g);
    const cVal = lastMatchNum(/"cachedContentTokenCount"\s*:\s*(\d+)/g);
    const oVal = lastMatchNum(/"candidatesTokenCount"\s*:\s*(\d+)/g);
    const tVal = lastMatchNum(/"thoughtsTokenCount"\s*:\s*(\d+)/g);

    if (pVal !== null) cur.promptTotal = Math.max(cur.promptTotal || 0, pVal);
    if (cVal !== null) cur.cacheRead = Math.max(cur.cacheRead || 0, cVal);
    if (oVal !== null) cur.candidatesTokens = Math.max(cur.candidatesTokens || 0, oVal);
    if (tVal !== null) cur.thoughtsTokens = Math.max(cur.thoughtsTokens || 0, tVal);

    if (pVal !== null || cVal !== null) {
        cur.uncachedInput = Math.max(0, (cur.promptTotal || 0) - (cur.cacheRead || 0));
    }
    if (oVal !== null || tVal !== null) {
        const totalOut = (cur.candidatesTokens || 0) + (cur.thoughtsTokens || 0);
        if (totalOut > (cur.output || 0)) cur.output = totalOut;
        const genMs = computeSafeGenMs(cur, now);
        if (cur.output > 0 && genMs >= 200) {
            const tps = Math.round((cur.output / (genMs / 1000)) * 10) / 10;
            if (tps > 0 && tps <= MAX_PLAUSIBLE_TPS) cur.tokPerSec = tps;
        }
    }
    if (requestedModel) cur.model = requestedModel;
    cur.updatedAt = now;
    _liveTurnStats.set(cascadeId, cur);
}

function recordStreamEnd(cascadeId) {
    if (!cascadeId) return;
    const cur = _liveTurnStats.get(cascadeId);
    if (!cur) return;
    const now = Date.now();
    cur.endedAt = now;
    cur.active = false;
    cur._tail = '';
    const totalMs = cur.startedAt ? Math.max(1, now - cur.startedAt) : 0;
    if (totalMs > 0) cur.lastTurnDurationMs = totalMs;
    const genMs = computeSafeGenMs(cur, now);
    if (cur.output > 0 && genMs >= 150) {
        const tps = Math.round((cur.output / (genMs / 1000)) * 10) / 10;
        if (tps > 0 && tps <= MAX_PLAUSIBLE_TPS) {
            cur.tokPerSec = tps;
            try {
                const logsDir = path.join(getHome(), '.gemini', 'antigravity', 'brain', cascadeId, '.system_generated', 'logs');
                if (fs.existsSync(logsDir)) {
                    const entry = {
                        ts: now,
                        startedAt: cur.startedAt || 0,
                        firstTokenAt: cur.firstTokenAt || 0,
                        endedAt: now,
                        ttftMs: cur.ttftMs || 0,
                        genMs,
                        totalMs: totalMs || genMs,
                        outputTokens: cur.output,
                        tokPerSec: cur.tokPerSec,
                    };
                    fs.appendFileSync(path.join(logsDir, 'router_timings.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
                }
            } catch (_) {}
        }
    }
    cur.updatedAt = now;
    _liveTurnStats.set(cascadeId, cur);
}

function parseIsoMs(ts) {
    if (typeof ts !== 'string' || !ts.trim()) return 0;
    const ms = Date.parse(ts.trim());
    return Number.isFinite(ms) ? ms : 0;
}

function parseToolCompletedMs(row) {
    const content = typeof row?.content === 'string' ? row.content : '';
    const m = content.match(/Completed At:\s*(\d{4}-\d{2}-\d{2}T[0-9:.+-Z]+)/);
    return m ? parseIsoMs(m[1]) : 0;
}

function readRouterTimings(logsDir) {
    const tFile = path.join(logsDir, 'router_timings.jsonl');
    const items = [];
    try {
        if (!fs.existsSync(tFile)) return items;
        for (const ln of fs.readFileSync(tFile, 'utf8').split('\n')) {
            if (!ln.trim()) continue;
            try {
                const r = JSON.parse(ln);
                const genMs = Number(r?.genMs || 0);
                const out = Number(r?.outputTokens || 0);
                if (genMs >= 150 && out > 0 && (out / (genMs / 1000)) <= MAX_PLAUSIBLE_TPS) {
                    items.push(r);
                }
            } catch (_) {}
        }
    } catch (_) {}
    return items;
}

function scanTranscriptSummary(tPath, pricing, contextOverride = 0) {
    const turns = [];
    const visibleTurns = [];
    let lastModel = 'unknown';
    let lastTurnContext = 0;
    let lastTurnCost = 0;
    let totalInput = 0;
    let totalCache = 0;
    let totalOutput = 0;
    let sessionCost = 0;
    let cacheSavings = 0;
    let title = '';
    const cacheAnomalies = [];
    const seen = new Set();

    let lines;
    try {
        if (!fs.existsSync(tPath)) return null;
        lines = fs.readFileSync(tPath, 'utf8').split('\n');
    } catch (_) {
        return null;
    }

    const rawRows = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line);
            rawRows.push({ row, line, tsMs: parseIsoMs(row.timestamp || row.created_at || row.createdAt || '') });
        } catch (_) {}
    }

    const timings = readRouterTimings(path.dirname(tPath));
    const usedTimingIdx = new Set();

    const matchRouterTiming = (tsMs, out) => {
        if (!timings.length) return null;
        let bestIdx = -1;
        let bestDiff = Infinity;
        for (let k = 0; k < timings.length; k++) {
            if (usedTimingIdx.has(k)) continue;
            const rt = timings[k];
            const refTs = rt.startedAt || rt.ts || 0;
            const diff = (tsMs > 0 && refTs > 0) ? Math.abs(refTs - tsMs) : Infinity;
            if (rt.outputTokens === out && diff <= 120000 && diff < bestDiff) {
                bestIdx = k;
                bestDiff = diff;
            }
        }
        if (bestIdx >= 0) {
            usedTimingIdx.add(bestIdx);
            return timings[bestIdx];
        }
        return null;
    };

    let prevHit = null;
    let prevMs = 0;
    let curVisibleTurn = null;
    let curUserStepIndex = null;

    const flushVisibleTurn = () => {
        if (!curVisibleTurn || !curVisibleTurn.steps) return;
        const vt = curVisibleTurn;
        const pt = vt.totalInput + vt.totalCache;
        const speed = (vt.timedOutput > 0 && vt.genMs >= 200)
            ? Math.round((vt.timedOutput / (vt.genMs / 1000)) * 10) / 10
            : 0;
        visibleTurns.push({
            stepIndex: vt.lastStepIndex,
            userStepIndex: vt.userStepIndex,
            model: vt.model,
            inputTokens: vt.lastInput,
            cacheReadTokens: vt.lastCache,
            outputTokens: vt.outputTokens,
            cacheHitPct: pt > 0 ? Math.round((vt.totalCache / pt) * 1000) / 10 : 0,
            costUsd: Math.round(vt.costUsd * 1e6) / 1e6,
            genMs: vt.genMs,
            toolWaitMs: vt.toolWaitMs,
            durationMs: vt.genMs,
            tokPerSec: speed,
            anomaly: vt.anomaly,
        });
        curVisibleTurn = null;
    };

    for (let i = 0; i < rawRows.length; i++) {
        const { row, line, tsMs } = rawRows[i];
        if (typeof row.model === 'string' && row.model.trim()) lastModel = row.model.trim();
        const role = String(row.role || '').toLowerCase();
        const rowType = String(row.type || '').toLowerCase();
        const isUser = rowType === 'user_input' || role === 'user' || role === 'user_input' || Boolean(row.user_input);

        if (isUser) {
            flushVisibleTurn();
            curUserStepIndex = row.step_index != null ? Number(row.step_index) : null;
            if (!title) {
                const rawTxt = String(row.user_input || row.text || row.content || '').trim();
                if (rawTxt && !rawTxt.startsWith('<CONTEXT_SUMMARY>')) {
                    title = rawTxt.replace(/\s+/g, ' ').slice(0, 72);
                }
            }
            continue;
        }

        // Exclude internal compaction CHECKPOINTs / system banners from visible assistant turns and cache-drop alerts
        if (rowType && rowType !== 'planner_response' && role !== 'assistant' && role !== 'model') continue;

        const hasTok = ('input_tokens' in row) || ('cache_read_tokens' in row) || ('output_tokens' in row);
        if (!hasTok) continue;
        const stepKey = row.step_index != null ? row.step_index : line;
        if (seen.has(stepKey)) continue;
        seen.add(stepKey);

        const inp = Math.max(0, Number(row.input_tokens || 0));
        const cr = Math.max(0, Number(row.cache_read_tokens || 0));
        const out = Math.max(0, Number(row.output_tokens || 0));
        if (inp === 0 && cr === 0 && out === 0) continue;

        const rate = resolveModelRate(lastModel, pricing);
        const turnCost = ((inp * rate.input) + (cr * (rate.cache_read ?? rate.input)) + (out * rate.output)) / 1e6;
        const savings = Math.max(0, (cr * Math.max(0, rate.input - (rate.cache_read ?? rate.input))) / 1e6);
        const promptTot = inp + cr;
        const hitPct = promptTot > 0 ? Math.round((cr / promptTot) * 1000) / 10 : 0;

        // Pure LLM generation time excluding tool/command execution wait
        let genMs = Number(row.gen_ms || row.duration_ms || row.latency_ms || 0) || 0;
        let toolWaitMs = 0;
        const rtMatch = matchRouterTiming(tsMs, out);
        if (rtMatch) {
            genMs = rtMatch.genMs;
        } else if (genMs <= 0 && tsMs > 0) {
            // Look ahead for tool/generic steps before next PLANNER_RESPONSE or USER_INPUT
            let firstToolTs = 0;
            let maxToolEndTs = 0;
            for (let j = i + 1; j < rawRows.length; j++) {
                const nxt = rawRows[j];
                const nRole = String(nxt.row.role || nxt.row.type || '').toLowerCase();
                const nHasTok = ('input_tokens' in nxt.row) || ('output_tokens' in nxt.row);
                if (nRole === 'user' || nRole === 'user_input' || nxt.row.user_input || nHasTok) {
                    if (firstToolTs > 0 && nxt.tsMs > firstToolTs) {
                        maxToolEndTs = Math.max(maxToolEndTs, nxt.tsMs);
                    }
                    break;
                }
                if (nxt.tsMs > 0) {
                    if (!firstToolTs) firstToolTs = nxt.tsMs;
                    const doneTs = parseToolCompletedMs(nxt.row) || nxt.tsMs;
                    if (doneTs > maxToolEndTs) maxToolEndTs = doneTs;
                }
            }
            if (firstToolTs > tsMs && firstToolTs - tsMs <= 180000) {
                genMs = Math.max(500, firstToolTs - tsMs);
                if (maxToolEndTs > firstToolTs) toolWaitMs = maxToolEndTs - firstToolTs;
            }
        }
        const tokPerSec = (genMs >= 200 && out > 0) ? Math.round((out / (genMs / 1000)) * 10) / 10 : 0;

        let anomaly = false;
        if (prevHit !== null && prevHit >= 50 && hitPct < prevHit - 25 && tsMs > 0 && prevMs > 0 && (tsMs - prevMs) <= 300000) {
            anomaly = true;
            cacheAnomalies.push({
                stepIndex: row.step_index ?? turns.length,
                prevHitPct: prevHit,
                hitPct,
                dropPct: Math.round((prevHit - hitPct) * 10) / 10,
                timestamp: row.timestamp || row.created_at || null,
            });
        }
        prevHit = hitPct;
        if (tsMs > 0) prevMs = tsMs;

        totalInput += inp;
        totalCache += cr;
        totalOutput += out;
        sessionCost += turnCost;
        cacheSavings += savings;
        lastTurnContext = promptTot;
        lastTurnCost = turnCost;

        turns.push({
            stepIndex: row.step_index ?? turns.length,
            model: lastModel,
            inputTokens: inp,
            cacheReadTokens: cr,
            outputTokens: out,
            cacheHitPct: hitPct,
            costUsd: Math.round(turnCost * 1e6) / 1e6,
            durationMs: genMs,
            toolWaitMs,
            tokPerSec,
            timestamp: row.timestamp || row.created_at || null,
            tsMs,
            anomaly,
        });

        if (!curVisibleTurn) {
            curVisibleTurn = {
                steps: 0, lastStepIndex: 0, userStepIndex: curUserStepIndex, model: lastModel,
                lastInput: 0, lastCache: 0, totalInput: 0, totalCache: 0, outputTokens: 0,
                costUsd: 0, genMs: 0, timedOutput: 0, toolWaitMs: 0, anomaly: false,
            };
        }
        curVisibleTurn.steps += 1;
        curVisibleTurn.lastStepIndex = row.step_index ?? turns.length;
        curVisibleTurn.model = lastModel;
        curVisibleTurn.lastInput = inp;
        curVisibleTurn.lastCache = cr;
        curVisibleTurn.totalInput += inp;
        curVisibleTurn.totalCache += cr;
        curVisibleTurn.outputTokens += out;
        curVisibleTurn.costUsd += turnCost;
        if (genMs >= 200) {
            curVisibleTurn.genMs += genMs;
            curVisibleTurn.timedOutput += out;
        }
        curVisibleTurn.toolWaitMs += toolWaitMs;
        if (anomaly) curVisibleTurn.anomaly = true;
    }
    flushVisibleTurn();

    const rate = resolveModelRate(lastModel, pricing);
    const contextLimit = contextOverride > 0 ? contextOverride : (rate.context_limit || 1048576);
    const totalPrompt = totalInput + totalCache;

    return {
        title,
        lastModel: lastModel !== 'unknown' ? lastModel : null,
        contextLimit,
        lastTurnContext,
        lastTurnCost,
        totalInput,
        totalCache,
        totalOutput,
        sessionCost,
        cacheSavings,
        cacheHitPct: totalPrompt > 0 ? Math.round((totalCache / totalPrompt) * 1000) / 10 : 0,
        turns,
        visibleTurns,
        cacheAnomalies,
        lastTsMs: turns.length ? turns[turns.length - 1].tsMs : parseIsoMs(null),
    };
}

function scanTranscriptSummaryCached(tPath, pricing, contextOverride = 0) {
    let st;
    try { st = fs.statSync(tPath); } catch (_) { return null; }
    let rtMtime = 0, rtSize = 0;
    try {
        const rtSt = fs.statSync(path.join(path.dirname(tPath), 'router_timings.jsonl'));
        rtMtime = rtSt.mtimeMs;
        rtSize = rtSt.size;
    } catch (_) {}
    const pricingKey = pricing?.fetchedAt || 0;
    const hit = _activeScanCache.get(tPath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.rtMtime === rtMtime && hit.rtSize === rtSize && hit.pricingKey === pricingKey && hit.contextOverride === contextOverride) {
        return hit.summary;
    }
    const summary = scanTranscriptSummary(tPath, pricing, contextOverride);
    if (_activeScanCache.size >= 64) {
        const firstKey = _activeScanCache.keys().next().value;
        _activeScanCache.delete(firstKey);
    }
    _activeScanCache.set(tPath, { mtimeMs: st.mtimeMs, size: st.size, rtMtime, rtSize, pricingKey, contextOverride, summary });
    return summary;
}

function scanTranscriptForDashboard(tPath, pricing, fallbackMs = 0) {
    let rawText;
    try {
        if (!fs.existsSync(tPath)) return null;
        rawText = fs.readFileSync(tPath, 'utf8');
    } catch (_) {
        return null;
    }
    const bucketMap = new Map();
    const rateCache = new Map();
    const cacheAnomalies = [];
    const seen = new Set();
    let lastModel = 'unknown';
    let title = '';
    let prevHit = null;
    let prevMs = 0;
    let totalTurns = 0;
    const fallbackDay = fallbackMs > 0 ? new Date(fallbackMs).toISOString().slice(0, 10) : '';

    const getRate = (m) => {
        let r = rateCache.get(m);
        if (!r) {
            r = resolveModelRate(m, pricing);
            rateCache.set(m, r);
        }
        return r;
    };

    let pos = 0;
    const len = rawText.length;
    while (pos < len) {
        let nl = rawText.indexOf('\n', pos);
        if (nl === -1) nl = len;
        const line = rawText.slice(pos, nl);
        pos = nl + 1;
        if (line.length < 4) continue;

        const maybeTok = line.includes('"input_tokens"') || line.includes('"output_tokens"') || line.includes('"cache_read_tokens"');
        const maybeUser = !title && (line.includes('"USER_INPUT"') || line.includes('"user_input"') || line.includes('"user"'));
        if (!maybeTok && !maybeUser) continue;

        let row;
        try { row = JSON.parse(line); } catch (_) { continue; }
        if (typeof row.model === 'string' && row.model.trim()) lastModel = row.model.trim();
        const role = String(row.role || '').toLowerCase();
        const rowType = String(row.type || '').toLowerCase();
        const isUser = rowType === 'user_input' || role === 'user' || role === 'user_input' || Boolean(row.user_input);
        if (isUser) {
            if (!title) {
                const rawTxt = String(row.user_input || row.text || row.content || '').trim();
                if (rawTxt && !rawTxt.startsWith('<CONTEXT_SUMMARY>')) {
                    title = rawTxt.replace(/\s+/g, ' ').slice(0, 72);
                }
            }
            continue;
        }
        if (rowType && rowType !== 'planner_response' && role !== 'assistant' && role !== 'model') continue;
        const hasTok = ('input_tokens' in row) || ('cache_read_tokens' in row) || ('output_tokens' in row);
        if (!hasTok) continue;
        const stepKey = row.step_index != null ? row.step_index : line;
        if (seen.has(stepKey)) continue;
        seen.add(stepKey);

        const inp = Math.max(0, Number(row.input_tokens || 0));
        const cr = Math.max(0, Number(row.cache_read_tokens || 0));
        const out = Math.max(0, Number(row.output_tokens || 0));
        if (inp === 0 && cr === 0 && out === 0) continue;

        const rate = getRate(lastModel);
        const turnCost = ((inp * rate.input) + (cr * (rate.cache_read ?? rate.input)) + (out * rate.output)) / 1e6;
        const turnSave = Math.max(0, (cr * Math.max(0, rate.input - (rate.cache_read ?? rate.input))) / 1e6);
        const promptTot = inp + cr;
        const hitPct = promptTot > 0 ? Math.round((cr / promptTot) * 1000) / 10 : 0;
        const tsMs = parseIsoMs(row.timestamp || row.created_at || row.createdAt || '');

        let anomaly = false;
        if (prevHit !== null && prevHit >= 50 && hitPct < prevHit - 25 && tsMs > 0 && prevMs > 0 && (tsMs - prevMs) <= 300000) {
            anomaly = true;
            cacheAnomalies.push({
                stepIndex: row.step_index ?? totalTurns,
                prevHitPct: prevHit,
                hitPct,
                dropPct: Math.round((prevHit - hitPct) * 10) / 10,
                timestamp: row.timestamp || row.created_at || null,
            });
        }
        prevHit = hitPct;
        if (tsMs > 0) prevMs = tsMs;
        totalTurns += 1;

        const day = tsMs > 0 ? new Date(tsMs).toISOString().slice(0, 10) : fallbackDay;
        const bKey = `${day}|${lastModel}`;
        let b = bucketMap.get(bKey);
        if (!b) {
            b = { day, maxTsMs: tsMs, model: lastModel, turns: 0, inp: 0, cache: 0, out: 0, cost: 0, save: 0, anom: 0 };
            bucketMap.set(bKey, b);
        }
        if (tsMs > b.maxTsMs) b.maxTsMs = tsMs;
        b.turns += 1;
        b.inp += inp;
        b.cache += cr;
        b.out += out;
        b.cost += turnCost;
        b.save += turnSave;
        if (anomaly) b.anom += 1;
    }

    const buckets = [];
    for (const b of bucketMap.values()) {
        buckets.push({
            day: b.day,
            maxTsMs: b.maxTsMs,
            model: b.model,
            turns: b.turns,
            inp: b.inp,
            cache: b.cache,
            out: b.out,
            cost: Math.round(b.cost * 1e6) / 1e6,
            save: Math.round(b.save * 1e6) / 1e6,
            anom: b.anom,
        });
    }
    return {
        title,
        lastModel: lastModel !== 'unknown' ? lastModel : 'unknown',
        totalTurns,
        buckets,
        cacheAnomalies: cacheAnomalies.slice(-20),
    };
}

function readSubagentStats(brainDir, cascadeId, pricing, bindingsMap) {
    const subDir = path.join(brainDir, cascadeId, '.system_generated', 'subagents');
    if (!fs.existsSync(subDir)) return [];
    const out = [];
    try {
        for (const f of fs.readdirSync(subDir)) {
            if (!f.endsWith('.json')) continue;
            const subId = f.slice(0, -5);
            try {
                const raw = JSON.parse(fs.readFileSync(path.join(subDir, f), 'utf8'));
                const subTPath = path.join(brainDir, subId, '.system_generated', 'logs', 'transcript.jsonl');
                const subSum = scanTranscriptSummaryCached(subTPath, pricing);
                out.push({
                    subagentId: subId,
                    role: raw.subagentDescriptor?.role || raw.role || 'Subagent',
                    state: raw.state || 'DONE',
                    accountEmail: bindingsMap[subId] || bindingsMap[cascadeId] || null,
                    turns: subSum ? subSum.turns.length : 0,
                    tokens: subSum ? (subSum.totalInput + subSum.totalCache + subSum.totalOutput) : 0,
                    cacheHitPct: subSum ? subSum.cacheHitPct : 0,
                    costUsd: subSum ? Math.round(subSum.sessionCost * 1e6) / 1e6 : 0,
                });
            } catch (_) {}
        }
    } catch (_) {}
    return out;
}

function getActiveCascadeUsage(cascadeId) {
    const pricing = readCachedPrices();
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    const contextOverride = readContextTargetOverride();
    const bindingsMap = loadCascadeBindingsMap();

    const summary = {
        cascadeId: cascadeId || null,
        accountEmail: (cascadeId && bindingsMap[cascadeId]) || null,
        model: null,
        contextLimit: contextOverride || 200000,
        contextTarget: contextOverride,
        currentContextTokens: 0,
        contextPct: 0,
        totalInputTokens: 0,
        totalCacheReadTokens: 0,
        totalOutputTokens: 0,
        cacheHitPct: 0,
        sessionCostUsd: 0,
        lastTurnCostUsd: 0,
        cacheSavingsUsd: 0,
        turns: 0,
        ttftMs: 0,
        tokPerSec: 0,
        avgTokPerSec: 0,
        lastTurnDurationMs: 0,
        cacheAnomalies: [],
        turnsList: [],
        subagents: [],
        pricingSource: pricing.source,
    };

    const live = cascadeId ? _liveTurnStats.get(cascadeId) : null;
    if (!cascadeId || cascadeId === 'default' || cascadeId === '__default__') {
        if (live) {
            const rate = resolveModelRate(live.model || '', pricing);
            summary.model = live.model;
            summary.contextLimit = contextOverride || rate.context_limit || 200000;
            summary.currentContextTokens = live.promptTotal || 0;
            summary.contextPct = Math.min(100, Math.round((summary.currentContextTokens / summary.contextLimit) * 1000) / 10);
            summary.ttftMs = live.ttftMs || 0;
            summary.tokPerSec = live.tokPerSec || 0;
            summary.lastTurnDurationMs = live.lastTurnDurationMs || 0;
        }
        return summary;
    }

    const tPath = path.join(brainDir, cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
    const scanned = scanTranscriptSummaryCached(tPath, pricing, contextOverride);
    if (scanned) {
        summary.turns = scanned.turns.length;
        summary.totalInputTokens = scanned.totalInput;
        summary.totalCacheReadTokens = scanned.totalCache;
        summary.totalOutputTokens = scanned.totalOutput;
        summary.sessionCostUsd = Math.round(scanned.sessionCost * 1e6) / 1e6;
        summary.lastTurnCostUsd = Math.round(scanned.lastTurnCost * 1e6) / 1e6;
        summary.cacheSavingsUsd = Math.round(scanned.cacheSavings * 1e6) / 1e6;
        summary.cacheHitPct = scanned.cacheHitPct;
        summary.currentContextTokens = scanned.lastTurnContext;
        summary.model = scanned.lastModel;
        summary.contextLimit = scanned.contextLimit;
        summary.cacheAnomalies = scanned.cacheAnomalies;
        summary.turnsList = (scanned.visibleTurns && scanned.visibleTurns.length ? scanned.visibleTurns : scanned.turns).slice(-40);
        // Token-weighted average speed across timed steps (avoids tiny short bursts skewing average)
        let timedOut = 0;
        let timedGenMs = 0;
        for (const t of scanned.turns) {
            if (t.tokPerSec > 0 && t.durationMs >= 200 && t.outputTokens > 0 && t.tokPerSec <= MAX_PLAUSIBLE_TPS) {
                timedOut += t.outputTokens;
                timedGenMs += t.durationMs;
            }
        }
        if (timedOut > 0 && timedGenMs >= 200) {
            summary.avgTokPerSec = Math.round((timedOut / (timedGenMs / 1000)) * 10) / 10;
        }
    }

    if (live) {
        if (!summary.model && live.model) {
            summary.model = live.model;
            const rate = resolveModelRate(live.model, pricing);
            summary.contextLimit = contextOverride || rate.context_limit || 1048576;
        }
        if (live.promptTotal > 0 && (summary.currentContextTokens === 0 || live.updatedAt > Date.now() - 120000)) {
            summary.currentContextTokens = Math.max(summary.currentContextTokens, live.promptTotal);
        }
        summary.ttftMs = live.ttftMs || 0;
        summary.tokPerSec = live.tokPerSec || summary.avgTokPerSec || 0;
        summary.lastTurnDurationMs = live.lastTurnDurationMs || 0;
    } else if (summary.turnsList.length) {
        const lastT = summary.turnsList[summary.turnsList.length - 1];
        summary.tokPerSec = lastT.tokPerSec || summary.avgTokPerSec || 0;
        summary.lastTurnDurationMs = lastT.durationMs || 0;
    }

    summary.contextPct = summary.contextLimit > 0 ? Math.min(100, Math.round((summary.currentContextTokens / summary.contextLimit) * 1000) / 10) : 0;
    summary.subagents = readSubagentStats(brainDir, cascadeId, pricing, bindingsMap);
    return summary;
}

function getRangeCutoffMs(range) {
    const now = Date.now();
    const d = new Date(now);
    if (range === 'today') {
        d.setHours(0, 0, 0, 0);
        return d.getTime();
    }
    if (range === '24h') return now - 86400000;
    if (range === 'weeklyQuota' || range === '7d') return now - 7 * 86400000;
    if (range === '30d' || range === 'month') return now - 30 * 86400000;
    return 0;
}

function scanAllSessionsCached() {
    ensureSessionIndexLoaded();
    const now = Date.now();
    if (_cachedSessionList && now - _dirScanAt < 3000) {
        return _cachedSessionList;
    }
    const pricing = readCachedPrices();
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    const bindingsMap = loadCascadeBindingsMap();
    const sessions = [];
    const seenCids = new Set();
    let dirty = false;

    if (fs.existsSync(brainDir)) {
        for (const cid of fs.readdirSync(brainDir)) {
            const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
            let st;
            try { st = fs.statSync(tPath); } catch (_) { continue; }
            seenCids.add(cid);

            let entry = _sessionIndex.get(cid);
            if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
                const scanned = scanTranscriptForDashboard(tPath, pricing, st.mtimeMs);
                entry = {
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    data: scanned && scanned.buckets.length ? scanned : null,
                };
                _sessionIndex.set(cid, entry);
                dirty = true;
            }
            if (!entry.data || !entry.data.buckets || !entry.data.buckets.length) continue;
            sessions.push({
                cascadeId: cid,
                title: entry.data.title || cid.slice(0, 8),
                accountEmail: bindingsMap[cid] || 'unbound',
                model: entry.data.lastModel || 'unknown',
                mtimeMs: st.mtimeMs,
                buckets: entry.data.buckets,
                cacheAnomalies: entry.data.cacheAnomalies || [],
            });
        }
    }
    for (const cid of Array.from(_sessionIndex.keys())) {
        if (!seenCids.has(cid)) {
            _sessionIndex.delete(cid);
            dirty = true;
        }
    }
    if (dirty) scheduleIndexSave();
    _dirScanAt = now;
    _cachedSessionList = sessions;
    return sessions;
}

function getMultiAccountDashboard({ range = '7d', account = 'all' } = {}) {
    const cutoff = getRangeCutoffMs(range);
    const sessions = scanAllSessionsCached();
    const accountSet = new Set();
    const byAccount = {};
    const byModel = {};
    const heatmap = {};
    const recentSessions = [];
    const anomalies = [];

    const ensureAcc = (em) => {
        if (!byAccount[em]) {
            byAccount[em] = { email: em, sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheSavingsUsd: 0, anomalies: 0 };
        }
        return byAccount[em];
    };

    const totals = { sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheSavingsUsd: 0, cacheHitPct: 0, anomalies: 0 };
    const pricing = readCachedPrices();
    const heatmapCutoff = Date.now() - 371 * 86400000;

    for (const s of sessions) {
        accountSet.add(s.accountEmail);
        const matchAcc = (account === 'all' || s.accountEmail === account);
        let sTurns = 0, sInp = 0, sCache = 0, sOut = 0, sCost = 0, sSave = 0, sAnomCount = 0;

        for (const b of s.buckets) {
            const ms = b.maxTsMs || s.mtimeMs;
            if (matchAcc && ms >= heatmapCutoff && b.day) {
                let h = heatmap[b.day];
                if (!h) { h = { tokens: 0, costUsd: 0, turns: 0 }; heatmap[b.day] = h; }
                h.tokens += b.inp + b.cache + b.out;
                h.costUsd += b.cost;
                h.turns += b.turns;
            }
            if (cutoff > 0 && ms < cutoff) continue;

            sTurns += b.turns;
            sInp += b.inp;
            sCache += b.cache;
            sOut += b.out;
            sCost += b.cost;
            sSave += b.save;
            sAnomCount += b.anom;

            if (matchAcc) {
                let m = byModel[b.model];
                if (!m) {
                    m = { model: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
                    byModel[b.model] = m;
                }
                m.turns += b.turns;
                m.inputTokens += b.inp;
                m.cacheReadTokens += b.cache;
                m.outputTokens += b.out;
                m.costUsd += b.cost;
            }
        }

        if (!sTurns) continue;

        const acc = ensureAcc(s.accountEmail);
        acc.sessions += 1;
        acc.turns += sTurns;
        acc.inputTokens += sInp;
        acc.cacheReadTokens += sCache;
        acc.outputTokens += sOut;
        acc.costUsd += sCost;
        acc.cacheSavingsUsd += sSave;
        acc.anomalies += sAnomCount;

        if (!matchAcc) continue;

        totals.sessions += 1;
        totals.turns += sTurns;
        totals.inputTokens += sInp;
        totals.cacheReadTokens += sCache;
        totals.outputTokens += sOut;
        totals.costUsd += sCost;
        totals.cacheSavingsUsd += sSave;
        totals.anomalies += sAnomCount;

        const promptTot = sInp + sCache;
        recentSessions.push({
            cascadeId: s.cascadeId,
            title: s.title,
            accountEmail: s.accountEmail,
            model: s.model,
            turns: sTurns,
            totalTokens: sInp + sCache + sOut,
            cacheHitPct: promptTot > 0 ? Math.round((sCache / promptTot) * 1000) / 10 : 0,
            costUsd: Math.round(sCost * 1e6) / 1e6,
            anomalies: sAnomCount,
            updatedAt: s.mtimeMs,
        });
        for (const a of s.cacheAnomalies) {
            const ms = a.timestamp ? parseIsoMs(a.timestamp) : s.mtimeMs;
            if (cutoff === 0 || ms >= cutoff) {
                anomalies.push({ cascadeId: s.cascadeId, title: s.title, accountEmail: s.accountEmail, ...a });
            }
        }
    }

    const totalPrompt = totals.inputTokens + totals.cacheReadTokens;
    totals.cacheHitPct = totalPrompt > 0 ? Math.round((totals.cacheReadTokens / totalPrompt) * 1000) / 10 : 0;
    totals.costUsd = Math.round(totals.costUsd * 1e6) / 1e6;
    totals.cacheSavingsUsd = Math.round(totals.cacheSavingsUsd * 1e6) / 1e6;

    const accountsList = Object.values(byAccount).map((a) => {
        const pt = a.inputTokens + a.cacheReadTokens;
        return {
            ...a,
            totalTokens: pt + a.outputTokens,
            cacheHitPct: pt > 0 ? Math.round((a.cacheReadTokens / pt) * 1000) / 10 : 0,
            costUsd: Math.round(a.costUsd * 1e6) / 1e6,
            cacheSavingsUsd: Math.round(a.cacheSavingsUsd * 1e6) / 1e6,
        };
    }).sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

    const modelsList = Object.values(byModel).map((m) => {
        const pt = m.inputTokens + m.cacheReadTokens;
        return {
            ...m,
            totalTokens: pt + m.outputTokens,
            cacheHitPct: pt > 0 ? Math.round((m.cacheReadTokens / pt) * 1000) / 10 : 0,
            costUsd: Math.round(m.costUsd * 1e6) / 1e6,
        };
    }).sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

    recentSessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
        range,
        accountFilter: account,
        availableAccounts: Array.from(accountSet).sort(),
        totals,
        accounts: accountsList,
        models: modelsList,
        heatmap,
        recentSessions: recentSessions.slice(0, 25),
        anomalies: anomalies.slice(-15).reverse(),
        pricingSource: pricing.source,
    };
}

function searchAllTranscripts(query, limit = 25) {
    const q = String(query || '').trim().toLowerCase();
    if (q.length < 2) return { query: q, results: [] };
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    if (!fs.existsSync(brainDir)) return { query: q, results: [] };
    ensureSessionIndexLoaded();

    const bindingsMap = loadCascadeBindingsMap();
    const candidates = [];
    for (const cid of fs.readdirSync(brainDir)) {
        const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
        try {
            const st = fs.statSync(tPath);
            candidates.push({ cid, tPath, mtimeMs: st.mtimeMs, size: st.size });
        } catch (_) {}
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const results = [];
    let scannedBytes = 0;
    const MAX_SCAN_FILES = 150;
    const MAX_SCAN_BYTES = 60 * 1024 * 1024;
    for (let idx = 0; idx < candidates.length && idx < MAX_SCAN_FILES; idx++) {
        if (results.length >= limit || scannedBytes >= MAX_SCAN_BYTES) break;
        const item = candidates[idx];
        let text;
        try { text = fs.readFileSync(item.tPath, 'utf8'); } catch (_) { continue; }
        scannedBytes += item.size || text.length;
        if (!text.toLowerCase().includes(q)) continue;

        let title = _sessionIndex.get(item.cid)?.data?.title || '';
        let match = null;
        let pos = 0;
        const len = text.length;
        while (pos < len) {
            let nl = text.indexOf('\n', pos);
            if (nl === -1) nl = len;
            const line = text.slice(pos, nl);
            pos = nl + 1;
            if (line.length < 4) continue;
            const lineHasQ = !match && line.toLowerCase().includes(q);
            const needTitle = !title && (line.includes('"USER_INPUT"') || line.includes('"user_input"') || line.includes('"user"'));
            if (!lineHasQ && !needTitle) continue;

            let row;
            try { row = JSON.parse(line); } catch (_) { continue; }
            const role = String(row.role || row.type || 'message').toLowerCase();
            const bodyParts = [];
            for (const f of ['user_input', 'assistant_response', 'text', 'content', 'command', 'output']) {
                if (typeof row[f] === 'string' && row[f].trim()) bodyParts.push(row[f].trim());
            }
            if (Array.isArray(row.tool_calls)) {
                for (const tc of row.tool_calls) {
                    if (tc?.name) bodyParts.push(tc.name);
                    if (tc?.arguments) bodyParts.push(typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments));
                }
            }
            const joined = bodyParts.join(' ').replace(/\s+/g, ' ');
            if (!title && (role === 'user' || role === 'user_input' || row.user_input) && joined && !joined.startsWith('<CONTEXT_SUMMARY>')) {
                title = joined.slice(0, 72);
            }
            if (lineHasQ && !match) {
                const mPos = joined.toLowerCase().indexOf(q);
                if (mPos !== -1) {
                    const s = Math.max(0, mPos - 48);
                    const e = Math.min(joined.length, mPos + q.length + 96);
                    match = {
                        stepIndex: row.step_index ?? null,
                        role,
                        snippet: (s > 0 ? '...' : '') + joined.slice(s, e) + (e < joined.length ? '...' : ''),
                        timestamp: row.timestamp || row.created_at || null,
                    };
                }
            }
            if (title && match) break;
        }

        if (match) {
            results.push({
                cascadeId: item.cid,
                title: title || item.cid.slice(0, 8),
                accountEmail: bindingsMap[item.cid] || null,
                updatedAt: item.mtimeMs,
                ...match,
            });
        }
    }
    return { query: q, results };
}

module.exports = {
    recordStreamStart,
    recordStreamUsageChunk,
    recordStreamEnd,
    getActiveCascadeUsage,
    getMultiAccountDashboard,
    searchAllTranscripts,
};
