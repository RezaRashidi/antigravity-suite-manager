'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readCachedPrices, resolveModelRate, resolvePlaceholderModel, displayModelName } = require('./pricing.js');
const { extractRowArtifacts, buildSessionAuditPayload } = require('./audit.js');
const { requireParentCompat } = require('./bindings.js');

const _liveTurnStats = new Map();
const _activeScanCache = new Map();
const _dashIncrementalCache = new Map();
let _sessionIndexHome = null;
let _sessionIndex = new Map();
let _sessionIndexLoaded = false;
let _dirScanAt = 0;
let _brainDirMtimeMs = 0;
let _cachedSessionList = null;
let _indexSaveTimer = null;

const MAX_PLAUSIBLE_TPS = 600;
const MIN_QUALIFIED_MS = 1000;
const MIN_QUALIFIED_TOKENS = 30;
const MAX_ACTIVE_CHUNK_GAP_MS = 5000;
const INDEX_CACHE_VERSION = 8;

function pad2(n) { return n < 10 ? '0' + n : String(n); }
function toLocalDayKey(ms) {
    if (!ms || ms <= 0) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function toLocalHourKey(ms) {
    if (!ms || ms <= 0) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}`;
}
let _titlesCache = { home: null, dbMtime: 0, walMtime: 0, ts: 0, map: {} };
let _contextTargetCache = { file: null, mtimeMs: -1, size: -1, value: 0 };
let _bindingsMapCache = { file: null, mtimeMs: -1, size: -1, map: {} };

function getHome() {
    if (process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS === '1') return os.homedir();
    return process.env.REAL_HOME || os.homedir();
}

function getConfigHome() {
    if (process.env.ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS === '1') return os.homedir();
    return process.env.REAL_HOME || os.homedir();
}

function resolveIndexCachePath() {
    return path.join(getConfigHome(), '.config', 'antigravity', 'usage_index_cache.json');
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
        const expPath = path.join(getConfigHome(), '.config', 'antigravity', 'experiments.json');
        if (!fs.existsSync(expPath)) {
            _contextTargetCache = { file: expPath, mtimeMs: -1, size: -1, value: 0 };
            return 0;
        }
        const st = fs.statSync(expPath);
        if (_contextTargetCache.file === expPath && _contextTargetCache.mtimeMs === st.mtimeMs && _contextTargetCache.size === st.size) {
            return _contextTargetCache.value;
        }
        const raw = JSON.parse(fs.readFileSync(expPath, 'utf8'));
        const t = Number(raw?.config?.contextTarget || 0);
        const val = [128000, 160000, 192000, 256000, 500000, 1000000].includes(t) ? t : 0;
        _contextTargetCache = { file: expPath, mtimeMs: st.mtimeMs, size: st.size, value: val };
        return val;
    } catch (_) {}
    return 0;
}

function loadCascadeBindingsMap() {
    const home = getConfigHome();
    for (const p of [
        path.join(home, '.config', 'antigravity', 'accounts', 'bindings.json'),
        path.join(home, '.config', 'antigravity', 'multi_account_bindings.json'),
    ]) {
        if (!fs.existsSync(p)) continue;
        try {
            const st = fs.statSync(p);
            if (_bindingsMapCache.file === p && _bindingsMapCache.mtimeMs === st.mtimeMs && _bindingsMapCache.size === st.size) {
                return _bindingsMapCache.map;
            }
            const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (!raw || typeof raw !== 'object') continue;
            const out = {};
            for (const [k, v] of Object.entries(raw)) {
                if (k.startsWith('__')) continue;
                if (v && typeof v === 'object' && v.email) out[k] = String(v.email);
                else if (typeof v === 'string' && v) out[k] = v;
            }
            if (Object.keys(out).length) {
                _bindingsMapCache = { file: p, mtimeMs: st.mtimeMs, size: st.size, map: out };
                return out;
            }
        } catch (_) {}
    }
    return {};
}

/**
 * Strip Antigravity XML prompt wrappers (<CONTEXT_SUMMARY>, <USER_REQUEST>, <ADDITIONAL_METADATA>)
 * to extract a readable fallback conversation title from USER_INPUT text.
 */
function cleanTranscriptTitle(rawTxt) {
    if (typeof rawTxt !== 'string' || !rawTxt) return '';
    let s = rawTxt.trim();
    const urMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
    if (urMatch && urMatch[1]) {
        s = urMatch[1];
    } else {
        s = s.replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ');
        s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*$/gi, ' ');
    }
    s = s.replace(/<\/?(?:USER_REQUEST|CONTEXT_SUMMARY|ADDITIONAL_METADATA|SYSTEM_MESSAGE)>/gi, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    if (!s || /^\/compact\b/i.test(s)) return '';
    return s.slice(0, 72);
}

/**
 * Load official Antigravity conversation titles from ~/.gemini/antigravity/conversation_summaries.db
 * using Node's built-in SQLite reader with mtime caching.
 */
function loadConversationTitlesMap() {
    const home = getHome();
    const dbPath = path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
    let dbMtime = 0, walMtime = 0;
    try { dbMtime = fs.statSync(dbPath).mtimeMs; } catch (_) { return {}; }
    try { walMtime = fs.statSync(dbPath + '-wal').mtimeMs; } catch (_) {}
    const now = Date.now();
    if (
        _titlesCache.home === home &&
        _titlesCache.dbMtime === dbMtime &&
        _titlesCache.walMtime === walMtime &&
        (now - _titlesCache.ts) < 5000
    ) {
        return _titlesCache.map;
    }
    const map = {};
    try {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const rows = db.prepare("SELECT conversation_id, title FROM conversation_summaries WHERE title IS NOT NULL AND title != ''").all();
            for (const r of rows) {
                if (r && r.conversation_id && r.title) {
                    map[String(r.conversation_id)] = String(r.title).trim();
                }
            }
        } finally {
            db.close();
        }
    } catch (_) {}
    _titlesCache = { home, dbMtime, walMtime, ts: now, map };
    return map;
}

function classifyRateQuality({ genMs, outputTokens, tokPerSec }) {
    if (!Number.isFinite(genMs) || !Number.isFinite(outputTokens) || outputTokens <= 0 || genMs <= 0) {
        return 'nonfinite-rate';
    }
    if (tokPerSec > MAX_PLAUSIBLE_TPS) return 'short-outlier';
    if (genMs < 350) return 'short-burst';
    if (genMs < MIN_QUALIFIED_MS || outputTokens < MIN_QUALIFIED_TOKENS) return 'short-window';
    return 'ok';
}

function computeMedian(values) {
    if (!Array.isArray(values) || !values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Compute aggregate Decode t/s, E2E t/s, P50 TTFT, and quarantine count across turns.
 * Uses MAD outlier filtering once >=5 qualified (>=1s & >=30 out) turns exist.
 */
function computeSessionRateMetrics(turnsList) {
    const qualified = [];
    const fallback = [];
    const ttfts = [];
    let quarantinedCount = 0;

    for (const t of turnsList || []) {
        const out = Number(t.outputTokens || 0);
        const genMs = Number(t.genMs != null ? t.genMs : (t.durationMs || 0));
        const e2eMs = Number(t.e2eMs || (genMs + Number(t.ttftMs || 0)));
        const tps = (genMs > 0 && out > 0) ? (out / (genMs / 1000)) : Number(t.tokPerSec || 0);
        const ttft = Number(t.ttftMs || 0);
        if (ttft > 0 && Number.isFinite(ttft)) ttfts.push(ttft);
        if (out <= 0 || genMs <= 0) continue;

        const q = classifyRateQuality({ genMs, outputTokens: out, tokPerSec: tps });
        if (q === 'ok') {
            qualified.push({ t, tps, out, genMs, e2eMs: Math.max(genMs, e2eMs) });
        } else {
            quarantinedCount += 1;
            if (genMs >= 200 && tps > 0 && tps <= MAX_PLAUSIBLE_TPS) {
                fallback.push({ t, out, genMs, e2eMs: Math.max(genMs, e2eMs) });
            }
        }
    }

    let kept = qualified;
    if (qualified.length >= 5) {
        const rates = qualified.map((s) => s.tps);
        const center = computeMedian(rates);
        const mad = computeMedian(rates.map((r) => Math.abs(r - center)));
        const ceiling = Math.max(center * 3.5, center + 10 * mad);
        const filtered = [];
        for (const s of qualified) {
            if (s.tps > ceiling) {
                quarantinedCount += 1;
                if (s.t) s.t.rateQuality = 'mad-outlier';
            } else {
                filtered.push(s);
            }
        }
        if (filtered.length > 0) kept = filtered;
    }

    const active = kept.length ? kept : fallback;
    let sumOut = 0, sumGen = 0, sumE2e = 0;
    for (const s of active) {
        sumOut += s.out;
        sumGen += s.genMs;
        sumE2e += s.e2eMs;
    }
    const decodeTokPerSec = (sumOut > 0 && sumGen >= 200) ? Math.round((sumOut / (sumGen / 1000)) * 10) / 10 : 0;
    const e2eTokPerSec = (sumOut > 0 && sumE2e >= 200) ? Math.round((sumOut / (sumE2e / 1000)) * 10) / 10 : decodeTokPerSec;
    const ttftMedianMs = ttfts.length ? Math.round(computeMedian(ttfts)) : 0;

    return { decodeTokPerSec, e2eTokPerSec, ttftMedianMs, quarantinedCount };
}

function computeStreamTiming(cur, now) {
    const totalMs = cur.startedAt ? Math.max(1, now - cur.startedAt) : 0;
    const rawDecodeMs = cur.firstTokenAt ? Math.max(1, now - cur.firstTokenAt) : totalMs;
    const ttftMs = cur.ttftMs || (cur.firstTokenAt && cur.startedAt ? Math.max(0, cur.firstTokenAt - cur.startedAt) : 0);
    const stallMs = Math.max(0, Number(cur.stallMs || 0));
    const activeGenMs = Math.max(0, Number(cur.activeGenMs || 0));
    const output = Number(cur.output || 0);
    if (output <= 0) {
        return { genMs: 0, e2eMs: totalMs, ttftMs, stallMs, rateQuality: 'pending', bufferedAfterWait: false };
    }

    // Active decode duration strips dead thinking/network stall gaps (>5s between content chunks).
    const activeSpanMs = stallMs > 0
        ? Math.max(activeGenMs, rawDecodeMs - stallMs)
        : rawDecodeMs;

    const impliedDecodeTps = activeSpanMs > 0 ? output / (activeSpanMs / 1000) : Infinity;
    const isBufferedBurst = (cur.tokenChunks || 0) < 2 || rawDecodeMs < 350 || impliedDecodeTps > MAX_PLAUSIBLE_TPS;

    if (isBufferedBurst) {
        // When upstream buffered the reply until after a long thinking/prefill pause, totalMs is E2E wait,
        // NOT decode time. Do not report output/totalMs (e.g. 1.9 tok/s) as decode speed.
        const waitDominated = ttftMs >= 2000 && totalMs > 0 && ttftMs >= totalMs * 0.6;
        if (waitDominated) {
            return { genMs: 0, e2eMs: totalMs, ttftMs, stallMs, rateQuality: 'buffered-after-wait', bufferedAfterWait: true };
        }
        const fallbackGenMs = Math.max(rawDecodeMs, totalMs);
        const tps = fallbackGenMs > 0 ? output / (fallbackGenMs / 1000) : 0;
        return {
            genMs: fallbackGenMs,
            e2eMs: totalMs,
            ttftMs,
            stallMs,
            rateQuality: classifyRateQuality({ genMs: fallbackGenMs, outputTokens: output, tokPerSec: tps }),
            bufferedAfterWait: false,
        };
    }

    let genMs = Math.max(200, activeSpanMs);
    let tps = output / (genMs / 1000);
    if (tps > MAX_PLAUSIBLE_TPS && rawDecodeMs > genMs) {
        genMs = rawDecodeMs;
        tps = output / (genMs / 1000);
    }
    return {
        genMs,
        e2eMs: totalMs,
        ttftMs,
        stallMs,
        rateQuality: classifyRateQuality({ genMs, outputTokens: output, tokPerSec: tps }),
        bufferedAfterWait: false,
    };
}

function computeSafeGenMs(cur, now) {
    return computeStreamTiming(cur, now).genMs;
}

function recordStreamStart(cascadeId, requestedModel) {
    if (!cascadeId) return;
    const now = Date.now();
    const prev = _liveTurnStats.get(cascadeId) || {};
    _liveTurnStats.set(cascadeId, {
        model: requestedModel || prev.model || null,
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
        startedAt: now, candidatesTokens: 0, thoughtsTokens: 0, output: 0, tokenChunks: 0, activeGenMs: 0, stallMs: 0, lastContentChunkAt: null, phase: 'waiting', _tail: '',
    };
    const scanStr = (cur._tail || '') + chunkStr;
    cur._tail = scanStr.length > 256 ? scanStr.slice(-256) : scanStr;

    const flagScan = (cur._phaseTail || '') + chunkStr;
    cur._phaseTail = chunkStr.length > 24 ? chunkStr.slice(-24) : flagScan.slice(-24);
    const hasThoughtFlag = /"thought"\s*:\s*true/.test(flagScan);
    const hasAnswerToken = (!hasThoughtFlag || /"thought"\s*:\s*false/.test(flagScan)) && (flagScan.includes('"text"') || flagScan.includes('"functionCall"'));
    const hasContentToken =
        scanStr.includes('"text"') ||
        scanStr.includes('"thought"') ||
        scanStr.includes('"functionCall"') ||
        scanStr.includes('"parts"');
    const hasUsageMeta =
        scanStr.includes('"candidatesTokenCount"') ||
        scanStr.includes('"thoughtsTokenCount"');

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
    if (requestedModel) cur.model = requestedModel;
    cur.updatedAt = now;
    _liveTurnStats.set(cascadeId, cur);
    _cachedSessionList = null;
    _dirScanAt = 0;
}

function recordStreamEnd(cascadeId, meta = null) {
    if (!cascadeId) return;
    const cur = _liveTurnStats.get(cascadeId);
    if (!cur) return;
    const now = Date.now();
    cur.endedAt = now;
    cur.active = false;
    cur.phase = 'idle';
    cur._tail = '';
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

    if (cur.output > 0 && (validDecodeTps > 0 || timing.bufferedAfterWait)) {
        try {
            const logsDir = path.join(getHome(), '.gemini', 'antigravity', 'brain', cascadeId, '.system_generated', 'logs');
            if (fs.existsSync(logsDir)) {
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
                    candidatesTokens: cur.candidatesTokens || 0,
                    thoughtsTokens: cur.thoughtsTokens || 0,
                    outputTokens: cur.output,
                    tokPerSec: validDecodeTps,
                    e2eTokPerSec: cur.e2eTokPerSec || 0,
                    rateQuality: timing.rateQuality,
                };
                fs.appendFileSync(path.join(logsDir, 'router_timings.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
            }
        } catch (_) {}
    }
    cur.updatedAt = now;
    _liveTurnStats.set(cascadeId, cur);
    _cachedSessionList = null;
    _dirScanAt = 0;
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

function isLegacyBufferedAfterWaitRow(r) {
    if (!r || typeof r !== 'object') return false;
    if (r.rateQuality === 'buffered-after-wait') return true;
    const ttft = Number(r.ttftMs || 0);
    const tot = Number(r.totalMs || 0);
    const gen = Number(r.genMs || 0);
    if (ttft >= 2000 && tot > 0 && (tot - ttft) < 350 && Math.abs(gen - tot) <= 5) {
        return true;
    }
    return false;
}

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
        if (out <= 0) return null;
        if (isLegacyBufferedAfterWaitRow(r)) {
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
        if (genMs >= 150 && (out / (genMs / 1000)) <= MAX_PLAUSIBLE_TPS) {
            return r;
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
    if (!candidates || !candidates.length) return null;
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let j = 0; j < candidates.length; j++) {
        const k = candidates[j];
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
        cacheHitPct: pt > 0 ? Math.round((vt.totalCache / pt) * 1000) / 10 : 0,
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

function ingestTranscriptLines(state, lines, pricing) {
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
        const hasTok = isAssistantRow && (('input_tokens' in row) || ('cache_read_tokens' in row) || ('output_tokens' in row));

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

        const inp = Math.max(0, Number(row.input_tokens || 0));
        const cr = Math.max(0, Number(row.cache_read_tokens || 0));
        const out = Math.max(0, Number(row.output_tokens || 0));
        if (inp === 0 && cr === 0 && out === 0) continue;

        const rate = resolveModelRate(state.lastModel, pricing);
        const turnCost = ((inp * rate.input) + (cr * (rate.cache_read ?? rate.input)) + (out * rate.output)) / 1e6;
        const savings = Math.max(0, (cr * Math.max(0, rate.input - (rate.cache_read ?? rate.input))) / 1e6);
        const promptTot = inp + cr;
        const hitPct = promptTot > 0 ? Math.round((cr / promptTot) * 1000) / 10 : 0;

        let genMs = Number(row.gen_ms || row.duration_ms || row.latency_ms || 0) || 0;
        let ttftMs = Number(row.ttft_ms || 0) || 0;
        let e2eMs = Number(row.e2e_ms || 0) || 0;
        const toolWaitMs = 0;
        const rtMatch = matchTimingFromState(state, tsMs, out);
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
        state.sessionCost += turnCost;
        state.cacheSavings += savings;
        state.lastTurnContext = promptTot;
        state.lastTurnCost = turnCost;

        const turnObj = {
            stepIndex: row.step_index ?? state.turns.length,
            model: displayModelName(state.lastModel),
            rawModel: state.lastModel,
            inputTokens: inp,
            cacheReadTokens: cr,
            outputTokens: out,
            cacheHitPct: hitPct,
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
                steps: 0, lastStepIndex: 0, userStepIndex: state.curUserStepIndex, model: state.lastModel,
                lastInput: 0, lastCache: 0, totalInput: 0, totalCache: 0, outputTokens: 0,
                costUsd: 0, genMs: 0, ttftMs: 0, e2eMs: 0, timedOutput: 0, toolWaitMs: 0,
                anomaly: false, bufferedAfterWait: false,
            };
        }
        const vt = state.curVisibleTurn;
        vt.steps += 1;
        vt.lastStepIndex = row.step_index ?? state.turns.length;
        vt.model = state.lastModel;
        vt.lastInput = inp;
        vt.lastCache = cr;
        vt.totalInput += inp;
        vt.totalCache += cr;
        vt.outputTokens += out;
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
    const rate = resolveModelRate(state.lastModel, pricing);
    const contextLimit = contextOverride > 0 ? contextOverride : (rate.context_limit || 1048576);
    const totalPrompt = state.totalInput + state.totalCache;
    const rateMetrics = computeSessionRateMetrics(state.turns);

    return {
        title: state.title,
        lastModel: state.lastModel !== 'unknown' ? state.lastModel : null,
        displayModel: state.lastModel !== 'unknown' ? displayModelName(state.lastModel) : null,
        contextLimit,
        lastTurnContext: state.lastTurnContext,
        lastTurnCost: state.lastTurnCost,
        totalInput: state.totalInput,
        totalCache: state.totalCache,
        totalOutput: state.totalOutput,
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

function scanTranscriptSummary(tPath, pricing, contextOverride = 0) {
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
    ingestTranscriptLines(state, lines, pricing);
    return buildSummaryFromState(state, pricing, contextOverride);
}

function scanTranscriptSummaryCached(tPath, pricing, contextOverride = 0) {
    let st;
    try { st = fs.statSync(tPath); } catch (_) { return null; }
    const rtPath = path.join(path.dirname(tPath), 'router_timings.jsonl');
    let rtSt = null;
    try { rtSt = fs.statSync(rtPath); } catch (_) {}
    const rtMtime = rtSt ? rtSt.mtimeMs : 0;
    const rtSize = rtSt ? rtSt.size : 0;
    const pricingKey = pricing?.fetchedAt || 0;
    const hit = _activeScanCache.get(tPath);

    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.ino === st.ino && hit.rtMtime === rtMtime && hit.rtSize === rtSize && hit.pricingKey === pricingKey && hit.contextOverride === contextOverride) {
        return hit.summary;
    }

    const canResume = Boolean(
        hit &&
        hit.state &&
        hit.pricingKey === pricingKey &&
        st.ino === hit.state.ino &&
        st.size >= hit.state.offset &&
        (!rtSt || (rtSt.ino === hit.state.rtIno && rtSt.size >= hit.state.rtOffset))
    );

    if (canResume) {
        const state = hit.state;
        let changed = false;
        if (rtSt && (rtSt.size > state.rtOffset || rtSt.mtimeMs !== state.rtMtime)) {
            const rtDelta = readIncrementalLines(rtPath, state.rtIno, state.rtOffset, rtSt);
            if (rtDelta && !rtDelta.reset) {
                for (const ln of rtDelta.lines) {
                    const parsed = parseRouterTimingLine(ln);
                    if (parsed) indexTimingItem(state, parsed);
                }
                state.rtOffset = rtDelta.nextOffset;
                state.rtMtime = rtDelta.mtimeMs;
                state.rtSize = rtDelta.size;
                changed = true;
            }
        }
        const txDelta = readIncrementalLines(tPath, state.ino, state.offset, st);
        if (txDelta && !txDelta.reset) {
            if (txDelta.lines.length) {
                ingestTranscriptLines(state, txDelta.lines, pricing);
                changed = true;
            }
            state.offset = txDelta.nextOffset;
            state.mtimeMs = st.mtimeMs;
            state.size = st.size;
            if (changed || hit.contextOverride !== contextOverride) {
                const summary = buildSummaryFromState(state, pricing, contextOverride);
                _activeScanCache.set(tPath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, rtMtime, rtSize, pricingKey, contextOverride, state, summary });
                return summary;
            }
            return hit.summary;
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
    ingestTranscriptLines(state, txInit.lines, pricing);
    state.offset = txInit.nextOffset;
    const summary = buildSummaryFromState(state, pricing, contextOverride);
    if (_activeScanCache.size >= 64) {
        const firstKey = _activeScanCache.keys().next().value;
        _activeScanCache.delete(firstKey);
    }
    _activeScanCache.set(tPath, { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, rtMtime, rtSize, pricingKey, contextOverride, state, summary });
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

function scanTranscriptForDashboardCached(tPath, pricing, fallbackMs = 0, st = null) {
    const pricingKey = pricing?.fetchedAt || 0;
    let fileStat = st;
    if (!fileStat) {
        try { fileStat = fs.statSync(tPath); } catch (_) { return null; }
    }
    const prev = _dashIncrementalCache.get(tPath);
    if (prev && prev.pricingKey === pricingKey && prev.ino === fileStat.ino && prev.mtimeMs === fileStat.mtimeMs && prev.size === fileStat.size) {
        return prev.result;
    }
    const resume = Boolean(prev && prev.pricingKey === pricingKey && prev.ino === fileStat.ino && fileStat.size >= prev.offset);
    let delta;
    try {
        delta = readIncrementalLines(tPath, resume ? prev.ino : -1, resume ? prev.offset : 0, fileStat);
    } catch (_) {
        return null;
    }
    if (!delta) return null;

    const state = (resume && !delta.reset) ? prev : {
        ino: fileStat.ino,
        offset: 0,
        mtimeMs: 0,
        size: 0,
        pricingKey,
        bucketMap: new Map(),
        rateCache: new Map(),
        cacheAnomalies: [],
        compactionDrops: [],
        ttlMisses: [],
        seen: new Set(),
        toolsCount: {},
        skillsCount: {},
        projectsCount: {},
        lastModel: 'unknown',
        title: '',
        prevHit: null,
        prevMs: 0,
        prevPromptTot: 0,
        totalTurns: 0,
        result: null,
    };

    const fallbackDay = fallbackMs > 0 ? toLocalDayKey(fallbackMs) : '';
    const fallbackHour = fallbackMs > 0 ? toLocalHourKey(fallbackMs) : '';
    const getRate = (m) => {
        let r = state.rateCache.get(m);
        if (!r) {
            r = resolveModelRate(m, pricing);
            state.rateCache.set(m, r);
        }
        return r;
    };

    for (let i = 0; i < delta.lines.length; i++) {
        const line = delta.lines[i];
        if (!line || line.length < 4) continue;

        const maybeTok = line.includes('"input_tokens"') || line.includes('"output_tokens"') || line.includes('"cache_read_tokens"');
        const maybeUser = !state.title && (line.includes('"USER_INPUT"') || line.includes('"user_input"') || line.includes('"user"'));
        const maybeTool = line.includes('"tool_calls"') || line.includes('"VIEW_FILE"') || line.includes('"CODE_ACTION"') || line.includes('"RUN_COMMAND"');
        if (!maybeTok && !maybeUser && !maybeTool) continue;

        let row;
        try { row = JSON.parse(line); } catch (_) { continue; }
        if (typeof row.model === 'string' && row.model.trim()) state.lastModel = resolvePlaceholderModel(row.model.trim());
        const role = String(row.role || '').toLowerCase();
        const rowType = String(row.type || '').toLowerCase();

        if (maybeTool) {
            const art = extractRowArtifacts(row);
            for (const t of art.tools) state.toolsCount[t] = (state.toolsCount[t] || 0) + 1;
            for (const sk of art.skills) state.skillsCount[sk] = (state.skillsCount[sk] || 0) + 1;
            for (const pr of art.projects) state.projectsCount[pr] = (state.projectsCount[pr] || 0) + 1;
        }

        const isUser = rowType === 'user_input' || role === 'user' || role === 'user_input' || Boolean(row.user_input);
        if (isUser) {
            if (!state.title) {
                const rawTxt = String(row.user_input || row.text || row.content || '').trim();
                const cleaned = cleanTranscriptTitle(rawTxt);
                if (cleaned) state.title = cleaned;
            }
            continue;
        }
        if (rowType && rowType !== 'planner_response' && role !== 'assistant' && role !== 'model') continue;
        const hasTok = ('input_tokens' in row) || ('cache_read_tokens' in row) || ('output_tokens' in row);
        if (!hasTok) continue;
        const stepKey = row.step_index != null ? row.step_index : line;
        if (state.seen.has(stepKey)) continue;
        state.seen.add(stepKey);

        const inp = Math.max(0, Number(row.input_tokens || 0));
        const cr = Math.max(0, Number(row.cache_read_tokens || 0));
        const out = Math.max(0, Number(row.output_tokens || 0));
        if (inp === 0 && cr === 0 && out === 0) continue;

        const rate = getRate(state.lastModel);
        const turnCost = ((inp * rate.input) + (cr * (rate.cache_read ?? rate.input)) + (out * rate.output)) / 1e6;
        const turnSave = Math.max(0, (cr * Math.max(0, rate.input - (rate.cache_read ?? rate.input))) / 1e6);
        const promptTot = inp + cr;
        const hitPct = promptTot > 0 ? Math.round((cr / promptTot) * 1000) / 10 : 0;
        const tsMs = parseIsoMs(row.timestamp || row.created_at || row.createdAt || '');

        let anomaly = false;
        if (state.prevHit !== null && state.prevHit >= 50 && hitPct < state.prevHit - 25 && tsMs > 0 && state.prevMs > 0) {
            const dropPct = Math.round((state.prevHit - hitPct) * 10) / 10;
            const gapMs = tsMs - state.prevMs;
            if (gapMs > 300000) {
                if (!state.ttlMisses) state.ttlMisses = [];
                state.ttlMisses.push({
                    stepIndex: row.step_index ?? state.totalTurns,
                    prevHitPct: state.prevHit,
                    hitPct,
                    dropPct,
                    gapMs,
                    timestamp: row.timestamp || row.created_at || null,
                });
            } else {
                const isCompaction = state.prevPromptTot > 0 && promptTot <= state.prevPromptTot * 0.65;
                const entry = {
                    stepIndex: row.step_index ?? state.totalTurns,
                    prevHitPct: state.prevHit,
                    hitPct,
                    dropPct,
                    cause: isCompaction ? 'compaction' : 'cold_miss',
                    timestamp: row.timestamp || row.created_at || null,
                };
                if (isCompaction) {
                    if (!state.compactionDrops) state.compactionDrops = [];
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
        state.totalTurns += 1;

        const effMs = tsMs > 0 ? tsMs : fallbackMs;
        const day = toLocalDayKey(effMs) || fallbackDay;
        const hourKey = toLocalHourKey(effMs) || fallbackHour;
        const bKey = `${hourKey || day}|${state.lastModel}`;
        let b = state.bucketMap.get(bKey);
        if (!b) {
            b = { day, hourKey, maxTsMs: effMs, model: state.lastModel, turns: 0, inp: 0, cache: 0, out: 0, cost: 0, save: 0, anom: 0 };
            state.bucketMap.set(bKey, b);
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

    const timings = readRouterTimings(path.dirname(tPath));
    let timedOut = 0, decodeMs = 0, e2eMs = 0;
    const ttfts = [];
    for (const rt of timings) {
        const g = Number(rt.genMs || 0);
        const o = Number(rt.outputTokens || 0);
        const tot = Number(rt.totalMs || 0) || (g + Number(rt.ttftMs || 0));
        if (rt.ttftMs > 0) ttfts.push(Number(rt.ttftMs));
        if (g >= MIN_QUALIFIED_MS && o >= MIN_QUALIFIED_TOKENS && (o / (g / 1000)) <= MAX_PLAUSIBLE_TPS) {
            timedOut += o;
            decodeMs += g;
            e2eMs += Math.max(g, tot);
        }
    }

    const buckets = [];
    for (const b of state.bucketMap.values()) {
        buckets.push({
            day: b.day,
            hourKey: b.hourKey || '',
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
    state.offset = delta.nextOffset;
    state.mtimeMs = fileStat.mtimeMs;
    state.size = fileStat.size;
    state.result = {
        title: state.title,
        lastModel: state.lastModel !== 'unknown' ? state.lastModel : 'unknown',
        totalTurns: state.totalTurns,
        buckets,
        cacheAnomalies: state.cacheAnomalies.slice(-20),
        tools: state.toolsCount,
        skills: state.skillsCount,
        projects: state.projectsCount,
        perf: { timedOut, decodeMs, e2eMs, ttfts: ttfts.slice(-30) },
    };
    if (_dashIncrementalCache.size >= 128) {
        _dashIncrementalCache.delete(_dashIncrementalCache.keys().next().value);
    }
    _dashIncrementalCache.set(tPath, state);
    return state.result;
}

function scanTranscriptForDashboard(tPath, pricing, fallbackMs = 0) {
    return scanTranscriptForDashboardCached(tPath, pricing, fallbackMs);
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
        displayModel: null,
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

    const live = cascadeId ? _liveTurnStats.get(cascadeId) : null;
    if (!cascadeId || cascadeId === 'default' || cascadeId === '__default__') {
        if (live) {
            const rate = resolveModelRate(live.model || '', pricing);
            summary.model = live.model;
            summary.displayModel = live.model ? displayModelName(live.model) : null;
            summary.contextLimit = contextOverride || rate.context_limit || 200000;
            summary.currentContextTokens = live.promptTotal || 0;
            summary.contextPct = Math.min(100, Math.round((summary.currentContextTokens / summary.contextLimit) * 1000) / 10);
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
            summary.contextLimit = contextOverride || rate.context_limit || 1048576;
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
    } else if (summary.turnsList.length) {
        const lastT = summary.turnsList[summary.turnsList.length - 1];
        summary.tokPerSec = lastT.tokPerSec || summary.decodeTokPerSec || 0;
        summary.ttftMs = lastT.ttftMs || summary.ttftMedianMs || 0;
        summary.lastTurnDurationMs = lastT.durationMs || 0;
    }

    summary.contextPct = summary.contextLimit > 0 ? Math.min(100, Math.round((summary.currentContextTokens / summary.contextLimit) * 1000) / 10) : 0;
    summary.subagents = readSubagentStats(brainDir, cascadeId, pricing, bindingsMap);
    summary.hasAliveSubagent = summary.subagents.some((s) => /ALIVE|RUNNING|WORKING|PENDING/i.test(String(s.state || '')));
    return summary;
}

function parseCustomBoundaryMs(str, endOfDay) {
    const s = String(str || '').trim();
    if (!s) return 0;
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
    if (m) {
        const yr = Number(m[1]), mo = Number(m[2]) - 1, dy = Number(m[3]);
        const hr = m[4] != null ? Number(m[4]) : (endOfDay ? 23 : 0);
        const mn = m[5] != null ? Number(m[5]) : (endOfDay ? 59 : 0);
        return new Date(yr, mo, dy, hr, mn, endOfDay ? 59 : 0, endOfDay ? 999 : 0).getTime();
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : 0;
}

function getRangeBounds(range, fromStr = '', toStr = '', nowMs = Date.now()) {
    const now = Number(nowMs || Date.now());
    const startToday = new Date(now);
    startToday.setHours(0, 0, 0, 0);
    if (range === 'today') {
        return { startMs: startToday.getTime(), endMs: now, mode: 'hourly', spanMs: Math.max(3600000, now - startToday.getTime()) };
    }
    if (range === 'yesterday') {
        const startYest = new Date(startToday.getTime());
        startYest.setDate(startYest.getDate() - 1);
        return { startMs: startYest.getTime(), endMs: startToday.getTime() - 1, mode: 'hourly', spanMs: 86400000 };
    }
    if (range === '48h') {
        return { startMs: now - 48 * 3600000, endMs: now, mode: 'hourly', spanMs: 48 * 3600000 };
    }
    if (range === '24h') {
        return { startMs: now - 24 * 3600000, endMs: now, mode: 'hourly', spanMs: 24 * 3600000 };
    }
    if (range === 'weeklyQuota' || range === '7d') {
        return { startMs: now - 7 * 86400000, endMs: now, mode: 'daily', spanMs: 7 * 86400000 };
    }
    if (range === '30d' || range === 'month') {
        return { startMs: now - 30 * 86400000, endMs: now, mode: 'daily', spanMs: 30 * 86400000 };
    }
    if (range === 'custom') {
        let startMs = parseCustomBoundaryMs(fromStr, false);
        let endMs = parseCustomBoundaryMs(toStr, true);
        if (startMs > 0 && endMs > 0 && endMs < startMs) {
            const tmp = startMs; startMs = endMs; endMs = tmp;
        }
        if (startMs > 0 && endMs <= 0) endMs = now;
        if (startMs <= 0 && endMs > 0) startMs = endMs - 7 * 86400000;
        const spanMs = (startMs > 0 && endMs > startMs) ? (endMs - startMs) : 7 * 86400000;
        return { startMs, endMs, mode: spanMs <= 72 * 3600000 ? 'hourly' : 'daily', spanMs };
    }
    return { startMs: 0, endMs: 0, mode: 'daily', spanMs: 0 };
}

function getRangeCutoffMs(range) {
    return getRangeBounds(range).startMs;
}

function scanAllSessionsCached() {
    ensureSessionIndexLoaded();
    const now = Date.now();
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    let curDirMtime = 0;
    try { curDirMtime = fs.statSync(brainDir).mtimeMs; } catch (_) {}
    if (_cachedSessionList && (now - _dirScanAt < 10000) && curDirMtime === _brainDirMtimeMs) {
        return _cachedSessionList;
    }
    const pricing = readCachedPrices();
    const bindingsMap = loadCascadeBindingsMap();
    const titlesMap = loadConversationTitlesMap();
    const sessions = [];
    const seenCids = new Set();
    const subagentIds = new Set();
    let dirty = false;

    if (fs.existsSync(brainDir)) {
        _brainDirMtimeMs = curDirMtime;
        for (const cid of fs.readdirSync(brainDir)) {
            const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
            let st;
            try { st = fs.statSync(tPath); } catch (_) { continue; }
            seenCids.add(cid);

            let entry = _sessionIndex.get(cid);
            if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
                const scanned = scanTranscriptForDashboardCached(tPath, pricing, st.mtimeMs, st);
                const subCids = readSubagentIdsForCascade(brainDir, cid);
                entry = {
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    subCids,
                    data: scanned && scanned.buckets.length ? scanned : null,
                };
                _sessionIndex.set(cid, entry);
                dirty = true;
            }
            if (Array.isArray(entry.subCids)) {
                for (const sc of entry.subCids) subagentIds.add(sc);
            }
            if (!entry.data || !entry.data.buckets || !entry.data.buckets.length) continue;
            sessions.push({
                cascadeId: cid,
                title: titlesMap[cid] || entry.data.title || cid.slice(0, 8),
                accountEmail: bindingsMap[cid] || 'unbound',
                model: entry.data.lastModel || 'unknown',
                mtimeMs: st.mtimeMs,
                buckets: entry.data.buckets,
                cacheAnomalies: entry.data.cacheAnomalies || [],
                tools: entry.data.tools || {},
                skills: entry.data.skills || {},
                projects: entry.data.projects || {},
                perf: entry.data.perf || { timedOut: 0, decodeMs: 0, e2eMs: 0, ttfts: [] },
                subCids: entry.subCids || [],
            });
        }
    }
    for (const s of sessions) {
        s.isSubagent = subagentIds.has(s.cascadeId);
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

function computeQuotaPace() {
    const out = [];
    let accounts = [];
    try {
        const mar = requireParentCompat('multi_account_router');
        if (typeof mar?.loadAllAccountsWithQuotasSync === 'function') {
            accounts = mar.loadAllAccountsWithQuotasSync() || [];
        }
    } catch (_) {
        return out;
    }
    const now = Date.now();
    for (const acc of accounts) {
        if (!acc || !acc.email || !Array.isArray(acc.quotas) || !acc.quotas.length) continue;
        const buckets = [];
        for (const q of acc.quotas) {
            const pct = Math.max(0, Math.min(100, Number(q.percent ?? Math.round((q.fraction ?? 1) * 100))));
            const usedPct = 100 - pct;
            const winMs = q.window === '5h' ? 5 * 3600 * 1000 : 7 * 86400 * 1000;
            const resetMs = q.reset_time ? parseIsoMs(q.reset_time) : 0;
            const remainingMs = resetMs > now ? (resetMs - now) : 0;
            const elapsedMs = remainingMs > 0 ? Math.max(60000, winMs - remainingMs) : 0;
            const elapsedPct = elapsedMs > 0 ? (elapsedMs / winMs) * 100 : 0;
            const paceRatio = (elapsedPct >= 2 && usedPct > 0) ? Math.round((usedPct / elapsedPct) * 100) / 100 : 0;
            let paceStatus = 'idle';
            if (pct <= 0) paceStatus = 'exhausted';
            else if (paceRatio > 1.25) paceStatus = 'fast';
            else if (paceRatio >= 0.7) paceStatus = 'on-pace';
            else if (usedPct > 0) paceStatus = 'cool';
            buckets.push({
                family: q.family || 'other',
                window: q.window || 'weekly',
                percent: pct,
                usedPct,
                resetInMs: remainingMs,
                paceRatio,
                paceStatus,
            });
        }
        out.push({
            email: acc.email,
            tier: acc.tier_type || acc.tier || 'PRO',
            buckets,
        });
    }
    return out;
}

function getMultiAccountDashboard({ range = '7d', account = 'all', from = '', to = '' } = {}) {
    const bounds = getRangeBounds(range, from, to);
    const sessions = scanAllSessionsCached();
    const accountSet = new Set();
    const byAccount = {};
    const byModel = {};
    const allByModel = {};
    const timelineMap = {};
    const shortSpanHourly = bounds.spanMs <= 26 * 3600000;
    const ensureTimelineSlot = (slotKey) => {
        if (!timelineMap[slotKey]) {
            timelineMap[slotKey] = {
                slotKey,
                inp: 0,
                cache: 0,
                out: 0,
                costUsd: 0,
                turns: 0,
                models: {},
                modelsTokens: {},
                accounts: {},
                pairMap: {},
            };
        }
        return timelineMap[slotKey];
    };
    if (bounds.mode === 'hourly' && bounds.startMs > 0 && bounds.endMs >= bounds.startMs) {
        const cur = new Date(bounds.startMs);
        cur.setMinutes(0, 0, 0);
        let guard = 0;
        while (cur.getTime() <= bounds.endMs && guard < 73) {
            ensureTimelineSlot(toLocalHourKey(cur.getTime()));
            cur.setHours(cur.getHours() + 1);
            guard++;
        }
    }
    const recentSessions = [];
    const anomalies = [];
    const toolsAgg = {};
    const skillsAgg = {};
    const projectsAgg = {};
    const splitStats = {
        main: { sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 },
        swarm: { sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    let aggTimedOut = 0, aggDecodeMs = 0, aggE2eMs = 0;
    const aggTtfts = [];

    const ensureAcc = (em) => {
        if (!byAccount[em]) {
            byAccount[em] = { email: em, sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, cacheSavingsUsd: 0, anomalies: 0, modelsMap: {} };
        }
        return byAccount[em];
    };

    const totals = {
        sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
        costUsd: 0, cacheSavingsUsd: 0, cacheHitPct: 0, anomalies: 0,
        decodeTokPerSec: 0, e2eTokPerSec: 0, ttftMedianMs: 0,
    };
    const allTotals = {
        sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
        costUsd: 0, cacheSavingsUsd: 0, anomalies: 0,
    };

    for (const s of sessions) {
        accountSet.add(s.accountEmail);
        const matchAcc = (account === 'all' || s.accountEmail === account);
        const accObj = ensureAcc(s.accountEmail);
        let sTurns = 0, sInp = 0, sCache = 0, sOut = 0, sCost = 0, sSave = 0, sAnomCount = 0;

        for (const b of s.buckets) {
            const ms = b.maxTsMs || s.mtimeMs;
            const modDisplay = displayModelName(b.model);
            if (bounds.startMs > 0 && ms < bounds.startMs) continue;
            if (bounds.endMs > 0 && ms > bounds.endMs) continue;

            sTurns += b.turns;
            sInp += b.inp;
            sCache += b.cache;
            sOut += b.out;
            sCost += b.cost;
            sSave += b.save;
            sAnomCount += b.anom;

            let am = accObj.modelsMap[modDisplay];
            if (!am) {
                am = { model: modDisplay, rawModel: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
                accObj.modelsMap[modDisplay] = am;
            }
            am.turns += b.turns;
            am.inputTokens += b.inp;
            am.cacheReadTokens += b.cache;
            am.outputTokens += b.out;
            am.costUsd += b.cost;

            let gm = allByModel[modDisplay];
            if (!gm) {
                gm = { model: modDisplay, rawModel: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
                allByModel[modDisplay] = gm;
            }
            gm.turns += b.turns;
            gm.inputTokens += b.inp;
            gm.cacheReadTokens += b.cache;
            gm.outputTokens += b.out;
            gm.costUsd += b.cost;

            if (matchAcc) {
                let m = byModel[modDisplay];
                if (!m) {
                    m = { model: modDisplay, rawModel: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0 };
                    byModel[modDisplay] = m;
                }
                m.turns += b.turns;
                m.inputTokens += b.inp;
                m.cacheReadTokens += b.cache;
                m.outputTokens += b.out;
                m.costUsd += b.cost;

                const slotKey = bounds.mode === 'hourly'
                    ? (b.hourKey || toLocalHourKey(ms) || b.day)
                    : (b.day || toLocalDayKey(ms));
                if (slotKey) {
                    const ds = ensureTimelineSlot(slotKey);
                    ds.inp += b.inp;
                    ds.cache += b.cache;
                    ds.out += b.out;
                    ds.costUsd += b.cost;
                    ds.turns += b.turns;
                    ds.models[modDisplay] = (ds.models[modDisplay] || 0) + b.cost;
                    ds.modelsTokens[modDisplay] = (ds.modelsTokens[modDisplay] || 0) + b.inp + b.cache + b.out;
                    let da = ds.accounts[s.accountEmail];
                    if (!da) {
                        da = { email: s.accountEmail, turns: 0, inp: 0, cache: 0, out: 0, totalTokens: 0, costUsd: 0 };
                        ds.accounts[s.accountEmail] = da;
                    }
                    da.turns += b.turns;
                    da.inp += b.inp;
                    da.cache += b.cache;
                    da.out += b.out;
                    da.totalTokens += b.inp + b.cache + b.out;
                    da.costUsd += b.cost;

                    const pKey = `${modDisplay}||${s.accountEmail}`;
                    let pair = ds.pairMap[pKey];
                    if (!pair) {
                        pair = { model: modDisplay, account: s.accountEmail, inp: 0, cache: 0, out: 0, totalTokens: 0, turns: 0, costUsd: 0 };
                        ds.pairMap[pKey] = pair;
                    }
                    pair.inp += b.inp;
                    pair.cache += b.cache;
                    pair.out += b.out;
                    pair.totalTokens += b.inp + b.cache + b.out;
                    pair.turns += b.turns;
                    pair.costUsd += b.cost;
                }
            }
        }

        if (!sTurns) continue;

        accObj.sessions += 1;
        accObj.turns += sTurns;
        accObj.inputTokens += sInp;
        accObj.cacheReadTokens += sCache;
        accObj.outputTokens += sOut;
        accObj.costUsd += sCost;
        accObj.cacheSavingsUsd += sSave;
        accObj.anomalies += sAnomCount;

        allTotals.sessions += 1;
        allTotals.turns += sTurns;
        allTotals.inputTokens += sInp;
        allTotals.cacheReadTokens += sCache;
        allTotals.outputTokens += sOut;
        allTotals.costUsd += sCost;
        allTotals.cacheSavingsUsd += sSave;
        allTotals.anomalies += sAnomCount;

        if (!matchAcc) continue;

        totals.sessions += 1;
        totals.turns += sTurns;
        totals.inputTokens += sInp;
        totals.cacheReadTokens += sCache;
        totals.outputTokens += sOut;
        totals.costUsd += sCost;
        totals.cacheSavingsUsd += sSave;
        totals.anomalies += sAnomCount;

        const bucketRole = s.isSubagent ? splitStats.swarm : splitStats.main;
        bucketRole.sessions += 1;
        bucketRole.turns += sTurns;
        bucketRole.inputTokens += sInp;
        bucketRole.cacheReadTokens += sCache;
        bucketRole.outputTokens += sOut;
        bucketRole.costUsd += sCost;

        for (const [k, v] of Object.entries(s.tools || {})) toolsAgg[k] = (toolsAgg[k] || 0) + v;
        for (const [k, v] of Object.entries(s.skills || {})) skillsAgg[k] = (skillsAgg[k] || 0) + v;
        for (const [k, v] of Object.entries(s.projects || {})) projectsAgg[k] = (projectsAgg[k] || 0) + v;
        if (s.perf) {
            aggTimedOut += Number(s.perf.timedOut || 0);
            aggDecodeMs += Number(s.perf.decodeMs || 0);
            aggE2eMs += Number(s.perf.e2eMs || 0);
            if (Array.isArray(s.perf.ttfts)) {
                for (const t of s.perf.ttfts) if (t > 0) aggTtfts.push(t);
            }
        }

        const promptTot = sInp + sCache;
        recentSessions.push({
            cascadeId: s.cascadeId,
            title: s.title,
            accountEmail: s.accountEmail,
            model: displayModelName(s.model),
            isSubagent: Boolean(s.isSubagent),
            turns: sTurns,
            totalTokens: sInp + sCache + sOut,
            cacheHitPct: promptTot > 0 ? Math.round((sCache / promptTot) * 1000) / 10 : 0,
            costUsd: Math.round(sCost * 1e6) / 1e6,
            anomalies: sAnomCount,
            updatedAt: s.mtimeMs,
        });
        for (const a of s.cacheAnomalies) {
            const ms = a.timestamp ? parseIsoMs(a.timestamp) : s.mtimeMs;
            const inStart = bounds.startMs <= 0 || ms >= bounds.startMs;
            const inEnd = bounds.endMs <= 0 || ms <= bounds.endMs;
            if (inStart && inEnd) {
                anomalies.push({ cascadeId: s.cascadeId, title: s.title, accountEmail: s.accountEmail, ...a });
            }
        }
    }

    const totalPrompt = totals.inputTokens + totals.cacheReadTokens;
    totals.totalTokens = totalPrompt + totals.outputTokens;
    totals.cacheHitPct = totalPrompt > 0 ? Math.round((totals.cacheReadTokens / totalPrompt) * 1000) / 10 : 0;
    totals.costUsd = Math.round(totals.costUsd * 1e6) / 1e6;
    totals.cacheSavingsUsd = Math.round(totals.cacheSavingsUsd * 1e6) / 1e6;
    totals.decodeTokPerSec = (aggTimedOut > 0 && aggDecodeMs >= 200) ? Math.round((aggTimedOut / (aggDecodeMs / 1000)) * 10) / 10 : 0;
    totals.e2eTokPerSec = (aggTimedOut > 0 && aggE2eMs >= 200) ? Math.round((aggTimedOut / (aggE2eMs / 1000)) * 10) / 10 : totals.decodeTokPerSec;
    totals.ttftMedianMs = aggTtfts.length ? Math.round(computeMedian(aggTtfts)) : 0;

    const allPrompt = allTotals.inputTokens + allTotals.cacheReadTokens;
    const allAccountsTotals = {
        ...allTotals,
        totalTokens: allPrompt + allTotals.outputTokens,
        cacheHitPct: allPrompt > 0 ? Math.round((allTotals.cacheReadTokens / allPrompt) * 1000) / 10 : 0,
        costUsd: Math.round(allTotals.costUsd * 1e6) / 1e6,
        cacheSavingsUsd: Math.round(allTotals.cacheSavingsUsd * 1e6) / 1e6,
    };

    const mapModelsList = (mMap) => Object.values(mMap || {}).map((m) => {
        const pt = m.inputTokens + m.cacheReadTokens;
        return {
            ...m,
            totalTokens: pt + m.outputTokens,
            cacheHitPct: pt > 0 ? Math.round((m.cacheReadTokens / pt) * 1000) / 10 : 0,
            costUsd: Math.round(m.costUsd * 1e6) / 1e6,
        };
    }).sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

    const finalizeSplit = (sp) => {
        const pt = sp.inputTokens + sp.cacheReadTokens;
        return {
            sessions: sp.sessions,
            turns: sp.turns,
            totalTokens: pt + sp.outputTokens,
            cacheHitPct: pt > 0 ? Math.round((sp.cacheReadTokens / pt) * 1000) / 10 : 0,
            costUsd: Math.round(sp.costUsd * 1e6) / 1e6,
        };
    };

    const topSorted = (obj, lim) => Object.entries(obj).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, lim);

    const pricing = readCachedPrices();
    const accountsList = Object.values(byAccount)
        .filter((a) => (a.inputTokens + a.cacheReadTokens + a.outputTokens) > 0 || a.turns > 0)
        .map((a) => {
            const pt = a.inputTokens + a.cacheReadTokens;
            const { modelsMap, ...rest } = a;
            return {
                ...rest,
                totalTokens: pt + a.outputTokens,
                cacheHitPct: pt > 0 ? Math.round((a.cacheReadTokens / pt) * 1000) / 10 : 0,
                costUsd: Math.round(a.costUsd * 1e6) / 1e6,
                cacheSavingsUsd: Math.round(a.cacheSavingsUsd * 1e6) / 1e6,
                models: mapModelsList(modelsMap),
            };
        })
        .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

    const modelsList = mapModelsList(byModel);
    const allModelsList = mapModelsList(allByModel);

    const formatSlotLabel = (key) => {
        if (bounds.mode === 'hourly') {
            if (key.length >= 13) {
                return shortSpanHourly ? `${key.slice(11, 13)}:00` : `${key.slice(5, 10)} ${key.slice(11, 13)}h`;
            }
            return key;
        }
        return key.length > 5 ? key.slice(5) : key;
    };
    const formatSlotTitle = (key) => {
        if (bounds.mode === 'hourly' && key.length >= 13) {
            return `${key.slice(0, 10)} ${key.slice(11, 13)}:00`;
        }
        return key;
    };

    const maxBars = bounds.mode === 'hourly' ? 73 : 60;
    const timelineSeries = Object.values(timelineMap)
        .sort((a, b) => a.slotKey.localeCompare(b.slotKey))
        .slice(-maxBars)
        .map((d) => {
            const { pairMap, slotKey, ...rest } = d;
            const matrix = Object.values(pairMap || {})
                .map((p) => ({
                    ...p,
                    totalTokens: p.inp + p.cache + p.out,
                    costUsd: Math.round(p.costUsd * 1e6) / 1e6,
                }))
                .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);
            return {
                ...rest,
                slotKey,
                day: formatSlotTitle(slotKey),
                label: formatSlotLabel(slotKey),
                totalTokens: d.inp + d.cache + d.out,
                costUsd: Math.round(d.costUsd * 1e6) / 1e6,
                modelAccountMatrix: matrix,
            };
        });

    const timelineTitleMap = {
        today: 'Timeline · Today (Hourly)',
        yesterday: 'Timeline · Yesterday (Hourly)',
        '48h': 'Timeline · Last 48h (Hourly)',
        '24h': 'Timeline · Last 24h (Hourly)',
        '7d': 'Timeline · Last 7 Days (Daily)',
        weeklyQuota: 'Timeline · Last 7 Days (Daily)',
        '30d': 'Timeline · Last 30 Days (Daily)',
        month: 'Timeline · Last 30 Days (Daily)',
        all: 'Timeline · All Time (Daily)',
    };
    const timelineLabel = range === 'custom'
        ? (bounds.mode === 'hourly' ? 'Timeline · Custom Range (Hourly)' : 'Timeline · Custom Range (Daily)')
        : (timelineTitleMap[range] || (bounds.mode === 'hourly' ? 'Timeline (Hourly)' : 'Timeline (Daily)'));

    recentSessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
        range,
        from,
        to,
        timelineMode: bounds.mode,
        timelineLabel,
        accountFilter: account,
        availableAccounts: Array.from(accountSet).sort(),
        totals,
        allAccountsTotals,
        accounts: accountsList,
        models: modelsList,
        allModels: allModelsList,
        timelineSeries,
        dailySeries: timelineSeries,
        orchestratorVsSwarm: { main: finalizeSplit(splitStats.main), swarm: finalizeSplit(splitStats.swarm) },
        topTools: topSorted(toolsAgg, 15),
        topSkills: topSorted(skillsAgg, 15),
        topProjects: topSorted(projectsAgg, 12),
        recentSessions: recentSessions.slice(0, 25),
        anomalies: anomalies.slice(-15).reverse(),
        pricingSource: pricing.source,
    };
}

function isValidCascadeId(cid) {
    if (!cid || typeof cid !== 'string') return false;
    if (cid.length > 128 || cid.includes('..') || cid.includes('/') || cid.includes('\\') || cid.includes('\0')) return false;
    return /^[A-Za-z0-9._-]+$/.test(cid);
}

function getSessionAudit(cascadeId) {
    const cid = String(cascadeId || '').trim();
    if (!cid) return { error: 'Missing cascadeId' };
    if (!isValidCascadeId(cid)) return { error: 'Invalid cascadeId' };
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    const baseBrain = path.resolve(brainDir);
    const tPath = path.resolve(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    if (!tPath.startsWith(baseBrain + path.sep)) return { error: 'Invalid cascadeId' };
    if (!fs.existsSync(tPath)) return { error: 'Transcript not found', cascadeId: cid };
    const pricing = readCachedPrices();
    const contextOverride = readContextTargetOverride();
    const bindingsMap = loadCascadeBindingsMap();
    const titlesMap = loadConversationTitlesMap();
    let rawText = '';
    try { rawText = fs.readFileSync(tPath, 'utf8'); } catch (_) { return { error: 'Failed to read transcript', cascadeId: cid }; }
    const summary = scanTranscriptSummaryCached(tPath, pricing, contextOverride);
    const sessions = scanAllSessionsCached();
    const matchedSess = sessions.find((s) => s.cascadeId === cid);
    const payload = buildSessionAuditPayload({
        cascadeId: cid,
        rawText,
        summary,
        accountEmail: bindingsMap[cid] || null,
        isSubagent: Boolean(matchedSess?.isSubagent),
        displayModelFn: displayModelName,
    });
    if (titlesMap[cid]) payload.title = titlesMap[cid];
    payload.subagents = readSubagentStats(brainDir, cid, pricing, bindingsMap);
    return payload;
}

function searchAllTranscripts(query, limit = 25) {
    const q = String(query || '').trim().toLowerCase();
    if (q.length < 2) return { query: q, results: [] };
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    if (!fs.existsSync(brainDir)) return { query: q, results: [] };
    ensureSessionIndexLoaded();

    const bindingsMap = loadCascadeBindingsMap();
    const titlesMap = loadConversationTitlesMap();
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

        let title = titlesMap[item.cid] || _sessionIndex.get(item.cid)?.data?.title || '';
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
    loadConversationTitlesMap,
    scanTranscriptSummary,
    scanTranscriptSummaryCached,
    scanTranscriptForDashboard,
};
