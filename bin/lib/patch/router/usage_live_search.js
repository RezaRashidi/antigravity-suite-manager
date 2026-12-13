'use strict';

const fs = require('fs');
const path = require('path');
const { readCachedPrices, displayModelName } = require('./pricing.js');
const { buildSessionAuditPayload } = require('./audit.js');
const {
    cacheState,
    loadAccountsMetaMap,
    buildSessionAccountMeta,
    getHome,
    ensureSessionIndexLoaded,
    readContextTargetOverride,
    loadCascadeBindingsMap,
    loadConversationTitlesMap,
    isValidCascadeId,
} = require('./usage_live_store.js');
const { scanTranscriptSummaryCached } = require('./usage_live_transcripts.js');
const { readSubagentStats, scanAllSessionsCached } = require('./usage_live_sessions.js');

const _sessionAuditCache = new Map();

function buildSubagentCacheStamp(brainDir, cid) {
    const subDir = path.join(brainDir, cid, '.system_generated', 'subagents');
    try {
        const dirSt = fs.statSync(subDir);
        const parts = [`d:${dirSt.mtimeMs}`];
        for (const f of fs.readdirSync(subDir).sort()) {
            if (!f.endsWith('.json')) continue;
            const subId = f.slice(0, -5);
            try {
                const jSt = fs.statSync(path.join(subDir, f));
                let tSig = '0';
                try {
                    const st = fs.statSync(path.join(brainDir, subId, '.system_generated', 'logs', 'transcript.jsonl'));
                    tSig = `${st.mtimeMs}:${st.size}`;
                } catch (_) {}
                parts.push(`${subId}:${jSt.mtimeMs}:${tSig}`);
            } catch (_) {}
        }
        return parts.join(';');
    } catch (_) {
        return 'none';
    }
}

function getSessionAudit(cascadeId) {
    const cid = String(cascadeId || '').trim();
    if (!cid) return { error: 'Missing cascadeId' };
    if (!isValidCascadeId(cid)) return { error: 'Invalid cascadeId' };
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    const baseBrain = path.resolve(brainDir);
    const tPath = path.resolve(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    if (!tPath.startsWith(baseBrain + path.sep)) return { error: 'Invalid cascadeId' };
    let st;
    try { st = fs.statSync(tPath); } catch (_) { return { error: 'Transcript not found', cascadeId: cid }; }
    const rtPath = path.join(brainDir, cid, '.system_generated', 'logs', 'router_timings.jsonl');
    let rtSig = '0:0';
    try {
        const rtSt = fs.statSync(rtPath);
        rtSig = `${rtSt.mtimeMs}:${rtSt.size}`;
    } catch (_) {}
    const bindingsMap = loadCascadeBindingsMap();
    const titlesMap = loadConversationTitlesMap();
    const auditEmail = bindingsMap[cid] || '';
    const pricing = readCachedPrices();
    const contextOverride = readContextTargetOverride();
    const accountsMetaMap = loadAccountsMetaMap();
    const sessionMeta = buildSessionAccountMeta(auditEmail, accountsMetaMap);
    const pricingStamp = `${pricing?.fetchedAt || 0}:${pricing?.source || ''}`;
    const metaStamp = JSON.stringify({
        p: sessionMeta.provider || '',
        cw: sessionMeta.context_window || 0,
        mcw: sessionMeta.model_context_windows || null,
        dm: Array.isArray(sessionMeta.discovered_models) ? sessionMeta.discovered_models.length : 0,
        am: Array.isArray(sessionMeta.available_models) ? sessionMeta.available_models.length : 0,
    });
    const subStamp = buildSubagentCacheStamp(brainDir, cid);
    const cacheKey = `${tPath}|${auditEmail}`;
    const cacheStamp = `${st.mtimeMs}:${st.size}:${rtSig}:${titlesMap[cid] || ''}:${contextOverride}:${pricingStamp}:${metaStamp}:${subStamp}`;
    const cached = _sessionAuditCache.get(cacheKey);
    if (cached && cached.stamp === cacheStamp) return cached.payload;
    let rawText = '';
    try { rawText = fs.readFileSync(tPath, 'utf8'); } catch (_) { return { error: 'Failed to read transcript', cascadeId: cid }; }
    const summary = scanTranscriptSummaryCached(tPath, pricing, contextOverride, { sessionMeta, accountsMetaMap });
    const sessions = scanAllSessionsCached();
    const matchedSess = sessions.find((s) => s.cascadeId === cid);
    const payload = buildSessionAuditPayload({
        cascadeId: cid,
        rawText,
        summary,
        accountEmail: auditEmail || null,
        isSubagent: Boolean(matchedSess?.isSubagent),
        displayModelFn: displayModelName,
    });
    if (titlesMap[cid]) payload.title = titlesMap[cid];
    payload.subagents = readSubagentStats(brainDir, cid, pricing, bindingsMap, accountsMetaMap);
    if (_sessionAuditCache.size >= 64) {
        const oldestKey = _sessionAuditCache.keys().next().value;
        if (oldestKey !== undefined) _sessionAuditCache.delete(oldestKey);
    }
    _sessionAuditCache.set(cacheKey, { stamp: cacheStamp, payload });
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

        let title = titlesMap[item.cid] || cacheState.sessionIndex.get(item.cid)?.data?.title || '';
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

async function searchAllTranscriptsAsync(query, limit = 25) {
    const q = String(query || '').trim().toLowerCase();
    if (q.length < 2) return { query: q, results: [] };
    const brainDir = path.join(getHome(), '.gemini', 'antigravity', 'brain');
    try {
        await fs.promises.access(brainDir);
    } catch (_) {
        return { query: q, results: [] };
    }
    ensureSessionIndexLoaded();

    const bindingsMap = loadCascadeBindingsMap();
    const titlesMap = loadConversationTitlesMap();
    const candidates = [];
    let dirEntries = [];
    try { dirEntries = await fs.promises.readdir(brainDir); } catch (_) {}
    for (const cid of dirEntries) {
        const tPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
        try {
            const st = await fs.promises.stat(tPath);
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
        if (idx > 0 && idx % 5 === 0) await new Promise((r) => setImmediate(r));
        const item = candidates[idx];
        let text;
        try { text = await fs.promises.readFile(item.tPath, 'utf8'); } catch (_) { continue; }
        scannedBytes += item.size || text.length;
        if (!text.toLowerCase().includes(q)) continue;

        let title = titlesMap[item.cid] || cacheState.sessionIndex.get(item.cid)?.data?.title || '';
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
    getSessionAudit,
    searchAllTranscripts,
    searchAllTranscriptsAsync,
};
