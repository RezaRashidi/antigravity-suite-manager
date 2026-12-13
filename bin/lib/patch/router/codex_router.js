// Multi-Account Router adapter for Direct OpenAI Codex (ChatGPT OAuth) & OpenAI API Keys.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const crypto = require('crypto');
const {
    loadAllAccounts,
    saveAccountToDisk,
    getAccountProvider,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    recordAccountRateLimit,
    clearAccountRateLimit,
    pickHealthyFallbackAccount,
} = require('./accounts.js');
const { setBinding, setActiveAccount, logTraffic } = require('./bindings.js');
const { getProxyAgent } = require('./proxy_agent.js');
const { logModelError, extractHttpErrorMessage, recordRouterUiEvent } = require('./error_logger.js');
const { recordStreamStart, recordStreamUsageChunk, recordStreamEnd } = require('./usage_live.js');
const { classifyCacheStatus } = require('./usage_live_store.js');

const MAX_FAILOVER_ATTEMPTS = 6;

function resolveModelProxyPath(relPath) {
    const candidates = [
        path.join(__dirname, '..', 'modelPatch', relPath),
        path.join(__dirname, '..', '..', '..', '..', 'vendor', 'antigravity-model-proxy', 'dist', relPath),
    ];
    for (const p of candidates) {
        try {
            if (fs.existsSync(p)) return p;
        } catch (_) {}
    }
    throw new Error(`Missing modelProxy module: ${relPath}`);
}

function getCodexModules() {
    return {
        codexOAuth: require(resolveModelProxyPath('codexOAuth.js')),
        codexAccounts: require(resolveModelProxyPath('codexAccounts.js')),
        codexTranslator: require(resolveModelProxyPath(path.join('proxy', 'translators', 'codex.js'))),
        translatorUtils: require(resolveModelProxyPath(path.join('proxy', 'translators', 'utils.js'))),
    };
}

function getCodexCatalog(providerLabel = 'codex_oauth') {
    const { codexAccounts } = getCodexModules();
    return codexAccounts.buildCodexModelCatalog(providerLabel);
}

function applyCodexAccountContextLimits(catalog, account = null) {
    if (!catalog || typeof catalog !== 'object' || !catalog.models || !account) return catalog;
    const { resolveEffectiveContextWindow } = require('./context_limits.js');
    for (const [id, mCfg] of Object.entries(catalog.models)) {
        if (!mCfg || typeof mCfg !== 'object') continue;
        const baseId = String(id || '').replace(/-(?:low|medium|high|xhigh|max)$/i, '');
        mCfg.maxTokens = resolveEffectiveContextWindow(account, baseId || id, mCfg.maxTokens || 272000);
    }
    return catalog;
}

function buildCodexCatalogSync(providerLabel = 'codex_oauth', account = null) {
    const { codexAccounts } = getCodexModules();
    let effectiveList = null;
    if (providerLabel === 'codex_oauth' && Array.isArray(account?.available_models) && account.available_models.length > 0 && Array.isArray(codexAccounts.CODEX_MODELS)) {
        const availSet = new Set(account.available_models.filter((id) => id && !/^gpt-5\.[0-3](-|$)/i.test(id) && !/^gpt-5-codex/i.test(id)));
        const matched = codexAccounts.CODEX_MODELS.filter((m) => availSet.has(m.id));
        if (matched.length > 0) effectiveList = matched;
    }
    return applyCodexAccountContextLimits(codexAccounts.buildCodexModelCatalog(providerLabel, effectiveList, account), account);
}

function syncCodexAccountModelsDisk(account, rawModels) {
    if (!account || !account.email || !Array.isArray(rawModels) || rawModels.length === 0) return false;
    const seen = new Set();
    const cleaned = [];
    for (const item of rawModels) {
        const id = String(typeof item === 'string' ? item : (item?.id || item?.slug || '')).trim();
        if (!id || /^gpt-5\.[0-3](-|$)/i.test(id) || /^gpt-5-codex/i.test(id) || seen.has(id)) continue;
        seen.add(id);
        cleaned.push(id);
    }
    if (!cleaned.length) return false;
    const prev = Array.isArray(account.available_models) ? account.available_models : [];
    if (prev.length === cleaned.length && prev.every((v, i) => v === cleaned[i])) return false;
    account.available_models = cleaned;
    account.model_count = cleaned.length;
    try {
        const all = loadAllAccounts();
        const stored = all[String(account.email).toLowerCase()];
        if (stored) {
            stored.available_models = cleaned;
            stored.model_count = cleaned.length;
            return saveAccountToDisk(stored);
        }
        return saveAccountToDisk({ ...account });
    } catch (_) {
        return false;
    }
}

async function getCodexCatalogAsync(providerLabel = 'codex_oauth', account = null, options = {}) {
    const { codexAccounts } = getCodexModules();
    if (providerLabel === 'codex_oauth' && account && typeof codexAccounts.fetchLiveCodexModels === 'function') {
        const userOnFetched = options.onModelsFetched;
        const live = await codexAccounts.fetchLiveCodexModels(account, {
            ...options,
            onModelsFetched: async (models, acc) => {
                syncCodexAccountModelsDisk(acc || account, models);
                if (typeof userOnFetched === 'function') await userOnFetched(models, acc);
            },
        });
        let effectiveList = live;
        if (live === codexAccounts.CODEX_MODELS && Array.isArray(account.available_models) && account.available_models.length) {
            const availSet = new Set(account.available_models.filter((id) => id && !/^gpt-5\.[0-3](-|$)/i.test(id) && !/^gpt-5-codex/i.test(id)));
            const matched = codexAccounts.CODEX_MODELS.filter((m) => availSet.has(m.id));
            if (matched.length > 0) effectiveList = matched;
        }
        return applyCodexAccountContextLimits(codexAccounts.buildCodexModelCatalog(providerLabel, effectiveList, account), account);
    }
    return applyCodexAccountContextLimits(codexAccounts.buildCodexModelCatalog(providerLabel, null, account), account);
}

function resolveCodexEndpointUrl(account, isOpenAIKey) {
    if (account?.base_url && String(account.base_url).trim()) {
        const clean = String(account.base_url).trim().replace(/\/+$/, '');
        return clean.endsWith('/responses') ? clean : `${clean}/responses`;
    }
    if (isOpenAIKey) {
        return (process.env.ANTIGRAVITY_OPENAI_RESPONSES_URL || 'https://api.openai.com/v1/responses').trim();
    }
    return (process.env.ANTIGRAVITY_CODEX_RESPONSES_URL || 'https://chatgpt.com/backend-api/codex/responses').trim();
}

const _codexSummaryAutoModels = new Set();
const _codexNoCacheKeyEndpoints = new Set();

function formatCodexCacheLog(email, modelName, promptCacheKey, stats) {
    const promptTot = Number(stats?.promptTotal || 0);
    const cached = Number(stats?.cacheRead || 0);
    const status = classifyCacheStatus({
        promptTotal: promptTot,
        cacheRead: cached,
        usageReported: Boolean(stats?.usageReported),
        active: false,
    });
    const hitPct = promptTot > 0 ? Math.round((cached / promptTot) * 1000) / 10 : 0;
    const tag = status === 'hit' ? 'HIT' : (status === 'miss' ? 'MISS' : (status === 'below_min' ? 'BELOW_MIN' : 'UNKNOWN'));
    return `[CODEX_CACHE] [${email}] ${modelName} status=${tag} cached=${cached}/${promptTot} (${hitPct}%) key=${promptCacheKey || 'none'}`;
}

function normalizeModelSpecForCodex(modelName, accounts, account) {
    const { codexAccounts } = getCodexModules();
    const spec = typeof codexAccounts.resolveCodexModelSpec === 'function'
        ? codexAccounts.resolveCodexModelSpec(modelName)
        : { model: (typeof codexAccounts.resolveCodexModelId === 'function' ? codexAccounts.resolveCodexModelId(modelName) : String(modelName || '').trim().replace(/^models\//, '')), effort: '' };
    const defaultId = (codexAccounts.CODEX_MODELS && codexAccounts.CODEX_MODELS[0]?.id) || 'gpt-6.3-astra';
    const resolved = spec.model || '';
    const cleanAvail = Array.isArray(account?.available_models)
        ? account.available_models.filter((m) => m && !/^gpt-5\.[0-3](-|$)/i.test(m) && !/^gpt-5-codex/i.test(m))
        : [];
    const invalidResolved = !resolved
        || resolved.startsWith('gemini-')
        || resolved.startsWith('claude-')
        || resolved.startsWith('tab_')
        || resolved.startsWith('MODEL_PLACEHOLDER_')
        || /^gpt-5\.[0-3](-|$)/i.test(resolved)
        || /^gpt-5-codex/i.test(resolved)
        || (/^(?:gpt-|o[134])/i.test(resolved) && cleanAvail.length > 0 && !cleanAvail.includes(resolved));
    if (invalidResolved) {
        return { model: cleanAvail[0] || defaultId, effort: spec.effort || '' };
    }
    return { model: resolved.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, ''), effort: spec.effort || '' };
}

function normalizeModelForCodex(modelName, accounts, account) {
    return normalizeModelSpecForCodex(modelName, accounts, account).model;
}

function applyCodexFailoverAccount(nextObj, { accounts, prevEmail, rawModel, isUtility, clientTarget, cascadeId, failCode, reason, errId }) {
    const nextModel = normalizeModelSpecForCodex(rawModel, accounts, nextObj).model || '';
    if (!isUtility) {
        setActiveAccount(nextObj.email, clientTarget || undefined);
        if (cascadeId && cascadeId !== 'general' && nextModel) {
            setBinding(cascadeId, nextObj.email, nextModel);
        }
        recordRouterUiEvent({
            type: 'failover',
            fromAccount: prevEmail,
            toAccount: nextObj.email,
            statusCode: failCode,
            reason,
            errorId: errId,
            cascadeId,
            message: `Switched Codex account to ${nextObj.email}`,
        });
    }
    return nextObj;
}

function performCodexHttp({ endpointUrl, headers, payloadStr, proxyAgent, timeoutMs = 180000 }) {
    return new Promise((resolve, reject) => {
        const u = new URL(endpointUrl);
        const isHttp = u.protocol === 'http:';
        const transport = isHttp ? http : https;
        const reqOpts = {
            hostname: u.hostname,
            port: u.port || (isHttp ? 80 : 443),
            path: u.pathname + u.search,
            method: 'POST',
            headers: {
                ...headers,
                host: u.host,
                'content-length': String(Buffer.byteLength(payloadStr, 'utf8')),
            },
            timeout: timeoutMs,
        };
        if (proxyAgent && !isHttp) reqOpts.agent = proxyAgent;
        const upReq = transport.request(reqOpts, (upRes) => resolve(upRes));
        upReq.on('timeout', () => upReq.destroy(new Error('Codex upstream request timeout')));
        upReq.on('error', reject);
        upReq.end(payloadStr);
    });
}

const { bufferStreamDecoded } = require('./stream_helpers.js');

function bufferStream(stream, limit = 1024 * 1024) {
    return bufferStreamDecoded(stream, limit);
}

async function forwardCodexRequest(req, res, bodyStr, { account, accountsMap, model, cascadeId, isStream, isUtility = false, clientTarget = '', getProxyAgent: customProxy }) {
    const accounts = accountsMap || loadAllAccounts();
    const { codexAccounts, codexTranslator, translatorUtils } = getCodexModules();

    let parsedBody = {};
    try { parsedBody = bodyStr ? JSON.parse(bodyStr) : {}; } catch (_) {}
    const innerReq = (parsedBody && typeof parsedBody.request === 'object' && parsedBody.request) ? parsedBody.request : parsedBody;
    const toolSchemas = translatorUtils.collectToolSchemas(innerReq);

    const tried = new Set();
    let modelFallbackTried = false;
    let summaryFallbackTried = false;
    let cacheKeyFallbackTried = false;
    let forceAutoSummary = false;
    let disablePromptCacheKey = false;
    let overrideModel = '';
    let currentAcc = account;
    let lastProvider = getAccountProvider(account);
    let lastTargetModel = String(model || parsedBody?.model || '').trim();

    for (let attempt = 1; attempt <= MAX_FAILOVER_ATTEMPTS && currentAcc; attempt++) {
        tried.add(currentAcc.email);
        const provider = getAccountProvider(currentAcc);
        lastProvider = provider;
        const isOpenAIKey = provider === 'openai_api_key';
        let modelSpec = overrideModel
            ? { model: overrideModel, effort: '' }
            : normalizeModelSpecForCodex(model || parsedBody?.model, accounts, currentAcc);
        let targetModel = modelSpec.model;
        lastTargetModel = targetModel;
        let targetEffort = modelSpec.effort;
        if (!isOpenAIKey && typeof codexAccounts.fetchLiveCodexModels === 'function' && attempt === 1 && !overrideModel) {
            // Avoid sending retired static slugs when live catalog is already known or fetchable quickly
            const isLegacySlug = /^gpt-5\.[0-4](-codex(-max)?)?$|^gpt-5(-codex)?$/i.test(targetModel);
            if (isLegacySlug) {
                const liveList = await codexAccounts.fetchLiveCodexModels(currentAcc, { agent: customProxy ? customProxy() : getProxyAgent() }).catch(() => null);
                if (Array.isArray(liveList) && liveList.length > 0 && !liveList.some((m) => m.id === targetModel)) {
                    targetModel = liveList[0].id;
                }
            }
        }
        const stateKey = `router_codex_${cascadeId || 'general'}_${targetModel}`;
        const streamKey = crypto.randomUUID();

        let creds;
        try {
            creds = await codexAccounts.ensureFreshCodexCredentials(currentAcc, {
                onRefreshed: (accObj) => {
                    try { saveAccountToDisk(accObj); } catch (_) {}
                },
            });
        } catch (err) {
            markAccountUnhealthy(currentAcc.email, 'auth_failed', err.message, 300000, currentAcc);
            const nextId = pickHealthyFallbackAccount(accounts, [...tried], '', targetModel, currentAcc, targetModel, { sourceProvider: provider });
            if (nextId && accounts[nextId.toLowerCase()]) {
                currentAcc = accounts[nextId.toLowerCase()];
                continue;
            }
            if (!res.headersSent) {
                res.writeHead(401, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 401, message: `Codex auth failed: ${err.message}` } }));
            }
            return;
        }

        const endpointUrl = resolveCodexEndpointUrl(currentAcc, isOpenAIKey);
        const promptCacheKey = (!disablePromptCacheKey && !_codexNoCacheKeyEndpoints.has(endpointUrl) && cascadeId && cascadeId !== 'general')
            ? `agy_${String(cascadeId).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)}_${targetModel}`
            : '';
        const accSummaryPref = String(currentAcc?.reasoning_summary || '').trim().toLowerCase();
        const useAutoSummary = forceAutoSummary || accSummaryPref === 'auto' || accSummaryPref === 'concise' || _codexSummaryAutoModels.has(targetModel);
        const reasoningSummary = useAutoSummary ? (accSummaryPref === 'concise' ? 'concise' : 'auto') : (accSummaryPref === 'none' ? 'none' : 'detailed');
        const codexPayload = codexTranslator.mapGeminiToCodex(innerReq, targetModel, stateKey, {
            stream: isStream,
            effort: targetEffort,
            reasoningSummary,
            ...(promptCacheKey ? { promptCacheKey } : {}),
        });
        const payloadStr = JSON.stringify(codexPayload);
        const usageModel = targetEffort ? `${targetModel}-${targetEffort}` : targetModel;
        const usageMeta = { account: currentAcc.email, provider, model: usageModel, reasoningEffort: targetEffort, cacheKeyEnabled: Boolean(promptCacheKey) };
        try { recordStreamStart(cascadeId, usageModel, usageMeta); } catch (_) {}
        try { logTraffic(`[CODEX_ROUTER] [${currentAcc.email}] ${provider} req=${model || 'default'} -> ${usageModel} cascade=${cascadeId || 'general'}${promptCacheKey ? ` cacheKey=${promptCacheKey}` : ''}`); } catch (_) {}
        const headers = {
            'Content-Type': 'application/json',
            'Accept': isStream ? 'text/event-stream' : 'application/json',
            'Authorization': `Bearer ${creds.accessToken}`,
        };
        if (!isOpenAIKey) {
            headers['originator'] = 'codex_cli_rs';
            if (creds.chatgptAccountId) headers['ChatGPT-Account-Id'] = creds.chatgptAccountId;
            if (promptCacheKey) headers['session_id'] = promptCacheKey;
        }

        const attemptStartMs = Date.now();
        try {
            const proxyAgent = customProxy ? customProxy() : getProxyAgent();
            const upRes = await performCodexHttp({ endpointUrl, headers, payloadStr, proxyAgent });
            const status = Number(upRes.statusCode) || 500;

            if (status >= 200 && status < 300) {
                try {
                    const tel = require('./telemetry.js');
                    const hdrBuckets = tel.buildCodexBucketsFromHeaders(upRes.headers || {});
                    if (hdrBuckets.length > 0) tel.updateCodexAccountQuotasCache(currentAcc.email, hdrBuckets);
                } catch (_) {}

                if (!isStream) {
                    const text = await bufferStream(upRes, 8 * 1024 * 1024);
                    let respJson = {};
                    try { respJson = JSON.parse(text); } catch (_) {}
                    const mapped = codexTranslator.mapCodexToGemini(respJson, stateKey, toolSchemas);
                    const nonEmptyParts = Array.isArray(mapped?.candidates?.[0]?.content?.parts) && mapped.candidates[0].content.parts.length > 0;
                    if (mapped?._failed || !nonEmptyParts) {
                        const errObj = mapped?.error || {};
                        const errCode = String(errObj.code || (mapped?._failed ? 'response_failed' : 'empty_output'));
                        const errMsg = String(errObj.message || 'Codex upstream returned empty non-streaming output');
                        const isRate = /rate_limit|quota|exhausted|429/i.test(`${errCode} ${errMsg}`);
                        const failCode = isRate ? 429 : 502;
                        const errId = logModelError({
                            source: 'codex_router',
                            category: mapped?._failed ? 'sse_error' : 'empty_model_output',
                            statusCode: failCode,
                            reason: errCode,
                            model: targetModel,
                            cascadeId,
                            account: currentAcc.email,
                            path: endpointUrl,
                            latencyMs: Date.now() - attemptStartMs,
                            attempt,
                            error: errMsg,
                            bodySnippet: String(text || '').slice(0, 600),
                        });
                        logTraffic(`[CODEX_ROUTER] [${currentAcc.email}] ${mapped?._failed ? 'Upstream error' : 'Empty output'} on ${usageModel} (${errCode}): ${errMsg}`);
                        try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: errCode }); } catch (_) {}
                        const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', targetModel, currentAcc, targetModel, { sourceProvider: provider });
                        const nextObj = nextEmail ? accounts[nextEmail.toLowerCase()] : null;
                        if (nextObj) {
                            if (isRate) recordAccountRateLimit(currentAcc.email, { statusCode: 429, model: targetModel, message: errMsg, source: 'chat' });
                            else markAccountUnhealthy(currentAcc.email, errCode, errMsg, 60000, currentAcc);
                            const prevEmail = currentAcc.email;
                            currentAcc = applyCodexFailoverAccount(nextObj, {
                                accounts,
                                prevEmail,
                                rawModel: model || parsedBody?.model,
                                isUtility,
                                clientTarget,
                                cascadeId,
                                failCode,
                                reason: errCode,
                                errId,
                            });
                            continue;
                        }
                        if (!res.headersSent) {
                            res.writeHead(failCode, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: { code: failCode, status: isRate ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE', message: errMsg } }));
                        }
                        return;
                    }
                    clearAccountUnhealthy(currentAcc.email);
                    clearAccountRateLimit(currentAcc.email);
                    if (mapped?.usageMetadata) {
                        try { recordStreamUsageChunk(cascadeId, JSON.stringify({ response: mapped }), usageModel, usageMeta); } catch (_) {}
                    }
                    let finalStats = null;
                    try { finalStats = recordStreamEnd(cascadeId, usageMeta); } catch (_) {}
                    try { if (finalStats?.usageReported) logTraffic(formatCodexCacheLog(currentAcc.email, usageModel, promptCacheKey, finalStats)); } catch (_) {}
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ response: mapped }));
                    return;
                }

                const streamOutcome = await new Promise((resolveStream) => {
                    let settled = false;
                    const settle = (val) => {
                        if (settled) return;
                        settled = true;
                        if (res && typeof res.removeListener === 'function') res.removeListener('close', onClientClose);
                        resolveStream(val);
                    };

                    let upResEnded = false;
                    let sseBuf = '';
                    let dataLines = [];
                    let hasCommittedHeaders = false;
                    let hasAnyMappedChunk = false;
                    let hasVisibleOutput = false;
                    let sentTerminal = false;
                    let streamFailed = false;
                    let clientAborted = false;
                    let lastSseError = null;
                    const rawEventSample = [];

                    const ensureStreamHeaders = () => {
                        if (hasCommittedHeaders || res.headersSent || res.writableEnded || res.destroyed) return;
                        hasCommittedHeaders = true;
                        clearAccountUnhealthy(currentAcc.email);
                        clearAccountRateLimit(currentAcc.email);
                        res.writeHead(200, {
                            'Content-Type': 'text/event-stream; charset=utf-8',
                            'Cache-Control': 'no-cache',
                            'Connection': 'keep-alive',
                        });
                    };

                    const writeBackpressured = (chunkText) => {
                        if (res.writableEnded || res.destroyed) return;
                        ensureStreamHeaders();
                        if (res.write(chunkText) === false && typeof res.once === 'function' && !upRes.destroyed) {
                            upRes.pause();
                            res.once('drain', () => {
                                try { upRes.resume(); } catch (_) {}
                            });
                        }
                    };

                    const onClientClose = () => {
                        if (res.writableEnded) return;
                        clientAborted = true;
                        try { upRes.req?.destroy(); } catch (_) {}
                        try { upRes.destroy(); } catch (_) {}
                        if (!hasCommittedHeaders) {
                            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'client_closed' }); } catch (_) {}
                            settle({ done: true, clientAborted: true });
                        }
                    };
                    if (res && typeof res.once === 'function') res.once('close', onClientClose);

                    const flushEvent = () => {
                        if (settled || clientAborted) {
                            dataLines = [];
                            return;
                        }
                        const dataStr = dataLines.join('\n').trim();
                        dataLines = [];
                        if (!dataStr) return;
                        if (dataStr === '[DONE]') {
                            if (hasCommittedHeaders && hasVisibleOutput && !sentTerminal && !streamFailed) {
                                sentTerminal = true;
                                writeBackpressured(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP', index: 0 }] } })}\n\n`);
                            }
                            return;
                        }
                        let evJson = null;
                        try { evJson = JSON.parse(dataStr); } catch (_) {
                            if (rawEventSample.length < 4) rawEventSample.push(dataStr.slice(0, 240));
                            return;
                        }
                        if (evJson?.type && evJson.type !== 'response.output_text.delta' && evJson.type !== 'response.reasoning_summary_text.delta' && evJson.type !== 'response.reasoning_text.delta' && rawEventSample.length < 6) {
                            rawEventSample.push(`${evJson.type}: ${dataStr.slice(0, 200)}`);
                        }
                        const candidate = codexTranslator.mapCodexChunkToGemini(evJson, stateKey, streamKey, toolSchemas);
                        if (!candidate) return;
                        if (candidate._failed) {
                            streamFailed = true;
                            sentTerminal = true;
                            lastSseError = candidate.error || { code: 'response_failed', message: 'Codex upstream response failed' };
                            try { upRes.destroy(); } catch (_) {}
                            if (hasCommittedHeaders) {
                                logModelError({
                                    source: 'codex_router',
                                    category: 'sse_error',
                                    statusCode: 502,
                                    reason: String(lastSseError.code || 'response_failed'),
                                    model: targetModel,
                                    cascadeId,
                                    account: currentAcc.email,
                                    path: endpointUrl,
                                    latencyMs: Date.now() - attemptStartMs,
                                    attempt,
                                    error: lastSseError.message || 'Codex upstream response failed',
                                    bodySnippet: rawEventSample.join('\n'),
                                });
                                writeBackpressured(`data: ${JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', message: lastSseError.message || 'Codex upstream response failed' } })}\n\n`);
                                try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: String(lastSseError.code || 'response_failed') }); } catch (_) {}
                                if (!res.writableEnded) res.end();
                                settle({ done: true });
                            } else {
                                settle({ done: false, failed: true, empty: false, sseError: lastSseError, rawSample: rawEventSample.join('\n') });
                            }
                            return;
                        }
                        const { usageMetadata, ...candClean } = candidate;
                        const candParts = Array.isArray(candClean?.content?.parts) ? candClean.content.parts : [];
                        const hasRealPart = candParts.length > 0;
                        if (hasRealPart) {
                            hasAnyMappedChunk = true;
                            if (candParts.some((p) => (typeof p?.text === 'string' && p.text.length > 0 && !p.thought) || Boolean(p?.functionCall))) {
                                hasVisibleOutput = true;
                            }
                        }
                        if (candClean.finishReason) {
                            if (!hasAnyMappedChunk && !hasCommittedHeaders) {
                                sentTerminal = true;
                                try { upRes.destroy(); } catch (_) {}
                                settle({
                                    done: false,
                                    failed: true,
                                    empty: true,
                                    sseError: lastSseError || { code: 'empty_output', message: 'Codex upstream completed without output text or tool calls' },
                                    rawSample: rawEventSample.join('\n'),
                                });
                                return;
                            }
                            sentTerminal = true;
                        }
                        const envelope = {
                            response: {
                                candidates: [candClean],
                                ...(usageMetadata ? { usageMetadata } : {}),
                            },
                        };
                        const outLine = `data: ${JSON.stringify(envelope)}\n\n`;
                        writeBackpressured(outLine);
                        try { recordStreamUsageChunk(cascadeId, outLine, usageModel, usageMeta); } catch (_) {}
                    };

                    upRes.setEncoding('utf8');
                    upRes.on('data', (chunk) => {
                        if (settled || clientAborted) return;
                        sseBuf += chunk;
                        let nlIdx;
                        while ((nlIdx = sseBuf.indexOf('\n')) >= 0) {
                            const line = sseBuf.slice(0, nlIdx).replace(/\r$/, '');
                            sseBuf = sseBuf.slice(nlIdx + 1);
                            if (!line) flushEvent();
                            else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
                        }
                    });
                    upRes.on('end', () => {
                        upResEnded = true;
                        if (settled) return;
                        if (sseBuf.trim().startsWith('data:')) dataLines.push(sseBuf.trim().slice(5).replace(/^ /, ''));
                        flushEvent();
                        if (settled) return;
                        if (clientAborted) {
                            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'client_closed' }); } catch (_) {}
                            if (!res.writableEnded) res.end();
                            settle({ done: true, clientAborted: true });
                            return;
                        }
                        if (!hasCommittedHeaders) {
                            settle({
                                done: false,
                                failed: true,
                                empty: true,
                                sseError: lastSseError || { code: 'empty_stream', message: 'Codex upstream 200 stream ended with zero output' },
                                rawSample: rawEventSample.join('\n'),
                            });
                            return;
                        }
                        if (!sentTerminal && !streamFailed && !res.writableEnded) {
                            if (hasVisibleOutput) {
                                res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP', index: 0 }] } })}\n\n`);
                            } else {
                                streamFailed = true;
                                logModelError({
                                    source: 'codex_router',
                                    category: 'empty_model_output',
                                    statusCode: 502,
                                    reason: 'empty_output_after_thought',
                                    model: targetModel,
                                    cascadeId,
                                    account: currentAcc.email,
                                    path: endpointUrl,
                                    latencyMs: Date.now() - attemptStartMs,
                                    attempt,
                                    error: 'Codex upstream stream ended after thoughts without text or tool calls',
                                    bodySnippet: rawEventSample.join('\n'),
                                });
                                res.write(`data: ${JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', message: 'Codex upstream stream ended without visible answer or tool calls' } })}\n\n`);
                            }
                        }
                        let finalStats = null;
                        try { finalStats = recordStreamEnd(cascadeId, streamFailed ? { ...usageMeta, aborted: true, reason: 'empty_output' } : usageMeta); } catch (_) {}
                        try { if (finalStats?.usageReported) logTraffic(formatCodexCacheLog(currentAcc.email, usageModel, promptCacheKey, finalStats)); } catch (_) {}
                        if (!res.writableEnded) res.end();
                        settle({ done: true });
                    });
                    upRes.on('error', (streamErr) => {
                        if (settled) return;
                        if (hasCommittedHeaders) {
                            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'stream_error' }); } catch (_) {}
                            if (!res.writableEnded) res.end();
                            settle({ done: true });
                            return;
                        }
                        settle({
                            done: false,
                            failed: true,
                            empty: false,
                            sseError: { code: 'stream_error', message: streamErr?.message || 'Codex stream read error' },
                            rawSample: rawEventSample.join('\n'),
                        });
                    });
                    upRes.once('close', () => {
                        if (settled || upResEnded) return;
                        if (hasCommittedHeaders) {
                            try {
                                recordStreamEnd(cascadeId, {
                                    ...usageMeta,
                                    aborted: true,
                                    reason: clientAborted ? 'client_closed' : 'upstream_closed',
                                });
                            } catch (_) {}
                            if (!res.writableEnded && !res.destroyed) {
                                try { res.end(); } catch (_) {}
                            }
                            settle({ done: true, ...(clientAborted ? { clientAborted: true } : {}) });
                            return;
                        }
                        if (clientAborted) {
                            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'client_closed' }); } catch (_) {}
                            settle({ done: true, clientAborted: true });
                            return;
                        }
                        settle({
                            done: false,
                            failed: true,
                            empty: false,
                            sseError: lastSseError || { code: 'stream_closed', message: 'Codex upstream stream closed prematurely' },
                            rawSample: rawEventSample.join('\n'),
                        });
                    });
                });

                if (streamOutcome.done) return;
                const sseErr = streamOutcome.sseError || {};
                const errCode = String(sseErr.code || (streamOutcome.empty ? 'empty_output' : 'stream_error'));
                const errMsg = String(sseErr.message || 'Codex upstream stream returned empty output');
                const isRate = /rate_limit|quota|exhausted|429/i.test(`${errCode} ${errMsg}`);
                const failCode = isRate ? 429 : 502;
                const errId = logModelError({
                    source: 'codex_router',
                    category: streamOutcome.empty ? 'empty_model_output' : 'sse_error',
                    statusCode: failCode,
                    reason: errCode,
                    model: targetModel,
                    cascadeId,
                    account: currentAcc.email,
                    path: endpointUrl,
                    latencyMs: Date.now() - attemptStartMs,
                    attempt,
                    error: errMsg,
                    bodySnippet: streamOutcome.rawSample || '',
                });
                logTraffic(`[CODEX_ROUTER] [${currentAcc.email}] ${streamOutcome.empty ? 'Empty stream output' : 'SSE stream error'} on ${usageModel} (${errCode}): ${errMsg}`);
                try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: errCode }); } catch (_) {}
                const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', targetModel, currentAcc, targetModel, { sourceProvider: provider });
                const nextObj = nextEmail ? accounts[nextEmail.toLowerCase()] : null;
                if (nextObj) {
                    if (isRate) recordAccountRateLimit(currentAcc.email, { statusCode: 429, model: targetModel, message: errMsg, source: 'chat' });
                    else markAccountUnhealthy(currentAcc.email, errCode, errMsg, 60000, currentAcc);
                    const prevEmail = currentAcc.email;
                    currentAcc = applyCodexFailoverAccount(nextObj, {
                        accounts,
                        prevEmail,
                        rawModel: model || parsedBody?.model,
                        isUtility,
                        clientTarget,
                        cascadeId,
                        failCode,
                        reason: errCode,
                        errId,
                    });
                    continue;
                }
                if (!res.headersSent) {
                    res.writeHead(failCode, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: failCode, status: isRate ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE', message: errMsg } }));
                }
                return;
            }

            const errBody = await bufferStream(upRes);
            if (status === 400 && promptCacheKey && !cacheKeyFallbackTried && /prompt_cache_key|unsupported_parameter|unknown_parameter/i.test(errBody)) {
                cacheKeyFallbackTried = true;
                disablePromptCacheKey = true;
                _codexNoCacheKeyEndpoints.add(endpointUrl);
                tried.delete(currentAcc.email);
                continue;
            }
            if (status === 400 && !summaryFallbackTried && !forceAutoSummary && /reasoning\.summary|unsupported_value|summary.*not supported|invalid.*summary/i.test(errBody)) {
                summaryFallbackTried = true;
                forceAutoSummary = true;
                if (targetModel) _codexSummaryAutoModels.add(targetModel);
                tried.delete(currentAcc.email);
                continue;
            }
            if (status === 400 && !isOpenAIKey && !modelFallbackTried && /model_not_found|model_not_in_accessible_catalog|not supported when using Codex/i.test(errBody)) {
                modelFallbackTried = true;
                const liveList = await codexAccounts.fetchLiveCodexModels(currentAcc, {
                    force: true,
                    agent: customProxy ? customProxy() : getProxyAgent(),
                    onModelsFetched: (models, acc) => syncCodexAccountModelsDisk(acc || currentAcc, models),
                }).catch(() => null);
                const fallbackModel = (Array.isArray(liveList) && liveList[0]?.id) || (codexAccounts.CODEX_MODELS?.[0]?.id) || 'gpt-6.3-astra';
                if (fallbackModel && fallbackModel !== targetModel) {
                    overrideModel = fallbackModel;
                    tried.delete(currentAcc.email);
                    continue;
                }
            }
            const cls = classifyHttpError(status, errBody);
            const errMsg = extractHttpErrorMessage(errBody, status);
            let codexResetIso = '';
            let codexCooldownMs = cls.cooldownMs || 60000;
            if (status === 429) {
                try {
                    const errJson = JSON.parse(errBody || '{}')?.error || {};
                    const resetSec = Number(errJson.resets_in_seconds || 0);
                    const resetAt = Number(errJson.resets_at || 0);
                    if (resetSec > 0) {
                        codexCooldownMs = Math.min(resetSec * 1000, 6 * 3600 * 1000);
                        codexResetIso = new Date(Date.now() + resetSec * 1000).toISOString();
                    } else if (resetAt > 1e9) {
                        const ms = Math.max(60000, resetAt * 1000 - Date.now());
                        codexCooldownMs = Math.min(ms, 6 * 3600 * 1000);
                        codexResetIso = new Date(resetAt * 1000).toISOString();
                    }
                } catch (_) {}
            }
            const errId = logModelError({
                source: 'codex_router',
                category: 'http_error',
                model: targetModel,
                cascadeId,
                account: currentAcc.email,
                statusCode: status,
                reason: cls.reason || `http_${status}`,
                path: endpointUrl,
                error: errMsg,
                bodySnippet: errBody,
            });

            if (status === 429 || status === 401 || status === 403 || status >= 500) {
                if (status === 429) {
                    recordAccountRateLimit(currentAcc.email, {
                        statusCode: 429,
                        model: targetModel,
                        message: errMsg || cls.message || 'Resource Exhausted (HTTP 429)',
                        cooldownMs: codexCooldownMs,
                        resetTime: codexResetIso,
                        source: 'chat',
                    });
                    if (!isOpenAIKey && (process.env.ANTIGRAVITY_CODEX_USAGE_URL || (process.env.ANTIGRAVITY_TEST !== '1' && !process.env.NODE_TEST_CONTEXT))) {
                        try { void require('./telemetry.js').fetchCodexAccountQuotas(currentAcc, true); } catch (_) {}
                    }
                } else {
                    markAccountUnhealthy(currentAcc.email, cls.reason || `http_${status}`, errMsg || cls.message || `HTTP ${status}`, cls.cooldownMs || 300000, currentAcc);
                }

                // Strictly keep Codex failover within codex_oauth (+ openai_api_key only when paid key failover enabled)
                const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', targetModel, currentAcc, targetModel, { sourceProvider: provider });
                const nextObj = nextEmail ? accounts[nextEmail.toLowerCase()] : null;
                if (nextObj) {
                    const prevEmail = currentAcc.email;
                    currentAcc = applyCodexFailoverAccount(nextObj, {
                        accounts,
                        prevEmail,
                        rawModel: model || parsedBody?.model,
                        isUtility,
                        clientTarget,
                        cascadeId,
                        failCode: status,
                        reason: cls.reason || `http_${status}`,
                        errId,
                    });
                    continue;
                }
            }

            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: cls.reason || `http_${status}` }); } catch (_) {}
            if (!res.headersSent) {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(errBody || JSON.stringify({ error: { code: status, message: `Codex HTTP ${status}` } }));
            }
            return;
        } catch (err) {
            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'network_error' }); } catch (_) {}
            if (currentAcc && attempt < MAX_FAILOVER_ATTEMPTS) {
                markAccountUnhealthy(currentAcc.email, 'network_error', err?.message || 'Codex network error', 60000, currentAcc);
                const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', targetModel, currentAcc, targetModel, { sourceProvider: provider });
                const nextObj = nextEmail ? accounts[nextEmail.toLowerCase()] : null;
                if (nextObj) {
                    const prevEmail = currentAcc.email;
                    currentAcc = applyCodexFailoverAccount(nextObj, {
                        accounts,
                        prevEmail,
                        rawModel: model || parsedBody?.model,
                        isUtility,
                        clientTarget,
                        cascadeId,
                        failCode: 502,
                        reason: 'network_error',
                        errId: '',
                    });
                    continue;
                }
            }
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { code: 502, message: `Codex proxy error: ${err.message}` } }));
            }
            return;
        }
    }

    try { recordStreamEnd(cascadeId, { account: currentAcc?.email || '', provider: lastProvider, model: lastTargetModel, aborted: true, reason: 'exhausted' }); } catch (_) {}
    if (!res.headersSent) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 429, message: 'All Codex / OpenAI accounts exhausted' } }));
    }
}

module.exports = {
    getCodexCatalog,
    buildCodexCatalogSync,
    getCodexCatalogAsync,
    syncCodexAccountModelsDisk,
    forwardCodexRequest,
    resolveCodexEndpointUrl,
    normalizeModelForCodex,
};
