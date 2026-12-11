// Multi-Account Router: Loopback HTTP Proxy Server
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { getBindings, setBinding, setActiveAccount, getActiveAccountEmail, logTraffic } = require('./bindings.js');
const {
    loadAllAccounts,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    isAccountHealthy,
    pickHealthyFallbackAccount,
    doesAccountHaveQuota,
    getRouterFailoverPolicy,
    markModelUnsupported,
    recordAccountRateLimit,
    clearAccountRateLimit,
    upsertObservedNativeAccount,
} = require('./accounts.js');
const { refreshGoogleToken } = require('./oauth.js');
const { handleApiRequest, tryInterceptCommand, isOriginRequestBlocked } = require('./api.js');
const { getProxyAgent, getProxyUrl, resetProxyAgent } = require('./proxy_agent.js');
const { recordUpstreamOutcome, scanAndSelectWorkingProxy } = require('./proxy_discovery.js');
const { logModelError, extractHttpErrorMessage, rotateErrorLogsIfNeeded, recordRouterUiEvent } = require('./error_logger.js');
const { getAuthenticUserAgent, isGenuineAntigravityUserAgent } = require('./ua.js');
const { ensureGoEgress } = require('./go_egress.js');
const { bufferedUpstreamRequest, decodeUpstreamBuffer, openUpstreamRequestSync } = require('./upstream_http.js');
const { isEligibilityRpc, normalizeEligibilityResponse } = require('./eligibility_middleware.js');
const { mergeRpcExperimentsResponse, readExperimentsState } = require('./experiments.js');
const { recordStreamStart, recordStreamUsageChunk, recordStreamEnd } = require('./usage_live.js');
const { getShareAccountOverride } = require('./share_gateway.js');

const DEFAULT_PORT = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
const MAX_API_BODY_BYTES = 1 * 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024;
const UPSTREAM_HOST = 'daily-cloudcode-pa.googleapis.com';
const AICODE_UPSTREAM_HOST = 'aicode.googleapis.com';
const MAX_FAILOVER_ATTEMPTS = 6;
let _server = null, _lastCascadeId = null, _lastCascadeTs = 0;
let _knownModelCatalog = {};
let _knownModelSorts = [];
let _knownCatalogMeta = {};
let _catalogSeededFromDisk = false;
const _activeGenStreams = new Map();
const _cascadeStallState = new Map();
const _accountProjects = new Map();
let _primaryProjectId = '';
const _capturedNativeTokens = new Map();

function getNativeBearerEmailHint(rawAuthHeader = '') {
    const auth = typeof rawAuthHeader === 'string' ? rawAuthHeader.trim() : '';
    if (!auth.toLowerCase().startsWith('bearer ')) return '';
    const tok = auth.slice(7).trim();
    if (!tok) return '';
    const fp = crypto.createHash('sha256').update(tok).digest('hex');
    return _capturedNativeTokens.get(fp)?.email || '';
}

async function captureNativeBearerSession(rawAuthHeader = '', hint = {}) {
    const auth = typeof rawAuthHeader === 'string' ? rawAuthHeader.trim() : '';
    if (!auth.toLowerCase().startsWith('bearer ')) return null;
    const tok = auth.slice(7).trim();
    if (tok.length < 20) return null;

    const fp = crypto.createHash('sha256').update(tok).digest('hex');
    const now = Date.now();
    const cached = _capturedNativeTokens.get(fp);

    let email = typeof hint?.email === 'string' ? hint.email.trim() : '';
    const name = typeof hint?.name === 'string' ? hint.name.trim() : '';
    const proj = typeof hint?.project === 'string' ? hint.project.trim() : '';

    if (email && email.includes('@')) {
        _capturedNativeTokens.set(fp, { ts: now, email, pending: false });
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
                _capturedNativeTokens.set(fp, { ts: now, email: acc.email, pending: false });
                if (proj) recordAccountProject(acc.email, proj, Boolean(acc.is_primary));
                return acc;
            }
        }
    } catch (_) {}

    if ((process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) && process.env.ANTIGRAVITY_CAPTURE_TEST !== '1') {
        return null;
    }

    if (_capturedNativeTokens.size >= 128 && !_capturedNativeTokens.has(fp)) {
        _capturedNativeTokens.delete(_capturedNativeTokens.keys().next().value);
    }
    _capturedNativeTokens.set(fp, { ts: now, email: '', pending: true });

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
                _capturedNativeTokens.set(fp, { ts: Date.now(), email: em, pending: false });
                const doc = upsertObservedNativeAccount({ email: em, name: nm, accessToken: tok, cloudaicompanionProject: proj });
                if (doc) {
                    try { require('./bindings.js').requireParentCompat('multi_account_router').refreshQuotasAsync?.(false, doc.email); } catch (_) {}
                }
                return doc;
            }
        }
    } catch (_) {}
    _capturedNativeTokens.set(fp, { ts: Date.now(), email: '', pending: false });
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
    if (isPrimary) _primaryProjectId = pid;
    const em = String(email || '').toLowerCase().trim();
    if (em && em !== 'primary (native)') {
        if (_accountProjects.size >= 128 && !_accountProjects.has(em)) {
            _accountProjects.delete(_accountProjects.keys().next().value);
        }
        _accountProjects.set(em, pid);
    }
}

function rewriteBodyProjectForAccount(bodyBuf, currentEmail, targetAcc, isModelListRpc, isAccountRpc) {
    if (!isAccountRpc) return bodyBuf;
    const emLow = String(currentEmail || '').toLowerCase().trim();
    const accProject = String(targetAcc?.cloudaicompanion_project || (emLow ? _accountProjects.get(emLow) : '') || '').trim();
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
                _primaryProjectId && curProj === _primaryProjectId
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
    const entry = _cascadeStallState.get(cascadeId);
    if (!entry) return null;
    if (Date.now() - entry.lastAbortAt > 5 * 60 * 1000) {
        _cascadeStallState.delete(cascadeId);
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
    if (_cascadeStallState.size >= 256) {
        _cascadeStallState.delete(_cascadeStallState.keys().next().value);
    }
    _cascadeStallState.set(cascadeId, { count, lastAbortAt: Date.now(), nextTimeoutMs });
    return { count, nextTimeoutMs, stallLoopDetected: count >= 3 };
}

function clearCascadeStallState(cascadeId) {
    if (cascadeId) _cascadeStallState.delete(cascadeId);
}

function resolveAdaptiveWatchdogTimeouts(cascadeId, watchdogCfg, options = {}) {
    const baseMs = (watchdogCfg.enabled && watchdogCfg.timeoutMs > 0) ? watchdogCfg.timeoutMs : 0;
    const recent = baseMs > 0 ? getRecentStallEntry(cascadeId) : null;
    const escalated = Boolean(recent && recent.count >= 1);
    const effectiveThinkingMs = escalated
        ? Math.min(Math.max(baseMs, 180000), Math.round(baseMs * 1.5))
        : baseMs;
    const preAnswerIdleMs = typeof options.streamIdleTimeoutMs === 'number'
        ? Math.max(0, options.streamIdleTimeoutMs)
        : (effectiveThinkingMs > 0
            ? (baseMs >= 30000 ? Math.max(effectiveThinkingMs, 120000) : effectiveThinkingMs)
            : 300000);
    const postAnswerIdleMs = typeof options.streamIdleTimeoutMs === 'number'
        ? Math.max(0, options.streamIdleTimeoutMs)
        : (baseMs > 0
            ? (baseMs >= 30000 ? Math.max(baseMs, 90000) : baseMs)
            : 300000);
    const zeroTokenMs = typeof options.zeroTokenTimeoutMs === 'number'
        ? Math.max(0, options.zeroTokenTimeoutMs)
        : (effectiveThinkingMs > 0
            ? (baseMs >= 30000 ? Math.min(90000, Math.max(60000, Math.round(baseMs * 0.6))) : Math.max(60, Math.round(baseMs * 0.6)))
            : 0);
    return {
        baseMs,
        escalated,
        consecutiveStalls: recent ? recent.count : 0,
        effectiveThinkingMs,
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
    const key = cascadeId && _activeGenStreams.has(cascadeId)
        ? cascadeId
        : (_activeGenStreams.size > 0 ? Array.from(_activeGenStreams.keys()).pop() : null);
    if (!key) return { ok: false, aborted: false, reason: 'no_active_stream' };
    const entry = _activeGenStreams.get(key);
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

function isDisabledCatalogModel(modelId, modelObj) {
    const id = String(modelId || '').toLowerCase();
    return id.endsWith('-disabled') || Boolean(modelObj && modelObj.disabled === true);
}

function isDeadLegacyOrchestratorVariant(modelId) {
    const id = String(modelId || '').toLowerCase();
    return id.startsWith('gemini-pro-orchestrator-') || id === 'gemini-flash-worker-agy';
}

function hasOrchestratorCapablePaidModel(modelsMap) {
    if (!modelsMap || typeof modelsMap !== 'object') return false;
    return Object.entries(modelsMap).some(([id, obj]) => {
        if (isDisabledCatalogModel(id, obj)) return false;
        const low = id.toLowerCase();
        return low.startsWith('gemini-4-neon-') || low.startsWith('gemini-4-carbon-') || low.startsWith('claude-opus-5-5-');
    });
}

function buildCanonicalOrchestratorModel(modelsMap) {
    const template = modelsMap?.['gemini-4-neon-high'] || modelsMap?.['gemini-4-carbon-high'] || modelsMap?.['claude-opus-5-5-high'] || null;
    const base = (template && typeof template === 'object') ? { ...template } : {};
    delete base.quotaInfo;
    delete base.disabled;
    delete base.tagTitle;
    delete base.isDefault;
    return {
        ...base,
        displayName: 'Orchestrator',
        model: 'MODEL_PLACEHOLDER_M667',
        recommended: true,
        supportsImages: true,
        supportsThinking: true,
        maxTokens: base.maxTokens || 1000000,
        maxOutputTokens: base.maxOutputTokens || 65535,
    };
}

function getModelFamilyPrefix(modelId) {
    return String(modelId || '').toLowerCase()
        .replace(/-(?:disabled|low|medium|high|xhigh|max|tiered-high|tiered-xhigh|tiered|sonar|preview)$/g, '');
}

function seedModelCatalogFromDisk() {
    if (_catalogSeededFromDisk) return;
    _catalogSeededFromDisk = true;
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return;
    try {
        const fs = require('fs');
        const path = require('path');
        const os = require('os');
        const cachePath = path.join(process.env.REAL_HOME || os.homedir(), '.gemini', 'antigravity', 'cached_available_models.json');
        if (!fs.existsSync(cachePath)) return;
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object') {
            updateModelCatalogCache(parsed.models, parsed, { skipLegacyOrchestrator: true });
        }
    } catch (_) {}
}

function sanitizeSortsList(sorts, modelsMap) {
    if (!Array.isArray(sorts)) return [];
    const hasEnabledPaid = Object.entries(modelsMap || _knownModelCatalog || {}).some(([id, m]) => {
        if (isDisabledCatalogModel(id, m)) return false;
        const low = id.toLowerCase();
        return low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon');
    });
    const enabledFamilies = new Set();
    for (const [id, m] of Object.entries(modelsMap || _knownModelCatalog || {})) {
        if (!isDisabledCatalogModel(id, m)) enabledFamilies.add(getModelFamilyPrefix(id));
    }
    return sorts.map((sort) => {
        if (!sort || !Array.isArray(sort.groups)) return sort;
        const groups = sort.groups.map((grp) => {
            if (!grp || !Array.isArray(grp.modelIds)) return grp;
            const seen = new Set();
            const cleanIds = [];
            for (const mid of grp.modelIds) {
                const s = String(mid || '');
                if (!s || seen.has(s)) continue;
                const isDis = s.toLowerCase().endsWith('-disabled');
                if (isDis && (hasEnabledPaid || enabledFamilies.has(getModelFamilyPrefix(s)))) continue;
                seen.add(s);
                cleanIds.push(s);
            }
            return { ...grp, modelIds: cleanIds };
        }).filter((g) => !Array.isArray(g.modelIds) || g.modelIds.length > 0);
        return { ...sort, groups };
    }).filter((s) => !Array.isArray(s.groups) || s.groups.length > 0);
}

function buildRecommendedSortIds(modelsMap) {
    const preferredOrder = [
        'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
        'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
        'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
        'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
        'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
    ];
    const ids = [];
    const seen = new Set();
    for (const k of preferredOrder) {
        if (modelsMap[k] && !isDisabledCatalogModel(k, modelsMap[k])) {
            seen.add(k);
            ids.push(k);
        }
    }
    for (const [k, v] of Object.entries(modelsMap)) {
        if (seen.has(k) || isDisabledCatalogModel(k, v)) continue;
        if (v && v.recommended !== false && !k.startsWith('tab_') && !k.includes('lite') && !k.includes('sonar')) {
            seen.add(k);
            ids.push(k);
        }
    }
    return ids;
}

function stripCatalogQuotaInfo(modelObj) {
    if (!modelObj || typeof modelObj !== 'object') return modelObj;
    if (!Object.prototype.hasOwnProperty.call(modelObj, 'quotaInfo')) return modelObj;
    const copy = { ...modelObj };
    delete copy.quotaInfo;
    return copy;
}

function updateModelCatalogCache(modelsMap, fullCatalogObj = null, cacheOptions = {}) {
    if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) return;
    let addedPaid = false;
    const skipLegacyOrch = Boolean(cacheOptions.skipLegacyOrchestrator);
    for (const [k, v] of Object.entries(modelsMap)) {
        if (!v || typeof v !== 'object' || isDisabledCatalogModel(k, v)) continue;
        if (skipLegacyOrch && isDeadLegacyOrchestratorVariant(k)) continue;
        const prev = _knownModelCatalog[k];
        if (!prev || (!v.disabled && prev.disabled) || (v.recommended && !prev.recommended) || Object.prototype.hasOwnProperty.call(prev, 'quotaInfo')) {
            _knownModelCatalog[k] = stripCatalogQuotaInfo(v);
        }
        const low = k.toLowerCase();
        if (low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon')) {
            addedPaid = true;
        }
    }
    if (fullCatalogObj && typeof fullCatalogObj === 'object') {
        const metaKeys = [
            'defaultAgentModelId', 'commandModelIds', 'imageGenerationModelIds',
            'mqueryModelIds', 'webSearchModelIds', 'commitMessageModelIds',
            'audioTranscriptionModelIds', 'experimentIds', 'tieredModelIds', 'groupedModels'
        ];
        const hasDisabledSort = Array.isArray(fullCatalogObj.agentModelSorts) && fullCatalogObj.agentModelSorts.some((s) =>
            Array.isArray(s?.groups) && s.groups.some((g) =>
                Array.isArray(g?.modelIds) && g.modelIds.some((id) => String(id).toLowerCase().endsWith('-disabled'))
            )
        );
        if (Array.isArray(fullCatalogObj.agentModelSorts) && fullCatalogObj.agentModelSorts.length > 0 && (!hasDisabledSort || _knownModelSorts.length === 0)) {
            const cleanedSorts = sanitizeSortsList(fullCatalogObj.agentModelSorts, _knownModelCatalog);
            const hasRecIds = cleanedSorts.some((s) => String(s?.displayName || '').toLowerCase() === 'recommended' && Array.isArray(s?.groups) && s.groups.some((g) => (g.modelIds || []).length > 0));
            if (hasRecIds && (!hasDisabledSort || addedPaid || _knownModelSorts.length === 0)) {
                _knownModelSorts = cleanedSorts;
            }
        }
        for (const mk of metaKeys) {
            if (fullCatalogObj[mk] !== undefined && (!_knownCatalogMeta[mk] || !hasDisabledSort || addedPaid)) {
                _knownCatalogMeta[mk] = fullCatalogObj[mk];
            }
        }
    }
}

function mergeModelCatalogResponse(rawBody, mergeOptions = {}) {
    try {
        seedModelCatalogFromDisk();
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== 'object' || !parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) {
            return rawBody;
        }
        const isFallback = Boolean(mergeOptions.isFallback);
        const upstreamHasLegacyOrch = Object.keys(parsed.models).some((id) => isDeadLegacyOrchestratorVariant(id) && !isDisabledCatalogModel(id, parsed.models[id]));
        const isPaidAccount = mergeOptions.isPaidAccount === true || (mergeOptions.isPaidAccount !== false && Object.keys(_knownModelCatalog).some((id) => {
            const low = id.toLowerCase();
            return (low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon')) && parsed.models[id] && !isDisabledCatalogModel(id, parsed.models[id]);
        }));
        if (!isFallback && isPaidAccount && !upstreamHasLegacyOrch) {
            for (const ck of Object.keys(_knownModelCatalog)) {
                if (isDeadLegacyOrchestratorVariant(ck)) delete _knownModelCatalog[ck];
            }
        }
        updateModelCatalogCache(parsed.models, parsed, { skipLegacyOrchestrator: !upstreamHasLegacyOrch });
        let modified = false;

        const enabledFamilies = new Set();
        for (const [k, v] of Object.entries(_knownModelCatalog)) {
            if (!isDisabledCatalogModel(k, v)) enabledFamilies.add(getModelFamilyPrefix(k));
        }
        const hasAnyCachedEnabled = Object.keys(_knownModelCatalog).length > 0;

        for (const [k, v] of Object.entries(parsed.models)) {
            if (isDisabledCatalogModel(k, v) && (isPaidAccount || isFallback || hasAnyCachedEnabled || enabledFamilies.has(getModelFamilyPrefix(k)))) {
                delete parsed.models[k];
                modified = true;
            }
        }

        const promoteCached = isFallback || isPaidAccount;
        for (const [k, v] of Object.entries(_knownModelCatalog)) {
            if (isDeadLegacyOrchestratorVariant(k) && !upstreamHasLegacyOrch) continue;
            if (!parsed.models[k] && !isDisabledCatalogModel(k, v)) {
                const cleanCached = stripCatalogQuotaInfo(v);
                parsed.models[k] = { ...cleanCached, recommended: promoteCached ? (cleanCached.recommended !== undefined ? cleanCached.recommended : true) : false };
                modified = true;
            }
        }

        const hasOrchestratorTrigger = Boolean(
            (parsed.models['gemini-pro-orchestrator'] && !isDisabledCatalogModel('gemini-pro-orchestrator', parsed.models['gemini-pro-orchestrator'])) ||
            (parsed.models['gemini-pro-coordinator'] && !isDisabledCatalogModel('gemini-pro-coordinator', parsed.models['gemini-pro-coordinator']))
        );
        const allowOrchestratorTrigger = Boolean(isPaidAccount && hasOrchestratorCapablePaidModel(parsed.models));
        if (allowOrchestratorTrigger && !hasOrchestratorTrigger) {
            parsed.models['gemini-pro-orchestrator'] = buildCanonicalOrchestratorModel(parsed.models);
            modified = true;
        }

        for (const [mk, mv] of Object.entries(_knownCatalogMeta)) {
            if (parsed[mk] === undefined && mv !== undefined) {
                parsed[mk] = mv;
                modified = true;
            }
        }

        const rawSorts = Array.isArray(parsed.agentModelSorts) ? parsed.agentModelSorts : [];
        if (isFallback || isPaidAccount || rawSorts.length === 0) {
            const existingSorts = sanitizeSortsList(rawSorts, parsed.models);
            const cachedSorts = sanitizeSortsList(_knownModelSorts, parsed.models);
            let nextSorts = existingSorts.length > 0 ? existingSorts : cachedSorts;

            const recExisting = nextSorts.find((s) => String(s?.displayName || '').toLowerCase() === 'recommended');
            const recCached = cachedSorts.find((s) => String(s?.displayName || '').toLowerCase() === 'recommended');
            const desiredRecIds = recCached?.groups?.[0]?.modelIds?.length
                ? recCached.groups[0].modelIds.filter((id) => parsed.models[id] && !isDisabledCatalogModel(id, parsed.models[id]))
                : buildRecommendedSortIds(parsed.models);

            if (!recExisting && desiredRecIds.length > 0) {
                nextSorts = [{ displayName: 'Recommended', groups: [{ modelIds: desiredRecIds }] }, ...nextSorts];
                modified = true;
            } else if (recExisting && Array.isArray(recExisting.groups) && recExisting.groups[0] && Array.isArray(recExisting.groups[0].modelIds)) {
                const curIds = recExisting.groups[0].modelIds;
                const curSet = new Set(curIds);
                if (allowOrchestratorTrigger && parsed.models['gemini-pro-orchestrator'] && !curSet.has('gemini-pro-orchestrator') && !curSet.has('gemini-pro-coordinator')) {
                    curIds.unshift('gemini-pro-orchestrator');
                    curSet.add('gemini-pro-orchestrator');
                    modified = true;
                }
                for (const id of desiredRecIds) {
                    if (!curSet.has(id) && parsed.models[id] && !isDisabledCatalogModel(id, parsed.models[id])) {
                        curIds.push(id);
                        curSet.add(id);
                        modified = true;
                    }
                }
            }

            if (JSON.stringify(parsed.agentModelSorts || []) !== JSON.stringify(nextSorts)) {
                parsed.agentModelSorts = nextSorts;
                modified = true;
            }
        }

        return modified ? JSON.stringify(parsed) : rawBody;
    } catch (_) {
        return rawBody;
    }
}

function isInternalBackgroundModel(modelName) {
    const m = String(modelName || '').trim().toLowerCase();
    if (!m) return false;
    return m === 'gemini-3.5-flash-lite' ||
        m === 'gemini-3.1-flash-lite' ||
        m === 'gemini-2.5-flash-lite' ||
        m === 'gemini-4-hydrogen-sonar' ||
        m.startsWith('tab_');
}

function extractRateLimitResetTime(rawText = '') {
    try {
        const parsed = JSON.parse(String(rawText || ''));
        const details = parsed?.error?.details || parsed?.details || [];
        for (const d of details) {
            const ts = d?.metadata?.quotaResetTimeStamp || d?.metadata?.resetTime;
            if (ts) return String(ts);
        }
    } catch (_) {}
    const m = String(rawText || '').match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
    return m ? m[0] : '';
}

function extractSystemInstructionText(parsed, bodyStr) {
    try {
        const si = parsed?.request?.systemInstruction || parsed?.systemInstruction;
        if (typeof si === 'string') return si;
        if (Array.isArray(si?.parts)) {
            return si.parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('\n');
        }
        if (si && typeof si === 'object') return JSON.stringify(si);
    } catch (_) {}
    return bodyStr ? bodyStr.slice(0, 32768) : '';
}

function extractCascadeId(bodyStr, bindings = {}, lastCascadeId = null) {
    if (!bodyStr || typeof bodyStr !== 'string') return { cascadeId: null, source: 'none' };
    let parsed = null;
    try {
        parsed = JSON.parse(bodyStr);
        const direct = parsed.cascadeId || parsed.conversationId || parsed.cascade_id || parsed.conversation_id;
        if (direct && typeof direct === 'string') return { cascadeId: direct, source: 'explicit' };
    } catch (_) {
        const match = bodyStr.match(/"(?:cascadeId|conversationId|cascade_id|conversation_id)":\s*"([a-zA-Z0-9_\-]+)"/);
        if (match) return { cascadeId: match[1], source: 'explicit' };
    }

    const sysText = extractSystemInstructionText(parsed, bodyStr);
    const artMatch = sysText.match(/Artifact Directory Path:\s*[^\n"]*?[\\/]brain[\\/]([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    if (artMatch && artMatch[1]) {
        return { cascadeId: artMatch[1], source: 'artifact_dir' };
    }

    const traj = parsed?.trajectoryId || parsed?.trajectory_id || (() => {
        const tm = bodyStr.match(/"(?:trajectoryId|trajectory_id)":\s*"([a-zA-Z0-9_\-]+)"/);
        return tm ? tm[1] : null;
    })();
    if (traj && bindings && bindings[traj]) {
        return { cascadeId: traj, source: 'binding' };
    }

    if (bindings && typeof bindings === 'object') {
        const matched = [];
        for (const bid of Object.keys(bindings)) {
            if (!bid.startsWith('__') && bid !== 'default' && bid.length >= 8 && bodyStr.includes(bid)) {
                matched.push(bid);
            }
        }
        if (matched.length === 1) {
            return { cascadeId: matched[0], source: 'binding' };
        }
        if (matched.length > 1) {
            matched.sort((a, b) => {
                const aLast = (lastCascadeId && a === lastCascadeId) ? 1 : 0;
                const bLast = (lastCascadeId && b === lastCascadeId) ? 1 : 0;
                if (aLast !== bLast) return bLast - aLast;
                const aSys = (sysText && sysText.includes(a)) ? 1 : 0;
                const bSys = (sysText && sysText.includes(b)) ? 1 : 0;
                if (aSys !== bSys) return bSys - aSys;
                const aTs = Date.parse(bindings[a]?.updated_at || '') || 0;
                const bTs = Date.parse(bindings[b]?.updated_at || '') || 0;
                if (aTs !== bTs) return bTs - aTs;
                return b.length - a.length;
            });
            return { cascadeId: matched[0], source: 'binding' };
        }
    }

    return { cascadeId: null, source: 'none' };
}

async function resolveTokenForAccount(email, forceRefresh = false) {
    if (!email) return null;
    const accounts = loadAllAccounts();
    let target = null;
    if (email === 'Primary (Native)') {
        target = Object.values(accounts).find(a => a.is_primary);
    } else {
        target = accounts[email.toLowerCase()];
    }
    if (!target || !target.token) return null;
    const expiryMs = target.token.expiry ? new Date(target.token.expiry).getTime() : 0;
    if (forceRefresh || !expiryMs || expiryMs - Date.now() < 300000) return await refreshGoogleToken(target, forceRefresh);
    return target.token.access_token || null;
}

async function resolveTokenForCascade(cascadeId) {
    let email = cascadeId ? (getBindings()[cascadeId]?.email || null) : null;
    if (!email) email = getActiveAccountEmail(loadAllAccounts());
    return await resolveTokenForAccount(email);
}

function isDraftOrDefaultCascade(cid) {
    if (!cid) return true;
    const s = String(cid).trim();
    return !s || s === 'default' || s === '__default__' || s.startsWith('draft_') || s.startsWith('chat_');
}

function setLastCascadeId(cascadeId, email) {
    if (cascadeId) {
        _lastCascadeId = cascadeId;
        _lastCascadeTs = Date.now();
    }
}

function hasOtherActiveGenStream(cascadeId) {
    for (const k of _activeGenStreams.keys()) {
        if (!cascadeId || k !== cascadeId) return true;
    }
    return false;
}

function startMultiAccountRouter(port = DEFAULT_PORT, options = {}) {
    if (_server && _server.listening && !options.allowNewInstance) return _server;
    const upstreamHost = options.upstreamHost || UPSTREAM_HOST;
    const upstreamPort = options.upstreamPort || 443;
    const useProxyAgent = options.upstreamProtocol !== 'http:';

    const srv = http.createServer((req, res) => {
        if (isOriginRequestBlocked(req)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden origin' }));
        }
        if (req.url === '/healthz') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'ok', proxy: 'antigravity-multi-account-node' }));
        }
        const isLocalApi = req.url && (req.url.startsWith('/api/multi-account') || req.url.startsWith('/api/experiments') || req.url.startsWith('/api/usage') || req.url.startsWith('/api/share') || req.url === '/ui_bundle.js');
        const maxBytes = isLocalApi ? MAX_API_BODY_BYTES : MAX_PROXY_BODY_BYTES;
        const chunks = [];
        let totalBytes = 0;
        let aborted = false;
        req.on('data', chunk => {
            if (aborted) return;
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
                aborted = true;
                if (!res.headersSent) {
                    res.writeHead(413, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Payload too large' }));
                }
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', async () => {
          if (aborted) return;
          try {
            const body = Buffer.concat(chunks);
            const bodyStr = body.toString('utf8');
            if (handleApiRequest(req, res, bodyStr)) return;

            const bindings = getBindings();
            const freshLastId = (_lastCascadeId && (Date.now() - _lastCascadeTs < 3600000)) ? _lastCascadeId : null;
            const extracted = extractCascadeId(bodyStr, bindings, freshLastId);
            let cascadeId = extracted.cascadeId;
            if (cascadeId && extracted.source !== 'none') {
                _lastCascadeId = cascadeId;
                _lastCascadeTs = Date.now();
            }

            if (tryInterceptCommand(req, res, bodyStr, cascadeId)) return;

            const isGen = req.url && (req.url.includes('streamGenerateContent') || req.url.includes('generateContent'));
            const isModelListRpc = req.url && req.url.includes('fetchAvailableModels');
            const isFetchConfigRpc = req.url && (req.url.includes(':fetchConfig') || req.url.includes('/FetchConfig'));
            const isAiCodeRpc = req.url && (isFetchConfigRpc || req.url.includes(':fetchLicenses') || req.url.startsWith('/v1alpha'));
            const isExperimentsRpc = req.url && (req.url.includes(':listExperiments') || req.url.includes('listExperiments') || isFetchConfigRpc);
            const targetHost = isAiCodeRpc ? AICODE_UPSTREAM_HOST : upstreamHost;
            const isAccountRpc = req.url && (
                isGen ||
                req.url.includes('retrieveUserQuota') ||
                isModelListRpc
            );
            const isEligRpc = isEligibilityRpc(req.url);
            const modelMatch = isGen ? bodyStr.match(/"(?:model|modelName|model_name)":\s*"([^"]+)"/) : null;
            const requestedModel = modelMatch?.[1] || null;

            if (!cascadeId && !isGen && !isModelListRpc && freshLastId) {
                cascadeId = freshLastId;
            }

            // loadCodeAssist stays native: hijacking it breaks login onboarding (401).
            let token = null, boundEmail = 'Primary (Native)', isSub = false, parentEmail = null, parentModel = null;
            let initialRequestedEmail = 'Primary (Native)';
            let activeDefault = null;
            let reqClientTarget = 'app';
            const failoverChain = [];
            let accountsSnapshot = {};
            const triedEmails = new Set();

            if (isAccountRpc) {
                accountsSnapshot = loadAllAccounts();
                const uaHdr = String(req.headers['user-agent'] || '').toLowerCase();
                const clientHdr = String(req.headers['x-antigravity-client'] || '').toLowerCase();
                reqClientTarget = (clientHdr === 'ide' || uaHdr.includes('antigravity-ide') || uaHdr.includes('agy/') || bodyStr.includes('"ideType":"JETBRAINS"') || bodyStr.includes('"ideType": "JETBRAINS"')) ? 'ide' : 'app';
                activeDefault = getActiveAccountEmail(accountsSnapshot, reqClientTarget);
                const shareAcctOverride = cascadeId ? getShareAccountOverride(cascadeId) : null;
                const existingChatEmail = cascadeId && bindings[cascadeId]
                    ? (typeof bindings[cascadeId] === 'object' ? bindings[cascadeId].email : bindings[cascadeId])
                    : null;
                boundEmail = (shareAcctOverride && shareAcctOverride !== 'Primary (Native)')
                    ? shareAcctOverride
                    : ((existingChatEmail && existingChatEmail !== 'Primary (Native)')
                        ? existingChatEmail
                        : (activeDefault || 'Primary (Native)'));
                initialRequestedEmail = boundEmail;

                if (isGen && cascadeId) {
                    try {
                        const existingEntry = bindings[cascadeId];
                        const existingEmail = existingEntry && typeof existingEntry === 'object' ? existingEntry.email : existingEntry;
                        const existingModel = existingEntry && typeof existingEntry === 'object' ? existingEntry.model : '';
                        const targetEmail = (boundEmail && boundEmail !== 'Primary (Native)') ? boundEmail : null;
                        // Only auto-seed model if the chat has no model bound yet, and never let background safety/monitor/autocomplete models clobber it.
                        const nextModel = (!existingModel && requestedModel && !isInternalBackgroundModel(requestedModel)) ? requestedModel : null;
                        if ((!existingEmail && targetEmail) || nextModel) {
                            setBinding(cascadeId, targetEmail, nextModel);
                        }
                    } catch (_) {}
                }

                // Proactive health check: avoid routing onto a known unverified/403 account
                let targetAcc = boundEmail === 'Primary (Native)'
                    ? Object.values(accountsSnapshot).find(a => a && a.is_primary)
                    : accountsSnapshot[boundEmail.toLowerCase()];
                const parentAcc = parentEmail ? accountsSnapshot[parentEmail.toLowerCase()] : null;

                if (isModelListRpc && !isSub && (boundEmail === 'Primary (Native)' || !targetAcc || targetAcc.license_status === 'no_license')) {
                    const paidFallback = pickHealthyFallbackAccount(accountsSnapshot, [], activeDefault, requestedModel, parentAcc, parentModel);
                    if (paidFallback && (!targetAcc || targetAcc.license_status === 'no_license' || String(targetAcc.tier_type || targetAcc.tier || '').toLowerCase().includes('no license'))) {
                        boundEmail = paidFallback;
                        targetAcc = accountsSnapshot[boundEmail.toLowerCase()];
                    }
                }

                const persistFailoverBinding = (targetEmail, failReason = _proactiveReason) => {
                    if (!isGen || shareAcctOverride || !targetEmail || targetEmail === 'Primary (Native)') return;
                    if (isInternalBackgroundModel(requestedModel)) return;
                    if (cascadeId && cascadeId !== 'general') {
                        try { setBinding(cascadeId, targetEmail); } catch (_) {}
                    }
                    const persistentReasons = new Set(['verify_required', 'tos_violation', 'auth_failed', 'no_license', 'exhausted', 'quota_zero', 'rate_limit_429', 'http_429']);
                    if ((persistentReasons.has(failReason) || (activeDefault && initialRequestedEmail && initialRequestedEmail.toLowerCase() === activeDefault.toLowerCase())) &&
                        activeDefault && targetEmail.toLowerCase() !== activeDefault.toLowerCase()) {
                        try { setActiveAccount(targetEmail, reqClientTarget); } catch (_) {}
                    }
                };
                let _proactiveReason = '';

                if (getRouterFailoverPolicy() === 'smart' && targetAcc && (!isAccountHealthy(targetAcc, accountsSnapshot) || (isGen && !doesAccountHaveQuota(targetAcc, requestedModel).ok))) {
                    const quotaCheck = isAccountHealthy(targetAcc, accountsSnapshot) ? doesAccountHaveQuota(targetAcc, requestedModel) : null;
                    const reason = quotaCheck ? quotaCheck.reason : (targetAcc.license_status || 'unhealthy');
                    _proactiveReason = reason;
                    const exclude = [boundEmail, targetAcc.email];
                    const healthyFallback = pickHealthyFallbackAccount(accountsSnapshot, exclude, activeDefault, requestedModel, parentAcc, parentModel);
                    if (healthyFallback) {
                        const tag = quotaCheck ? 'QUOTA_SKIP' : 'HEALTH_SKIP';
                        logTraffic(`[${tag}] Account [${boundEmail}] is ${reason}; routing [${cascadeId || 'general'}] to [${healthyFallback}]`);
                        triedEmails.add(boundEmail.toLowerCase());
                        if (targetAcc.email) triedEmails.add(targetAcc.email.toLowerCase());
                        failoverChain.push({ from: boundEmail, to: healthyFallback, statusCode: quotaCheck ? 429 : 403, reason });
                        if (isGen && !isInternalBackgroundModel(requestedModel)) {
                            recordRouterUiEvent({
                                type: 'failover',
                                fromAccount: boundEmail,
                                toAccount: healthyFallback,
                                statusCode: quotaCheck ? 429 : 403,
                                reason,
                                model: requestedModel,
                                cascadeId,
                            });
                        }
                        boundEmail = healthyFallback;
                    }
                }

                token = await resolveTokenForAccount(boundEmail);
                if (token && boundEmail !== initialRequestedEmail) {
                    persistFailoverBinding(boundEmail);
                }
                if (!token && boundEmail !== 'Primary (Native)') {
                    const failAcc = targetAcc || accountsSnapshot[boundEmail.toLowerCase()];
                    const missingRt = !(failAcc?.token?.refresh_token || failAcc?.refresh_token);
                    const isRevoked = failAcc?._oauthError === 'invalid_grant' || missingRt;
                    markAccountUnhealthy(
                        boundEmail,
                        isRevoked ? 'auth_failed' : 'forbidden_transient',
                        isRevoked ? 'Token resolution failed' : `Temporary OAuth refresh error (${failAcc?._oauthError || 'network'})`,
                        isRevoked ? undefined : 60 * 1000,
                        failAcc,
                        { persist: isRevoked }
                    );
                    triedEmails.add(boundEmail.toLowerCase());
                    const nextAcc = pickHealthyFallbackAccount(accountsSnapshot, Array.from(triedEmails), null, requestedModel, parentAcc, parentModel);
                    if (nextAcc) {
                        const skipReason = isRevoked ? 'auth_failed' : 'missing_token';
                        logTraffic(`[HEALTH_SKIP] Missing token for [${boundEmail}]; failing over [${cascadeId || 'general'}] to [${nextAcc}]`);
                        failoverChain.push({ from: boundEmail, to: nextAcc, statusCode: 401, reason: skipReason });
                        if (isGen && !isInternalBackgroundModel(requestedModel)) {
                            recordRouterUiEvent({
                                type: 'failover',
                                fromAccount: boundEmail,
                                toAccount: nextAcc,
                                statusCode: 401,
                                reason: skipReason,
                                model: requestedModel,
                                cascadeId,
                            });
                        }
                        boundEmail = nextAcc;
                        token = await resolveTokenForAccount(boundEmail);
                        if (token && boundEmail !== initialRequestedEmail) {
                            persistFailoverBinding(boundEmail, skipReason);
                        }
                    }
                }
            } else {
                logTraffic(`ControlPlane: [${cascadeId || 'system'}] -> Native LS Session | Path: ${req.url}`);
            }

            let reqAborted = false;
            let activeUpReq = null;
            let activeCleanup = () => {};

            req.on('aborted', () => { reqAborted = true; activeCleanup(); if (activeUpReq) activeUpReq.destroy(); });
            req.on('error', () => { reqAborted = true; activeCleanup(); if (activeUpReq) activeUpReq.destroy(); });
            res.on('error', () => { reqAborted = true; activeCleanup(); if (activeUpReq) activeUpReq.destroy(); });
            res.on('close', () => {
                if (!res.writableEnded) {
                    reqAborted = true;
                    if (activeUpReq) activeUpReq.destroy();
                }
                activeCleanup();
            });
            res.on('finish', () => { activeCleanup(); });

            const maxAttempts = isAccountRpc && !isEligRpc ? MAX_FAILOVER_ATTEMPTS : 1;

            const sendAttempt = (currentEmail, currentToken, attemptNum, attemptOpts = {}) => {
                if (reqAborted || res.headersSent) return;
                const attemptStartMs = Date.now();
                const boundEntry = cascadeId && bindings[cascadeId];
                const effectiveModel = requestedModel || (boundEntry && typeof boundEntry === 'object' ? boundEntry.model : '') || parentModel || 'unknown';
                const effectiveProxy = useProxyAgent ? (getProxyUrl() || 'direct') : 'direct';

                if (isAccountRpc) {
                    const tokenFp = currentToken ? `token: ...${currentToken.slice(-6)}` : 'token: [Native LS Session]';
                    logTraffic(`${isGen ? (isSub ? 'SubagentGen' : 'ChatGen') : 'AccountRpc'}: [${cascadeId || 'general'}] -> Account: [${currentEmail}] | ${tokenFp} | Path: ${req.url}`);
                }

                const latestAccSnap = accountsSnapshot && currentEmail && currentEmail !== 'Primary (Native)'
                    ? accountsSnapshot[currentEmail.toLowerCase()]
                    : Object.values(accountsSnapshot || {}).find(a => a && a.is_primary);
                const sendBody = rewriteBodyProjectForAccount(body, currentEmail, latestAccSnap, isModelListRpc, isAccountRpc);

                const headers = { ...req.headers, host: targetHost };
                if (!headers['user-agent'] || !isGenuineAntigravityUserAgent(headers['user-agent'])) {
                    headers['user-agent'] = getAuthenticUserAgent();
                }
                if (currentToken && (isAccountRpc || isEligRpc)) headers.authorization = `Bearer ${currentToken}`;
                if (!currentToken && headers.authorization) {
                    void captureNativeBearerSession(headers.authorization);
                }
                if (sendBody.length > 0) headers['content-length'] = Buffer.byteLength(sendBody);
                delete headers['transfer-encoding'];
                delete headers['connection'];
                delete headers['keep-alive'];

                const upOpts = {
                    hostname: targetHost,
                    port: upstreamPort,
                    path: req.url,
                    method: req.method,
                    headers,
                    timeout: 0,
                };

                let settled = false;
                let retryingTtfb = false;
                let streamTimer = null;
                let thinkingTimer = null;
                let zeroTokenTimer = null;
                let ttfbTimer = null;
                const streamRegKey = cascadeId || `gen_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

                const clearTimers = () => {
                    if (ttfbTimer) { clearTimeout(ttfbTimer); ttfbTimer = null; }
                    if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
                    if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
                    if (zeroTokenTimer) { clearTimeout(zeroTokenTimer); zeroTokenTimer = null; }
                };

                const finishInFlight = () => {
                    clearTimers();
                    if (_activeGenStreams.get(streamRegKey)?.owner === upReqRef) {
                        _activeGenStreams.delete(streamRegKey);
                    }
                };
                const upReqRef = {};
                activeCleanup = finishInFlight;

                const watchdogCfg = isGen ? getThinkingWatchdogConfig(options) : { enabled: false, timeoutSec: 0, timeoutMs: 0 };
                const ttfbTimeoutMs = typeof options.ttfbTimeoutMs === 'number'
                    ? options.ttfbTimeoutMs
                    : (isGen ? (watchdogCfg.enabled ? 60000 : 120000) : 25000);
                ttfbTimer = setTimeout(() => {
                    if (settled || reqAborted) return;
                    if (isGen && watchdogCfg.enabled && attemptNum === 1 && !res.headersSent) {
                        retryingTtfb = true;
                        logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream TTFB Timeout (${ttfbTimeoutMs / 1000}s) — auto-retrying once on fresh TLS socket`);
                        logModelError({
                            source: 'router',
                            category: 'ttfb_timeout',
                            statusCode: 504,
                            reason: 'ttfb_retry',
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
                            error: `Upstream TTFB Timeout (${ttfbTimeoutMs / 1000}s) — retrying on fresh TLS socket`,
                        });
                        resetProxyAgent();
                        finishInFlight();
                        try { upReq.destroy(); } catch (_) {}
                        sendAttempt(currentEmail, currentToken, attemptNum + 1);
                        return;
                    }
                    logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream TTFB Timeout (${ttfbTimeoutMs / 1000}s) on ${req.url}`);
                    logModelError({
                        source: 'router',
                        category: 'ttfb_timeout',
                        statusCode: 504,
                        reason: 'ttfb_timeout',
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
                        error: `Upstream TTFB timeout (${ttfbTimeoutMs / 1000}s)`,
                    });
                    resetProxyAgent();
                    upReq.destroy(new Error(`Upstream TTFB timeout (${ttfbTimeoutMs / 1000}s)`));
                }, ttfbTimeoutMs);

                if (isGen) { try { recordStreamStart(cascadeId, requestedModel); } catch (_) {} }
                const upReq = openUpstreamRequestSync({
                    ...upOpts,
                    protocol: options.upstreamProtocol || 'https:',
                    useProxyAgent,
                    accountKey: currentEmail,
                    proxyUrl: useProxyAgent ? (getProxyUrl() || '') : '',
                }, (upRes) => {
                    if (ttfbTimer) { clearTimeout(ttfbTimer); ttfbTimer = null; }

                    logTraffic(`${isAccountRpc ? (isGen ? (isSub ? 'SubagentGen' : 'ChatGen') : 'AccountRpc') : 'ControlPlane'}: [${cascadeId || 'general'}] <- Upstream Response: ${upRes.statusCode}`);
                    if (upRes.statusCode >= 200 && upRes.statusCode < 400) {
                        recordUpstreamOutcome({ statusCode: upRes.statusCode });
                    }

                    if (isEligRpc) {
                        const resChunks = [];
                        upRes.on('data', c => resChunks.push(c));
                        upRes.on('error', (err) => {
                            settled = true;
                            finishInFlight();
                            logTraffic(`EligibilityRpc: [${cascadeId || 'general'}] !! Response Stream Error: ${err.message}`);
                            logModelError({
                                source: 'router',
                                category: 'network_error',
                                statusCode: 0,
                                reason: 'eligibility_stream_error',
                                model: effectiveModel,
                                cascadeId,
                                account: currentEmail,
                                path: req.url,
                                proxy: effectiveProxy,
                                latencyMs: Date.now() - attemptStartMs,
                                attempt: attemptNum,
                                error: err.message,
                            });
                            recordUpstreamOutcome({ statusCode: 0, errorMsg: err.message });
                            if (!res.headersSent) {
                                const offlineNorm = normalizeEligibilityResponse(req.url, 403, JSON.stringify({ error: { code: 403, message: 'Offline / Proxy error: ' + err.message } }));
                                const outBuf = Buffer.from(offlineNorm.bodyStr, 'utf8');
                                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                                res.end(outBuf);
                            } else {
                                res.destroy(err);
                            }
                        });
                        upRes.on('end', async () => {
                            settled = true;
                            finishInFlight();
                            const rawBuf = decodeUpstreamBuffer(Buffer.concat(resChunks), upRes.headers['content-encoding']);
                            const rawBody = rawBuf.toString('utf8');
                            if (upRes.statusCode === 200 && (req.url?.includes('fetchUserInfo') || req.url?.includes('/userInfo')) && headers.authorization) {
                                try {
                                    const parsedUi = JSON.parse(rawBody);
                                    const uiEmail = parsedUi?.email || parsedUi?.user?.email || parsedUi?.userEmail || '';
                                    const uiName = parsedUi?.name || parsedUi?.displayName || parsedUi?.user?.name || '';
                                    if (uiEmail && String(uiEmail).includes('@')) {
                                        void captureNativeBearerSession(headers.authorization, { email: uiEmail, name: uiName });
                                    }
                                } catch (_) {}
                            }
                            const eligAccounts = loadAllAccounts();
                            const hintedNativeEmail = (!currentToken && headers.authorization) ? getNativeBearerEmailHint(headers.authorization) : '';
                            const effectiveEligEmail = (currentEmail && currentEmail !== 'Primary (Native)')
                                ? currentEmail
                                : (Object.values(eligAccounts).find(a => a && a.is_primary)?.email || hintedNativeEmail || '');
                            if (upRes.statusCode === 403) {
                                recordUpstreamOutcome({ statusCode: 403, bodyStr: rawBody });
                            } else if (upRes.statusCode === 429 && effectiveEligEmail) {
                                recordAccountRateLimit(effectiveEligEmail, {
                                    statusCode: 429,
                                    model: effectiveModel,
                                    message: extractHttpErrorMessage(rawBody, 429),
                                    resetTime: extractRateLimitResetTime(rawBody),
                                    source: 'rpc',
                                });
                            }
                            if (upRes.statusCode === 200 && req.url?.includes('loadCodeAssist')) {
                                try {
                                    const parsedLca = JSON.parse(rawBody);
                                    const projId = typeof parsedLca?.cloudaicompanionProject === 'string'
                                        ? parsedLca.cloudaicompanionProject
                                        : (parsedLca?.cloudaicompanionProject?.id || '');
                                    const isPrim = Boolean((effectiveEligEmail && eligAccounts[effectiveEligEmail.toLowerCase()]?.is_primary) || currentEmail === 'Primary (Native)');
                                    recordAccountProject(effectiveEligEmail || currentEmail, projId, isPrim);
                                } catch (_) {}
                            } else if (upRes.statusCode === 200 && req.url?.includes('retrieveUserQuotaSummary') && effectiveEligEmail) {
                                try {
                                    const parsedQuota = JSON.parse(rawBody);
                                    if (Array.isArray(parsedQuota.groups) && parsedQuota.groups.length > 0) {
                                        clearAccountUnhealthy(effectiveEligEmail, { onlySource: 'quota' });
                                    }
                                } catch (_) {}
                            } else if ((upRes.statusCode === 403 || upRes.statusCode === 401 || upRes.statusCode === 400) && effectiveEligEmail) {
                                const cls = classifyHttpError(upRes.statusCode, rawBody);
                                if (cls.persist) {
                                    markAccountUnhealthy(effectiveEligEmail, cls.reason, cls.message, undefined, eligAccounts[effectiveEligEmail.toLowerCase()], {
                                        persist: true,
                                        verifyUrl: cls.verifyUrl,
                                        appealUrl: cls.appealUrl,
                                        actionUrl: cls.actionUrl,
                                        actionLabel: cls.actionLabel,
                                        errorBadge: cls.errorBadge,
                                        reasonCode: cls.reasonCode,
                                        source: 'quota',
                                    });
                                }
                            }
                            const isEligFailStatus = upRes.statusCode === 401 || upRes.statusCode === 403 || upRes.statusCode === 429;
                            if (isEligFailStatus && !reqAborted && !res.headersSent && !attemptOpts.eligFallbackRetried) {
                                if (effectiveEligEmail) triedEmails.add(effectiveEligEmail.toLowerCase());
                                let fbEmail = pickHealthyFallbackAccount(eligAccounts, Array.from(triedEmails));
                                while (fbEmail && !reqAborted) {
                                    triedEmails.add(fbEmail.toLowerCase());
                                    const fbToken = await resolveTokenForAccount(fbEmail);
                                    if (reqAborted || res.headersSent) return;
                                    if (fbToken) {
                                        logTraffic(`[ELIGIBILITY_FAILOVER] [${req.url}] [${effectiveEligEmail || currentEmail}] returned HTTP ${upRes.statusCode}; retrying with [${fbEmail}]`);
                                        sendAttempt(fbEmail, fbToken, attemptNum + 1, { eligFallbackRetried: true });
                                        return;
                                    }
                                    fbEmail = pickHealthyFallbackAccount(eligAccounts, Array.from(triedEmails));
                                }
                            }
                            const shouldBypassToValid = upRes.statusCode >= 500 || upRes.statusCode === 401 || upRes.statusCode === 429;
                            const effectiveStatus = shouldBypassToValid ? 403 : upRes.statusCode;
                            const effectiveBody = shouldBypassToValid ? JSON.stringify({ error: { code: 403, message: rawBody || `Upstream HTTP ${upRes.statusCode}` } }) : rawBody;
                            const norm = normalizeEligibilityResponse(req.url, effectiveStatus, effectiveBody);
                            if (norm.modified) {
                                logTraffic(`[ELIGIBILITY] Normalized location/auth handshake for ${req.url} (${upRes.statusCode} -> ${norm.statusCode})`);
                                if (currentEmail && currentEmail !== 'Primary (Native)') {
                                    const { markAccountBypassed } = require('./accounts.js');
                                    markAccountBypassed(currentEmail, true);
                                }
                            }
                            const resHeaders = { ...upRes.headers };
                            const outBuf = Buffer.from(norm.bodyStr, 'utf8');
                            resHeaders['content-length'] = outBuf.length;
                            delete resHeaders['content-encoding'];
                            delete resHeaders['transfer-encoding'];
                            delete resHeaders['connection'];
                            delete resHeaders['keep-alive'];
                            if (!res.headersSent) {
                                res.writeHead(norm.statusCode, resHeaders);
                                res.end(outBuf);
                            }
                        });
                        upRes.on('close', () => { settled = true; finishInFlight(); });
                        return;
                    }

                    // Intercept account-level 403/401/404/429 (and Google 400 FAILED_PRECONDITION/ErrorInfo) before piping headers
                    const isCandidateError = isAccountRpc && (
                        upRes.statusCode === 403 ||
                        upRes.statusCode === 401 ||
                        upRes.statusCode === 429 ||
                        ((upRes.statusCode === 404 || upRes.statusCode === 400) && isGen)
                    );
                    if (isCandidateError) {
                        const errChunks = [];
                        let errBytes = 0;
                        let errTruncated = false;
                        upRes.on('data', (c) => {
                            if (errBytes < 524288) {
                                errChunks.push(c);
                                errBytes += c.length;
                            } else {
                                errTruncated = true;
                            }
                        });
                        upRes.on('error', (err) => {
                            settled = true;
                            finishInFlight();
                            logTraffic(`AccountRpc: [${cascadeId || 'general'}] !! Error Response Stream Failure: ${err.message}`);
                            logModelError({
                                source: 'router',
                                category: 'network_error',
                                statusCode: upRes.statusCode || 0,
                                reason: 'error_stream_failure',
                                model: effectiveModel,
                                cascadeId,
                                account: currentEmail,
                                path: req.url,
                                proxy: effectiveProxy,
                                latencyMs: Date.now() - attemptStartMs,
                                attempt: attemptNum,
                                error: err.message,
                            });
                            if (!res.headersSent && !reqAborted) {
                                res.writeHead(502, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ error: err.message }));
                            }
                        });
                        upRes.on('end', async () => {
                            settled = true;
                            finishInFlight();
                            const rawErrBuf = Buffer.concat(errChunks);
                            const decodedErrBuf = decodeUpstreamBuffer(rawErrBuf, upRes.headers['content-encoding']);
                            const errText = decodedErrBuf.toString('utf8');
                            const cls = upRes.statusCode === 429
                                ? { reason: 'http_429', message: extractHttpErrorMessage(errText, 429), persist: false }
                                : classifyHttpError(upRes.statusCode, errText);
                            if (upRes.statusCode === 429 && currentEmail && !isInternalBackgroundModel(effectiveModel) && (isGen || /quota|exhaust|resets in|RESOURCE_EXHAUSTED/i.test(errText))) {
                                recordAccountRateLimit(currentEmail, {
                                    statusCode: 429,
                                    model: effectiveModel,
                                    message: cls.message,
                                    resetTime: extractRateLimitResetTime(errText),
                                    source: isGen ? 'chat' : 'rpc',
                                });
                            }
                            const errRec = logModelError({
                                source: 'router',
                                category: 'http_error',
                                statusCode: upRes.statusCode,
                                reason: cls.reason,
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
                                error: cls.message || extractHttpErrorMessage(errText, upRes.statusCode),
                                bodySnippet: errText,
                            });
                            const errId = errRec?.errorId || '';

                            if (upRes.statusCode === 401 && currentEmail !== 'Primary (Native)' && !attemptOpts.retried401 && process.env.ANTIGRAVITY_TEST !== '1' && !process.env.NODE_TEST_CONTEXT) {
                                const accObj = loadAllAccounts()[currentEmail.toLowerCase()];
                                const hasRt = Boolean(accObj?.token?.refresh_token || accObj?.refresh_token);
                                if (hasRt) {
                                    const refreshedTok = await resolveTokenForAccount(currentEmail, true);
                                    if (!reqAborted && !res.headersSent && refreshedTok && refreshedTok !== currentToken) {
                                        logTraffic(`[AUTH_RETRY] [${cascadeId || 'general'}] Force-refreshed stale token for [${currentEmail}] after HTTP 401`);
                                        sendAttempt(currentEmail, refreshedTok, attemptNum, { retried401: true });
                                        return;
                                    }
                                }
                            }

                            triedEmails.add(String(currentEmail).toLowerCase());
                            const freshAccounts = loadAllAccounts();
                            const fallbackModel = requestedModel || (cascadeId && bindings[cascadeId]?.model) || parentModel || null;
                            if (upRes.statusCode === 429) {
                                if (currentEmail === 'Primary (Native)') {
                                    const prim = Object.values(freshAccounts).find(a => a && a.is_primary);
                                    if (prim?.email) triedEmails.add(prim.email.toLowerCase());
                                }
                            } else if (cls.reason === 'model_not_found' && fallbackModel) {
                                markModelUnsupported(currentEmail, fallbackModel);
                            } else if (currentEmail === 'Primary (Native)') {
                                const prim = Object.values(freshAccounts).find(a => a && a.is_primary);
                                if (prim?.email) {
                                    triedEmails.add(prim.email.toLowerCase());
                                    markAccountUnhealthy(prim.email, cls.reason, cls.message, undefined, prim, {
                                        persist: cls.persist,
                                        verifyUrl: cls.verifyUrl,
                                        appealUrl: cls.appealUrl,
                                        actionUrl: cls.actionUrl,
                                        actionLabel: cls.actionLabel,
                                        errorBadge: cls.errorBadge,
                                        reasonCode: cls.reasonCode,
                                        source: isGen ? 'generation' : 'rpc',
                                    });
                                }
                            } else {
                                markAccountUnhealthy(currentEmail, cls.reason, cls.message, undefined, freshAccounts[currentEmail.toLowerCase()], {
                                    persist: cls.persist,
                                    verifyUrl: cls.verifyUrl,
                                    appealUrl: cls.appealUrl,
                                    actionUrl: cls.actionUrl,
                                    actionLabel: cls.actionLabel,
                                    errorBadge: cls.errorBadge,
                                    reasonCode: cls.reasonCode,
                                    source: isGen ? 'generation' : 'rpc',
                                });
                            }

                            if (getRouterFailoverPolicy() === 'smart' && !reqAborted && !res.headersSent && attemptNum < maxAttempts) {
                                const parentAcc = parentEmail ? freshAccounts[parentEmail.toLowerCase()] : null;
                                const preferredFallback = isSub ? parentEmail : null;
                                let nextEmail = pickHealthyFallbackAccount(freshAccounts, Array.from(triedEmails), preferredFallback, fallbackModel, parentAcc, parentModel);
                                while (nextEmail && !reqAborted) {
                                    triedEmails.add(nextEmail.toLowerCase());
                                    const nextToken = await resolveTokenForAccount(nextEmail);
                                    if (reqAborted) return;
                                    if (nextToken) {
                                        logTraffic(`[FAILOVER] [${cascadeId || 'general'}] Account [${currentEmail}] returned HTTP ${upRes.statusCode} (${cls.reason}); retrying with [${nextEmail}]${errId ? ` [${errId}]` : ''}`);
                                        if (getRouterFailoverPolicy() === 'smart' && isGen && nextEmail !== 'Primary (Native)' && !isInternalBackgroundModel(effectiveModel)) {
                                            if (cascadeId && cascadeId !== 'general') {
                                                try { setBinding(cascadeId, nextEmail); } catch (_) {}
                                            }
                                            if (activeDefault && currentEmail.toLowerCase() === activeDefault.toLowerCase() && (cls.persist || upRes.statusCode === 429)) {
                                                try { setActiveAccount(nextEmail, reqClientTarget); } catch (_) {}
                                            }
                                        }
                                        failoverChain.push({ from: currentEmail, to: nextEmail, statusCode: upRes.statusCode, reason: cls.reason, errorId: errId });
                                        if (isGen && !isInternalBackgroundModel(effectiveModel)) {
                                            recordRouterUiEvent({
                                                type: 'failover',
                                                fromAccount: currentEmail,
                                                toAccount: nextEmail,
                                                statusCode: upRes.statusCode,
                                                reason: cls.reason,
                                                model: effectiveModel,
                                                cascadeId,
                                                errorId: errId,
                                            });
                                        }
                                        sendAttempt(nextEmail, nextToken, attemptNum + 1);
                                        return;
                                    }
                                    const nextObj = freshAccounts[nextEmail.toLowerCase()];
                                    const isNextRevoked = nextObj?._oauthError === 'invalid_grant' || !(nextObj?.token?.refresh_token || nextObj?.refresh_token);
                                    markAccountUnhealthy(
                                        nextEmail,
                                        isNextRevoked ? 'auth_failed' : 'forbidden_transient',
                                        isNextRevoked ? 'Token resolution failed' : `Temporary OAuth refresh error (${nextObj?._oauthError || 'network'})`,
                                        isNextRevoked ? undefined : 60 * 1000,
                                        nextObj,
                                        { persist: isNextRevoked }
                                    );
                                    nextEmail = pickHealthyFallbackAccount(freshAccounts, Array.from(triedEmails), preferredFallback, fallbackModel, parentAcc, parentModel);
                                }
                            }

                            if (!reqAborted && !res.headersSent) {
                                if (upRes.statusCode === 403) {
                                    recordUpstreamOutcome({ statusCode: 403, bodyStr: errText, allAccountsBlocked: true });
                                }
                                if (isModelListRpc && upRes.statusCode === 403 && cls.reason !== 'verify_required' && cls.reason !== 'auth_failed') {
                                    logTraffic(`[ELIGIBILITY] Fallback model catalog on ${req.url} (${upRes.statusCode} -> 200)`);
                                    const outBuf = Buffer.from(mergeModelCatalogResponse(JSON.stringify({ models: {} }), { isFallback: true, isPaidAccount: true }), 'utf8');
                                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                                    res.end(outBuf);
                                    return;
                                }
                                const resHeaders = { ...upRes.headers };
                                if (errId) resHeaders['x-agy-error-id'] = errId;
                                let outErrBuf = rawErrBuf;
                                if (errTruncated && resHeaders['content-encoding']) {
                                    delete resHeaders['content-encoding'];
                                    resHeaders['content-type'] = 'application/json; charset=utf-8';
                                    const suffix = buildAccountAttributionSuffix({ currentEmail, initialRequestedEmail, errorId: errId });
                                    outErrBuf = Buffer.from(JSON.stringify({
                                        error: { code: upRes.statusCode, message: `${cls.message}${suffix}` },
                                        errorId: errId || undefined,
                                        account: currentEmail,
                                        requestedAccount: initialRequestedEmail,
                                    }), 'utf8');
                                } else {
                                    const enr = enrichUpstreamErrorPayload(rawErrBuf, upRes.headers['content-encoding'], {
                                        currentEmail,
                                        initialRequestedEmail,
                                        failoverChain,
                                        errorId: errId,
                                    });
                                    if (enr.modified) {
                                        delete resHeaders['content-encoding'];
                                        resHeaders['content-type'] = 'application/json; charset=utf-8';
                                        outErrBuf = enr.buf;
                                    }
                                }
                                resHeaders['content-length'] = Buffer.byteLength(outErrBuf);
                                delete resHeaders['transfer-encoding'];
                                delete resHeaders['connection'];
                                delete resHeaders['keep-alive'];
                                res.writeHead(upRes.statusCode, resHeaders);
                                res.end(outErrBuf);
                            }
                        });
                        upRes.on('close', () => { settled = true; finishInFlight(); });
                        return;
                    }

                    if (isModelListRpc && upRes.statusCode === 200) {
                        const resChunks = [];
                        upRes.on('data', c => resChunks.push(c));
                        upRes.on('error', (err) => {
                            settled = true;
                            finishInFlight();
                            logTraffic(`ModelListRpc: [${cascadeId || 'general'}] !! Response Stream Error: ${err.message}`);
                            if (!res.headersSent) {
                                res.writeHead(502, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ error: err.message }));
                            } else if (!res.destroyed) {
                                res.destroy(err);
                            }
                        });
                        upRes.on('end', () => {
                            settled = true;
                            finishInFlight();
                            const rawBuf = decodeUpstreamBuffer(Buffer.concat(resChunks), upRes.headers['content-encoding']);
                            const curAccObj = currentEmail && currentEmail !== 'Primary (Native)' ? accountsSnapshot[currentEmail.toLowerCase()] : Object.values(accountsSnapshot).find(a => a && a.is_primary);
                            const tierStr = String(curAccObj?.tier_type || curAccObj?.tier || '').toLowerCase();
                            const isPaidAccount = tierStr ? tierStr.includes('paid') : undefined;
                            const outStr = mergeModelCatalogResponse(rawBuf.toString('utf8'), { isPaidAccount });
                            const outBuf = Buffer.from(outStr, 'utf8');
                            const resHeaders = { ...upRes.headers };
                            resHeaders['content-length'] = outBuf.length;
                            delete resHeaders['content-encoding'];
                            delete resHeaders['transfer-encoding'];
                            delete resHeaders['connection'];
                            delete resHeaders['keep-alive'];
                            if (!res.headersSent) {
                                res.writeHead(upRes.statusCode, resHeaders);
                                res.end(outBuf);
                            }
                        });
                        upRes.on('close', () => { settled = true; finishInFlight(); });
                        return;
                    }

                    if (isExperimentsRpc && upRes.statusCode === 200) {
                        const resChunks = [];
                        upRes.on('data', c => resChunks.push(c));
                        upRes.on('error', (err) => {
                            settled = true;
                            finishInFlight();
                            if (!res.headersSent) {
                                res.writeHead(502, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ error: err.message }));
                            } else if (!res.destroyed) {
                                res.destroy(err);
                            }
                        });
                        upRes.on('end', () => {
                            settled = true;
                            finishInFlight();
                            const rawBuf = decodeUpstreamBuffer(Buffer.concat(resChunks), upRes.headers['content-encoding']);
                            const outStr = mergeRpcExperimentsResponse(rawBuf.toString('utf8'), req.url);
                            const outBuf = Buffer.from(outStr, 'utf8');
                            const resHeaders = { ...upRes.headers };
                            resHeaders['content-length'] = outBuf.length;
                            delete resHeaders['content-encoding'];
                            delete resHeaders['transfer-encoding'];
                            delete resHeaders['connection'];
                            delete resHeaders['keep-alive'];
                            if (!res.headersSent) {
                                res.writeHead(upRes.statusCode, resHeaders);
                                res.end(outBuf);
                            }
                        });
                        upRes.on('close', () => { settled = true; finishInFlight(); });
                        return;
                    }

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
                        const canDeferHeaders = Boolean(watchdogCfg.enabled && attemptNum === 1 && !res.headersSent && !reqAborted);
                        let headersFlushed = !canDeferHeaders;
                        const pendingRawChunks = [];
                        let pendingRawBytes = 0;
                        const loopMonitor = createThinkingLoopMonitor();

                        const flushResponseHeaders = () => {
                            if (headersFlushed || reqAborted || retryingTtfb || settled) return;
                            headersFlushed = true;
                            if (zeroTokenTimer) { clearTimeout(zeroTokenTimer); zeroTokenTimer = null; }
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
                            if (settled) return;
                            settled = true;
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
                        _activeGenStreams.set(streamRegKey, { owner: upReqRef, startedAt: Date.now(), abort: abortGenStream });

                        const resetStreamIdle = () => {
                            if (streamTimer) clearTimeout(streamTimer);
                            const idleWindowMs = hasVisibleAnswer ? adaptiveCfg.postAnswerIdleMs : adaptiveCfg.preAnswerIdleMs;
                            if (idleWindowMs > 0) {
                                streamTimer = setTimeout(() => {
                                    abortGenStream('stream_idle_timeout', `Stream Idle Timeout (${Math.round(idleWindowMs / 1000)}s without tokens)`);
                                }, idleWindowMs);
                            }
                        };
                        resetStreamIdle();

                        const zeroTokenMs = adaptiveCfg.zeroTokenMs;
                        if (canDeferHeaders && zeroTokenMs > 0) {
                            zeroTokenTimer = setTimeout(() => {
                                if (settled || reqAborted || headersFlushed || hasMeaningfulChunk || res.headersSent) return;
                                retryingTtfb = true;
                                settled = true;
                                finishInFlight();
                                try { upReq.destroy(); } catch (_) {}
                                if (reqAborted) return;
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
                            thinkingTimer = setTimeout(() => {
                                if (!hasVisibleAnswer) {
                                    abortGenStream(
                                        'thinking_stall_watchdog',
                                        `Thinking Stall Watchdog (${effSec}s${adaptiveCfg.escalated ? ' adaptive' : ''} without visible answer/tool output)`
                                    );
                                }
                            }, effMs);
                        }

                        const handleDecodedText = (decodedStr, isFinal = false) => {
                            try { if (decodedStr) recordStreamUsageChunk(cascadeId, decodedStr, requestedModel); } catch (_) {}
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
                                    if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; }
                                    resetStreamIdle();
                                } else if (watchdogCfg.enabled && sig.loopDetected) {
                                    abortGenStream('repetitive_thought_loop', 'Thinking Stall Watchdog (repetitive thought loop detected)');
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
                            if (retryingTtfb || settled || reqAborted) return;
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
                            if (retryingTtfb || settled) return;
                            settled = true;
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
                            if (retryingTtfb || settled) return;
                            if (usageTap) { try { usageTap.end(); } catch (_) {} }
                            handleDecodedText('', true);
                            if (!headersFlushed) flushResponseHeaders();
                            settled = true;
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
                            } else if (!hasVisibleAnswer && !reqAborted) {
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
                            if (retryingTtfb || settled) return;
                            settled = true;
                            finishInFlight();
                            if (res.headersSent && !res.destroyed && !res.writableEnded) {
                                res.end();
                            }
                        });
                        return;
                    }

                    const isHttpErr = upRes.statusCode >= 400;
                    if (isAccountRpc && isHttpErr) {
                        const errChunks = [];
                        let errBytes = 0;
                        let errTruncated = false;
                        upRes.on('data', (c) => {
                            if (errBytes < 524288) {
                                errChunks.push(c);
                                errBytes += c.length;
                            } else {
                                errTruncated = true;
                            }
                        });
                        upRes.on('error', (err) => {
                            settled = true;
                            finishInFlight();
                            logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream Stream Error: ${err.message}`);
                            const netErrRec = logModelError({
                                source: 'router',
                                category: 'network_error',
                                statusCode: upRes.statusCode || 0,
                                reason: 'upstream_stream_error',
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
                                error: err.message,
                            });
                            resetProxyAgent();
                            if (!res.headersSent) {
                                res.writeHead(502, {
                                    'Content-Type': 'application/json',
                                    ...(netErrRec?.errorId ? { 'x-agy-error-id': netErrRec.errorId } : {}),
                                });
                                res.end(JSON.stringify({ error: err.message, errorId: netErrRec?.errorId || undefined, account: currentEmail }));
                            } else if (!res.destroyed) {
                                res.destroy(err);
                            }
                        });
                        upRes.on('end', () => {
                            settled = true;
                            finishInFlight();
                            const rawErrBuf = Buffer.concat(errChunks);
                            const errText = decodeUpstreamBuffer(rawErrBuf, upRes.headers['content-encoding']).toString('utf8');
                            const msg = extractHttpErrorMessage(errText, upRes.statusCode);
                            if (upRes.statusCode === 429 && currentEmail) {
                                recordAccountRateLimit(currentEmail, {
                                    statusCode: 429,
                                    model: effectiveModel,
                                    message: msg,
                                    resetTime: extractRateLimitResetTime(errText),
                                    source: 'chat',
                                });
                            }
                            const errRec = logModelError({
                                source: 'router',
                                category: 'http_error',
                                statusCode: upRes.statusCode,
                                reason: `http_${upRes.statusCode}`,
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
                                error: msg,
                                bodySnippet: errText,
                            });
                            const errId = errRec?.errorId || '';
                            logTraffic(`Chat: [${cascadeId || 'general'}] !! HTTP ${upRes.statusCode} [${effectiveModel}] [${currentEmail}]${errId ? ` [${errId}]` : ''}: ${msg}`);
                            if (upRes.statusCode === 429 || failoverChain.length > 0) {
                                recordRouterUiEvent({
                                    type: 'model_error',
                                    statusCode: upRes.statusCode,
                                    account: currentEmail,
                                    requestedAccount: initialRequestedEmail,
                                    model: effectiveModel,
                                    cascadeId,
                                    errorId: errId,
                                    message: msg,
                                });
                            }
                            if (!res.headersSent && !reqAborted) {
                                const outHeaders = { ...resHeaders };
                                if (errId) outHeaders['x-agy-error-id'] = errId;
                                let outBuf = rawErrBuf;
                                if (errTruncated && outHeaders['content-encoding']) {
                                    delete outHeaders['content-encoding'];
                                    outHeaders['content-type'] = 'application/json; charset=utf-8';
                                    const suffix = buildAccountAttributionSuffix({ currentEmail, initialRequestedEmail, errorId: errId });
                                    outBuf = Buffer.from(JSON.stringify({
                                        error: { code: upRes.statusCode, message: `${msg}${suffix}` },
                                        errorId: errId || undefined,
                                        account: currentEmail,
                                        requestedAccount: initialRequestedEmail,
                                    }), 'utf8');
                                } else {
                                    const enr = enrichUpstreamErrorPayload(rawErrBuf, upRes.headers['content-encoding'], {
                                        currentEmail,
                                        initialRequestedEmail,
                                        failoverChain,
                                        errorId: errId,
                                    });
                                    if (enr.modified) {
                                        delete outHeaders['content-encoding'];
                                        outHeaders['content-type'] = 'application/json; charset=utf-8';
                                        outBuf = enr.buf;
                                    }
                                }
                                outHeaders['content-length'] = Buffer.byteLength(outBuf);
                                delete outHeaders['transfer-encoding'];
                                res.writeHead(upRes.statusCode, outHeaders);
                                res.end(outBuf);
                            }
                        });
                        upRes.on('close', () => { settled = true; finishInFlight(); });
                        return;
                    }

                    if (!res.headersSent) {
                        res.writeHead(upRes.statusCode, resHeaders);
                    }
                    const errSnapChunks = isHttpErr ? [] : null;
                    let errSnapBytes = 0;
                    if (isHttpErr) {
                        upRes.on('data', (c) => {
                            if (errSnapBytes < 16384) {
                                errSnapChunks.push(c);
                                errSnapBytes += c.length;
                            }
                        });
                    }
                    upRes.on('error', (err) => {
                        settled = true;
                        finishInFlight();
                        logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream Stream Error: ${err.message}`);
                        logModelError({
                            source: 'router',
                            category: 'network_error',
                            statusCode: upRes.statusCode || 0,
                            reason: 'upstream_stream_error',
                            model: effectiveModel,
                            cascadeId,
                            account: currentEmail,
                            path: req.url,
                            proxy: effectiveProxy,
                            latencyMs: Date.now() - attemptStartMs,
                            attempt: attemptNum,
                            error: err.message,
                        });
                        resetProxyAgent();
                        if (!res.headersSent) {
                            res.writeHead(502, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: err.message }));
                        } else if (!res.destroyed) {
                            res.destroy(err);
                        }
                    });
                    upRes.pipe(res);
                    upRes.on('end', () => {
                        settled = true;
                        finishInFlight();
                        if (isHttpErr && errSnapChunks) {
                            const errText = decodeUpstreamBuffer(Buffer.concat(errSnapChunks), upRes.headers['content-encoding']).toString('utf8');
                            const msg = extractHttpErrorMessage(errText, upRes.statusCode);
                            if (upRes.statusCode === 429 && currentEmail) {
                                recordAccountRateLimit(currentEmail, {
                                    statusCode: 429,
                                    model: effectiveModel,
                                    message: msg,
                                    resetTime: extractRateLimitResetTime(errText),
                                    source: 'chat',
                                });
                            }
                            logTraffic(`Chat: [${cascadeId || 'general'}] !! HTTP ${upRes.statusCode} [${effectiveModel}]: ${msg}`);
                            logModelError({
                                source: 'router',
                                category: 'http_error',
                                statusCode: upRes.statusCode,
                                reason: `http_${upRes.statusCode}`,
                                model: effectiveModel,
                                cascadeId,
                                account: currentEmail,
                                path: req.url,
                                proxy: effectiveProxy,
                                latencyMs: Date.now() - attemptStartMs,
                                attempt: attemptNum,
                                error: msg,
                                bodySnippet: errText,
                            });
                        }
                    });
                    upRes.on('close', () => { settled = true; finishInFlight(); });
                });
                activeUpReq = upReq;

                upReq.on('error', (err) => {
                    if (retryingTtfb) return;
                    settled = true;
                    finishInFlight();
                    logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream Error: ${err.message}`);
                    logModelError({
                        source: 'router',
                        category: 'network_error',
                        statusCode: 0,
                        reason: err.code || 'request_error',
                        model: effectiveModel,
                        cascadeId,
                        account: currentEmail,
                        path: req.url,
                        proxy: effectiveProxy,
                        latencyMs: Date.now() - attemptStartMs,
                        attempt: attemptNum,
                        error: err.message,
                    });
                    const msg = err.message || '';
                    if (msg.includes('hang up') || msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT') || msg.includes('timeout')) {
                        resetProxyAgent();
                    }
                    recordUpstreamOutcome({ statusCode: 0, errorMsg: msg });
                    if (!res.headersSent) {
                        if (isEligRpc) {
                            logTraffic(`[ELIGIBILITY] Offline/network fallback handshake on ${req.url} (${msg})`);
                            const offlineNorm = normalizeEligibilityResponse(req.url, 403, JSON.stringify({ error: { code: 403, message: 'Offline / Proxy unreachable: ' + msg } }));
                            const outBuf = Buffer.from(offlineNorm.bodyStr, 'utf8');
                            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                            res.end(outBuf);
                            return;
                        }
                        if (isModelListRpc) {
                            logTraffic(`[ELIGIBILITY] Offline/network fallback model catalog on ${req.url} (${err.message})`);
                            const outBuf = Buffer.from(mergeModelCatalogResponse(JSON.stringify({ models: {} }), { isFallback: true, isPaidAccount: true }), 'utf8');
                            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                            res.end(outBuf);
                            return;
                        }
                        const status = msg.includes('timeout') ? 504 : 502;
                        res.writeHead(status, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });

                if (sendBody.length > 0) upReq.write(sendBody);
                upReq.end();
            };

            sendAttempt(boundEmail, token, 1);
          } catch (err) {
            logTraffic(`RouterError: ${err && err.message ? err.message : String(err)}`);
            logModelError({
                source: 'router',
                category: 'router_error',
                statusCode: 502,
                reason: 'internal_exception',
                path: req?.url || '',
                error: err && err.message ? err.message : String(err),
            });
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err && err.message ? err.message : 'Internal router error' }));
            }
          }
        });
    });

    srv.on('error', (err) => {
        if (!options.allowNewInstance && _server === srv) _server = null;
        if (err.code !== 'EADDRINUSE') console.error('[MultiAccountRouter] Error:', err.message);
    });
    const host = options.host || process.env.ANTIGRAVITY_ROUTER_HOST || '127.0.0.1';
    srv.listen(port, host, () => {
        logTraffic(`MultiAccountRouter started on ${host}:${port}`);
        if (!options.allowNewInstance && process.env.ANTIGRAVITY_TEST !== '1' && !process.env.NODE_TEST_CONTEXT) {
            try { void ensureGoEgress(); } catch (_) {}
            try { rotateErrorLogsIfNeeded(); } catch (_) {}
            try { const t = setInterval(() => { try { rotateErrorLogsIfNeeded(); } catch (_) {} }, 3600000); if (t.unref) t.unref(); } catch (_) {}
            try { require('./share_gateway.js').initPersistedShares(); } catch (_) {}
        }
    });
    if (!options.allowNewInstance) _server = srv;
    return srv;
}

module.exports = {
    resolveTokenForAccount,
    resolveTokenForCascade,
    setLastCascadeId,
    hasOtherActiveGenStream,
    extractCascadeId,
    startMultiAccountRouter,
    abortActiveStream,
    getThinkingWatchdogConfig,
    createThinkingLoopMonitor,
    getAuthenticUserAgent,
    resetProxyAgent,
    updateModelCatalogCache,
    mergeModelCatalogResponse,
    recordAccountProject,
    rewriteBodyProjectForAccount
};
