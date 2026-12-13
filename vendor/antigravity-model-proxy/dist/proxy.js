"use strict";
/**
 * Antigravity Local Proxy Server.
 * Routes requests to Google, OpenAI, Anthropic, Ollama, and custom provider endpoints.
 * Intercepts model lists to inject user-defined custom models.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const {
    electron_1,
    log: electron_log_1_default,
    logProxyDebug,
    tryLogProxyError,
} = require('./proxy/proxyLog');
const electron_log_1 = { default: electron_log_1_default };
const {
    generateModelPlaceholderId,
    toSlug,
    isHealthyPaidCatalog,
    sanitizeCatalogDisabledEntries,
    loadCachedCatalog,
    saveCachedCatalog,
    buildModelsCatalogResponse,
    sendFallbackCatalog,
    loadCustomModels,
    _resetCachedCatalogForTest,
} = require('./proxy/catalog');
const {
    MULTI_ACCOUNT_PORT,
    isMultiAccountAvailable,
    isMultiAccountConfirmed,
    invalidateMultiAccountCheck,
    checkMultiAccountNow,
    proxyToGoogle,
    resolveFileData,
} = require('./proxy/googleUpstream');
const {
    handleGetAvailableModelsProxy,
} = require('./proxy/protobufCatalog');
Object.defineProperty(exports, "__esModule", { value: true });
exports.startProxy = startProxy;
exports.stopProxy = stopProxy;
exports.getProxyPort = getProxyPort;
exports.loadCustomModels = loadCustomModels;
exports.isHealthyPaidCatalog = isHealthyPaidCatalog;
exports.sanitizeCatalogDisabledEntries = sanitizeCatalogDisabledEntries;
exports.loadCachedCatalog = loadCachedCatalog;
exports.saveCachedCatalog = saveCachedCatalog;
exports._resetCachedCatalogForTest = _resetCachedCatalogForTest;
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
// ─── Imports ──────────────────────────────────────────────────────────────
let server = null;
let proxyPort = 0;
let startingProxy = null;
let stoppingProxy = null;
const shared_1 = require("./proxy/shared");
const modelUtils_1 = require("./proxy/modelUtils");
const customRequest_1 = require("./proxy/customRequest");
const listen_1 = require("./proxy/listen");
const proxyAgent_1 = require("./proxy/proxyAgent");
// ─── Custom Model Request Handler ─────────────────────────────────────────
function handleCustomModelRequest(res, model, body, isStream, cloudEnvelope = true) {
    void (0, customRequest_1.runCustomModelRequest)(res, model, body, isStream, loadCustomModels(), cloudEnvelope);
}

// ─── Main Request Handler ─────────────────────────────────────────────────
let globalManagementHandler = null;
function isAllowedProxyOrigin(origin) {
    if (!origin || origin === 'null') return true;
    const low = String(origin).toLowerCase();
    if (low.startsWith('vscode-file://') || low.startsWith('file://')) return true;
    try {
        const u = new URL(origin);
        return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase());
    } catch {
        return false;
    }
}
function handleRequest(req, res) {
    if (!isAllowedProxyOrigin(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Forbidden origin' } }));
        return;
    }
    if (globalManagementHandler && globalManagementHandler(req, res)) {
        return;
    }
    let requestUrl;
    try {
        req.url = (req.url || '/').replace(/^.*\/dummy_path_padding/, '');
        // Strip binary patch padding (from LS hostname replacement)
        req.url = req.url.replace(/\/v1internal\/x{7}/, '');
        // This listener routes fixed upstreams; authority-form targets must never replace them.
        if (!req.url.startsWith('/') || /^[\\/]{2}/.test(req.url))
            throw new Error('Invalid target');
        requestUrl = new URL(req.url, 'http://localhost');
    }
    catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid request target' } }));
        return;
    }
    // Health check
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
        const memUsage = process.memoryUsage();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            status: 'ok',
            uptime: process.uptime(),
            port: proxyPort,
            memory: {
                rssMB: Math.round(memUsage.rss / 1024 / 1024),
                heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
                heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
            },
            state: {
                activeStreamContexts: shared_1.activeStreamContexts.size,
                modelToolCallIds: shared_1.modelToolCallIds.size,
                translatedToolCalls: shared_1.translatedToolCalls.size,
                modelReasoningContent: shared_1.modelReasoningContent.size,
            },
            timestamp: new Date().toISOString(),
        }));
        return;
    }
    if (req.method === 'GET' && requestUrl.pathname === '/metrics') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify((0, customRequest_1.getProxyMetrics)()));
        return;
    }
    // P0-4: Enforce maximum request body size while allowing large 1M-context summarization payloads
    const MAX_BODY_SIZE = 128 * 1024 * 1024; // 128 MB
    let bodyLength = 0;
    let bodyRejected = false;
    const bodyChunks = [];
    req.on('data', (chunk) => {
        bodyLength += chunk.length;
        if (bodyLength > MAX_BODY_SIZE) {
            if (!bodyRejected) {
                bodyRejected = true;
                electron_log_1.default.warn(`[Proxy] Request body exceeds ${MAX_BODY_SIZE / 1024 / 1024}MB limit (${req.method} ${req.url})`);
                if (!res.headersSent) {
                    res.writeHead(413, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: `Request body too large. Maximum: ${MAX_BODY_SIZE / 1024 / 1024}MB` } }));
                }
                req.destroy();
            }
            return;
        }
        bodyChunks.push(chunk);
    });
    req.on('end', () => {
        if (bodyRejected)
            return;
        const fullBody = Buffer.concat(bodyChunks);
        const bodyStr = fullBody.toString('utf-8');
        logProxyDebug(`[Proxy] Request: ${req.method} ${req.url}`);
        // 0. Intercept GetAvailableModels (redirected from Electron webRequest)
        if (req.url.startsWith('/GetAvailableModels')) {
            const gavParsed = new URL(req.url, 'http://127.0.0.1');
            const lsUrl = gavParsed.searchParams.get('ls');
            if (lsUrl) {
                handleGetAvailableModelsProxy(res, fullBody, lsUrl);
                return;
            }
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Missing ls parameter' }));
            return;
        }
        // 1. Intercept /v1internal:fetchAvailableModels
        if (req.url.includes('/v1internal:fetchAvailableModels')) {
            logProxyDebug('[Proxy] Intercepting fetchAvailableModels request');
            const forwardFetchAvailableModels = (useMa, allowRetry = true) => {
                let timedOut = false;
                const targetUrl = useMa ? `http://127.0.0.1:${MULTI_ACCOUNT_PORT}` : 'https://daily-cloudcode-pa.googleapis.com';
                const parsedUrl = new URL(req.url, targetUrl);
                const fwdHeaders = {
                    ...req.headers,
                };
                fwdHeaders['host'] = 'daily-cloudcode-pa.googleapis.com';
                delete fwdHeaders['connection'];
                delete fwdHeaders['keep-alive'];
                const fwdOptions = {
                    method: req.method,
                    headers: fwdHeaders,
                    agent: useMa ? undefined : (0, proxyAgent_1.getProxyAgent)(),
                };
                const transport = useMa ? http : https;
                const googleReq = transport.request(parsedUrl, fwdOptions, (googleRes) => {
                    const googleChunks = [];
                    let gEnded = false;
                    googleRes.on("data", (chunk) => googleChunks.push(chunk));
                    googleRes.on("error", (err) => {
                        electron_log_1.default.error("[Proxy] fetchAvailableModels response error:", err);
                        sendFallbackCatalog(res, `stream error: ${err.message}`);
                    });
                    googleRes.once("close", () => {
                        if (!gEnded) sendFallbackCatalog(res, "stream closed prematurely");
                    });
                    googleRes.on("end", () => {
                        gEnded = true;
                        try {
                            let rawGoogleBuf = Buffer.concat(googleChunks);
                            const zlibMod = require('zlib');
                            const gEnc = String(googleRes.headers['content-encoding'] || '').toLowerCase().trim();
                            if (gEnc === 'gzip' || gEnc === 'x-gzip') {
                                try { rawGoogleBuf = zlibMod.gunzipSync(rawGoogleBuf); } catch (_) {}
                            } else if (gEnc === 'deflate') {
                                try { rawGoogleBuf = zlibMod.inflateSync(rawGoogleBuf); } catch (_) {}
                            } else if (gEnc === 'br' && typeof zlibMod.brotliDecompressSync === 'function') {
                                try { rawGoogleBuf = zlibMod.brotliDecompressSync(rawGoogleBuf); } catch (_) {}
                            }
                            const googleBody = rawGoogleBuf.toString('utf-8');
                            logProxyDebug(`[Proxy] fetchAvailableModels response status: ${googleRes.statusCode}, body length: ${googleBody.length}`);
                            if (googleRes.statusCode === 200 && googleBody && googleBody.length > 50) {
                                const googleJson = JSON.parse(googleBody);
                                if (!googleJson.error && (googleJson.models || googleJson.availableModels || googleJson.available_models)) {
                                    const isProviderCatalog = Boolean(googleRes.headers['x-agy-provider-catalog']);
                                    if (!isProviderCatalog) saveCachedCatalog(googleJson);
                                    const customModels = isProviderCatalog ? [] : loadCustomModels();
                                    logProxyDebug(`[Proxy] Loaded custom models count: ${customModels.length}`);
                                    const finalCatalog = buildModelsCatalogResponse(googleJson, customModels);
                                    res.writeHead(200, { "Content-Type": "application/json" });
                                    return res.end(JSON.stringify(finalCatalog));
                                }
                            }
                            sendFallbackCatalog(res, `upstream HTTP ${googleRes.statusCode}`);
                        }
                        catch (err) {
                            electron_log_1.default.error("[Proxy] Parsing fetchAvailableModels failed, using fallback:", err);
                            sendFallbackCatalog(res, "parse error");
                        }
                    });
                });
                googleReq.on("error", async (err) => {
                    if (timedOut || res.headersSent || res.writableEnded || res.destroyed) return;
                    if (useMa && allowRetry && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') && !res.headersSent) {
                        invalidateMultiAccountCheck();
                        const recovered = await checkMultiAccountNow();
                        if (!res.destroyed && !res.writableEnded && !res.headersSent) {
                            return forwardFetchAvailableModels(recovered, false);
                        }
                        return;
                    }
                    electron_log_1.default.error("[Proxy] Forwarding fetchAvailableModels failed:", err);
                    sendFallbackCatalog(res, `forward error: ${err.message}`);
                });
                googleReq.setTimeout(12000, () => {
                    timedOut = true;
                    if (res.headersSent || res.writableEnded || res.destroyed) {
                        try { googleReq.destroy(); } catch (_) {}
                        return;
                    }
                    electron_log_1.default.error("[Proxy] fetchAvailableModels forward request timed out");
                    googleReq.destroy();
                    sendFallbackCatalog(res, "timeout");
                });
                if (fullBody && fullBody.length > 0) {
                    googleReq.write(fullBody);
                }
                googleReq.end();
            };
            if (!isMultiAccountConfirmed()) {
                checkMultiAccountNow().then((ok) => forwardFetchAvailableModels(ok, false));
            } else {
                forwardFetchAvailableModels(isMultiAccountAvailable(), true);
            }
            return;
        }
        // 2. Intercept /v1beta/models or /v1/models list request
        if (req.method === 'GET' && (req.url.endsWith('/models') || req.url.includes('/models?'))) {
            logProxyDebug('[Proxy] Intercepting models list request');
            const targetUrl = 'https://generativelanguage.googleapis.com';
            const parsedUrl = new URL(req.url, targetUrl);
            const mdlHeaders = {
                ...req.headers,
            };
            mdlHeaders['host'] = 'generativelanguage.googleapis.com';
            delete mdlHeaders['connection'];
            delete mdlHeaders['accept-encoding'];
            const mdlOptions = { method: 'GET', headers: mdlHeaders, agent: (0, proxyAgent_1.getProxyAgent)() };
            let mdlSettled = false;
            const sendCustomModelsOnly = () => {
                if (mdlSettled || res.headersSent || res.writableEnded || res.destroyed) return;
                mdlSettled = true;
                const customModels = loadCustomModels();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    models: customModels.map((m) => ({
                        name: m.name,
                        displayName: m.displayName,
                        description: m.description,
                        supportedGenerationMethods: ['generateContent'],
                    })),
                }));
            };
            const googleReq = https.request(parsedUrl, mdlOptions, (googleRes) => {
                const { StringDecoder } = require('string_decoder');
                const dec = new StringDecoder('utf8');
                let googleBody = '';
                let resEnded = false;
                googleRes.on('data', (chunk) => {
                    googleBody += dec.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''), 'utf8'));
                });
                googleRes.on('error', sendCustomModelsOnly);
                googleRes.once('close', () => {
                    if (!resEnded) sendCustomModelsOnly();
                });
                googleRes.on('end', () => {
                    resEnded = true;
                    googleBody += dec.end();
                    if (mdlSettled || res.headersSent || res.writableEnded || res.destroyed) return;
                    mdlSettled = true;
                    try {
                        const googleJson = JSON.parse(googleBody);
                        const customModels = loadCustomModels();
                        const mappedCustom = customModels.map((m) => ({
                            name: 'models/' + generateModelPlaceholderId(m),
                            version: '1.0',
                            displayName: m.displayName,
                            description: m.description,
                            inputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxTokens,
                            outputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxOutputTokens,
                            supportedGenerationMethods: ['generateContent', 'countTokens'],
                            temperature: 0.7,
                            topP: 0.9,
                            topK: 40,
                        }));
                        if (googleRes.statusCode === 200 && !googleJson.error && Array.isArray(googleJson.models)) {
                            googleJson.models = [...mappedCustom, ...googleJson.models];
                        }
                        else {
                            delete googleJson.error;
                            googleJson.models = mappedCustom;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(googleJson));
                    }
                    catch (err) {
                        electron_log_1.default.error('[Proxy] Google list models failed, returning custom models list only:', err);
                        const customModels = loadCustomModels();
                        const mappedCustom = customModels.map((m) => ({
                            name: 'models/' + generateModelPlaceholderId(m),
                            version: '1.0',
                            displayName: m.displayName,
                            description: m.description,
                            inputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxTokens,
                            outputTokenLimit: (0, modelUtils_1.detectModelCapabilities)(m).maxOutputTokens,
                            supportedGenerationMethods: ['generateContent', 'countTokens'],
                        }));
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ models: mappedCustom }));
                    }
                });
            });
            googleReq.on('error', (err) => {
                electron_log_1.default.error('[Proxy] Google models list request error:', err);
                sendCustomModelsOnly();
            });
            googleReq.setTimeout(5000, () => {
                electron_log_1.default.error('[Proxy] Models list forward request timed out');
                googleReq.destroy();
                sendCustomModelsOnly();
            });
            googleReq.end();
            return;
        }
        // 3. Intercept Cloud Code generation stream or non-stream requests
        const isCloudCodeStream = req.url.includes('/v1internal:streamGenerateContent') || req.url.includes('/v1internal:generateContent');
        if (req.method === 'POST' && isCloudCodeStream) {
            try {
                const reqJson = JSON.parse(bodyStr);
                const modelName = reqJson.model;
                const modelId = (reqJson.modelId || reqJson.model_id);
                logProxyDebug(`[Proxy] Cloud Code generation request model: ${modelName}, modelId: ${modelId}, url: ${req.url}, bodyKeys: ${Object.keys(reqJson).join(',')}`);
                if (modelName) {
                    const customModels = loadCustomModels();
                    const matchedCustomModel = customModels.find((m) => {
                        const enumName = generateModelPlaceholderId(m);
                        return m.name === modelName || toSlug(m) === modelName || enumName === modelName || enumName === modelId;
                    });
                    if (matchedCustomModel) {
                        electron_log_1.default.info(`[Proxy] Intercepting Cloud Code generation for custom model: ${modelName} => ${matchedCustomModel.displayName}`);
                        const isStream = req.url.includes('streamGenerateContent') || req.url.includes('alt=sse');
                        const actualGeminiBody = { ...(reqJson.request || reqJson) };
                        if (typeof reqJson.sessionId === 'string')
                            actualGeminiBody.sessionId = reqJson.sessionId;
                        if (typeof reqJson.conversationId === 'string')
                            actualGeminiBody.conversationId = reqJson.conversationId;
                        // Resolve fileData URIs then route to translator
                        resolveFileData(actualGeminiBody, req.headers).then(() => {
                            handleCustomModelRequest(res, matchedCustomModel, actualGeminiBody, isStream);
                        }).catch((err) => {
                            electron_log_1.default.error('[Proxy] resolveFileData error:', err);
                            if (!res.headersSent) {
                                res.writeHead(500, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ error: { message: 'Failed processing request attachments' } }));
                            }
                        });
                        return;
                    }
                }
            }
            catch (err) {
                electron_log_1.default.error('[Proxy] Failed to parse Cloud Code stream body:', err);
            }
        }
        // 4. Intercept standard generateContent / streamGenerateContent request
        const generateMatch = req.url.match(/\/(?:v1|v1beta)\/(models\/[^:]+):generateContent/);
        const streamMatch = req.url.match(/\/(?:v1|v1beta)\/(models\/[^:]+):streamGenerateContent/);
        const isGenerate = !!generateMatch;
        const isStandardStream = !!streamMatch;
        if (req.method === 'POST' && (isGenerate || isStandardStream)) {
            let matchedModelName;
            try {
                matchedModelName = decodeURIComponent(isGenerate ? generateMatch[1] : streamMatch[1]);
            }
            catch {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: { message: 'Invalid model URL encoding' } }));
                return;
            }
            const customModels = loadCustomModels();
            const matchedCustomModel = customModels.find((m) => {
                const enumName = generateModelPlaceholderId(m);
                return (m.name === matchedModelName ||
                    m.externalModelName === matchedModelName ||
                    'models/' + m.externalModelName === matchedModelName ||
                    toSlug(m) === matchedModelName ||
                    enumName === matchedModelName ||
                    'models/' + enumName === matchedModelName);
            });
            if (matchedCustomModel) {
                try {
                    const geminiBody = JSON.parse(bodyStr);
                    resolveFileData(geminiBody, req.headers).then(() => {
                        handleCustomModelRequest(res, matchedCustomModel, geminiBody, isStandardStream, false);
                    }).catch((err) => {
                        electron_log_1.default.error('[Proxy] resolveFileData error:', err);
                        if (!res.headersSent) {
                            res.writeHead(500, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: { message: 'Failed processing request attachments' } }));
                        }
                    });
                    return;
                }
                catch (e) {
                    electron_log_1.default.error('[Proxy] JSON parse error in request body:', e);
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'Invalid JSON request body' } }));
                    return;
                }
            }
        }
        // 5. Fallback: transparent proxy to Google
        proxyToGoogle(req, res, fullBody);
    });
}
// ─── Server Start/Stop ────────────────────────────────────────────────────
async function tryReclaimIdeProxyPort(port) {
    if (port !== 50999)
        return false;
    try {
        const home = process.env.REAL_HOME || electron_1.app.getPath('home');
        const statePath = path.join(home, '.gemini', 'antigravity', '.ide-proxy', 'state.json');
        if (!fs.existsSync(statePath))
            return false;
        const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        if (!st || st.port !== port || typeof st.token !== 'string' || !st.token)
            return false;
        await new Promise((resolve) => {
            const req = http.request({
                hostname: '127.0.0.1',
                port,
                path: '/_addon/stop',
                method: 'POST',
                headers: { Authorization: `Bearer ${st.token}` },
                timeout: 800,
            }, (res) => {
                res.resume();
                resolve(res.statusCode === 200);
            });
            req.on('error', () => resolve(false));
            req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(false); });
            req.end();
        });
        await new Promise((r) => setTimeout(r, 250));
        return true;
    } catch (_) {
        return false;
    }
}

async function startProxy(options) {
    if (options?.handleManagement) globalManagementHandler = options.handleManagement;
    if (stoppingProxy)
        await stoppingProxy;
    if (server?.listening && proxyPort)
        return proxyPort;
    if (startingProxy)
        return startingProxy;
    const requiredPort = options?.port ?? (0, listen_1.getRequiredProxyPort)(electron_1.app.getAppPath());
    let newServer = http.createServer(handleRequest);
    server = newServer;
    (0, shared_1.startCleanupInterval)();
    startingProxy = (async () => {
        try {
            return await (0, listen_1.listenProxy)(newServer, requiredPort ?? 50999, requiredPort === undefined);
        } catch (err) {
            if (err && err.code === 'EADDRINUSE' && (await tryReclaimIdeProxyPort(requiredPort ?? 50999))) {
                newServer = http.createServer(handleRequest);
                server = newServer;
                return await (0, listen_1.listenProxy)(newServer, requiredPort ?? 50999, requiredPort === undefined);
            }
            throw err;
        }
    })()
        .then((port) => {
        proxyPort = port;
        electron_log_1.default.info(`[Proxy] Server listening on http://127.0.0.1:${proxyPort}`);
        return proxyPort;
    })
        .catch((error) => {
        (0, shared_1.stopCleanupInterval)();
        server = null;
        proxyPort = 0;
        electron_log_1.default.error('[Proxy] Startup failed:', error);
        throw error;
    })
        .finally(() => {
        startingProxy = null;
    });
    return startingProxy;
}
function stopProxy() {
    if (stoppingProxy)
        return stoppingProxy;
    stoppingProxy = (async () => {
        // A shutdown requested during startup must also close the listener once ready.
        if (startingProxy) {
            try {
                await startingProxy;
            }
            catch {
                // A failed start already cleared its server and cleanup interval.
            }
        }
        (0, shared_1.stopCleanupInterval)();
        (0, customRequest_1.stopCustomRequests)();
        if (server) {
            const closingServer = server;
            await new Promise((resolve) => closingServer.close(() => resolve()));
            electron_log_1.default.info('[Proxy] Server stopped');
        }
        server = null;
        proxyPort = 0;
    })().finally(() => {
        stoppingProxy = null;
    });
    return stoppingProxy;
}
function getProxyPort() {
    return proxyPort;
}
//# sourceMappingURL=proxy.js.map