'use strict';

const fs = require('fs');
const path = require('path');
const { readCachedPrices, resolveModelRate, resolvePlaceholderModel } = require('./pricing.js');
const { extractRowArtifacts } = require('./audit.js');
const { requireParentCompat } = require('./bindings.js');
const {
    cacheState,
    MAX_PLAUSIBLE_TPS,
    MIN_QUALIFIED_MS,
    MIN_QUALIFIED_TOKENS,
    toLocalDayKey,
    toLocalHourKey,
    loadAccountsMetaMap,
    buildSessionAccountMeta,
    getHome,
    ensureSessionIndexLoaded,
    scheduleIndexSave,
    loadCascadeBindingsMap,
    cleanTranscriptTitle,
    loadConversationTitlesMap,
    parseIsoMs,
} = require('./usage_live_store.js');
const {
    readIncrementalLines,
    parseRouterTimingLine,
    readRouterTimings,
    indexTimingItem,
    matchTimingFromState,
    resolveTurnAttribution,
    scanTranscriptSummaryCached,
    readSubagentIdsForCascade,
} = require('./usage_live_transcripts.js');

function scanTranscriptForDashboardCached(tPath, pricing, fallbackMs = 0, st = null, opts = {}) {
    const pricingKey = pricing?.fetchedAt || 0;
    const accKey = String(opts.sessionMeta?.email || '') + ':' + String(opts.sessionMeta?.provider || '');
    let fileStat = st;
    if (!fileStat) {
        try { fileStat = fs.statSync(tPath); } catch (_) { return null; }
    }
    const logsDir = path.dirname(tPath);
    const rtPath = path.join(logsDir, 'router_timings.jsonl');
    let rtSt = null;
    try { rtSt = fs.statSync(rtPath); } catch (_) {}
    const rtSig = rtSt ? `${rtSt.mtimeMs}:${rtSt.size}` : '0:0';
    const prev = cacheState.dashIncrementalCache.get(tPath);
    if (prev && prev.pricingKey === pricingKey && prev.accKey === accKey && prev.rtSig === rtSig && prev.ino === fileStat.ino && prev.mtimeMs === fileStat.mtimeMs && prev.size === fileStat.size) {
        return prev.result;
    }
    let resume = Boolean(
        prev &&
        prev.pricingKey === pricingKey &&
        prev.accKey === accKey &&
        prev.ino === fileStat.ino &&
        fileStat.size >= prev.offset &&
        (!rtSt ? (!prev.rtSize) : (prev.rtIno === -1 || (rtSt.ino === prev.rtIno && rtSt.size >= prev.rtOffset)))
    );
    let newRtItems = [];
    let nextRtIno = rtSt ? rtSt.ino : -1;
    let nextRtOffset = rtSt ? rtSt.size : 0;
    if (resume && rtSt) {
        if (rtSt.mtimeMs === prev.rtMtime && rtSt.size === prev.rtSize) {
            nextRtIno = prev.rtIno;
            nextRtOffset = prev.rtOffset;
        } else {
            const rtDelta = readIncrementalLines(rtPath, prev.rtIno === undefined ? -1 : prev.rtIno, prev.rtOffset || 0, rtSt);
            if (!rtDelta || rtDelta.reset) {
                resume = false;
            } else {
                for (const ln of rtDelta.lines) {
                    const parsed = parseRouterTimingLine(ln);
                    if (parsed) {
                        const tMs = parseIsoMs(parsed.ts || parsed.timestamp || '');
                        if (tMs > 0 && prev.prevMs > 0 && tMs <= prev.prevMs) {
                            resume = false;
                            break;
                        }
                        newRtItems.push(parsed);
                    }
                }
                nextRtIno = rtDelta.ino;
                nextRtOffset = rtDelta.nextOffset;
            }
        }
    }
    let delta;
    try {
        delta = readIncrementalLines(tPath, resume ? prev.ino : -1, resume ? prev.offset : 0, fileStat);
    } catch (_) {
        return null;
    }
    if (!delta) return null;
    const timings = (resume && !delta.reset) ? prev.timings : readRouterTimings(logsDir);

    const state = (resume && !delta.reset) ? prev : {
        ino: fileStat.ino,
        offset: 0,
        mtimeMs: 0,
        size: 0,
        rtIno: rtSt ? rtSt.ino : -1,
        rtOffset: rtSt ? rtSt.size : 0,
        rtMtime: rtSt ? rtSt.mtimeMs : 0,
        rtSize: rtSt ? rtSt.size : 0,
        pricingKey,
        accKey,
        rtSig,
        timings: [],
        timingsByOut: new Map(),
        usedTimingIdx: new Set(),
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
        lastResolvedModel: 'unknown',
        title: '',
        prevHit: null,
        prevMs: 0,
        prevPromptTot: 0,
        totalTurns: 0,
        result: null,
    };
    if (!resume || delta.reset) {
        state.timings = [];
        for (const item of timings) indexTimingItem(state, item);
        state.rtIno = rtSt ? rtSt.ino : -1;
        state.rtOffset = rtSt ? rtSt.size : 0;
    } else if (newRtItems.length) {
        for (const item of newRtItems) {
            indexTimingItem(state, item);
        }
        state.rtIno = nextRtIno;
        state.rtOffset = nextRtOffset;
    }
    state.rtMtime = rtSt ? rtSt.mtimeMs : 0;
    state.rtSize = rtSt ? rtSt.size : 0;
    state.rtSig = rtSig;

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

        const maybeTok = line.includes('"input_tokens"') || line.includes('"output_tokens"') || line.includes('"cache_read_tokens"') || line.includes('"thoughts_tokens"') || (timings.length > 0 && line.includes('"PLANNER_RESPONSE"'));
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
        const hasTok = ('input_tokens' in row) || ('cache_read_tokens' in row) || ('output_tokens' in row) || ('thoughts_tokens' in row);
        if (!hasTok && !(rowType === 'planner_response' && timings.length > 0)) continue;
        const stepKey = row.step_index != null ? row.step_index : line;
        if (state.seen.has(stepKey)) continue;
        state.seen.add(stepKey);

        const tsMs = parseIsoMs(row.timestamp || row.created_at || row.createdAt || '');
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

        const { turnAccount, effModel } = resolveTurnAttribution(state, rtMatch, tsMs, opts);
        state.lastResolvedModel = effModel;

        const rate = getRate(effModel);
        const turnCost = ((inp * rate.input) + (cr * (rate.cache_read ?? rate.input)) + (out * rate.output)) / 1e6;
        const turnSave = Math.max(0, (cr * Math.max(0, rate.input - (rate.cache_read ?? rate.input))) / 1e6);
        const promptTot = inp + cr;
        const hitPct = promptTot > 0 ? Math.round((cr / promptTot) * 1000) / 10 : 0;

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
        const bKey = `${hourKey || day}|${turnAccount}|${effModel}`;
        let b = state.bucketMap.get(bKey);
        if (!b) {
            b = { day, hourKey, maxTsMs: effMs, model: effModel, accountEmail: turnAccount, turns: 0, inp: 0, cache: 0, out: 0, think: 0, cost: 0, save: 0, anom: 0 };
            state.bucketMap.set(bKey, b);
        }
        if (tsMs > b.maxTsMs) b.maxTsMs = tsMs;
        b.turns += 1;
        b.inp += inp;
        b.cache += cr;
        b.out += out;
        b.think += think;
        b.cost += turnCost;
        b.save += turnSave;
        if (anomaly) b.anom += 1;
    }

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
            ...(b.accountEmail ? { accountEmail: b.accountEmail } : {}),
            turns: b.turns,
            inp: b.inp,
            cache: b.cache,
            out: b.out,
            think: b.think || 0,
            cost: Math.round(b.cost * 1e6) / 1e6,
            save: Math.round(b.save * 1e6) / 1e6,
            anom: b.anom,
        });
    }
    state.offset = delta.nextOffset;
    state.mtimeMs = fileStat.mtimeMs;
    state.size = fileStat.size;
    const finalModel = (state.lastResolvedModel && state.lastResolvedModel !== 'unknown') ? state.lastResolvedModel : state.lastModel;
    state.result = {
        title: state.title,
        lastModel: finalModel !== 'unknown' ? finalModel : 'unknown',
        totalTurns: state.totalTurns,
        buckets,
        cacheAnomalies: state.cacheAnomalies.slice(-20),
        tools: state.toolsCount,
        skills: state.skillsCount,
        projects: state.projectsCount,
        perf: { timedOut, decodeMs, e2eMs, ttfts: ttfts.slice(-30) },
    };
    if (cacheState.dashIncrementalCache.size >= 128) {
        cacheState.dashIncrementalCache.delete(cacheState.dashIncrementalCache.keys().next().value);
    }
    cacheState.dashIncrementalCache.set(tPath, state);
    return state.result;
}

function scanTranscriptForDashboard(tPath, pricing, fallbackMs = 0) {
    return scanTranscriptForDashboardCached(tPath, pricing, fallbackMs);
}

function readSubagentStats(brainDir, cascadeId, pricing, bindingsMap, optsAccountsMeta = null) {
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
                const subAccEmail = bindingsMap[subId] || bindingsMap[cascadeId] || '';
                const subSessionMeta = buildSessionAccountMeta(subAccEmail, optsAccountsMeta || {});
                const subSum = scanTranscriptSummaryCached(subTPath, pricing, 0, { sessionMeta: subSessionMeta, accountsMetaMap: optsAccountsMeta || {} });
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
    if (cacheState.cachedSessionList && (now - cacheState.dirScanAt < 10000) && curDirMtime === cacheState.brainDirMtimeMs) {
        return cacheState.cachedSessionList;
    }
    const pricing = readCachedPrices();
    const bindingsMap = loadCascadeBindingsMap();
    const accountsMetaMap = loadAccountsMetaMap();
    const titlesMap = loadConversationTitlesMap();
    const sessions = [];
    const seenCids = new Set();
    const subagentIds = new Set();
    let dirty = false;

    if (fs.existsSync(brainDir)) {
        cacheState.brainDirMtimeMs = curDirMtime;
        for (const cid of fs.readdirSync(brainDir)) {
            const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
            let st;
            try { st = fs.statSync(tPath); } catch (_) { continue; }
            seenCids.add(cid);

            const boundEmail = bindingsMap[cid] || 'unbound';
            const sessionMeta = buildSessionAccountMeta(boundEmail, accountsMetaMap);
            const accKey = `${sessionMeta.email}:${sessionMeta.provider}:${(sessionMeta.discovered_models || []).length}`;
            let rtSizeSig = 0;
            try { rtSizeSig = fs.statSync(path.join(brainDir, cid, '.system_generated', 'logs', 'router_timings.jsonl')).size; } catch (_) {}

            const pricingKey = pricing.fetchedAt || 0;
            let entry = cacheState.sessionIndex.get(cid);
            if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size || entry.accKey !== accKey || entry.rtSizeSig !== rtSizeSig || entry.pricingKey !== pricingKey) {
                const scanned = scanTranscriptForDashboardCached(tPath, pricing, st.mtimeMs, st, { sessionMeta, accountsMetaMap });
                const subCids = readSubagentIdsForCascade(brainDir, cid);
                entry = {
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    accKey,
                    rtSizeSig,
                    pricingKey,
                    subCids,
                    data: scanned && scanned.buckets.length ? scanned : null,
                };
                cacheState.sessionIndex.set(cid, entry);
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
    for (const cid of Array.from(cacheState.sessionIndex.keys())) {
        if (!seenCids.has(cid)) {
            cacheState.sessionIndex.delete(cid);
            dirty = true;
        }
    }
    if (dirty) scheduleIndexSave();
    cacheState.dirScanAt = now;
    cacheState.cachedSessionList = sessions;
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

module.exports = {
    scanTranscriptForDashboardCached,
    scanTranscriptForDashboard,
    readSubagentStats,
    parseCustomBoundaryMs,
    getRangeBounds,
    getRangeCutoffMs,
    scanAllSessionsCached,
    computeQuotaPace,
};
