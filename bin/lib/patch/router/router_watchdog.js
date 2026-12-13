'use strict';
/**
 * Shared router runtime state, native bearer capture, project-ID rewriting, stall tracking, and watchdog monitor.
 */
const crypto = require('crypto');
const { requireParentCompat } = require('./bindings.js');
const { loadAllAccounts, upsertObservedNativeAccount } = require('./accounts.js');
const { getAuthenticUserAgent } = require('./ua.js');
const { bufferedUpstreamRequest, decodeUpstreamBuffer } = require('./upstream_http.js');
const { readExperimentsState } = require('./experiments.js');

const DEFAULT_PORT = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
const MAX_API_BODY_BYTES = 1 * 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024;
const UPSTREAM_HOST = 'daily-cloudcode-pa.googleapis.com';
const AICODE_UPSTREAM_HOST = 'aicode.googleapis.com';
const MAX_FAILOVER_ATTEMPTS = 6;

const routerState = {
    server: null,
    lastCascadeId: null,
    lastCascadeTs: 0,
    activeGenStreams: new Map(),
    cascadeStallState: new Map(),
    accountProjects: new Map(),
    primaryProjectId: '',
    capturedNativeTokens: new Map(),
    geminiKeyCatalogCache: new Map(),
};

function getNativeBearerEmailHint(rawAuthHeader = '') {
    const auth = typeof rawAuthHeader === 'string' ? rawAuthHeader.trim() : '';
    if (!auth.toLowerCase().startsWith('bearer ')) return '';
    const tok = auth.slice(7).trim();
    if (!tok) return '';
    const fp = crypto.createHash('sha256').update(tok).digest('hex');
    return routerState.capturedNativeTokens.get(fp)?.email || '';
}

async function captureNativeBearerSession(rawAuthHeader = '', hint = {}) {
    const auth = typeof rawAuthHeader === 'string' ? rawAuthHeader.trim() : '';
    if (!auth.toLowerCase().startsWith('bearer ')) return null;
    const tok = auth.slice(7).trim();
    if (tok.length < 20) return null;

    const fp = crypto.createHash('sha256').update(tok).digest('hex');
    const now = Date.now();
    const cached = routerState.capturedNativeTokens.get(fp);

    let email = typeof hint?.email === 'string' ? hint.email.trim() : '';
    const name = typeof hint?.name === 'string' ? hint.name.trim() : '';
    const proj = typeof hint?.project === 'string' ? hint.project.trim() : '';

    if (email && email.includes('@')) {
        routerState.capturedNativeTokens.set(fp, { ts: now, email, pending: false });
        const doc = upsertObservedNativeAccount({ email, name, accessToken: tok, cloudaicompanionProject: proj });
        if (doc && process.env.ANTIGRAVITY_TEST !== '1' && !process.env.NODE_TEST_CONTEXT) {
            try { require('./bindings.js').requireParentCompat('multi_account_router').refreshQuotasAsync?.(false, doc.email); } catch (_) {}
        }
        return doc;
    }

    if (cached) {
        if (cached.pending || (cached.email && (now - cached.ts) < 300000) || (!cached.email && (now - cached.ts) < 120000)) {
            if (cached.email && proj) recordAccountProject(cached.email, proj, true);
            return null;
        }
    }

    try {
        const accounts = loadAllAccounts();
        for (const acc of Object.values(accounts)) {
            if (acc?.token?.access_token === tok && acc.email) {
                routerState.capturedNativeTokens.set(fp, { ts: now, email: acc.email, pending: false });
                if (proj) recordAccountProject(acc.email, proj, Boolean(acc.is_primary));
                return acc;
            }
        }
    } catch (_) {}

    if ((process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) && process.env.ANTIGRAVITY_CAPTURE_TEST !== '1') {
        return null;
    }

    if (routerState.capturedNativeTokens.size >= 128 && !routerState.capturedNativeTokens.has(fp)) {
        routerState.capturedNativeTokens.delete(routerState.capturedNativeTokens.keys().next().value);
    }
    routerState.capturedNativeTokens.set(fp, { ts: now, email: '', pending: true });

    try {
        const res = await bufferedUpstreamRequest({
            hostname: 'www.googleapis.com',
            port: 443,
            method: 'GET',
            path: '/oauth2/v2/userinfo',
            headers: {
                'Authorization': `Bearer ${tok}`,
                'User-Agent': getAuthenticUserAgent(),
                'Accept': 'application/json',
            },
            timeout: 5000,
        });
        if (res.ok && res.statusCode === 200) {
            const info = JSON.parse(res.text || '{}');
            const em = String(info?.email || '').trim();
            const nm = String(info?.name || info?.given_name || '').trim();
            if (em && em.includes('@')) {
                routerState.capturedNativeTokens.set(fp, { ts: Date.now(), email: em, pending: false });
                const doc = upsertObservedNativeAccount({ email: em, name: nm, accessToken: tok, cloudaicompanionProject: proj });
                if (doc) {
                    try { require('./bindings.js').requireParentCompat('multi_account_router').refreshQuotasAsync?.(false, doc.email); } catch (_) {}
                }
                return doc;
            }
        }
    } catch (_) {}
    routerState.capturedNativeTokens.set(fp, { ts: Date.now(), email: '', pending: false });
    return null;
}

function buildAccountAttributionSuffix({ currentEmail, initialRequestedEmail, errorId }) {
    const parts = [];
    if (currentEmail) parts.push(`Account: ${currentEmail}`);
    if (initialRequestedEmail && currentEmail && initialRequestedEmail.toLowerCase() !== currentEmail.toLowerCase()) {
        parts.push(`Failover from: ${initialRequestedEmail}`);
    }
    if (errorId) parts.push(`Error ID: ${errorId}`);
    return parts.length ? ` [${parts.join(' • ')}]` : '';
}

function enrichUpstreamErrorPayload(rawErrBuf, contentEncoding, meta) {
    try {
        const decoded = decodeUpstreamBuffer(rawErrBuf, contentEncoding).toString('utf8');
        const parsed = JSON.parse(decoded);
        if (parsed && typeof parsed === 'object') {
            const suffix = buildAccountAttributionSuffix(meta);
            if (meta.errorId) parsed.errorId = meta.errorId;
            if (meta.currentEmail) parsed.account = meta.currentEmail;
            if (meta.initialRequestedEmail) parsed.requestedAccount = meta.initialRequestedEmail;
            if (Array.isArray(meta.failoverChain) && meta.failoverChain.length) parsed.failoverChain = meta.failoverChain;
            if (suffix && parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
                if (!parsed.error.message.includes('Error ID:')) {
                    parsed.error.message = `${parsed.error.message}${suffix}`;
                }
            }
            return { buf: Buffer.from(JSON.stringify(parsed), 'utf8'), modified: true };
        }
    } catch (_) {}
    return { buf: rawErrBuf, modified: false };
}

function recordAccountProject(email, projectId, isPrimary = false) {
    const pid = typeof projectId === 'string' ? projectId.trim() : '';
    if (!pid || pid === 'default' || pid === 'aicode-consumers') return;
    if (isPrimary) routerState.primaryProjectId = pid;
    const em = String(email || '').toLowerCase().trim();
    if (em && em !== 'primary (native)') {
        if (routerState.accountProjects.size >= 128 && !routerState.accountProjects.has(em)) {
            routerState.accountProjects.delete(routerState.accountProjects.keys().next().value);
        }
        routerState.accountProjects.set(em, pid);
    }
}

function rewriteBodyProjectForAccount(bodyBuf, currentEmail, targetAcc, isModelListRpc, isAccountRpc) {
    if (!isAccountRpc) return bodyBuf;
    const emLow = String(currentEmail || '').toLowerCase().trim();
    const accProject = String(targetAcc?.cloudaicompanion_project || (emLow ? routerState.accountProjects.get(emLow) : '') || '').trim();
    if (bodyBuf.length === 0 && !isModelListRpc) return bodyBuf;
    try {
        const rawStr = bodyBuf.length > 0 ? bodyBuf.toString('utf8').trim() : '{}';
        const pj = rawStr ? JSON.parse(rawStr) : {};
        if (!pj || typeof pj !== 'object' || Array.isArray(pj)) return bodyBuf;
        let changed = false;
        if (typeof pj.project === 'string') {
            const curProj = pj.project.trim();
            const isPlaceholder = curProj === 'default' || curProj === 'aicode-consumers';
            const isForeignPrimaryProj = Boolean(
                emLow && emLow !== 'primary (native)' && !targetAcc?.is_primary &&
                routerState.primaryProjectId && curProj === routerState.primaryProjectId
            );
            if (accProject && (isPlaceholder || isForeignPrimaryProj) && accProject !== curProj) {
                pj.project = accProject;
                changed = true;
            }
        } else if (isModelListRpc) {
            pj.project = accProject || 'aicode-consumers';
            changed = true;
        }
        return changed ? Buffer.from(JSON.stringify(pj), 'utf8') : bodyBuf;
    } catch (_) {
        return bodyBuf;
    }
}

function getRecentStallEntry(cascadeId) {
    if (!cascadeId) return null;
    const entry = routerState.cascadeStallState.get(cascadeId);
    if (!entry) return null;
    if (Date.now() - entry.lastAbortAt > 5 * 60 * 1000) {
        routerState.cascadeStallState.delete(cascadeId);
        return null;
    }
    return entry;
}

function recordCascadeStallAbort(cascadeId, baseTimeoutMs) {
    if (!cascadeId) return { count: 1, nextTimeoutMs: baseTimeoutMs, stallLoopDetected: false };
    const prev = getRecentStallEntry(cascadeId);
    const count = prev ? (prev.count + 1) : 1;
    const nextTimeoutMs = baseTimeoutMs > 0
        ? Math.min(Math.max(baseTimeoutMs, 180000), Math.round(baseTimeoutMs * 1.5))
        : 0;
    if (routerState.cascadeStallState.size >= 256) {
        routerState.cascadeStallState.delete(routerState.cascadeStallState.keys().next().value);
    }
    routerState.cascadeStallState.set(cascadeId, { count, lastAbortAt: Date.now(), nextTimeoutMs });
    return { count, nextTimeoutMs, stallLoopDetected: count >= 3 };
}

function clearCascadeStallState(cascadeId) {
    if (cascadeId) routerState.cascadeStallState.delete(cascadeId);
}

function resolveAdaptiveWatchdogTimeouts(cascadeId, watchdogCfg, options = {}) {
    const baseMs = (watchdogCfg.enabled && watchdogCfg.timeoutMs > 0) ? watchdogCfg.timeoutMs : 0;
    const recent = baseMs > 0 ? getRecentStallEntry(cascadeId) : null;
    const escalated = Boolean(recent && recent.count >= 1);
    const activeConcurrency = routerState.activeGenStreams ? routerState.activeGenStreams.size : 0;
    const concurrencyBoostMs = (baseMs >= 30000 && activeConcurrency > 1) ? Math.min(45000, (activeConcurrency - 1) * 15000) : 0;
    const effectiveThinkingMs = escalated
        ? Math.min(Math.max(baseMs, 180000), Math.round(baseMs * 1.5))
        : baseMs;
    const thinkingHardCapMs = effectiveThinkingMs > 0
        ? (baseMs >= 30000
            ? Math.min(600000, Math.max(Math.round(effectiveThinkingMs * 2.5), 240000) + concurrencyBoostMs)
            : effectiveThinkingMs)
        : 0;
    const preAnswerIdleMs = typeof options.streamIdleTimeoutMs === 'number'
        ? Math.max(0, options.streamIdleTimeoutMs)
        : (effectiveThinkingMs > 0
            ? (baseMs >= 30000 ? Math.max(effectiveThinkingMs, 120000) + concurrencyBoostMs : effectiveThinkingMs)
            : 300000);
    const postAnswerIdleMs = typeof options.streamIdleTimeoutMs === 'number'
        ? Math.max(0, options.streamIdleTimeoutMs)
        : (baseMs > 0
            ? (baseMs >= 30000 ? Math.max(baseMs, 90000) : baseMs)
            : 300000);
    const zeroTokenMs = typeof options.zeroTokenTimeoutMs === 'number'
        ? Math.max(0, options.zeroTokenTimeoutMs)
        : (effectiveThinkingMs > 0
            ? (baseMs >= 30000
                ? Math.min(150000, Math.max(75000, Math.round(baseMs * 0.75)) + concurrencyBoostMs)
                : Math.max(60, Math.round(baseMs * 0.6)))
            : 0);
    return {
        baseMs,
        escalated,
        consecutiveStalls: recent ? recent.count : 0,
        effectiveThinkingMs,
        thinkingHardCapMs,
        preAnswerIdleMs,
        postAnswerIdleMs,
        zeroTokenMs,
    };
}

function getThinkingWatchdogConfig(options = {}) {
    if (typeof options.thinkingWatchdogMs === 'number') {
        const ms = Math.max(0, options.thinkingWatchdogMs);
        return { enabled: ms > 0, timeoutSec: Math.round(ms / 1000), timeoutMs: ms };
    }
    try {
        const st = readExperimentsState();
        const enabled = st?.flags?.['enable-thinking-stall-watchdog'] !== false;
        const sec = Number(st?.config?.thinkingStallTimeoutSec ?? 100);
        const timeoutMs = (enabled && Number.isFinite(sec) && sec > 0) ? Math.round(sec * 1000) : 0;
        return { enabled, timeoutSec: enabled ? sec : 0, timeoutMs };
    } catch (_) {
        return { enabled: true, timeoutSec: 100, timeoutMs: 100000 };
    }
}

function abortActiveStream(cascadeId) {
    const key = cascadeId && routerState.activeGenStreams.has(cascadeId)
        ? cascadeId
        : (routerState.activeGenStreams.size > 0 ? Array.from(routerState.activeGenStreams.keys()).pop() : null);
    if (!key) return { ok: false, aborted: false, reason: 'no_active_stream' };
    const entry = routerState.activeGenStreams.get(key);
    if (!entry) return { ok: false, aborted: false, reason: 'no_active_stream' };
    try {
        entry.abort('manual_abort', 'Manual stream abort requested from UI');
        return { ok: true, aborted: true, cascadeId: key };
    } catch (err) {
        return { ok: false, aborted: false, error: err && err.message ? err.message : 'abort_failed' };
    }
}

function createThinkingLoopMonitor() {
    let lineBuf = '';
    let thoughtAccum = '';
    const seenBlocks = new Map();
    const finishReasons = [];
    let lastSseError = null;
    const checkThoughtText = (txt) => {
        thoughtAccum += txt;
        if (thoughtAccum.length > 16384) thoughtAccum = thoughtAccum.slice(-8192);
        const parts = thoughtAccum.split(/\n{2,}|(?<=[.!?؟])\s+/);
        if (parts.length <= 1) return false;
        thoughtAccum = parts.pop() || '';
        for (const rawSeg of parts) {
            const norm = rawSeg.replace(/\s+/g, ' ').trim().toLowerCase();
            if (norm.length < 60) continue;
            const key = norm.slice(0, 180);
            const cnt = (seenBlocks.get(key) || 0) + 1;
            seenBlocks.set(key, cnt);
            if (seenBlocks.size > 120) {
                const firstKey = seenBlocks.keys().next().value;
                seenBlocks.delete(firstKey);
            }
            if (cnt >= 4) return true;
        }
        return false;
    };
    return {
        getDiagnostics() {
            return { finishReasons: finishReasons.slice(-10), lastSseError };
        },
        feed(decodedChunk, isFinal = false) {
            let hasAnswer = false;
            let hasThought = false;
            let hasMeaningful = false;
            let loopDetected = false;
            let chunkSseError = null;
            if (decodedChunk) {
                lineBuf += decodedChunk;
                if (lineBuf.length > 262144) lineBuf = lineBuf.slice(-131072);
            }
            const lines = lineBuf.split('\n');
            if (isFinal) {
                lineBuf = '';
            } else {
                lineBuf = lines.pop() || '';
            }
            const inspectParsedPayload = (obj) => {
                if (!obj) return;
                if (Array.isArray(obj)) {
                    for (const item of obj) inspectParsedPayload(item);
                    return;
                }
                if (typeof obj !== 'object') return;
                if (obj.error) {
                    hasMeaningful = true;
                    lastSseError = obj.error;
                    chunkSseError = obj.error;
                }
                const um = obj?.response?.usageMetadata || obj?.usageMetadata;
                if (um && (Number(um.candidatesTokenCount || 0) > 0 || Number(um.thoughtsTokenCount || 0) > 0)) {
                    hasMeaningful = true;
                }
                const cands = obj?.response?.candidates || obj?.candidates || [];
                for (const c of cands) {
                    if (c && c.finishReason) {
                        hasMeaningful = true;
                        if (!finishReasons.includes(c.finishReason)) finishReasons.push(c.finishReason);
                    }
                    const parts = c?.content?.parts || [];
                    for (const p of parts) {
                        if (!p || typeof p !== 'object') continue;
                        if (p.functionCall || p.executableCode || p.inlineData) {
                            hasAnswer = true;
                            hasMeaningful = true;
                        } else if (typeof p.text === 'string' && p.text.length > 0) {
                            hasMeaningful = true;
                            if (p.thought === true) {
                                hasThought = true;
                                if (checkThoughtText(p.text)) loopDetected = true;
                            } else {
                                hasAnswer = true;
                            }
                        }
                    }
                }
            };
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) continue;
                let payload = '';
                if (line.startsWith('data:')) {
                    payload = line.slice(5).trim();
                } else if (line.startsWith('{') || line.startsWith('[')) {
                    payload = line;
                } else {
                    continue;
                }
                if (!payload || payload === '[DONE]') continue;
                try {
                    inspectParsedPayload(JSON.parse(payload));
                } catch (_) {}
            }
            if (isFinal && !hasAnswer && !hasMeaningful && lines.length > 1) {
                const joined = lines.join('\n').trim();
                if (joined.startsWith('{') || joined.startsWith('[')) {
                    try { inspectParsedPayload(JSON.parse(joined)); } catch (_) {}
                }
            }
            return { hasAnswer, hasThought, hasMeaningful, loopDetected, sseError: chunkSseError };
        },
    };
}

function isDraftOrDefaultCascade(cid) {
    if (!cid) return true;
    const s = String(cid).trim();
    return !s || s === 'default' || s === '__default__' || s.startsWith('draft_') || s.startsWith('chat_');
}

function setLastCascadeId(cascadeId, email) {
    if (cascadeId) {
        routerState.lastCascadeId = cascadeId;
        routerState.lastCascadeTs = Date.now();
    }
}

function hasOtherActiveGenStream(cascadeId) {
    for (const k of routerState.activeGenStreams.keys()) {
        if (!cascadeId || k !== cascadeId) return true;
    }
    return false;
}

module.exports = {
    DEFAULT_PORT,
    MAX_API_BODY_BYTES,
    MAX_PROXY_BODY_BYTES,
    UPSTREAM_HOST,
    AICODE_UPSTREAM_HOST,
    MAX_FAILOVER_ATTEMPTS,
    routerState,
    getNativeBearerEmailHint,
    captureNativeBearerSession,
    buildAccountAttributionSuffix,
    enrichUpstreamErrorPayload,
    recordAccountProject,
    rewriteBodyProjectForAccount,
    getRecentStallEntry,
    recordCascadeStallAbort,
    clearCascadeStallState,
    resolveAdaptiveWatchdogTimeouts,
    getThinkingWatchdogConfig,
    abortActiveStream,
    createThinkingLoopMonitor,
    isDraftOrDefaultCascade,
    setLastCascadeId,
    hasOtherActiveGenStream,
};
