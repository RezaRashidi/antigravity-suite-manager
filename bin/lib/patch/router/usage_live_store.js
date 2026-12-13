'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveModelRate, resolvePlaceholderModel } = require('./pricing.js');
const { requireParentCompat, getAccountsDir } = require('./bindings.js');

const cacheState = {
    liveTurnStats: new Map(),
    activeScanCache: new Map(),
    dashIncrementalCache: new Map(),
    sessionIndexHome: null,
    sessionIndex: new Map(),
    sessionIndexLoaded: false,
    dirScanAt: 0,
    brainDirMtimeMs: 0,
    cachedSessionList: null,
    indexSaveTimer: null,
};

const MAX_PLAUSIBLE_TPS = 600;
const MIN_QUALIFIED_MS = 1000;
const MIN_QUALIFIED_TOKENS = 30;
const MAX_ACTIVE_CHUNK_GAP_MS = 5000;
const INDEX_CACHE_VERSION = 10;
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
let _accountsMetaCache = { dir: '', ts: 0, map: {} };

function inferProviderFromAccountDoc(doc, email = '') {
    const raw = String(doc?.provider || '').trim().toLowerCase();
    if (raw === 'codex_oauth' || raw === 'openai_api_key' || raw === 'gemini_api_key' || raw === 'custom_endpoint' || raw === 'google_oauth') return raw;
    const id = String(doc?.email || email || '').trim().toLowerCase();
    if (id.startsWith('codex-')) return 'codex_oauth';
    if (id.startsWith('openai-key-')) return 'openai_api_key';
    if (id.startsWith('gemini-key-')) return 'gemini_api_key';
    if (id.startsWith('custom-')) return 'custom_endpoint';
    return 'google_oauth';
}

function loadAccountsMetaMap() {
    const dir = typeof getAccountsDir === 'function' ? getAccountsDir() : '';
    const now = Date.now();
    if (!dir) return {};
    if (_accountsMetaCache.dir === dir && (now - _accountsMetaCache.ts) < 5000) {
        return _accountsMetaCache.map;
    }
    const map = {};
    try {
        if (fs.existsSync(dir)) {
            for (const fn of fs.readdirSync(dir)) {
                if (!fn.endsWith('.json') || fn === 'bindings.json' || fn === 'account_order.json' || fn === 'router_policy.json' || fn === 'oauth_credentials.json') continue;
                try {
                    const doc = JSON.parse(fs.readFileSync(path.join(dir, fn), 'utf8'));
                    const em = String(doc?.email || fn.slice(0, -5)).trim();
                    if (!em) continue;
                    const provider = inferProviderFromAccountDoc(doc, em);
                    const label = String(doc?.label || doc?.name || '').trim();
                    let displayEmail = em;
                    if (provider === 'codex_oauth' && /^codex-/i.test(em) && em.slice(6).includes('@')) {
                        displayEmail = em.slice(6);
                    } else if ((provider === 'gemini_api_key' || provider === 'openai_api_key' || provider === 'custom_endpoint') && label) {
                        displayEmail = label;
                    }
                    map[em.toLowerCase()] = {
                        email: em,
                        provider,
                        label,
                        displayEmail,
                        context_window: Number(doc?.context_window || 0) || 0,
                        ...(doc?.model_context_windows && typeof doc.model_context_windows === 'object' ? { model_context_windows: doc.model_context_windows } : {}),
                        discovered_models: Array.isArray(doc?.discovered_models) ? doc.discovered_models : [],
                        available_models: Array.isArray(doc?.available_models) ? doc.available_models : [],
                    };
                } catch (_) {}
            }
        }
    } catch (_) {}
    _accountsMetaCache = { dir, ts: now, map };
    return map;
}

function buildSessionAccountMeta(accountEmail, accMetaMap) {
    const em = String(accountEmail || '').trim();
    const entry = em ? accMetaMap[em.toLowerCase()] : null;
    if (entry) return entry;
    const provider = inferProviderFromAccountDoc(null, em);
    return { email: em || 'unbound', provider, label: '', displayEmail: em || 'unbound', context_window: 0, discovered_models: [], available_models: [] };
}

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
    if (cacheState.sessionIndexLoaded && cacheState.sessionIndexHome === home) return;
    cacheState.sessionIndexHome = home;
    cacheState.sessionIndex = new Map();
    cacheState.cachedSessionList = null;
    cacheState.dirScanAt = 0;
    cacheState.sessionIndexLoaded = true;
    try {
        const p = resolveIndexCachePath();
        if (!fs.existsSync(p)) return;
        const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (raw && raw.version === INDEX_CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
            for (const [cid, entry] of Object.entries(raw.entries)) {
                if (entry && typeof entry.mtimeMs === 'number' && typeof entry.size === 'number' && entry.data) {
                    cacheState.sessionIndex.set(cid, entry);
                }
            }
        }
    } catch (_) {}
}

function scheduleIndexSave() {
    if (cacheState.indexSaveTimer) return;
    const homeSnap = cacheState.sessionIndexHome;
    cacheState.indexSaveTimer = setTimeout(() => {
        cacheState.indexSaveTimer = null;
        if (homeSnap !== getHome()) return;
        try {
            const p = resolveIndexCachePath();
            const entries = {};
            for (const [cid, entry] of cacheState.sessionIndex.entries()) entries[cid] = entry;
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
    if (cacheState.indexSaveTimer.unref) cacheState.indexSaveTimer.unref();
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
    let lastEmpty = null;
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
            if (!lastEmpty) lastEmpty = { file: p, mtimeMs: st.mtimeMs, size: st.size, map: out };
        } catch (_) {}
    }
    if (lastEmpty) {
        _bindingsMapCache = lastEmpty;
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
    const lower = s.toLowerCase();
    const urStart = lower.indexOf('<user_request>');
    if (urStart !== -1) {
        const afterOpen = urStart + '<user_request>'.length;
        const urEnd = lower.indexOf('</user_request>', afterOpen);
        if (urEnd !== -1) {
            s = s.slice(afterOpen, urEnd).trim();
        }
    } else {
        while (true) {
            const ls = s.toLowerCase();
            const csStart = ls.indexOf('<context_summary>');
            if (csStart === -1) break;
            const csEnd = ls.indexOf('</context_summary>', csStart + '<context_summary>'.length);
            if (csEnd === -1) break;
            s = s.slice(0, csStart) + ' ' + s.slice(csEnd + '</context_summary>'.length);
        }
        const amStart = s.toLowerCase().indexOf('<additional_metadata>');
        if (amStart !== -1) {
            s = s.slice(0, amStart);
        }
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

function classifyCacheStatus({ promptTotal = 0, cacheRead = 0, usageReported = false, active = false } = {}) {
    const pt = Math.max(0, Number(promptTotal || 0));
    const cr = Math.max(0, Number(cacheRead || 0));
    if (cr > 0) return 'hit';
    if (active && !usageReported) return 'pending';
    if (usageReported) {
        if (pt >= 1024) return 'miss';
        if (pt > 0) return 'below_min';
    }
    return 'unknown';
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

function normalizeStreamMeta(requestedModel, meta) {
    let model = typeof requestedModel === 'string' ? requestedModel.trim() : '';
    const extra = (requestedModel && typeof requestedModel === 'object')
        ? { ...requestedModel }
        : ((meta && typeof meta === 'object') ? { ...meta } : {});
    if (typeof meta === 'string' && meta.trim()) {
        // Backwards compatibility for legacy 4-arg callers passing (cid, chunk, email, model)
        if (!extra.account && model) extra.account = model;
        model = meta.trim();
    }
    if (extra.model && typeof extra.model === 'string') model = extra.model.trim();
    const resolvedModel = model ? resolvePlaceholderModel(model) : '';
    return {
        model: resolvedModel || model || '',
        rawModel: model || '',
        account: typeof extra.account === 'string' ? extra.account.trim() : '',
        provider: typeof extra.provider === 'string' ? extra.provider.trim().toLowerCase() : '',
        reasoningEffort: typeof extra.reasoningEffort === 'string' ? extra.reasoningEffort.trim() : '',
        cacheKeyEnabled: Boolean(extra.cacheKeyEnabled),
    };
}

function parseIsoMs(ts) {
    if (typeof ts === 'number') return Number.isFinite(ts) && ts > 0 ? ts : 0;
    if (typeof ts !== 'string') return 0;
    const trimmed = ts.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }
    const ms = Date.parse(trimmed);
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

function isValidCascadeId(cid) {
    if (!cid || typeof cid !== 'string') return false;
    if (cid.length > 128 || cid.includes('..') || cid.includes('/') || cid.includes('\\') || cid.includes('\0')) return false;
    return /^[A-Za-z0-9._-]+$/.test(cid);
}

function invalidateSessionListCache() {
    cacheState.cachedSessionList = null;
    cacheState.dirScanAt = 0;
}

function resetUsageLiveCaches() {
    cacheState.liveTurnStats.clear();
    cacheState.activeScanCache.clear();
    cacheState.dashIncrementalCache.clear();
    cacheState.sessionIndexHome = null;
    cacheState.sessionIndex.clear();
    cacheState.sessionIndexLoaded = false;
    cacheState.dirScanAt = 0;
    cacheState.brainDirMtimeMs = 0;
    cacheState.cachedSessionList = null;
    if (cacheState.indexSaveTimer) {
        clearTimeout(cacheState.indexSaveTimer);
        cacheState.indexSaveTimer = null;
    }
    _titlesCache = { home: null, dbMtime: 0, walMtime: 0, ts: 0, map: {} };
    _contextTargetCache = { file: null, mtimeMs: -1, size: -1, value: 0 };
    _bindingsMapCache = { file: null, mtimeMs: -1, size: -1, map: {} };
    _accountsMetaCache = { dir: '', ts: 0, map: {} };
}

module.exports = {
    cacheState,
    MAX_PLAUSIBLE_TPS,
    MIN_QUALIFIED_MS,
    MIN_QUALIFIED_TOKENS,
    MAX_ACTIVE_CHUNK_GAP_MS,
    INDEX_CACHE_VERSION,
    pad2,
    toLocalDayKey,
    toLocalHourKey,
    inferProviderFromAccountDoc,
    loadAccountsMetaMap,
    buildSessionAccountMeta,
    getHome,
    getConfigHome,
    resolveIndexCachePath,
    ensureSessionIndexLoaded,
    scheduleIndexSave,
    readContextTargetOverride,
    loadCascadeBindingsMap,
    cleanTranscriptTitle,
    loadConversationTitlesMap,
    classifyRateQuality,
    classifyCacheStatus,
    computeMedian,
    computeSessionRateMetrics,
    computeStreamTiming,
    computeSafeGenMs,
    normalizeStreamMeta,
    parseIsoMs,
    parseToolCompletedMs,
    isLegacyBufferedAfterWaitRow,
    isValidCascadeId,
    invalidateSessionListCache,
    resetUsageLiveCaches,
};
