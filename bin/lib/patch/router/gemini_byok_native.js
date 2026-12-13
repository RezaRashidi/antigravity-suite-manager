'use strict';
/**
 * Native Antigravity Language Server BYOK Connect-RPC and /gemini-native failover proxy.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const {
    loadAllAccounts,
    getAccountProvider,
    classifyHttpError,
    markAccountUnhealthy,
    clearAccountUnhealthy,
    recordAccountRateLimit,
    clearAccountRateLimit,
    pickHealthyFallbackAccount,
    maskKeySuffix,
} = require('./accounts.js');
const {
    getBindings,
    setBinding,
    setActiveAccount,
    getActiveAccountEmail,
} = require('./bindings.js');
const { getProxyAgent } = require('./proxy_agent.js');
const { logModelError, extractHttpErrorMessage, recordRouterUiEvent } = require('./error_logger.js');
const { callLanguageServerRpc } = require('./ls_rpc.js');
const {
    resolveDevApiOrigin,
    sanitizeIncomingHeaders,
    sendJsonResponse,
    bufferStream,
} = require('./gemini_byok_catalog.js');

const MAX_FAILOVER_ATTEMPTS = 6;

async function getNativeGeminiApiKeyStatus(options = {}) {
    const res = await callLanguageServerRpc('GetGeminiApiKeyStatus', {}, options);
    if (!res.ok) {
        return {
            ok: false,
            supported: Boolean(res.supported),
            configured: false,
            maskedKey: '',
            error: res.error || '',
        };
    }
    const d = res.data || {};
    const suffix = String(d.savedKeySuffix || '');
    return {
        ok: true,
        supported: true,
        configured: Boolean(d.hasSavedKey ?? d.configured ?? d.hasKey ?? d.enabled),
        active: Boolean(d.active),
        maskedKey: String(d.maskedKey || d.maskedApiKey || (suffix ? `••••${suffix}` : '')),
        error: '',
    };
}

async function setNativeGeminiApiKey(apiKey, options = {}) {
    const res = await callLanguageServerRpc('SetGeminiApiKey', { apiKey: String(apiKey || '').trim() }, options);
    if (!res.ok) {
        return { ok: false, supported: Boolean(res.supported), error: res.error || 'Failed to set Gemini API key' };
    }
    return { ok: true, supported: true, data: res.data || {} };
}

function getAllGeminiApiKeyAccounts(accountsMap = null) {
    const all = accountsMap || loadAllAccounts();
    return Object.values(all).filter((acc) => getAccountProvider(acc) === 'gemini_api_key' && acc.api_key);
}

function pickInitialGeminiKeyAccount(preferredEmail, accountsMap = null) {
    const all = accountsMap || loadAllAccounts();
    const prefLow = String(preferredEmail || '').trim().toLowerCase();
    const prefAcc = prefLow ? all[prefLow] : null;
    if (prefAcc && getAccountProvider(prefAcc) === 'gemini_api_key' && prefAcc.api_key) {
        return prefAcc;
    }
    const activeLow = String(getActiveAccountEmail() || '').trim().toLowerCase();
    const activeAcc = activeLow ? all[activeLow] : null;
    if (activeAcc && getAccountProvider(activeAcc) === 'gemini_api_key' && activeAcc.api_key) {
        return activeAcc;
    }
    const keys = getAllGeminiApiKeyAccounts(all);
    return keys.find((a) => !a.is_disabled) || keys[0] || null;
}

function performGeminiNativeAttempt({ origin, reqPath, method, headers, bodyBuf, apiKey, proxyAgent, timeoutMs = 180000 }) {
    return new Promise((resolve, reject) => {
        const u = new URL(origin + (reqPath.startsWith('/') ? reqPath : `/${reqPath}`));
        if (u.searchParams.has('key')) u.searchParams.set('key', apiKey);
        const isHttp = u.protocol === 'http:';
        const transport = isHttp ? http : https;
        const reqHeaders = sanitizeIncomingHeaders(headers, u.host);
        if (apiKey) reqHeaders['x-goog-api-key'] = apiKey;
        if (bodyBuf && bodyBuf.length > 0) reqHeaders['content-length'] = String(bodyBuf.length);

        const reqOpts = {
            hostname: u.hostname,
            port: u.port || (isHttp ? 80 : 443),
            path: u.pathname + u.search,
            method: method || 'POST',
            headers: reqHeaders,
            timeout: timeoutMs,
        };
        if (proxyAgent && !isHttp) reqOpts.agent = proxyAgent;

        const upReq = transport.request(reqOpts, (upRes) => resolve(upRes));
        upReq.on('timeout', () => upReq.destroy(new Error('Gemini API request timeout')));
        upReq.on('error', (err) => reject(err));
        if (bodyBuf && bodyBuf.length > 0) upReq.write(bodyBuf);
        upReq.end();
    });
}

async function handleGeminiNativeProxy(req, res, bodyBuf, ctx = {}) {
    const rawUrl = String(req.url || '/');
    const strippedPath = rawUrl.replace(/^\/gemini-native/, '') || '/';
    const accounts = loadAllAccounts();
    const cascadeId = ctx.cascadeId || 'general';
    const bindings = getBindings();
    const boundEntry = bindings[cascadeId];
    const boundEmail = typeof boundEntry === 'object' ? (boundEntry?.email || boundEntry?.account || '') : (boundEntry || '');
    const preferred = boundEmail || bindings.__active_account || '';

    const incomingHeaderKey = String(req.headers['x-goog-api-key'] || '').trim();
    const firstAcc = pickInitialGeminiKeyAccount(preferred, accounts);
    if (!firstAcc && !incomingHeaderKey) {
        return sendJsonResponse(res, 401, {
            error: { code: 401, message: 'No Gemini API Key configured for /gemini-native proxy', status: 'UNAUTHENTICATED' },
        });
    }

    const tried = new Set();
    let currentAcc = firstAcc;
    let fallbackPassthroughUsed = false;

    for (let attempt = 1; attempt <= MAX_FAILOVER_ATTEMPTS; attempt++) {
        const apiKey = currentAcc ? currentAcc.api_key : incomingHeaderKey;
        const origin = resolveDevApiOrigin(currentAcc?.base_url);
        const accountId = currentAcc ? currentAcc.email : `native-byok:${maskKeySuffix(apiKey)}`;
        if (currentAcc) tried.add(currentAcc.email);
        else fallbackPassthroughUsed = true;

        try {
            const proxyAgent = ctx.getProxyAgent ? ctx.getProxyAgent() : getProxyAgent();
            const upRes = await performGeminiNativeAttempt({
                origin,
                reqPath: strippedPath,
                method: req.method,
                headers: req.headers,
                bodyBuf,
                apiKey,
                proxyAgent,
            });
            const status = Number(upRes.statusCode) || 500;
            if (status >= 200 && status < 400) {
                if (currentAcc) {
                    clearAccountUnhealthy(currentAcc.email);
                    clearAccountRateLimit(currentAcc.email);
                }
                const outHeaders = { ...upRes.headers };
                delete outHeaders['transfer-encoding'];
                if (!res.headersSent) res.writeHead(status, outHeaders);
                const closeUp = () => {
                    if (res.writableEnded) return;
                    try { upRes.req?.destroy(); } catch (_) {}
                    try { upRes.destroy(); } catch (_) {}
                };
                const cleanupClose = () => {
                    if (res && typeof res.removeListener === 'function') res.removeListener('close', closeUp);
                };
                if (res && typeof res.once === 'function') res.once('close', closeUp);
                upRes.on('error', () => {
                    cleanupClose();
                    try { if (!res.writableEnded) res.end(); } catch (_) {}
                });
                upRes.on('end', cleanupClose);
                upRes.once('close', cleanupClose);
                upRes.pipe(res);
                return;
            }

            const errBody = await bufferStream(upRes);
            const cls = classifyHttpError(status, errBody);
            const errId = logModelError({
                source: 'gemini_native_proxy',
                category: 'http_error',
                model: ctx.model || '',
                cascadeId,
                account: accountId,
                statusCode: status,
                reason: cls.reason || `http_${status}`,
                path: strippedPath,
                error: extractHttpErrorMessage(errBody, status),
                bodySnippet: errBody,
            });

            if (currentAcc && (status === 429 || status === 401 || status === 403 || status >= 500)) {
                if (status === 429) {
                    recordAccountRateLimit(currentAcc.email, { statusCode: 429, model: ctx.model || '', message: cls.message });
                } else {
                    markAccountUnhealthy(currentAcc.email, cls.reason || `http_${status}`, cls.message, cls.cooldownMs || 300000, currentAcc);
                }
                const nextEmail = pickHealthyFallbackAccount(accounts, [...tried], '', ctx.model || '', currentAcc, ctx.model || '', { sourceProvider: 'gemini_api_key' });
                const nextAcc = nextEmail ? accounts[String(nextEmail).toLowerCase()] : null;
                if (nextAcc && nextAcc.api_key) {
                    const prevEmail = currentAcc.email;
                    currentAcc = nextAcc;
                    if (!ctx.isUtility) {
                        setActiveAccount(nextAcc.email, ctx.clientTarget || undefined);
                        if (cascadeId && cascadeId !== 'general') setBinding(cascadeId, nextAcc.email, ctx.model || '');
                        recordRouterUiEvent({
                            type: 'failover',
                            fromAccount: prevEmail,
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
            }

            const outHeaders = { ...upRes.headers };
            delete outHeaders['content-encoding'];
            delete outHeaders['content-length'];
            delete outHeaders['transfer-encoding'];
            if (!res.headersSent) res.writeHead(status, outHeaders);
            if (!res.writableEnded) res.end(errBody);
            return;
        } catch (err) {
            if (!fallbackPassthroughUsed && currentAcc && incomingHeaderKey && attempt === 1) {
                currentAcc = null;
                continue;
            }
            return sendJsonResponse(res, 502, {
                error: { code: 502, message: `Gemini native proxy error: ${err.message}`, status: 'UNAVAILABLE' },
            });
        }
    }

    return sendJsonResponse(res, 429, {
        error: { code: 429, message: 'All configured Gemini API keys exhausted or rate-limited', status: 'RESOURCE_EXHAUSTED' },
    });
}

let _byokSyncInFlight = null;
let _lastByokRestartAt = 0;
const BYOK_RESTART_COOLDOWN_MS = 20000;

async function syncNativeByokForSwitch({ targetAccount, hasActiveStreams, restartLs }) {
    const provider = getAccountProvider(targetAccount);
    if (provider !== 'gemini_api_key' && provider !== 'google_oauth') {
        return { ok: true, mode: 'router_direct', restarted: false };
    }
    if (_byokSyncInFlight) return await _byokSyncInFlight;
    const run = (async () => {
        const status = await getNativeGeminiApiKeyStatus();
        if (!status.supported) {
            return { ok: true, mode: 'router_v1beta_fallback', restarted: false, supported: false };
        }
        const canRestartNow = () => {
            if (typeof hasActiveStreams === 'function' && hasActiveStreams()) {
                return { ok: false, reason: 'active_stream' };
            }
            if (Date.now() - _lastByokRestartAt < BYOK_RESTART_COOLDOWN_MS) {
                return { ok: false, reason: 'cooldown' };
            }
            if (typeof restartLs !== 'function') {
                return { ok: false, reason: 'no_restart_hook' };
            }
            return { ok: true };
        };

        if (provider === 'gemini_api_key') {
            if (status.configured) {
                return { ok: true, mode: 'native_byok', restarted: false, supported: true };
            }
            const setRes = await setNativeGeminiApiKey(targetAccount.api_key || '');
            if (!setRes.ok) return { ok: false, error: setRes.error, supported: setRes.supported };
            const gate = canRestartNow();
            if (!gate.ok) {
                return { ok: true, mode: 'native_byok', deferredRestart: true, reason: gate.reason, supported: true };
            }
            _lastByokRestartAt = Date.now();
            await restartLs();
            return { ok: true, mode: 'native_byok', restarted: true, supported: true };
        }

        if (!status.configured) {
            return { ok: true, mode: 'cloud_code_oauth', restarted: false, supported: true };
        }
        const clr = await setNativeGeminiApiKey('');
        if (!clr.ok) return { ok: false, error: clr.error, supported: clr.supported };
        const gate = canRestartNow();
        if (!gate.ok) {
            return { ok: true, mode: 'cloud_code_oauth', deferredRestart: true, reason: gate.reason, supported: true };
        }
        _lastByokRestartAt = Date.now();
        await restartLs();
        return { ok: true, mode: 'cloud_code_oauth', restarted: true, supported: true };
    })().finally(() => {
        _byokSyncInFlight = null;
    });
    _byokSyncInFlight = run;
    return await run;
}

module.exports = {
    getNativeGeminiApiKeyStatus,
    setNativeGeminiApiKey,
    performGeminiNativeAttempt,
    handleGeminiNativeProxy,
    syncNativeByokForSwitch,
};
