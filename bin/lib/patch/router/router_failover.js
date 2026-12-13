'use strict';
/**
 * Upstream eligibility, model catalog / experiment response adapters, HTTP error logging, and multi-account failover.
 */
const { setBinding, setActiveAccount, logTraffic } = require('./bindings.js');
const {
    loadAllAccounts,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    pickHealthyFallbackAccount,
    getRouterFailoverPolicy,
    markModelUnsupported,
    recordAccountRateLimit,
    getAccountProvider,
} = require('./accounts.js');
const { getProxyAgent, resetProxyAgent } = require('./proxy_agent.js');
const { recordUpstreamOutcome } = require('./proxy_discovery.js');
const { logModelError, extractHttpErrorMessage, recordRouterUiEvent } = require('./error_logger.js');
const { decodeUpstreamBuffer } = require('./upstream_http.js');
const { normalizeEligibilityResponse } = require('./eligibility_middleware.js');
const { mergeRpcExperimentsResponse } = require('./experiments.js');
const { mergeModelCatalogResponse, recordGoogleCatalogResponse } = require('./catalog_preserve.js');
const {
    getNativeBearerEmailHint,
    captureNativeBearerSession,
    buildAccountAttributionSuffix,
    enrichUpstreamErrorPayload,
    recordAccountProject,
} = require('./router_watchdog.js');
const {
    isInternalBackgroundModel,
    extractRateLimitResetTime,
    resolveTokenForAccount,
} = require('./router_routing.js');

function handleEligibilityResponse(ctx) {
    const {
        req, res, upRes, currentEmail, currentToken, attemptNum, attemptOpts, attemptStartMs,
        cascadeId, isEligRpc, effectiveModel, effectiveProxy, failoverChain, triedEmails,
        sourceProvider, headers, bodyStr, attemptState, reqState, finishInFlight, sendAttempt,
    } = ctx;
    if (!isEligRpc) return false;
    if (isEligRpc) {
        const resChunks = [];
        let resBytes = 0;
        const MAX_ELIG_BYTES = 4 * 1024 * 1024;
        upRes.on('data', (c) => {
            if (resBytes < MAX_ELIG_BYTES) {
                resChunks.push(c);
                resBytes += c.length;
            }
        });
        upRes.on('error', (err) => {
            attemptState.settled = true;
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
            attemptState.settled = true;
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
            if (isEligFailStatus && !reqState.aborted && !res.headersSent && !attemptOpts.eligFallbackRetried) {
                if (effectiveEligEmail) triedEmails.add(effectiveEligEmail.toLowerCase());
                let fbEmail = pickHealthyFallbackAccount(eligAccounts, Array.from(triedEmails), null, null, null, null, { sourceProvider: 'google_oauth', allowPaidKeyFailover: false });
                while (fbEmail && !reqState.aborted) {
                    triedEmails.add(fbEmail.toLowerCase());
                    const fbToken = await resolveTokenForAccount(fbEmail);
                    if (reqState.aborted || res.headersSent) return;
                    if (fbToken) {
                        logTraffic(`[ELIGIBILITY_FAILOVER] [${req.url}] [${effectiveEligEmail || currentEmail}] returned HTTP ${upRes.statusCode}; retrying with [${fbEmail}]`);
                        sendAttempt(fbEmail, fbToken, attemptNum + 1, { eligFallbackRetried: true });
                        return;
                    }
                    fbEmail = pickHealthyFallbackAccount(eligAccounts, Array.from(triedEmails), null, null, null, null, { sourceProvider: 'google_oauth', allowPaidKeyFailover: false });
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
        upRes.on('close', () => {
            if (attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            if (!reqState?.aborted && !res.headersSent && !res.writableEnded) {
                try {
                    const offlineNorm = normalizeEligibilityResponse(req.url, 403, JSON.stringify({ error: { code: 403, message: 'Upstream stream closed prematurely' } }));
                    const outBuf = Buffer.from(offlineNorm.bodyStr, 'utf8');
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                    res.end(outBuf);
                } catch (_) {}
            } else if (res.headersSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (_) {}
            }
        });
        return true;
    }
    return true;
}

function handleCandidateUpstreamError(ctx) {
    const {
        req, res, upRes, currentEmail, currentToken, attemptNum, attemptOpts, attemptStartMs,
        cascadeId, isSub, isGen, isAccountRpc, isModelListRpc, isUtilityReq,
        requestedModel, effectiveModel, effectiveProxy, initialRequestedEmail, activeDefault, reqClientTarget,
        parentAcc, parentEmail, parentModel, latestAccSnap, sourceProvider, token, bindings, accountsSnapshot,
        failoverChain, triedEmails, maxAttempts, headers, bodyStr,
        attemptState, reqState, finishInFlight, sendAttempt,
    } = ctx;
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
            attemptState.settled = true;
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
            if (!res.headersSent && !reqState.aborted) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            }
        });
        upRes.on('end', async () => {
            attemptState.settled = true;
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
                    if (!reqState.aborted && !res.headersSent && refreshedTok && refreshedTok !== currentToken) {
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

            if (getRouterFailoverPolicy() === 'smart' && !reqState.aborted && !res.headersSent && attemptNum < maxAttempts) {
                const parentAcc = parentEmail ? freshAccounts[parentEmail.toLowerCase()] : null;
                const preferredFallback = isSub ? parentEmail : null;
                const fbOpts = isGen ? { sourceProvider: 'google_oauth' } : { sourceProvider: 'google_oauth', allowPaidKeyFailover: false };
                let nextEmail = pickHealthyFallbackAccount(freshAccounts, Array.from(triedEmails), preferredFallback, fallbackModel, parentAcc, parentModel, fbOpts);
                while (nextEmail && !reqState.aborted) {
                    triedEmails.add(nextEmail.toLowerCase());
                    const nextObj = freshAccounts[nextEmail.toLowerCase()];
                    const nextProv = nextObj ? getAccountProvider(nextObj) : 'google_oauth';
                    const nextToken = await resolveTokenForAccount(nextEmail);
                    if (reqState.aborted) return;
                    if (nextToken) {
                        logTraffic(`[FAILOVER] [${cascadeId || 'general'}] Account [${currentEmail}] returned HTTP ${upRes.statusCode} (${cls.reason}); retrying with [${nextEmail}]${errId ? ` [${errId}]` : ''}`);
                        if (getRouterFailoverPolicy() === 'smart' && isGen && nextEmail !== 'Primary (Native)' && !isUtilityReq && !isInternalBackgroundModel(effectiveModel)) {
                            if (cascadeId && cascadeId !== 'general') {
                                try { setBinding(cascadeId, nextEmail); } catch (_) {}
                            }
                            if (activeDefault && currentEmail.toLowerCase() === activeDefault.toLowerCase() && (cls.persist || upRes.statusCode === 429)) {
                                try { setActiveAccount(nextEmail, reqClientTarget); } catch (_) {}
                            }
                        }
                        failoverChain.push({ from: currentEmail, to: nextEmail, statusCode: upRes.statusCode, reason: cls.reason, errorId: errId });
                        if (isGen && !isUtilityReq && !isInternalBackgroundModel(effectiveModel)) {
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
                        if (nextProv === 'gemini_api_key' && isGen) {
                            const isStreamGen = req.url.includes('streamGenerateContent');
                            void require('./gemini_byok.js').forwardDeveloperApiGenerate(req, res, bodyStr, {
                                account: nextObj,
                                accountsMap: freshAccounts,
                                model: effectiveModel || fallbackModel,
                                cascadeId,
                                isStream: isStreamGen,
                                isUtility: isUtilityReq,
                                clientTarget: reqClientTarget,
                                getProxyAgent,
                            });
                            return;
                        }
                        sendAttempt(nextEmail, nextToken, attemptNum + 1);
                        return;
                    }
                    const isNextRevoked = nextObj?._oauthError === 'invalid_grant' || !(nextObj?.token?.refresh_token || nextObj?.refresh_token);
                    markAccountUnhealthy(
                        nextEmail,
                        isNextRevoked ? 'auth_failed' : 'forbidden_transient',
                        isNextRevoked ? 'Token resolution failed' : `Temporary OAuth refresh error (${nextObj?._oauthError || 'network'})`,
                        isNextRevoked ? undefined : 60 * 1000,
                        nextObj,
                        { persist: isNextRevoked }
                    );
                    nextEmail = pickHealthyFallbackAccount(freshAccounts, Array.from(triedEmails), preferredFallback, fallbackModel, parentAcc, parentModel, fbOpts);
                }
            }

            if (!reqState.aborted && !res.headersSent) {
                if (upRes.statusCode === 403) {
                    recordUpstreamOutcome({ statusCode: 403, bodyStr: errText, allAccountsBlocked: true });
                }
                if (isModelListRpc && upRes.statusCode === 403 && cls.reason !== 'verify_required' && cls.reason !== 'auth_failed') {
                    logTraffic(`[ELIGIBILITY] Fallback model catalog on ${req.url} (${upRes.statusCode} -> 200)`);
                    const outBuf = Buffer.from(mergeModelCatalogResponse(JSON.stringify({ models: {} }), { isFallback: true, isPaidAccount: true, activeAccount: latestAccSnap, accountsSnapshot }), 'utf8');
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
        upRes.on('close', () => {
            if (attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            if (!reqState?.aborted && !res.headersSent && !res.writableEnded) {
                try {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 502, message: 'Upstream stream closed prematurely' } }));
                } catch (_) {}
            } else if (res.headersSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (_) {}
            }
        });
        return true;
    }
    return false;
}

function handleModelAndExperimentsResponse(ctx) {
    const {
        req, res, upRes, currentEmail, cascadeId, isModelListRpc, isExperimentsRpc,
        accountsSnapshot, headers, attemptState, finishInFlight,
    } = ctx;
    if (isModelListRpc && upRes.statusCode === 200) {
        const resChunks = [];
        let resBytes = 0;
        const MAX_MODELS_BYTES = 16 * 1024 * 1024;
        upRes.on('data', (c) => {
            if (resBytes < MAX_MODELS_BYTES) {
                resChunks.push(c);
                resBytes += c.length;
            }
        });
        upRes.on('error', (err) => {
            attemptState.settled = true;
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
            attemptState.settled = true;
            finishInFlight();
            const rawBuf = decodeUpstreamBuffer(Buffer.concat(resChunks), upRes.headers['content-encoding']);
            const curAccObj = currentEmail && currentEmail !== 'Primary (Native)' ? accountsSnapshot[currentEmail.toLowerCase()] : Object.values(accountsSnapshot).find(a => a && a.is_primary);
            const tierStr = String(curAccObj?.tier_type || curAccObj?.tier || '').toLowerCase();
            const isPaidAccount = tierStr ? tierStr.includes('paid') : undefined;
            const outStr = mergeModelCatalogResponse(rawBuf.toString('utf8'), { isPaidAccount, activeAccount: curAccObj, accountsSnapshot });
            try { recordGoogleCatalogResponse(currentEmail, rawBuf.toString('utf8')); } catch (_) {}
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
        upRes.on('close', () => {
            if (attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                try {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 502, message: 'Model list stream closed prematurely' } }));
                } catch (_) {}
            } else if (res.headersSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (_) {}
            }
        });
        return true;
    }

    if (isExperimentsRpc && upRes.statusCode === 200) {
        const resChunks = [];
        let resBytes = 0;
        const MAX_EXP_BYTES = 8 * 1024 * 1024;
        upRes.on('data', (c) => {
            if (resBytes < MAX_EXP_BYTES) {
                resChunks.push(c);
                resBytes += c.length;
            }
        });
        upRes.on('error', (err) => {
            attemptState.settled = true;
            finishInFlight();
            if (!res.headersSent) {
                res.writeHead(502, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err.message }));
            } else if (!res.destroyed) {
                res.destroy(err);
            }
        });
        upRes.on('end', () => {
            attemptState.settled = true;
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
        upRes.on('close', () => {
            if (attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                try {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 502, message: 'Experiments stream closed prematurely' } }));
                } catch (_) {}
            } else if (res.headersSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (_) {}
            }
        });
        return true;
    }

    return false;
}

function handleUpstreamHttpError(ctx) {
    const {
        req, res, upRes, currentEmail, attemptNum, attemptStartMs,
        cascadeId, isAccountRpc, effectiveModel, effectiveProxy, initialRequestedEmail,
        failoverChain, headers, attemptState, reqState, finishInFlight,
    } = ctx;
    const isHttpErr = upRes.statusCode >= 400;
    if (!(isAccountRpc && isHttpErr)) return false;
    {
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
            attemptState.settled = true;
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
            attemptState.settled = true;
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
            if (!res.headersSent && !reqState.aborted) {
                const outHeaders = { ...upRes.headers };
                delete outHeaders['transfer-encoding'];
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
        upRes.on('close', () => {
            if (attemptState.settled) return;
            attemptState.settled = true;
            finishInFlight();
            if (!reqState?.aborted && !res.headersSent && !res.writableEnded) {
                try {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { code: 502, message: 'Upstream stream closed prematurely' } }));
                } catch (_) {}
            } else if (res.headersSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch (_) {}
            }
        });
        return true;
    }
    return false;
}

module.exports = {
    handleEligibilityResponse,
    handleCandidateUpstreamError,
    handleModelAndExperimentsResponse,
    handleUpstreamHttpError,
};
