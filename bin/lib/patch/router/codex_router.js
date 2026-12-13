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

function bufferStream(stream, limit = 1024 * 1024) {
    return new Promise((resolve) => {
        const chunks = [];
        let len = 0;
        stream.on('data', (c) => {
            len += c.length;
            if (len <= limit) chunks.push(c);
        });
        stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        stream.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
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

    for (let attempt = 1; attempt <= MAX_FAILOVER_ATTEMPTS && currentAcc; attempt++) {
        tried.add(currentAcc.email);
        const provider = getAccountProvider(currentAcc);
        const isOpenAIKey = provider === 'openai_api_key';
        let modelSpec = overrideModel
            ? { model: overrideModel, effort: '' }
            : normalizeModelSpecForCodex(model || parsedBody?.model, accounts, currentAcc);
        let targetModel = modelSpec.model;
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

        try {
            const proxyAgent = customProxy ? customProxy() : getProxyAgent();
            const upRes = await performCodexHttp({ endpointUrl, headers, payloadStr, proxyAgent });
            const status = Number(upRes.statusCode) || 500;

            if (status >= 200 && status < 300) {
                clearAccountUnhealthy(currentAcc.email);
                clearAccountRateLimit(currentAcc.email);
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

                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                });

                let sseBuf = '';
                let dataLines = [];
                let sentTerminal = false;
                let streamFailed = false;
                const writeBackpressured = (chunkText) => {
                    if (res.writableEnded || res.destroyed) return;
                    if (res.write(chunkText) === false && typeof res.once === 'function' && !upRes.destroyed) {
                        upRes.pause();
                        res.once('drain', () => {
                            try { upRes.resume(); } catch (_) {}
                        });
                    }
                };
                const onClientClose = () => {
                    if (!res.writableEnded) {
                        try { upRes.req?.destroy(); } catch (_) {}
                        try { upRes.destroy(); } catch (_) {}
                    }
                };
                if (req && typeof req.once === 'function') req.once('close', onClientClose);

                const flushEvent = () => {
                    const dataStr = dataLines.join('\n').trim();
                    dataLines = [];
                    if (!dataStr) return;
                    if (dataStr === '[DONE]') {
                        if (!sentTerminal && !streamFailed) {
                            sentTerminal = true;
                            writeBackpressured(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP', index: 0 }] } })}\n\n`);
                        }
                        return;
                    }
                    let evJson = null;
                    try { evJson = JSON.parse(dataStr); } catch (_) { return; }
                    const candidate = codexTranslator.mapCodexChunkToGemini(evJson, stateKey, streamKey, toolSchemas);
                    if (!candidate) return;
                    if (candidate._failed) {
                        streamFailed = true;
                        sentTerminal = true;
                        writeBackpressured(`data: ${JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', message: candidate.error?.message || 'Codex upstream response failed' } })}\n\n`);
                        return;
                    }
                    const { usageMetadata, ...candClean } = candidate;
                    if (candClean.finishReason) sentTerminal = true;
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
                    if (req && typeof req.removeListener === 'function') req.removeListener('close', onClientClose);
                    if (sseBuf.trim().startsWith('data:')) dataLines.push(sseBuf.trim().slice(5).replace(/^ /, ''));
                    flushEvent();
                    if (!sentTerminal && !streamFailed && !res.writableEnded) {
                        res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP', index: 0 }] } })}\n\n`);
                    }
                    let finalStats = null;
                    try { finalStats = recordStreamEnd(cascadeId, streamFailed ? { ...usageMeta, aborted: true, reason: 'response_failed' } : usageMeta); } catch (_) {}
                    try { if (finalStats?.usageReported) logTraffic(formatCodexCacheLog(currentAcc.email, usageModel, promptCacheKey, finalStats)); } catch (_) {}
                    if (!res.writableEnded) res.end();
                });
                upRes.on('error', () => {
                    if (req && typeof req.removeListener === 'function') req.removeListener('close', onClientClose);
                    try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'stream_error' }); } catch (_) {}
                    if (!res.writableEnded) res.end();
                });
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
                    currentAcc = nextObj;
                    if (!isUtility) {
                        setActiveAccount(nextObj.email, clientTarget || undefined);
                        if (cascadeId && cascadeId !== 'general') setBinding(cascadeId, nextObj.email, targetModel);
                        recordRouterUiEvent({
                            type: 'failover',
                            fromAccount: prevEmail,
                            toAccount: nextObj.email,
                            statusCode: status,
                            reason: cls.reason || `http_${status}`,
                            errorId: errId,
                            cascadeId,
                            message: `Switched Codex account to ${nextObj.email}`,
                        });
                    }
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
                    currentAcc = nextObj;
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

    try { recordStreamEnd(cascadeId, { account: currentAcc?.email || '', provider, model: targetModel, aborted: true, reason: 'exhausted' }); } catch (_) {}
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
