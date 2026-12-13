// Native Antigravity Gemini BYOK (Connect-RPC + /gemini-native transparent failover proxy)
// and v1beta Developer API fallback (for targets without SetGeminiApiKey, e.g. IDE v2.10.0).
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const {
    loadAllAccounts,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    recordAccountRateLimit,
    clearAccountRateLimit,
    pickHealthyFallbackAccount,
    upsertProviderAccount,
    maskKeySuffix,
} = require('./accounts.js');
const {
    setBinding,
    setActiveAccount,
    logTraffic,
} = require('./bindings.js');
const { recordStreamStart, recordStreamUsageChunk, recordStreamEnd } = require('./usage_live.js');
const { getProxyAgent } = require('./proxy_agent.js');
const { logModelError, extractHttpErrorMessage, recordRouterUiEvent } = require('./error_logger.js');
const { getLsRuntimeFilePath, recordLsRuntimeInfo, discoverLocalLanguageServer, callLanguageServerRpc } = require('./ls_rpc.js');
for (const _sub of ['./gemini_byok_catalog.js', './gemini_byok_native.js']) {
    try { delete require.cache[require.resolve(_sub)]; } catch (_) {}
}
const {
    GEMINI_THINKING_TIERS,
    NON_CHAT_GEMINI_SLUG_RE,
    resolveDevApiOrigin,
    sendJsonResponse,
    bufferStream,
    pickGeminiByokQuotaInfo,
    syncGeminiAccountModelsDisk,
    buildModelCatalogFromDeveloperModels,
    fetchDeveloperModels,
    pickSafeGeminiDevFallback,
    resolveGeminiByokModelSpec,
    mapCloudCodeModelToDevSlug,
} = require('./gemini_byok_catalog.js');
const {
    getNativeGeminiApiKeyStatus,
    setNativeGeminiApiKey,
    performGeminiNativeAttempt,
    handleGeminiNativeProxy,
    syncNativeByokForSwitch,
} = require('./gemini_byok_native.js');

const MAX_FAILOVER_ATTEMPTS = 6;

function foldSystemInstructionIntoUserContent(reqObj) {
    if (!reqObj || typeof reqObj !== 'object' || !reqObj.systemInstruction) return reqObj;
    const parts = Array.isArray(reqObj.systemInstruction.parts) ? reqObj.systemInstruction.parts : [];
    const sysTexts = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean);
    const out = { ...reqObj };
    delete out.systemInstruction;
    if (!sysTexts.length) return out;
    const prefixText = `[System Instructions]\n${sysTexts.join('\n')}`;
    const contents = Array.isArray(out.contents) ? out.contents.map((c) => (c && typeof c === 'object' ? { ...c, parts: Array.isArray(c.parts) ? [...c.parts] : [] } : c)) : [];
    const userIdx = contents.findIndex((c) => c && (c.role === 'user' || !c.role));
    if (userIdx >= 0) {
        contents[userIdx].parts.unshift({ text: prefixText });
    } else {
        contents.unshift({ role: 'user', parts: [{ text: prefixText }] });
    }
    out.contents = contents;
    return out;
}

function sanitizeDeveloperRequestBody(innerReq, devSlug = '', forceFoldSystem = false, requestedTier = '', stripThinkingConfig = false) {
    if (!innerReq || typeof innerReq !== 'object') return innerReq;
    let out = { ...innerReq };
    const slug = String(devSlug || '').trim();
    const isGemma = /^gemma-/i.test(slug);
    const gc = (out.generationConfig && typeof out.generationConfig === 'object') ? { ...out.generationConfig } : {};
    if (stripThinkingConfig) {
        delete gc.thinkingConfig;
    } else {
        const existingTc = (gc.thinkingConfig && typeof gc.thinkingConfig === 'object') ? { ...gc.thinkingConfig } : {};
        if (typeof existingTc.thinkingLevel === 'number') {
            const lvlMap = { 1: 'LOW', 2: 'MEDIUM', 3: 'HIGH', 100: 'HIGH' };
            existingTc.thinkingLevel = lvlMap[existingTc.thinkingLevel] || 'HIGH';
        } else if (typeof existingTc.thinkingLevel === 'string') {
            const up = existingTc.thinkingLevel.toUpperCase();
            if (up === 'XHIGH' || up === 'MAX') existingTc.thinkingLevel = 'HIGH';
        }
        const tierObj = GEMINI_THINKING_TIERS.find((t) => t.key === String(requestedTier || '').toLowerCase());
        if (tierObj && !isGemma && !existingTc.thinkingLevel && existingTc.thinkingBudget == null) {
            if (/^gemini-2\.5/i.test(slug)) {
                existingTc.thinkingBudget = tierObj.budget;
            } else if (/^gemini-(?:3|4|omni|flash-latest|pro-latest|flash-lite-latest)/i.test(slug)) {
                existingTc.thinkingLevel = tierObj.apiLevel;
            }
        }
        if (Object.keys(existingTc).length > 0) gc.thinkingConfig = existingTc;
    }
    if (Object.keys(gc).length > 0) {
        out.generationConfig = gc;
    } else {
        delete out.generationConfig;
    }
    if (forceFoldSystem || /^(?:gemma-|antigravity-preview)/i.test(slug)) {
        out = foldSystemInstructionIntoUserContent(out);
    }
    return out;
}

// Fallback generator for IDE v2.10.0 / non-native BYOK targets sending /v1internal:generateContent|streamGenerateContent.
async function forwardDeveloperApiGenerate(req, res, bodyStr, { account, accountsMap, model, cascadeId, isStream, isUtility = false, clientTarget = '', getProxyAgent: customProxyFn }) {
    const accounts = accountsMap || loadAllAccounts();
    let parsedBody = {};
    try { parsedBody = bodyStr ? JSON.parse(bodyStr) : {}; } catch (_) {}
    const rawInner = (parsedBody && typeof parsedBody.request === 'object' && parsedBody.request) ? parsedBody.request : parsedBody;
    const rawModel = model || parsedBody?.model || 'gemini-4-hydrogen';
    const initialSpec = resolveGeminiByokModelSpec(rawModel, account);
    let devSlug = initialSpec.slug;
    const requestedTier = initialSpec.tier;
    let stripThinkingConfig = false;
    let foldSysInstruction = /^(?:gemma-|antigravity-preview)/i.test(devSlug);
    const action = isStream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const tried = new Set();
    const failedSlugsForKey = new Set();
    let modelFallbackCount = 0;
    let currentAcc = account;

    for (let attempt = 1; attempt <= MAX_FAILOVER_ATTEMPTS && currentAcc; attempt++) {
        tried.add(currentAcc.email);
        const origin = resolveDevApiOrigin(currentAcc.base_url);
        const reqPath = `/v1beta/models/${encodeURIComponent(devSlug)}:${action}`;
        const innerReq = sanitizeDeveloperRequestBody(rawInner, devSlug, foldSysInstruction, requestedTier, stripThinkingConfig);
        const outPayload = Buffer.from(JSON.stringify(innerReq), 'utf8');
        const usageModel = requestedTier ? `${devSlug}-${requestedTier}` : devSlug;
        const usageMeta = { account: currentAcc.email, provider: 'gemini_api_key', model: usageModel, reasoningEffort: requestedTier };
        try {
            recordStreamStart(cascadeId, usageModel, usageMeta);
            logTraffic(`GeminiByokGen: [${cascadeId || 'general'}] -> Account: [${currentAcc.email}] | Model: ${devSlug}${requestedTier ? `/${requestedTier}` : ''} | Path: ${reqPath}`);
            const proxyAgent = customProxyFn ? customProxyFn() : getProxyAgent();
            const upRes = await performGeminiNativeAttempt({
                origin,
                reqPath,
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: isStream ? 'text/event-stream' : 'application/json' },
                bodyBuf: outPayload,
                apiKey: currentAcc.api_key,
                proxyAgent,
            });
            const status = Number(upRes.statusCode) || 500;
            logTraffic(`GeminiByokGen: [${cascadeId || 'general'}] <- Upstream Response: ${status} [${currentAcc.email}]`);
            if (status >= 200 && status < 300) {
                clearAccountUnhealthy(currentAcc.email);
                clearAccountRateLimit(currentAcc.email);
                if (!isStream) {
                    const txt = await bufferStream(upRes, 8 * 1024 * 1024);
                    let respObj = {};
                    try { respObj = JSON.parse(txt); } catch (_) {}
                    const outStr = JSON.stringify({ response: respObj });
                    try { recordStreamUsageChunk(cascadeId, outStr, usageModel, usageMeta); } catch (_) {}
                    try { recordStreamEnd(cascadeId, usageMeta); } catch (_) {}
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(outStr);
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    Connection: 'keep-alive',
                });
                let sseBuf = '';
                const writeBackpressured = (textChunk) => {
                    if (res.writableEnded || res.destroyed) return;
                    if (res.write(textChunk) === false && typeof res.once === 'function' && !upRes.destroyed) {
                        upRes.pause();
                        res.once('drain', () => {
                            try { upRes.resume(); } catch (_) {}
                        });
                    }
                };
                let upResEnded = false;
                let streamSettled = false;
                const onClientClose = () => {
                    if (res.writableEnded) return;
                    try { upRes.req?.destroy(); } catch (_) {}
                    try { upRes.destroy(); } catch (_) {}
                };
                if (res && typeof res.once === 'function') res.once('close', onClientClose);
                upRes.setEncoding('utf8');
                upRes.on('data', (chunk) => {
                    if (streamSettled) return;
                    sseBuf += chunk;
                    const lines = sseBuf.split('\n');
                    sseBuf = lines.pop() || '';
                    for (const line of lines) {
                        const trimmed = line.trim();
                        if (!trimmed.startsWith('data:')) continue;
                        const dataStr = trimmed.slice(5).trim();
                        if (!dataStr || dataStr === '[DONE]') {
                            writeBackpressured(`${trimmed}\n\n`);
                            continue;
                        }
                        try {
                            const chunkJson = JSON.parse(dataStr);
                            const wrapped = chunkJson.response ? chunkJson : { response: chunkJson };
                            const outLine = `data: ${JSON.stringify(wrapped)}\n\n`;
                            try { recordStreamUsageChunk(cascadeId, outLine, usageModel, usageMeta); } catch (_) {}
                            writeBackpressured(outLine);
                        } catch (_) {
                            writeBackpressured(`${trimmed}\n\n`);
                        }
                    }
                });
                upRes.on('end', () => {
                    upResEnded = true;
                    if (streamSettled) return;
                    streamSettled = true;
                    if (res && typeof res.removeListener === 'function') res.removeListener('close', onClientClose);
                    if (sseBuf.trim().startsWith('data:')) {
                        const dataStr = sseBuf.trim().slice(5).trim();
                        if (dataStr && dataStr !== '[DONE]') {
                            try {
                                const chunkJson = JSON.parse(dataStr);
                                const outLine = `data: ${JSON.stringify(chunkJson.response ? chunkJson : { response: chunkJson })}\n\n`;
                                try { recordStreamUsageChunk(cascadeId, outLine, usageModel, usageMeta); } catch (_) {}
                                if (!res.writableEnded && !res.destroyed) res.write(outLine);
                            } catch (_) {}
                        }
                    }
                    try { recordStreamEnd(cascadeId, usageMeta); } catch (_) {}
                    if (!res.writableEnded) res.end();
                });
                upRes.on('error', () => {
                    if (streamSettled) return;
                    streamSettled = true;
                    if (res && typeof res.removeListener === 'function') res.removeListener('close', onClientClose);
                    try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'stream_error' }); } catch (_) {}
                    try { if (!res.writableEnded) res.end(); } catch (_) {}
                });
                upRes.once('close', () => {
                    if (res && typeof res.removeListener === 'function') res.removeListener('close', onClientClose);
                    if (streamSettled || upResEnded) return;
                    streamSettled = true;
                    try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: res.destroyed ? 'client_closed' : 'upstream_closed' }); } catch (_) {}
                    try { if (!res.writableEnded && !res.destroyed) res.end(); } catch (_) {}
                });
                return;
            }

            const errBody = await bufferStream(upRes);
            // If model rejects Developer instruction (e.g. Gemma/preview), fold systemInstruction into user content first before falling back.
            if (status === 400 && !foldSysInstruction && rawInner?.systemInstruction && /Developer instruction is not enabled/i.test(errBody)) {
                foldSysInstruction = true;
                tried.delete(currentAcc.email);
                continue;
            }
            if (status === 400 && !stripThinkingConfig && /thinking(?:Level|Budget|_config)?|includeThoughts/i.test(errBody)) {
                stripThinkingConfig = true;
                tried.delete(currentAcc.email);
                continue;
            }
            // If chosen model is retired (404), unsupported on v1beta (400), or Free-Tier limit 0 on this key, swap to a healthy slug on the same key before rotating keys
            const isModelNotFound = status === 404 && /no longer available|not found|not supported for generateContent/i.test(errBody);
            const isUnsupportedModel = status === 400 && /Developer instruction is not enabled|not supported for generateContent|unsupported model|model.*is not supported/i.test(errBody);
            const isZeroLimitTier = status === 429 && /limit:\s*0\b/i.test(errBody);
            if ((isModelNotFound || isUnsupportedModel || isZeroLimitTier) && modelFallbackCount < 2) {
                failedSlugsForKey.add(devSlug);
                const nextSlug = pickSafeGeminiDevFallback(currentAcc, failedSlugsForKey);
                if (nextSlug && !failedSlugsForKey.has(nextSlug)) {
                    modelFallbackCount++;
                    devSlug = nextSlug;
                    stripThinkingConfig = false;
                    foldSysInstruction = /^(?:gemma-|antigravity-preview)/i.test(nextSlug);
                    tried.delete(currentAcc.email);
                    continue;
                }
            }
            const cls = classifyHttpError(status, errBody);
            const errId = logModelError({
                source: 'gemini_dev_fallback',
                category: 'http_error',
                model: devSlug,
                cascadeId,
                account: currentAcc.email,
                statusCode: status,
                reason: cls.reason || `http_${status}`,
                path: reqPath,
                error: extractHttpErrorMessage(errBody, status),
                bodySnippet: errBody,
            });
            if (status === 429) recordAccountRateLimit(currentAcc.email, { statusCode: 429, model: devSlug, message: cls.message });
            else markAccountUnhealthy(currentAcc.email, cls.reason || `http_${status}`, cls.message, cls.cooldownMs || 300000, currentAcc);

            const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', rawModel, currentAcc, rawModel, { sourceProvider: 'gemini_api_key' });
            const nextAcc = nextEmail ? accounts[String(nextEmail).toLowerCase()] : null;
            if (nextAcc && nextAcc.api_key) {
                const prev = currentAcc.email;
                currentAcc = nextAcc;
                if (!isUtility) {
                    setActiveAccount(nextAcc.email, clientTarget || undefined);
                    if (cascadeId && cascadeId !== 'general') setBinding(cascadeId, nextAcc.email, rawModel);
                    recordRouterUiEvent({
                        type: 'failover',
                        fromAccount: prev,
                        toAccount: nextAcc.email,
                        statusCode: status,
                        reason: cls.reason || `http_${status}`,
                        errorId: errId,
                        cascadeId,
                        message: `Switched Gemini API key to ${nextAcc.email}`,
                    });
                }
                continue;
            }
            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: cls.reason || `http_${status}` }); } catch (_) {}
            if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' });
            if (!res.writableEnded) res.end(errBody);
            return;
        } catch (err) {
            try { recordStreamEnd(cascadeId, { ...usageMeta, aborted: true, reason: 'network_error' }); } catch (_) {}
            if (currentAcc && attempt < MAX_FAILOVER_ATTEMPTS) {
                markAccountUnhealthy(currentAcc.email, 'network_error', err?.message || 'Gemini API network error', 60000, currentAcc);
                const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', rawModel, currentAcc, rawModel, { sourceProvider: 'gemini_api_key' });
                const nextAcc = nextEmail ? accounts[String(nextEmail).toLowerCase()] : null;
                if (nextAcc && nextAcc.api_key) {
                    currentAcc = nextAcc;
                    continue;
                }
            }
            return sendJsonResponse(res, 502, { error: { code: 502, message: `Gemini API fallback error: ${err.message}` } });
        }
    }

    try { recordStreamEnd(cascadeId, { account: currentAcc?.email || '', provider: 'gemini_api_key', model: devSlug, aborted: true, reason: 'exhausted' }); } catch (_) {}
    return sendJsonResponse(res, 429, { error: { code: 429, message: 'No healthy Gemini API key available' } });
}

async function addAndActivateGeminiApiKey({ label, apiKey, baseUrl = '', paidMetered = false, contextWindow = undefined, validateKey = true, hasActiveStreams, restartLs }) {
    const key = String(apiKey || '').trim();
    if (!key) return { ok: false, error: 'Gemini API key is required' };
    let discovered = null;
    if (validateKey) {
        discovered = await fetchDeveloperModels(key, { baseUrl, proxyAgent: getProxyAgent() });
        if (!discovered.ok) {
            return { ok: false, error: discovered.error || 'Gemini API key validation failed', statusCode: discovered.statusCode || 400 };
        }
    }
    const modelIds = (discovered?.models || [])
        .filter((m) => Array.isArray(m?.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((slug) => Boolean(slug) && !NON_CHAT_GEMINI_SLUG_RE.test(slug));
    const saved = upsertProviderAccount({
        provider: 'gemini_api_key',
        label: label || `Gemini Key ••••${maskKeySuffix(key)}`,
        apiKey: key,
        baseUrl,
        paidMetered: Boolean(paidMetered),
        contextWindow,
        availableModels: modelIds,
    });
    if (!saved) return { ok: false, error: 'Failed to save Gemini API key account' };
    let syncRes = { ok: true, mode: 'router_direct', restarted: false };
    if (typeof restartLs === 'function') {
        syncRes = await syncNativeByokForSwitch({ targetAccount: saved, hasActiveStreams, restartLs });
    }
    return { ok: true, account: saved, sync: syncRes, modelCount: modelIds.length };
}

module.exports = {
    getLsRuntimeFilePath,
    recordLsRuntimeInfo,
    discoverLocalLanguageServer,
    callLanguageServerRpc,
    getNativeGeminiApiKeyStatus,
    setNativeGeminiApiKey,
    handleGeminiNativeProxy,
    fetchDeveloperModels,
    buildModelCatalogFromDeveloperModels,
    syncNativeByokForSwitch,
    forwardDeveloperApiGenerate,
    mapCloudCodeModelToDevSlug,
    resolveGeminiByokModelSpec,
    pickGeminiByokQuotaInfo,
    syncGeminiAccountModelsDisk,
    NON_CHAT_GEMINI_SLUG_RE,
    addAndActivateGeminiApiKey,
};
