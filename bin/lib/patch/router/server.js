// Multi-Account Router: Loopback HTTP Proxy Server
const http = require('http');
const { getBindings, setBinding, setActiveAccount, getActiveAccountEmail, getCatalogTargetEmail, logTraffic } = require('./bindings.js');
const {
    loadAllAccounts,
    markAccountUnhealthy,
    isAccountHealthy,
    pickHealthyFallbackAccount,
    doesAccountHaveQuota,
    getRouterFailoverPolicy,
    recordAccountRateLimit,
    getAccountProvider,
    getRouterPolicyConfig,
} = require('./accounts.js');
const { handleApiRequest, tryInterceptCommand, isOriginRequestBlocked } = require('./api.js');
const { initRouterSessionToken, clearRouterSessionIfOwner } = require('./api_session.js');
const { getProxyAgent, getProxyUrl, resetProxyAgent } = require('./proxy_agent.js');
const { recordUpstreamOutcome, scanAndSelectWorkingProxy } = require('./proxy_discovery.js');
const { logModelError, extractHttpErrorMessage, rotateErrorLogsIfNeeded, recordRouterUiEvent } = require('./error_logger.js');
const { getAuthenticUserAgent, isGenuineAntigravityUserAgent } = require('./ua.js');
const { ensureGoEgress } = require('./go_egress.js');
const { openUpstreamRequestSync, decodeUpstreamBuffer } = require('./upstream_http.js');
const { isEligibilityRpc, normalizeEligibilityResponse } = require('./eligibility_middleware.js');
const { recordStreamStart } = require('./usage_live.js');
const { getShareAccountOverride } = require('./share_gateway.js');
const {
    resetModelCatalogCacheForTest,
    updateModelCatalogCache,
    mergeModelCatalogResponse,
    injectCrossProviderHiddenModels,
    getCachedGoogleCatalogResponse,
    invalidateGoogleCatalogCache,
} = require('./catalog_preserve.js');

// Keep private submodules synchronized whenever server.js is reloaded in tests.
for (const _sub of ['./router_watchdog.js', './router_routing.js', './router_failover.js', './router_stream.js']) {
    try { delete require.cache[require.resolve(_sub)]; } catch (_) {}
}

const {
    DEFAULT_PORT,
    MAX_API_BODY_BYTES,
    MAX_PROXY_BODY_BYTES,
    UPSTREAM_HOST,
    AICODE_UPSTREAM_HOST,
    MAX_FAILOVER_ATTEMPTS,
    routerState,
    captureNativeBearerSession,
    recordAccountProject,
    rewriteBodyProjectForAccount,
    getThinkingWatchdogConfig,
    abortActiveStream,
    createThinkingLoopMonitor,
    setLastCascadeId,
    hasOtherActiveGenStream,
} = require('./router_watchdog.js');
const {
    isInternalBackgroundModel,
    classifyUtilityRequest,
    resolveBackgroundRoute,
    extractCascadeId,
    resolveTokenForAccount,
    resolveTokenForCascade,
    handleNonGoogleProviderRequest,
    rewriteRequestModelInBody,
    extractRateLimitResetTime,
} = require('./router_routing.js');
const {
    handleEligibilityResponse,
    handleCandidateUpstreamError,
    handleModelAndExperimentsResponse,
    handleUpstreamHttpError,
} = require('./router_failover.js');
const { handleGenStreamResponse } = require('./router_stream.js');

function startMultiAccountRouter(port = DEFAULT_PORT, options = {}) {
    if (routerState.server && routerState.server.listening && !options.allowNewInstance) return routerState.server;
    const upstreamHost = options.upstreamHost || UPSTREAM_HOST;
    const upstreamPort = options.upstreamPort || 443;
    const useProxyAgent = options.upstreamProtocol !== 'http:';

    const srv = http.createServer((req, res) => {
        if (isOriginRequestBlocked(req)) {
            const blkHost = String(req?.headers?.host || req?.headers?.Host || '');
            const blkOrigin = String(req?.headers?.origin || req?.headers?.Origin || '');
            try {
                require('./error_logger.js').logModelError({
                    source: 'router',
                    category: 'security_block',
                    statusCode: 403,
                    reason: 'forbidden_origin_or_host',
                    path: req.url || '',
                    error: `Blocked HTTP 403 host=${blkHost || '-'} origin=${blkOrigin || '-'}`,
                });
            } catch (_) {}
            res.writeHead(403, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Forbidden origin or host' }));
        }
        if (req.url === '/healthz') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ status: 'ok', proxy: 'antigravity-multi-account-node' }));
        }
        const isLocalApi = req.url && (req.url.startsWith('/api/multi-account') || req.url.startsWith('/api/experiments') || req.url.startsWith('/api/usage') || req.url.startsWith('/api/share') || req.url.startsWith('/api/updater') || req.url.startsWith('/api/turbo') || req.url === '/ui_bundle.js');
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
            let body = Buffer.concat(chunks);
            let bodyStr = body.toString('utf8');
            if (handleApiRequest(req, res, bodyStr)) return;

            if (req.url && req.url.startsWith('/gemini-native/')) {
                if (!require('./addon_gate.js').isAddonPatchEnabled('gemini_key')) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 403, message: 'Gemini API Key patch is disabled. Enable it in Patches & Updates first.' } }));
                    return;
                }
                const extractedBg = extractCascadeId(bodyStr, getBindings(), (routerState.lastCascadeId && (Date.now() - routerState.lastCascadeTs < 3600000)) ? routerState.lastCascadeId : null);
                const modelMatchBg = bodyStr.match(/"(?:model|modelName|model_name)":\s*"([^"]+)"/) || req.url.match(/\/models\/([^/:?]+)/);
                const bgUa = String(req.headers['user-agent'] || '').toLowerCase();
                const bgClientHdr = String(req.headers['x-antigravity-client'] || '').toLowerCase();
                const bgClientTarget = (bgClientHdr === 'ide' || bgUa.includes('antigravity-ide') || bgUa.includes('agy/') || bodyStr.includes('"ideType":"JETBRAINS"') || bodyStr.includes('"ideType": "JETBRAINS"')) ? 'ide' : 'app';
                return require('./gemini_byok.js').handleGeminiNativeProxy(req, res, body, {
                    cascadeId: extractedBg.cascadeId,
                    model: modelMatchBg?.[1] || '',
                    isUtility: classifyUtilityRequest(modelMatchBg?.[1] || '', bodyStr),
                    clientTarget: bgClientTarget,
                    getProxyAgent,
                });
            }

            const bindings = getBindings();
            const freshLastId = (routerState.lastCascadeId && (Date.now() - routerState.lastCascadeTs < 3600000)) ? routerState.lastCascadeId : null;
            const extracted = extractCascadeId(bodyStr, bindings, freshLastId);
            let cascadeId = extracted.cascadeId;
            if (cascadeId && extracted.source !== 'none') {
                routerState.lastCascadeId = cascadeId;
                routerState.lastCascadeTs = Date.now();
            }

            if (tryInterceptCommand(req, res, bodyStr, cascadeId)) return;

            const isGen = req.url && (req.url.includes('streamGenerateContent') || req.url.includes('generateContent'));
            const isModelListRpc = req.url && req.url.includes('fetchAvailableModels');
            const isQuotaRpc = req.url && req.url.includes('retrieveUserQuota');
            const isFetchConfigRpc = req.url && (req.url.includes(':fetchConfig') || req.url.includes('/FetchConfig'));
            const isAiCodeRpc = req.url && (isFetchConfigRpc || req.url.includes(':fetchLicenses') || req.url.startsWith('/v1alpha'));
            const isExperimentsRpc = req.url && (req.url.includes(':listExperiments') || req.url.includes('listExperiments') || isFetchConfigRpc);
            const targetHost = isAiCodeRpc ? AICODE_UPSTREAM_HOST : upstreamHost;
            const isAccountRpc = req.url && (
                isGen ||
                isQuotaRpc ||
                isModelListRpc
            );
            const isEligRpc = isEligibilityRpc(req.url);
            const modelMatch = isGen ? bodyStr.match(/"(?:model|modelName|model_name)":\s*"([^"]+)"/) : null;
            let requestedModel = modelMatch?.[1] || null;
            const isUtilityReq = Boolean(isGen && classifyUtilityRequest(requestedModel, bodyStr));

            if (!cascadeId && !isGen && !isModelListRpc && !isQuotaRpc && freshLastId) {
                cascadeId = freshLastId;
            }

            // loadCodeAssist stays native: hijacking it breaks login onboarding (401).
            let token = null, boundEmail = 'Primary (Native)', isSub = false, parentEmail = null, parentModel = null;
            let initialRequestedEmail = 'Primary (Native)';
            let activeDefault = null;
            let reqClientTarget = 'app';
            let parentAcc = null;
            let sourceProvider = 'google_oauth';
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
                const explicitCid = extracted.source !== 'none' ? cascadeId : null;
                const existingChatEmail = explicitCid && bindings[explicitCid]
                    ? (typeof bindings[explicitCid] === 'object' ? bindings[explicitCid].email : bindings[explicitCid])
                    : null;
                const isCatalogOrQuotaRpc = isModelListRpc || isQuotaRpc;
                const catalogOverride = isCatalogOrQuotaRpc ? getCatalogTargetEmail(reqClientTarget) : '';
                const catalogAcc = catalogOverride ? accountsSnapshot[catalogOverride.toLowerCase()] : null;
                const effectiveCatalogOverride = (catalogAcc && isAccountHealthy(catalogAcc, accountsSnapshot)) ? catalogOverride : '';
                if (isCatalogOrQuotaRpc) {
                    // Model catalog & quota summary fetches never inherit routerState.lastCascadeId from unrelated concurrent chats.
                    boundEmail = (existingChatEmail && existingChatEmail !== 'Primary (Native)')
                        ? existingChatEmail
                        : (effectiveCatalogOverride || activeDefault || 'Primary (Native)');
                } else {
                    boundEmail = (shareAcctOverride && shareAcctOverride !== 'Primary (Native)')
                        ? shareAcctOverride
                        : ((existingChatEmail && existingChatEmail !== 'Primary (Native)')
                            ? existingChatEmail
                            : (activeDefault || 'Primary (Native)'));
                }
                initialRequestedEmail = boundEmail;

                if (isGen && cascadeId && !isUtilityReq) {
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
                parentAcc = parentEmail ? accountsSnapshot[parentEmail.toLowerCase()] : null;

                // Configurable routing for utility requests (chat titles, summaries, autocomplete)
                // across Codex, Custom Models, and Gemini Key accounts without touching chat bindings.
                if (isUtilityReq && targetAcc && getAccountProvider(targetAcc) !== 'google_oauth') {
                    const bgRoute = resolveBackgroundRoute({
                        requestedModel,
                        bodyStr,
                        activeAccount: targetAcc,
                        accountsSnapshot,
                        policy: getRouterPolicyConfig(),
                    });
                    if (bgRoute && bgRoute.account && bgRoute.account.email) {
                        const prevProv = getAccountProvider(targetAcc);
                        boundEmail = bgRoute.account.email;
                        targetAcc = bgRoute.account;
                        if (bgRoute.model) requestedModel = bgRoute.model;
                        if (bgRoute.bodyModelOverride) {
                            bodyStr = rewriteRequestModelInBody(bodyStr, bgRoute.bodyModelOverride);
                            body = Buffer.from(bodyStr, 'utf8');
                        }
                        logTraffic(`[BG_ROUTE] (${bgRoute.mode}) [${prevProv}] utility req -> [${boundEmail}] (${bgRoute.provider}:${requestedModel})`);
                    }
                }

                if (isModelListRpc && !isSub && (boundEmail === 'Primary (Native)' || !targetAcc || targetAcc.license_status === 'no_license')) {
                    const paidFallback = pickHealthyFallbackAccount(accountsSnapshot, [], activeDefault, requestedModel, parentAcc, parentModel, { sourceProvider: 'google_oauth' });
                    if (paidFallback && (!targetAcc || targetAcc.license_status === 'no_license' || String(targetAcc.tier_type || targetAcc.tier || '').toLowerCase().includes('no license'))) {
                        boundEmail = paidFallback;
                        targetAcc = accountsSnapshot[boundEmail.toLowerCase()];
                    }
                }

                const persistFailoverBinding = (targetEmail, failReason = _proactiveReason) => {
                    if (!isGen || shareAcctOverride || !targetEmail || targetEmail === 'Primary (Native)') return;
                    if (isUtilityReq || isInternalBackgroundModel(requestedModel)) return;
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
                sourceProvider = targetAcc ? getAccountProvider(targetAcc) : 'google_oauth';

                if (getRouterFailoverPolicy() === 'smart' && targetAcc && (!isAccountHealthy(targetAcc, accountsSnapshot) || (isGen && !doesAccountHaveQuota(targetAcc, requestedModel).ok))) {
                    const quotaCheck = isAccountHealthy(targetAcc, accountsSnapshot) ? doesAccountHaveQuota(targetAcc, requestedModel) : null;
                    const reason = quotaCheck ? quotaCheck.reason : (targetAcc.license_status || 'unhealthy');
                    _proactiveReason = reason;
                    const exclude = [boundEmail, targetAcc.email];
                    // Strict same-provider failover guard: never fail Codex/Gemini-Key over to Google OAuth
                    const healthyFallback = pickHealthyFallbackAccount(accountsSnapshot, exclude, activeDefault, requestedModel, parentAcc, parentModel, { sourceProvider });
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
                        targetAcc = accountsSnapshot[boundEmail.toLowerCase()] || targetAcc;
                    }
                }

                token = await resolveTokenForAccount(boundEmail);
                if (token && boundEmail !== initialRequestedEmail) {
                    persistFailoverBinding(boundEmail);
                }
                if (!token && boundEmail !== 'Primary (Native)') {
                    const failAcc = targetAcc || accountsSnapshot[boundEmail.toLowerCase()];
                    const failProvider = failAcc ? getAccountProvider(failAcc) : sourceProvider;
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
                    const nextAcc = pickHealthyFallbackAccount(accountsSnapshot, Array.from(triedEmails), null, requestedModel, parentAcc, parentModel, { sourceProvider: failProvider });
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
                        targetAcc = accountsSnapshot[boundEmail.toLowerCase()] || targetAcc;
                        token = await resolveTokenForAccount(boundEmail);
                        if (token && boundEmail !== initialRequestedEmail) {
                            persistFailoverBinding(boundEmail, skipReason);
                        }
                    }
                }

                const resolvedAcc = accountsSnapshot[String(boundEmail || '').toLowerCase()] || targetAcc;
                const resolvedProvider = resolvedAcc ? getAccountProvider(resolvedAcc) : 'google_oauth';
                const { isAddonPatchEnabled } = require('./addon_gate.js');
                const addonActiveForProvider = (
                    resolvedProvider === 'google_oauth'
                    || ((resolvedProvider === 'codex_oauth' || resolvedProvider === 'openai_api_key') && isAddonPatchEnabled('codex'))
                    || (resolvedProvider === 'gemini_api_key' && isAddonPatchEnabled('gemini_key'))
                    || (resolvedProvider === 'custom_endpoint' && isAddonPatchEnabled('models'))
                );
                if (resolvedAcc && resolvedProvider !== 'google_oauth' && !addonActiveForProvider) {
                    const reqName = resolvedProvider === 'custom_endpoint' ? 'Custom Models' : (resolvedProvider === 'gemini_api_key' ? 'Gemini API Key' : 'OpenAI Codex');
                    const errPayload = JSON.stringify({ error: { message: `${reqName} patch is disabled. Enable it in Patches & Updates or switch to a Google account.` } });
                    if (!res.headersSent) res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(errPayload);
                    return;
                }
                if (resolvedAcc && resolvedProvider !== 'google_oauth') {
                    await handleNonGoogleProviderRequest({
                        req, res, resolvedAcc, resolvedProvider, isModelListRpc, isGen, isQuotaRpc,
                        isUtilityReq, cascadeId, requestedModel, bodyStr, bindings, accountsSnapshot,
                        reqClientTarget, useProxyAgent,
                    });
                    return;
                }
                const allowGoogleSwrCache = isModelListRpc
                    && process.env.ANTIGRAVITY_TEST !== '1'
                    && !process.env.NODE_TEST_CONTEXT
                    && !String(req.url || '').includes('force=1')
                    && !(bodyStr && bodyStr.includes('"noCache":true'));
                if (allowGoogleSwrCache) {
                    const tierStr = String(resolvedAcc?.tier_type || resolvedAcc?.tier || '').toLowerCase();
                    const isPaidAccount = tierStr ? tierStr.includes('paid') : undefined;
                    const cachedCat = getCachedGoogleCatalogResponse(boundEmail, {
                        isPaidAccount,
                        activeAccount: resolvedAcc || null,
                        accountsSnapshot,
                    });
                    if (cachedCat && cachedCat.body) {
                        const outBuf = Buffer.from(cachedCat.body, 'utf8');
                        res.writeHead(200, {
                            'Content-Type': 'application/json; charset=utf-8',
                            'Content-Length': outBuf.length,
                            'X-Agy-Catalog-Cache': cachedCat.stale ? 'swr' : 'hit',
                        });
                        res.end(outBuf);
                        return;
                    }
                }
                if (isModelListRpc && resolvedAcc && !isAccountHealthy(resolvedAcc, accountsSnapshot)) {
                    invalidateGoogleCatalogCache(boundEmail);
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

                let latestAccSnap = accountsSnapshot && currentEmail && currentEmail !== 'Primary (Native)'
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

                const attemptState = {
                    settled: false,
                    retryingTtfb: false,
                    streamTimer: null,
                    thinkingTimer: null,
                    thinkingHardTimer: null,
                    zeroTokenTimer: null,
                    ttfbTimer: null,
                };
                const streamRegKey = cascadeId || `gen_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

                const clearTimers = () => {
                    if (attemptState.ttfbTimer) { clearTimeout(attemptState.ttfbTimer); attemptState.ttfbTimer = null; }
                    if (attemptState.streamTimer) { clearTimeout(attemptState.streamTimer); attemptState.streamTimer = null; }
                    if (attemptState.thinkingTimer) { clearTimeout(attemptState.thinkingTimer); attemptState.thinkingTimer = null; }
                    if (attemptState.thinkingHardTimer) { clearTimeout(attemptState.thinkingHardTimer); attemptState.thinkingHardTimer = null; }
                    if (attemptState.zeroTokenTimer) { clearTimeout(attemptState.zeroTokenTimer); attemptState.zeroTokenTimer = null; }
                };

                const finishInFlight = () => {
                    clearTimers();
                    if (routerState.activeGenStreams.get(streamRegKey)?.owner === upReqRef) {
                        routerState.activeGenStreams.delete(streamRegKey);
                    }
                };
                const upReqRef = {};
                activeCleanup = finishInFlight;

                const watchdogCfg = isGen ? getThinkingWatchdogConfig(options) : { enabled: false, timeoutSec: 0, timeoutMs: 0 };
                const ttfbTimeoutMs = typeof options.ttfbTimeoutMs === 'number'
                    ? options.ttfbTimeoutMs
                    : (isGen ? (watchdogCfg.enabled ? 60000 : 120000) : 25000);
                attemptState.ttfbTimer = setTimeout(() => {
                    if (attemptState.settled || reqAborted) return;
                    if (isGen && watchdogCfg.enabled && attemptNum === 1 && !res.headersSent) {
                        attemptState.retryingTtfb = true;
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

                if (isGen) {
                    try {
                        recordStreamStart(cascadeId, requestedModel, { account: currentEmail, provider: 'google_oauth' });
                    } catch (_) {}
                }
                const upReq = openUpstreamRequestSync({
                    ...upOpts,
                    protocol: options.upstreamProtocol || 'https:',
                    useProxyAgent,
                    accountKey: currentEmail,
                    proxyUrl: useProxyAgent ? (getProxyUrl() || '') : '',
                }, (upRes) => {
                    if (attemptState.ttfbTimer) { clearTimeout(attemptState.ttfbTimer); attemptState.ttfbTimer = null; }

                    logTraffic(`${isAccountRpc ? (isGen ? (isSub ? 'SubagentGen' : 'ChatGen') : 'AccountRpc') : 'ControlPlane'}: [${cascadeId || 'general'}] <- Upstream Response: ${upRes.statusCode}`);
                    if (upRes.statusCode >= 200 && upRes.statusCode < 400) {
                        recordUpstreamOutcome({ statusCode: upRes.statusCode });
                    }

                    const reqState = { get aborted() { return reqAborted; } };
                    const upCtx = {
                        options, req, res, upReq, upRes, upReqRef,
                        currentEmail, currentToken, attemptNum, attemptOpts, attemptStartMs,
                        cascadeId, isSub, isGen, isAccountRpc, isEligRpc, isModelListRpc, isExperimentsRpc, isUtilityReq,
                        requestedModel, effectiveModel, effectiveProxy, initialRequestedEmail, activeDefault, reqClientTarget,
                        parentAcc, parentEmail, parentModel, latestAccSnap, sourceProvider, token, bindings, accountsSnapshot,
                        failoverChain, triedEmails, maxAttempts, streamRegKey, watchdogCfg, bodyStr, headers,
                        attemptState, reqState, finishInFlight, sendAttempt,
                    };
                    if (handleEligibilityResponse(upCtx)) return;
                    if (handleCandidateUpstreamError(upCtx)) return;
                    if (handleModelAndExperimentsResponse(upCtx)) return;
                    if (isGen && upRes.statusCode === 200 && handleGenStreamResponse(upCtx)) return;
                    if (handleUpstreamHttpError(upCtx)) return;
                    const isHttpErr = upRes.statusCode >= 400;
                    const resHeaders = { ...upRes.headers };
                    delete resHeaders['transfer-encoding'];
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
                        attemptState.settled = true;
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
                        attemptState.settled = true;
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
                    upRes.on('close', () => { attemptState.settled = true; finishInFlight(); });
                });
                activeUpReq = upReq;

                upReq.on('error', (err) => {
                    if (attemptState.retryingTtfb) return;
                    attemptState.settled = true;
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
                            const outBuf = Buffer.from(mergeModelCatalogResponse(JSON.stringify({ models: {} }), { isFallback: true, isPaidAccount: true, activeAccount: latestAccSnap, accountsSnapshot }), 'utf8');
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
        if (!options.allowNewInstance && routerState.server === srv) routerState.server = null;
        if (err.code !== 'EADDRINUSE') console.error('[MultiAccountRouter] Error:', err.message);
    });
    srv.sessionToken = initRouterSessionToken(port, options, srv);
    srv.on('close', () => { clearRouterSessionIfOwner(srv); });
    const host = options.host || process.env.ANTIGRAVITY_ROUTER_HOST || '127.0.0.1';
    srv.listen(port, host, () => {
        const boundPort = Number(srv.address()?.port || port || 41999) || 41999;
        srv.sessionToken = initRouterSessionToken(boundPort, { ...options, sessionToken: srv.sessionToken }, srv);
        logTraffic(`MultiAccountRouter started on ${host}:${port}`);
        if (!options.allowNewInstance && process.env.ANTIGRAVITY_TEST !== '1' && !process.env.NODE_TEST_CONTEXT) {
            try { void ensureGoEgress(); } catch (_) {}
            try { rotateErrorLogsIfNeeded(); } catch (_) {}
            try { const t = setInterval(() => { try { rotateErrorLogsIfNeeded(); } catch (_) {} }, 3600000); if (t.unref) t.unref(); } catch (_) {}
            try { require('./share_gateway.js').initPersistedShares(); } catch (_) {}
        }
    });
    if (!options.allowNewInstance) routerState.server = srv;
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
    resetModelCatalogCacheForTest,
    injectCrossProviderHiddenModels,
    recordAccountProject,
    rewriteBodyProjectForAccount,
    isInternalBackgroundModel,
    classifyUtilityRequest,
    resolveBackgroundRoute,
};
