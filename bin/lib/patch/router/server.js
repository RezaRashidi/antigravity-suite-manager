// Multi-Account Router: Loopback HTTP Proxy Server
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { getBindings, setBinding, getActiveAccountEmail, logTraffic } = require('./bindings.js');
const {
    loadAllAccounts,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    isAccountHealthy,
    pickHealthyFallbackAccount,
    markModelUnsupported,
} = require('./accounts.js');
const { refreshGoogleToken } = require('./oauth.js');
const { handleApiRequest, tryInterceptCommand, isOriginRequestBlocked } = require('./api.js');
const { getProxyAgent, resetProxyAgent } = require('./proxy_agent.js');
const { getAuthenticUserAgent } = require('./ua.js');
const { getSubagentPolicy, isSubagent, trackInFlight, allocateAccountForSubagent, releaseSubagentLease } = require('./subagent_allocator.js');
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
const _activeGenStreams = new Map();
const _cascadeStallState = new Map();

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
        feed(decodedChunk) {
            let hasAnswer = false;
            let hasThought = false;
            let hasMeaningful = false;
            let loopDetected = false;
            if (!decodedChunk) return { hasAnswer, hasThought, hasMeaningful, loopDetected };
            lineBuf += decodedChunk;
            if (lineBuf.length > 262144) lineBuf = lineBuf.slice(-131072);
            const lines = lineBuf.split('\n');
            lineBuf = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                try {
                    const obj = JSON.parse(payload);
                    if (obj && obj.error) hasMeaningful = true;
                    const um = obj?.response?.usageMetadata || obj?.usageMetadata;
                    if (um && (Number(um.candidatesTokenCount || 0) > 0 || Number(um.thoughtsTokenCount || 0) > 0)) {
                        hasMeaningful = true;
                    }
                    const cands = obj?.response?.candidates || obj?.candidates || [];
                    for (const c of cands) {
                        if (c && c.finishReason) hasMeaningful = true;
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
                } catch (_) {}
            }
            return { hasAnswer, hasThought, hasMeaningful, loopDetected };
        },
    };
}

function updateModelCatalogCache(modelsMap) {
    if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) return;
    for (const [k, v] of Object.entries(modelsMap)) {
        if (!v || typeof v !== 'object') continue;
        const prev = _knownModelCatalog[k];
        if (!prev || (!v.disabled && prev.disabled)) {
            _knownModelCatalog[k] = v;
        }
    }
}

function mergeModelCatalogResponse(rawBody) {
    try {
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== 'object' || !parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) {
            return rawBody;
        }
        updateModelCatalogCache(parsed.models);
        let modified = false;
        for (const [k, v] of Object.entries(_knownModelCatalog)) {
            if (!parsed.models[k]) {
                parsed.models[k] = { ...v, recommended: false };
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

function decodeUpstreamBuffer(rawBuf, contentEncoding = '') {
    const enc = String(contentEncoding || '').toLowerCase();
    if (enc === 'gzip') {
        try { return zlib.gunzipSync(rawBuf); } catch (_) { return rawBuf; }
    }
    if (enc === 'deflate') {
        try { return zlib.inflateSync(rawBuf); } catch (_) { return rawBuf; }
    }
    if (enc === 'br' && typeof zlib.brotliDecompressSync === 'function') {
        try { return zlib.brotliDecompressSync(rawBuf); } catch (_) { return rawBuf; }
    }
    return rawBuf;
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

async function resolveTokenForAccount(email) {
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
    if (!expiryMs || expiryMs - Date.now() < 300000) return await refreshGoogleToken(target);
    return target.token.access_token || null;
}

async function resolveTokenForCascade(cascadeId) {
    let email = cascadeId ? (getBindings()[cascadeId]?.email || null) : null;
    if (!email) email = getActiveAccountEmail(loadAllAccounts());
    return await resolveTokenForAccount(email);
}

function setLastCascadeId(cascadeId, email) {
    if (cascadeId) {
        _lastCascadeId = cascadeId;
        _lastCascadeTs = Date.now();
    }
}

function startMultiAccountRouter(port = DEFAULT_PORT, options = {}) {
    if (_server && _server.listening && !options.allowNewInstance) return _server;
    const upstreamHost = options.upstreamHost || UPSTREAM_HOST;
    const upstreamPort = options.upstreamPort || 443;
    const upstreamClient = options.upstreamProtocol === 'http:' ? http : https;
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
            let accountsSnapshot = {};
            const triedEmails = new Set();

            if (isAccountRpc) {
                accountsSnapshot = loadAllAccounts();
                const activeDefault = getActiveAccountEmail(accountsSnapshot);
                const subPolicy = getSubagentPolicy();
                const subInfo = subPolicy.enabled && cascadeId ? isSubagent(cascadeId) : { isSubagent: false };
                isSub = !!subInfo.isSubagent;
                if (isSub && subInfo.parentId && bindings[subInfo.parentId]) {
                    const pb = bindings[subInfo.parentId];
                    parentEmail = typeof pb === 'object' ? pb.email : pb;
                    parentModel = typeof pb === 'object' ? pb.model : null;
                }

                if (isSub) {
                    if (isModelListRpc) {
                        boundEmail = (parentEmail && parentEmail !== 'Primary (Native)')
                            ? parentEmail
                            : (activeDefault || 'Primary (Native)');
                    } else {
                        const allocated = allocateAccountForSubagent(cascadeId, subInfo.parentId, accountsSnapshot, bindings, [], requestedModel);
                        boundEmail = allocated || parentEmail || activeDefault || 'Primary (Native)';
                    }
                } else {
                    const shareAcctOverride = cascadeId ? getShareAccountOverride(cascadeId) : null;
                    const existingChatEmail = cascadeId && bindings[cascadeId]
                        ? (typeof bindings[cascadeId] === 'object' ? bindings[cascadeId].email : bindings[cascadeId])
                        : null;
                    boundEmail = (shareAcctOverride && shareAcctOverride !== 'Primary (Native)')
                        ? shareAcctOverride
                        : ((existingChatEmail && existingChatEmail !== 'Primary (Native)')
                            ? existingChatEmail
                            : (activeDefault || 'Primary (Native)'));
                }

                if (isGen && cascadeId && requestedModel) {
                    try {
                        const existingModel = bindings[cascadeId] && typeof bindings[cascadeId] === 'object' ? bindings[cascadeId].model : '';
                        // Only auto-seed model if the chat has no model bound yet, and never let background safety/monitor/autocomplete models clobber it.
                        if (!existingModel && !isInternalBackgroundModel(requestedModel)) {
                            const targetEmail = (boundEmail && boundEmail !== 'Primary (Native)') ? boundEmail : null;
                            setBinding(cascadeId, targetEmail, requestedModel);
                        }
                    } catch (_) {}
                }

                // Proactive health check: avoid routing onto a known unverified/403 account
                const targetAcc = boundEmail === 'Primary (Native)'
                    ? Object.values(accountsSnapshot).find(a => a && a.is_primary)
                    : accountsSnapshot[boundEmail.toLowerCase()];
                const parentAcc = parentEmail ? accountsSnapshot[parentEmail.toLowerCase()] : null;

                if (targetAcc && !isAccountHealthy(targetAcc, accountsSnapshot)) {
                    const reason = targetAcc.license_status || 'unhealthy';
                    const exclude = [boundEmail, targetAcc.email];
                    const healthyFallback = pickHealthyFallbackAccount(accountsSnapshot, exclude, activeDefault, requestedModel, parentAcc, parentModel);
                    if (healthyFallback) {
                        logTraffic(`[HEALTH_SKIP] Account [${boundEmail}] is ${reason}; routing [${cascadeId || 'general'}] to [${healthyFallback}]`);
                        triedEmails.add(boundEmail.toLowerCase());
                        if (targetAcc.email) triedEmails.add(targetAcc.email.toLowerCase());
                        boundEmail = healthyFallback;
                    }
                }

                token = await resolveTokenForAccount(boundEmail);
                if (!token && boundEmail !== 'Primary (Native)') {
                    markAccountUnhealthy(boundEmail, 'auth_failed', 'Token resolution failed', 10 * 60 * 1000, accountsSnapshot[boundEmail.toLowerCase()]);
                    triedEmails.add(boundEmail.toLowerCase());
                    const nextAcc = pickHealthyFallbackAccount(accountsSnapshot, Array.from(triedEmails), null, requestedModel, parentAcc, parentModel);
                    if (nextAcc) {
                        logTraffic(`[HEALTH_SKIP] Missing token for [${boundEmail}]; failing over [${cascadeId || 'general'}] to [${nextAcc}]`);
                        boundEmail = nextAcc;
                        token = await resolveTokenForAccount(boundEmail);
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

            const sendAttempt = (currentEmail, currentToken, attemptNum) => {
                if (reqAborted || res.headersSent) return;

                if (isAccountRpc) {
                    const tokenFp = currentToken ? `token: ...${currentToken.slice(-6)}` : 'token: [Native LS Session]';
                    logTraffic(`${isGen ? (isSub ? 'SubagentGen' : 'ChatGen') : 'AccountRpc'}: [${cascadeId || 'general'}] -> Account: [${currentEmail}] | ${tokenFp} | Path: ${req.url}`);
                }

                const headers = { ...req.headers, host: targetHost };
                if (!headers['user-agent'] || headers['user-agent'].includes('Antigravity/2.')) {
                    headers['user-agent'] = getAuthenticUserAgent();
                }
                if (isAccountRpc && currentToken) headers.authorization = `Bearer ${currentToken}`;
                if (body.length > 0) headers['content-length'] = Buffer.byteLength(body);
                delete headers['transfer-encoding'];
                delete headers['connection'];
                if (isEligRpc || isModelListRpc || isExperimentsRpc) {
                    delete headers['accept-encoding'];
                }

                const agent = useProxyAgent ? getProxyAgent() : undefined;
                const upOpts = {
                    hostname: targetHost,
                    port: upstreamPort,
                    path: req.url,
                    method: req.method,
                    headers,
                    timeout: 0,
                };
                if (agent) upOpts.agent = agent;

                let inFlightTracked = isGen && currentEmail && currentEmail !== 'Primary (Native)';
                if (inFlightTracked) trackInFlight(currentEmail, 1);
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
                    if (inFlightTracked) {
                        inFlightTracked = false;
                        trackInFlight(currentEmail, -1);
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
                        resetProxyAgent();
                        finishInFlight();
                        try { upReq.destroy(); } catch (_) {}
                        sendAttempt(currentEmail, currentToken, attemptNum + 1);
                        return;
                    }
                    logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream TTFB Timeout (${ttfbTimeoutMs / 1000}s) on ${req.url}`);
                    resetProxyAgent();
                    upReq.destroy(new Error(`Upstream TTFB timeout (${ttfbTimeoutMs / 1000}s)`));
                }, ttfbTimeoutMs);

                if (isGen) { try { recordStreamStart(cascadeId, requestedModel); } catch (_) {} }
                const upReq = upstreamClient.request(upOpts, (upRes) => {
                    if (ttfbTimer) { clearTimeout(ttfbTimer); ttfbTimer = null; }

                    logTraffic(`${isAccountRpc ? (isGen ? (isSub ? 'SubagentGen' : 'ChatGen') : 'AccountRpc') : 'ControlPlane'}: [${cascadeId || 'general'}] <- Upstream Response: ${upRes.statusCode}`);

                    if (isEligRpc) {
                        const resChunks = [];
                        upRes.on('data', c => resChunks.push(c));
                        upRes.on('error', (err) => {
                            settled = true;
                            finishInFlight();
                            logTraffic(`EligibilityRpc: [${cascadeId || 'general'}] !! Response Stream Error: ${err.message}`);
                            if (!res.headersSent) {
                                res.writeHead(502, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ error: err.message }));
                            } else {
                                res.destroy(err);
                            }
                        });
                        upRes.on('end', () => {
                            settled = true;
                            finishInFlight();
                            const rawBuf = decodeUpstreamBuffer(Buffer.concat(resChunks), upRes.headers['content-encoding']);
                            const rawBody = rawBuf.toString('utf8');
                            if (upRes.statusCode === 200 && req.url?.includes('retrieveUserQuotaSummary') && currentEmail !== 'Primary (Native)') {
                                try {
                                    const parsedQuota = JSON.parse(rawBody);
                                    if (Array.isArray(parsedQuota.groups) && parsedQuota.groups.length > 0) {
                                        clearAccountUnhealthy(currentEmail);
                                    }
                                } catch (_) {}
                            } else if (upRes.statusCode === 403 && /verify your account|SUBSCRIPTION_REQUIRED|valid license/i.test(rawBody) && currentEmail !== 'Primary (Native)') {
                                const cls = classifyHttpError(403, rawBody);
                                markAccountUnhealthy(currentEmail, cls.reason, cls.message, undefined, accountsSnapshot[currentEmail.toLowerCase()], { persist: cls.persist });
                            }
                            const norm = normalizeEligibilityResponse(req.url, upRes.statusCode, rawBody);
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

                    // Intercept account-level 403/401/404 before piping headers to client and seamlessly fail over
                    const isCandidateError = isAccountRpc && (
                        upRes.statusCode === 403 ||
                        upRes.statusCode === 401 ||
                        (upRes.statusCode === 404 && isGen)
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
                            const cls = classifyHttpError(upRes.statusCode, errText);

                            triedEmails.add(String(currentEmail).toLowerCase());
                            const freshAccounts = loadAllAccounts();
                            const fallbackModel = requestedModel || (cascadeId && bindings[cascadeId]?.model) || parentModel || null;
                            if (cls.reason === 'model_not_found' && fallbackModel) {
                                markModelUnsupported(currentEmail, fallbackModel);
                                if (isSub && cascadeId) releaseSubagentLease(cascadeId);
                            } else if (currentEmail === 'Primary (Native)') {
                                const prim = Object.values(freshAccounts).find(a => a && a.is_primary);
                                if (prim?.email) {
                                    triedEmails.add(prim.email.toLowerCase());
                                    markAccountUnhealthy(prim.email, cls.reason, cls.message, undefined, prim, { persist: cls.persist });
                                }
                            } else {
                                markAccountUnhealthy(currentEmail, cls.reason, cls.message, undefined, freshAccounts[currentEmail.toLowerCase()], { persist: cls.persist });
                            }

                            if (!reqAborted && !res.headersSent && attemptNum < maxAttempts) {
                                const parentAcc = parentEmail ? freshAccounts[parentEmail.toLowerCase()] : null;
                                const preferredFallback = isSub ? parentEmail : null;
                                let nextEmail = pickHealthyFallbackAccount(freshAccounts, Array.from(triedEmails), preferredFallback, fallbackModel, parentAcc, parentModel);
                                while (nextEmail && !reqAborted) {
                                    triedEmails.add(nextEmail.toLowerCase());
                                    const nextToken = await resolveTokenForAccount(nextEmail);
                                    if (reqAborted) return;
                                    if (nextToken) {
                                        logTraffic(`[FAILOVER] [${cascadeId || 'general'}] Account [${currentEmail}] returned HTTP ${upRes.statusCode} (${cls.reason}); retrying with [${nextEmail}]`);
                                        sendAttempt(nextEmail, nextToken, attemptNum + 1);
                                        return;
                                    }
                                    markAccountUnhealthy(nextEmail, 'auth_failed', 'Token resolution failed', 10 * 60 * 1000, freshAccounts[nextEmail.toLowerCase()]);
                                    nextEmail = pickHealthyFallbackAccount(freshAccounts, Array.from(triedEmails), preferredFallback, fallbackModel, parentAcc, parentModel);
                                }
                            }

                            if (!reqAborted && !res.headersSent) {
                                if (isModelListRpc && upRes.statusCode === 403 && cls.reason !== 'verify_required' && cls.reason !== 'auth_failed') {
                                    logTraffic(`[ELIGIBILITY] Fallback model catalog on ${req.url} (${upRes.statusCode} -> 200)`);
                                    const outBuf = Buffer.from(mergeModelCatalogResponse(JSON.stringify({ models: {} })), 'utf8');
                                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                                    res.end(outBuf);
                                    return;
                                }
                                const resHeaders = { ...upRes.headers };
                                let outErrBuf = rawErrBuf;
                                if (errTruncated && resHeaders['content-encoding']) {
                                    delete resHeaders['content-encoding'];
                                    resHeaders['content-type'] = 'application/json; charset=utf-8';
                                    outErrBuf = Buffer.from(JSON.stringify({ error: { code: upRes.statusCode, message: cls.message } }), 'utf8');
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
                            const outStr = mergeModelCatalogResponse(rawBuf.toString('utf8'));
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
                        let hasVisibleAnswer = false;
                        let hasMeaningfulChunk = false;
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

                        const handleDecodedText = (decodedStr) => {
                            try { recordStreamUsageChunk(cascadeId, decodedStr, requestedModel); } catch (_) {}
                            const sig = loopMonitor.feed(decodedStr);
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
                        }
                        if (usageTap) {
                            usageTap.on('data', (dec) => {
                                handleDecodedText(dec.toString('utf8'));
                            });
                            usageTap.on('error', () => {});
                        }
                        upRes.on('data', (chunk) => {
                            if (retryingTtfb || settled || reqAborted) return;
                            if (usageTap) {
                                try { usageTap.write(chunk); } catch (_) {}
                            } else if (!enc || enc === 'identity') {
                                handleDecodedText(chunk.toString('utf8'));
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
                            if (!headersFlushed) flushResponseHeaders();
                            settled = true;
                            if (hasVisibleAnswer) clearCascadeStallState(cascadeId);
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

                    if (!res.headersSent) {
                        res.writeHead(upRes.statusCode, resHeaders);
                    }
                    upRes.on('error', (err) => {
                        settled = true;
                        finishInFlight();
                        logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream Stream Error: ${err.message}`);
                        resetProxyAgent();
                        if (!res.headersSent) {
                            res.writeHead(502, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: err.message }));
                        } else if (!res.destroyed) {
                            res.destroy(err);
                        }
                    });
                    upRes.pipe(res);
                    upRes.on('end', () => { settled = true; finishInFlight(); });
                    upRes.on('close', () => { settled = true; finishInFlight(); });
                });
                activeUpReq = upReq;

                upReq.on('error', (err) => {
                    if (retryingTtfb) return;
                    settled = true;
                    finishInFlight();
                    logTraffic(`Chat: [${cascadeId || 'general'}] !! Upstream Error: ${err.message}`);
                    const msg = err.message || '';
                    if (msg.includes('hang up') || msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT') || msg.includes('timeout')) {
                        resetProxyAgent();
                    }
                    if (!res.headersSent) {
                        const status = msg.includes('timeout') ? 504 : 502;
                        res.writeHead(status, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });

                if (body.length > 0) upReq.write(body);
                upReq.end();
            };

            sendAttempt(boundEmail, token, 1);
          } catch (err) {
            logTraffic(`RouterError: ${err && err.message ? err.message : String(err)}`);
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
    extractCascadeId,
    startMultiAccountRouter,
    abortActiveStream,
    getThinkingWatchdogConfig,
    createThinkingLoopMonitor,
    getAuthenticUserAgent,
    resetProxyAgent,
    updateModelCatalogCache,
    mergeModelCatalogResponse
};
