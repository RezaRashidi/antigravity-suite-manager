'use strict';

const { readCachedPrices, displayModelName } = require('./pricing.js');
const {
    toLocalDayKey,
    toLocalHourKey,
    loadAccountsMetaMap,
    buildSessionAccountMeta,
    computeMedian,
    parseIsoMs,
} = require('./usage_live_store.js');
const {
    getRangeBounds,
    scanAllSessionsCached,
    computeQuotaPace,
} = require('./usage_live_sessions.js');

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

    const accountsMetaMap = loadAccountsMetaMap();
    const ensureAcc = (em) => {
        if (!byAccount[em]) {
            const meta = buildSessionAccountMeta(em, accountsMetaMap);
            byAccount[em] = {
                email: em,
                displayEmail: meta.displayEmail || em,
                provider: meta.provider || 'google_oauth',
                sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thoughtsTokens: 0,
                costUsd: 0, cacheSavingsUsd: 0, anomalies: 0, modelsMap: {}, sessionIds: new Set(),
            };
        }
        return byAccount[em];
    };

    const totals = {
        sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thoughtsTokens: 0,
        costUsd: 0, cacheSavingsUsd: 0, cacheHitPct: 0, anomalies: 0,
        decodeTokPerSec: 0, e2eTokPerSec: 0, ttftMedianMs: 0,
    };
    const allTotals = {
        sessions: 0, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thoughtsTokens: 0,
        costUsd: 0, cacheSavingsUsd: 0, anomalies: 0,
    };

    for (const s of sessions) {
        let sTurns = 0, sInp = 0, sCache = 0, sOut = 0, sThink = 0, sCost = 0, sSave = 0, sAnomCount = 0;
        let anyInBounds = false;

        for (const b of s.buckets) {
            const ms = b.maxTsMs || s.mtimeMs;
            const modDisplay = displayModelName(b.model);
            if (bounds.startMs > 0 && ms < bounds.startMs) continue;
            if (bounds.endMs > 0 && ms > bounds.endMs) continue;
            anyInBounds = true;

            const bucketAccEmail = b.accountEmail || s.accountEmail;
            accountSet.add(bucketAccEmail);
            const accObj = ensureAcc(bucketAccEmail);
            accObj.sessionIds.add(s.cascadeId);
            const matchBucketAcc = (account === 'all' || bucketAccEmail === account);

            const bThink = Number(b.think || 0);
            accObj.turns += b.turns;
            accObj.inputTokens += b.inp;
            accObj.cacheReadTokens += b.cache;
            accObj.outputTokens += b.out;
            accObj.thoughtsTokens += bThink;
            accObj.costUsd += b.cost;
            accObj.cacheSavingsUsd += b.save;
            accObj.anomalies += b.anom;

            if (matchBucketAcc) {
                sTurns += b.turns;
                sInp += b.inp;
                sCache += b.cache;
                sOut += b.out;
                sThink += bThink;
                sCost += b.cost;
                sSave += b.save;
                sAnomCount += b.anom;
            }

            let am = accObj.modelsMap[modDisplay];
            if (!am) {
                am = { model: modDisplay, rawModel: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thoughtsTokens: 0, costUsd: 0 };
                accObj.modelsMap[modDisplay] = am;
            }
            am.turns += b.turns;
            am.inputTokens += b.inp;
            am.cacheReadTokens += b.cache;
            am.outputTokens += b.out;
            am.thoughtsTokens += bThink;
            am.costUsd += b.cost;

            let gm = allByModel[modDisplay];
            if (!gm) {
                gm = { model: modDisplay, rawModel: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thoughtsTokens: 0, costUsd: 0 };
                allByModel[modDisplay] = gm;
            }
            gm.turns += b.turns;
            gm.inputTokens += b.inp;
            gm.cacheReadTokens += b.cache;
            gm.outputTokens += b.out;
            gm.thoughtsTokens += bThink;
            gm.costUsd += b.cost;

            allTotals.turns += b.turns;
            allTotals.inputTokens += b.inp;
            allTotals.cacheReadTokens += b.cache;
            allTotals.outputTokens += b.out;
            allTotals.thoughtsTokens += bThink;
            allTotals.costUsd += b.cost;
            allTotals.cacheSavingsUsd += b.save;
            allTotals.anomalies += b.anom;

            if (matchBucketAcc) {
                let m = byModel[modDisplay];
                if (!m) {
                    m = { model: modDisplay, rawModel: b.model, turns: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, thoughtsTokens: 0, costUsd: 0 };
                    byModel[modDisplay] = m;
                }
                m.turns += b.turns;
                m.inputTokens += b.inp;
                m.cacheReadTokens += b.cache;
                m.outputTokens += b.out;
                m.thoughtsTokens += bThink;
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
                    let da = ds.accounts[bucketAccEmail];
                    if (!da) {
                        da = { email: bucketAccEmail, turns: 0, inp: 0, cache: 0, out: 0, totalTokens: 0, costUsd: 0 };
                        ds.accounts[bucketAccEmail] = da;
                    }
                    da.turns += b.turns;
                    da.inp += b.inp;
                    da.cache += b.cache;
                    da.out += b.out;
                    da.totalTokens += b.inp + b.cache + b.out;
                    da.costUsd += b.cost;

                    const pKey = `${modDisplay}||${bucketAccEmail}`;
                    let pair = ds.pairMap[pKey];
                    if (!pair) {
                        pair = { model: modDisplay, account: bucketAccEmail, inp: 0, cache: 0, out: 0, totalTokens: 0, turns: 0, costUsd: 0 };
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

        if (anyInBounds) allTotals.sessions += 1;
        if (!sTurns) continue;

        totals.sessions += 1;
        totals.turns += sTurns;
        totals.inputTokens += sInp;
        totals.cacheReadTokens += sCache;
        totals.outputTokens += sOut;
        totals.thoughtsTokens += sThink;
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
            thoughtsTokens: sThink,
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
            const { modelsMap, sessionIds, ...rest } = a;
            return {
                ...rest,
                sessions: sessionIds ? sessionIds.size : a.sessions,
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

module.exports = {
    getMultiAccountDashboard,
};
