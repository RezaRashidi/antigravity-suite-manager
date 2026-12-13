"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.getProxyMetrics = getProxyMetrics;
exports.stopCustomRequests = stopCustomRequests;
exports.buildFallbackChain = buildFallbackChain;
exports.runCustomModelRequest = runCustomModelRequest;
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const zlib = __importStar(require("zlib"));
const crypto_1 = require("crypto");
const string_decoder_1 = require("string_decoder");
const providers_1 = require("../providers");
const googleAccounts_1 = require("../googleAccounts");
const codexAccounts_1 = require("../codexAccounts");
const registry = __importStar(require("./registry"));
const circuitBreaker_1 = require("./circuitBreaker");
const requestOptions_1 = require("./requestOptions");
const shared_1 = require("./shared");
const utils_1 = require("./translators/utils");
const circuits = new circuitBreaker_1.CircuitBreaker();
const controllers = new Set();
const counts = {
    requests: 0,
    active: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    upstreamAttempts: 0,
    retries: 0,
    fallbacks: 0,
    circuitSkips: 0,
    accountSwitches: 0,
};
function getProxyMetrics() {
    return { ...counts, circuits: circuits.snapshot() };
}
function stopCustomRequests() {
    for (const controller of controllers)
        controller.abort();
}
class UpstreamError extends Error {
    constructor(message, status = 502, retryable = true, retryAfter = 0, mayFallback = true) {
        super(message);
        this.status = status;
        this.retryable = retryable;
        this.retryAfter = retryAfter;
        this.mayFallback = mayFallback;
    }
}
function asUpstreamError(error) {
    if (error instanceof googleAccounts_1.GoogleAccountError)
        return new UpstreamError(error.message, error.status, false);
    return error instanceof UpstreamError ? error : new UpstreamError('Upstream connection failed.');
}
function clearRequestState(key) {
    shared_1.activeStreamContexts.delete(key);
    shared_1.stateTimestamps.streamCtx.delete(key);
}
function createUpstreamReader(upstream) {
    const enc = String(upstream.headers['content-encoding'] || '').toLowerCase().trim();
    if (enc === 'gzip' || enc === 'x-gzip') {
        const z = zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH });
        upstream.pipe(z);
        upstream.on('error', (e) => z.destroy(e));
        return z;
    }
    if (enc === 'deflate') {
        const z = zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH });
        upstream.pipe(z);
        upstream.on('error', (e) => z.destroy(e));
        return z;
    }
    if (enc === 'br' && typeof zlib.createBrotliDecompress === 'function') {
        const z = zlib.createBrotliDecompress();
        upstream.pipe(z);
        upstream.on('error', (e) => z.destroy(e));
        return z;
    }
    return upstream;
}
function envelope(value, cloud) {
    return cloud ? { response: value, traceId: '', metadata: {} } : value;
}
function validateToolArguments(value) {
    let parsed = value;
    try {
        if (typeof value === 'string')
            parsed = JSON.parse(value || '{}');
    }
    catch {
        throw new UpstreamError('Upstream returned incomplete tool arguments.', 502, false, 0, false);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new UpstreamError('Upstream returned invalid tool arguments.', 502, false, 0, false);
}
function delay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('Cancelled'));
            return;
        }
        const abort = () => {
            clearTimeout(timer);
            reject(new Error('Cancelled'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort);
            resolve();
        }, ms);
        signal.addEventListener('abort', abort, { once: true });
    });
}
function waitForDrain(res) {
    if (!res.writableNeedDrain)
        return Promise.resolve();
    return new Promise((resolve, reject) => {
        const drain = () => {
            res.removeListener('close', closed);
            resolve();
        };
        const closed = () => {
            res.removeListener('drain', drain);
            reject(new Error('Cancelled'));
        };
        res.once('drain', drain);
        res.once('close', closed);
    });
}
function buildFallbackChain(primary, allModels) {
    const names = new Set([primary.name]);
    const chain = [primary];
    for (const name of primary.fallbackModels || []) {
        const model = allModels.find((candidate) => candidate.name === name && candidate.enabled !== false);
        if (model && !names.has(name)) {
            names.add(name);
            chain.push(model);
        }
    }
    return chain;
}
/** The sole retry/fallback owner; nothing is retried after any model output was received. */
async function runCustomModelRequest(res, primary, originalBody, isStream, allModels, cloudEnvelope = true, hooks = null) {
    const toolSchemas = (0, utils_1.collectToolSchemas)(originalBody);
    const controller = new AbortController();
    const { signal } = controller;
    const requestId = (0, crypto_1.randomUUID)();
    controllers.add(controller);
    counts.requests += 1;
    counts.active += 1;
    const onClose = () => {
        if (!res.writableEnded)
            controller.abort();
    };
    res.once('close', onClose);
    let completed = false;
    let upstreamOutput = false;
    const deadline = Date.now() + (primary.retryBudgetMs ?? Math.max(primary.timeout ?? 120000, 120000));
    let failure = new UpstreamError('No configured model is currently available.', 503);
    const writeCandidate = (candidate) => {
        if (signal.aborted || res.destroyed)
            throw new Error('Cancelled');
        if (!res.headersSent)
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'X-Accel-Buffering': 'no',
            });
        upstreamOutput = true;
        const usageMeta = candidate?.usageMetadata;
        const cleanCand = (candidate && usageMeta) ? (() => { const c = { ...candidate }; delete c.usageMetadata; return c; })() : candidate;
        const payloadObj = { candidates: [cleanCand], ...(usageMeta ? { usageMetadata: usageMeta } : {}) };
        const envLine = `data: ${JSON.stringify(envelope(payloadObj, cloudEnvelope))}\n\n`;
        if (hooks && typeof hooks.onUsageChunk === 'function') {
            try { hooks.onUsageChunk(envLine); } catch (_) {}
        }
        res.write(envLine);
    };
    try {
        const chain = buildFallbackChain(primary, allModels);
        modelLoop: for (let modelIndex = 0; modelIndex < chain.length; modelIndex++) {
            const model = chain[modelIndex];
            if (signal.aborted)
                break;
            if (Date.now() >= deadline) {
                failure = new UpstreamError('Request retry budget exhausted.', 504, false);
                break;
            }
            // Include transport configuration so editing a broken endpoint does not retain its open circuit.
            const circuitKey = JSON.stringify([model.name, model.apiUrl, model.apiFormat || model.provider]);
            if (!circuits.acquire(circuitKey, model.circuitBreaker)) {
                counts.circuitSkips += 1;
                continue;
            }
            if (modelIndex > 0)
                counts.fallbacks += 1;
            let modelFailed = false;
            const retries = Math.min(5, Math.max(0, model.maxRetries ?? 3));
            const cloudCode = model.provider === 'google-cloudcode';
            const accountCount = cloudCode
                ? (model.googleAccounts || []).filter((account) => account.enabled !== false).length
                : 0;
            const attemptsAllowed = retries + Math.max(0, accountCount - 1);
            let omitStreamOptions = false;
            let streamOptionsRetried = false;
            for (let attempt = 0; attempt <= attemptsAllowed; attempt++) {
                const rawIdentity = originalBody?.conversationId || originalBody?.sessionId;
                const stateKey = (typeof rawIdentity === 'string' && rawIdentity.trim())
                    ? `${model.name}:${(0, crypto_1.createHash)('sha256').update(rawIdentity.trim()).digest('hex').slice(0, 16)}`
                    : model.name;
                const streamKey = (0, crypto_1.randomUUID)();
                let request;
                let accountLease;
                let totalTimer;
                const abort = () => request?.destroy(new Error('Cancelled'));
                try {
                    if (signal.aborted)
                        break;
                    const remaining = deadline - Date.now();
                    if (remaining <= 0)
                        throw new UpstreamError('Request retry budget exhausted.', 504, false);
                    const format = (0, providers_1.resolveApiFormat)(model.provider, model.apiFormat);
                    const externalName = model.externalModelName || model.name.replace(/^models\//, '');
                    if (cloudCode) {
                        const identity = originalBody.sessionId || originalBody.conversationId;
                        accountLease = await (0, googleAccounts_1.acquireGoogleAccount)(model.name, model.googleAccounts || [], model.googlePool, typeof identity === 'string' ? identity : undefined);
                        if (signal.aborted)
                            break;
                    }
                    let payload;
                    let url;
                    let headers;
                    try {
                        const outputBudget = model.maxOutputTokens ??
                            Number(originalBody.generationConfig?.maxOutputTokens ||
                                (model.contextWindow ? Math.min(4000, Math.max(1, Math.floor(model.contextWindow / 4))) : 0));
                        const body = (0, requestOptions_1.trimContext)(originalBody, model.contextWindow, outputBudget);
                        const effectiveModel = { ...model, ...(outputBudget ? { maxOutputTokens: outputBudget } : {}), ...(omitStreamOptions ? { omitStreamOptions: true } : {}) };
                        payload = (0, requestOptions_1.applyRequestOptions)(registry.translateRequest(model.provider, body, externalName, format, stateKey), effectiveModel, format, isStream);
                        const rawTarget = model.apiUrl || '';
                        let hasSpecificPath = false;
                        try {
                            hasSpecificPath = /\/(?:chat\/completions|completions|messages|responses\/?|models\/[^/]+:(?:streamGenerateContent|generateContent))$/.test(new URL(rawTarget).pathname);
                        } catch (_) {}
                        const target = (cloudCode || (model.rawUrl && hasSpecificPath))
                            ? rawTarget
                            : registry.getProviderUrl(rawTarget, externalName, isStream, registry.getTranslator(model.provider, format));
                        url = new URL(target);
                        if (!['http:', 'https:'].includes(url.protocol))
                            throw new Error('Unsupported endpoint protocol');
                        headers = registry.getProviderHeaders(model.provider, cloudCode ? '' : model.apiKey, format);
                        headers['Accept-Encoding'] = 'identity';
                        if (format === 'codex') {
                            headers['originator'] = 'codex_cli_rs';
                            if (model.chatgptAccountId) headers['ChatGPT-Account-Id'] = model.chatgptAccountId;
                            if (!headers.Authorization && typeof model.codexAccount === 'object' && model.codexAccount) {
                                const creds = await codexAccounts_1.ensureFreshCodexCredentials(model.codexAccount);
                                headers.Authorization = `Bearer ${creds.accessToken}`;
                                if (creds.chatgptAccountId) headers['ChatGPT-Account-Id'] = creds.chatgptAccountId;
                            }
                        }
                        if (accountLease) {
                            url.pathname = `/v1internal:${isStream ? 'streamGenerateContent' : 'generateContent'}`;
                            url.search = isStream ? '?alt=sse' : '';
                            headers.Authorization = `Bearer ${accountLease.account.accessToken}`;
                            headers['User-Agent'] = 'antigravity';
                            const project = accountLease.account.project || model.googleProject;
                            payload = { model: externalName, ...(project ? { project } : {}), request: payload };
                        }
                        if (['opencode', 'zen', 'opencode-go'].includes(model.provider)) {
                            const identity = originalBody.sessionId || originalBody.conversationId;
                            headers['x-opencode-session'] = typeof identity === 'string' ? identity : requestId;
                        }
                        if (model.gateway) {
                            const identity = originalBody.conversationId || originalBody.sessionId;
                            if (typeof identity === 'string' && identity.trim()) {
                                // Stable across turns and safe as a header, even when callers use Unicode/control characters.
                                headers['x-antigravity-conversation-id'] = (0, crypto_1.createHash)('sha256').update(identity).digest('hex');
                            }
                        }
                        for (const [key, value] of Object.entries(model.customHeaders || {})) {
                            if (/^(host|content-length|connection|transfer-encoding)$/i.test(key))
                                throw new Error('Reserved HTTP header');
                            if (cloudCode && /^authorization$/i.test(key))
                                throw new Error('Google pool authorization comes from the selected account');
                            http.validateHeaderName(key);
                            http.validateHeaderValue(key, value);
                            headers[key] = value;
                        }
                    }
                    catch (error) {
                        throw new UpstreamError(`Invalid model configuration: ${error.message}`, 400, false, 0, false);
                    }
                    counts.upstreamAttempts += 1;
                    const upstream = await new Promise((resolve, reject) => {
                        const isHttpsExternal = url.protocol === 'https:' && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost';
                        const agent = isHttpsExternal ? require('./proxyAgent').getProxyAgent() : undefined;
                        request = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers, rejectUnauthorized: !model.allowUnauthorized, ...(agent ? { agent } : {}) }, resolve);
                        request.once('error', reject);
                        request.setTimeout(model.idleTimeout ?? 30000, () => request?.destroy(new UpstreamError('Upstream idle timeout.', 504)));
                        totalTimer = setTimeout(() => request?.destroy(new UpstreamError('Upstream request timeout.', 504)), Math.min(model.timeout ?? 120000, remaining));
                        signal.addEventListener('abort', abort, { once: true });
                        request.end(JSON.stringify(payload));
                    });
                    const status = upstream.statusCode || 502;
                    if (status < 200 || status >= 300) {
                        const retryAfter = (0, requestOptions_1.parseRetryAfter)(upstream.headers['retry-after']);
                        let errBody = '';
                        try {
                            const errChunks = [];
                            for await (const chunk of createUpstreamReader(upstream)) {
                                errChunks.push(chunk);
                                if (errChunks.reduce((acc, c) => acc + c.length, 0) > 4096) break;
                            }
                            errBody = Buffer.concat(errChunks).toString('utf8');
                            try {
                                const parsed = JSON.parse(errBody);
                                const msg = parsed?.error?.message || parsed?.error || parsed?.message;
                                if (msg && typeof msg === 'string') errBody = msg;
                            } catch (_) {}
                        } catch (_) {}
                        upstream.destroy();
                        if (status === 400 && format === 'openai' && !omitStreamOptions && !streamOptionsRetried && /stream_options|include_usage/i.test(errBody)) {
                            omitStreamOptions = true;
                            streamOptionsRetried = true;
                            attempt -= 1;
                            continue;
                        }
                        const detailMsg = errBody ? `Upstream returned HTTP ${status}: ${errBody}` : `Upstream returned HTTP ${status}.`;
                        throw new UpstreamError(detailMsg, status, status === 408 || status === 429 || status >= 500, retryAfter, status !== 400 && status !== 422);
                    }
                    if (isStream && String(upstream.headers['content-type'] || '').toLowerCase().includes('text/event-stream')) {
                        const decoder = new string_decoder_1.StringDecoder('utf8');
                        let buffer = '';
                        let dataLines = [];
                        let emitted = false;
                        let finalReason = false;
                        let wroteTerminalChunk = false;
                        let pendingFinishReason = '';
                        let terminal = false;
                        let pendingUsage = null;
                        const event = () => {
                            const data = dataLines.join('\n');
                            dataLines = [];
                            if (!data)
                                return;
                            if (data.trim() === '[DONE]') {
                                terminal = true;
                                return;
                            }
                            let chunk;
                            try {
                                chunk = JSON.parse(data);
                            }
                            catch {
                                throw new UpstreamError('Upstream sent malformed SSE JSON.');
                            }
                            if (chunk.error || chunk.type === 'error' || chunk.type === 'response.failed' || chunk.status === 'failed' || chunk.response?.error || chunk.response?.status === 'failed')
                                throw new UpstreamError(chunk.response?.error?.message || chunk.error?.message || 'Upstream reported a stream error.');
                            if (cloudCode && chunk.response)
                                chunk = chunk.response;
                            if (chunk.type === 'message_stop' ||
                                chunk.type === 'response.completed' ||
                                chunk.type === 'response.incomplete' ||
                                chunk.choices?.[0]?.finish_reason ||
                                chunk.candidates?.[0]?.finishReason)
                                terminal = true;
                            if ((chunk.type === 'message_delta' && chunk.delta?.stop_reason === 'tool_use') ||
                                chunk.choices?.[0]?.finish_reason ||
                                chunk.type === 'response.output_item.done' ||
                                chunk.type === 'response.function_call_arguments.done' ||
                                chunk.type === 'response.completed' ||
                                chunk.type === 'response.incomplete') {
                                const sCtx = shared_1.activeStreamContexts.get(streamKey);
                                for (const tool of Object.values(sCtx?.toolCalls || {}))
                                    validateToolArguments(tool.arguments);
                                if (chunk.type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
                                    if (typeof chunk.item.arguments === 'string' && chunk.item.arguments) {
                                        validateToolArguments(chunk.item.arguments);
                                    } else {
                                        const k = String(chunk.item_id ?? chunk.item.id ?? chunk.output_index ?? '0');
                                        const item = sCtx?.codexItems?.get?.(k);
                                        if (item?.arguments) validateToolArguments(item.arguments);
                                    }
                                } else if (chunk.type === 'response.function_call_arguments.done') {
                                    if (typeof chunk.arguments === 'string' && chunk.arguments) {
                                        validateToolArguments(chunk.arguments);
                                    } else {
                                        const k = String(chunk.item_id ?? chunk.output_index ?? '0');
                                        const item = sCtx?.codexItems?.get?.(k);
                                        if (item?.arguments) validateToolArguments(item.arguments);
                                    }
                                } else if (chunk.type === 'response.completed' || chunk.type === 'response.incomplete') {
                                    for (const item of sCtx?.codexItems?.values?.() || []) {
                                        if (item?.arguments) validateToolArguments(item.arguments);
                                    }
                                }
                            }
                            const mapped = registry.translateStreamChunk(model.provider, chunk, stateKey, format, streamKey, toolSchemas);
                            if (mapped) {
                                if (mapped._failed) {
                                    throw new UpstreamError(mapped.error?.message || 'Upstream reported a stream error.', Number(mapped.error?.code) || 502, false);
                                }
                                const hasRealFinish = Boolean(mapped.finishReason && mapped.finishReason !== 'OTHER');
                                if (hasRealFinish)
                                    finalReason = true;
                                if (mapped.content?.parts?.length || mapped.usageMetadata || hasRealFinish) {
                                    if (mapped.content?.parts?.length) {
                                        emitted = true;
                                        if (hasRealFinish) wroteTerminalChunk = true;
                                        if (pendingUsage && !mapped.usageMetadata) {
                                            mapped.usageMetadata = pendingUsage;
                                            pendingUsage = null;
                                        }
                                        writeCandidate(mapped);
                                    } else if (hasRealFinish) {
                                        if (emitted) {
                                            if (!wroteTerminalChunk) {
                                                wroteTerminalChunk = true;
                                                if (pendingUsage && !mapped.usageMetadata) {
                                                    mapped.usageMetadata = pendingUsage;
                                                    pendingUsage = null;
                                                }
                                                writeCandidate(mapped);
                                            } else if (mapped.usageMetadata) {
                                                writeCandidate({ content: { parts: [], role: 'model' }, index: mapped.index ?? 0, usageMetadata: mapped.usageMetadata });
                                            }
                                        } else {
                                            pendingFinishReason = mapped.finishReason;
                                            if (mapped.usageMetadata) pendingUsage = mapped.usageMetadata;
                                        }
                                    } else if (mapped.usageMetadata) {
                                        if (emitted) writeCandidate(mapped);
                                        else pendingUsage = mapped.usageMetadata;
                                    }
                                }
                            }
                        };
                        const drain = () => {
                            let index;
                            while ((index = buffer.indexOf('\n')) >= 0) {
                                const line = buffer.slice(0, index).replace(/\r$/, '');
                                buffer = buffer.slice(index + 1);
                                if (!line)
                                    event();
                                else if (line.startsWith('data:'))
                                    dataLines.push(line.slice(5).replace(/^ /, ''));
                            }
                        };
                        for await (const bytes of createUpstreamReader(upstream)) {
                            if (signal.aborted)
                                throw new Error('Cancelled');
                            buffer += decoder.write(bytes);
                            if (buffer.length + dataLines.join('').length > 2 * 1024 * 1024)
                                throw new UpstreamError('Upstream SSE event is too large.', 502, false);
                            drain();
                            await waitForDrain(res);
                        }
                        buffer += decoder.end();
                        if (buffer)
                            buffer += '\n';
                        drain();
                        event();
                        if (!emitted)
                            throw new UpstreamError('Upstream returned an empty stream.');
                        if (!terminal)
                            throw new UpstreamError('Upstream stream ended before completion.', 502, false);
                        if (!wroteTerminalChunk)
                            writeCandidate({ content: { parts: [], role: 'model' }, finishReason: pendingFinishReason || 'STOP', index: 0, ...(pendingUsage ? { usageMetadata: pendingUsage } : {}) });
                        else if (pendingUsage)
                            writeCandidate({ content: { parts: [], role: 'model' }, index: 0, usageMetadata: pendingUsage });
                    }
                    else {
                        let size = 0;
                        const chunks = [];
                        for await (const bytes of createUpstreamReader(upstream)) {
                            size += bytes.length;
                            if (size > 20 * 1024 * 1024)
                                throw new UpstreamError('Upstream response exceeds 20 MB.', 502, false);
                            chunks.push(bytes);
                        }
                        let parsed;
                        try {
                            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                        }
                        catch {
                            throw new UpstreamError('Upstream returned invalid JSON.');
                        }
                        if (parsed.error || parsed.status === 'failed' || parsed.response?.error || parsed.response?.status === 'failed')
                            throw new UpstreamError(parsed.response?.error?.message || parsed.error?.message || 'Upstream returned an error response.');
                        if (cloudCode && parsed.response)
                            parsed = parsed.response;
                        if ((format === 'openai' && !parsed.choices?.[0]?.message) ||
                            (format === 'anthropic' && !Array.isArray(parsed.content)) ||
                            ((format === 'codex' || format === 'responses') && !Array.isArray(parsed.output) && typeof parsed.output_text !== 'string'))
                            throw new UpstreamError('Upstream returned an invalid completion.');
                        if (parsed.choices?.[0]?.message?.tool_calls?.length) {
                            for (const tool of parsed.choices[0].message.tool_calls)
                                validateToolArguments(tool.function?.arguments);
                        }
                        // Some compatible endpoints return a complete JSON response even when stream=true.
                        const mapped = registry.translateResponse(model.provider, parsed, stateKey, format, toolSchemas);
                        if (mapped?._failed)
                            throw new UpstreamError(mapped.error?.message || 'Upstream returned an error response.', Number(mapped.error?.code) || 502, false);
                        if (!mapped?.candidates?.length)
                            throw new UpstreamError('Upstream returned no candidates.');
                        if (isStream) {
                            for (let ci = 0; ci < mapped.candidates.length; ci++) {
                                const cOut = (ci === mapped.candidates.length - 1 && mapped.usageMetadata)
                                    ? { ...mapped.candidates[ci], usageMetadata: mapped.usageMetadata }
                                    : mapped.candidates[ci];
                                writeCandidate(cOut);
                            }
                        }
                        else {
                            const outEnv = JSON.stringify(envelope(mapped, cloudEnvelope));
                            if (hooks && typeof hooks.onUsageChunk === 'function') {
                                try { hooks.onUsageChunk(outEnv); } catch (_) {}
                            }
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            upstreamOutput = true;
                            res.end(outEnv);
                        }
                    }
                    circuits.succeed(circuitKey);
                    completed = true;
                    counts.succeeded += 1;
                    res.end();
                    return;
                }
                catch (error) {
                    failure = asUpstreamError(error);
                    accountLease?.release({ status: failure.status, retryAfterMs: failure.retryAfter });
                    if (signal.aborted) {
                        circuits.cancel(circuitKey);
                        break modelLoop;
                    }
                    if (res.headersSent || upstreamOutput) {
                        circuits.fail(circuitKey, model.circuitBreaker);
                        break modelLoop;
                    }
                    if (accountLease &&
                        attempt < accountCount - 1 &&
                        [401, 403, 408, 429, 500, 502, 503, 504].includes(failure.status)) {
                        counts.accountSwitches += 1;
                        continue;
                    }
                    if (failure.retryable && attempt < retries && Date.now() < deadline) {
                        counts.retries += 1;
                        // Tear down the old attempt before waiting; timeout and error cannot each schedule a retry.
                        request?.destroy();
                        if (totalTimer)
                            clearTimeout(totalTimer);
                        signal.removeEventListener('abort', abort);
                        await delay(Math.min(failure.retryAfter || 500 * 2 ** attempt, Math.max(1, deadline - Date.now())), signal);
                    }
                    else {
                        modelFailed = true;
                        break;
                    }
                }
                finally {
                    if (totalTimer)
                        clearTimeout(totalTimer);
                    signal.removeEventListener('abort', abort);
                    request?.destroy();
                    accountLease?.release();
                    clearRequestState(streamKey);
                }
            }
            if (modelFailed)
                circuits.fail(circuitKey, model.circuitBreaker);
            else
                circuits.cancel(circuitKey);
            if (!failure.mayFallback)
                break;
        }
        if (!signal.aborted && !res.writableEnded && !res.destroyed) {
            if (res.headersSent)
                res.write(`event: error\ndata: ${JSON.stringify({ error: { message: failure.message, code: failure.status } })}\n\n`);
            else {
                res.writeHead(failure.status, { 'Content-Type': 'application/json' });
                res.write(JSON.stringify({ error: { message: failure.message } }));
            }
            res.end();
        }
    }
    catch {
        if (!signal.aborted && !res.writableEnded && !res.destroyed) {
            if (!res.headersSent)
                res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Model request failed.' } }));
        }
    }
    finally {
        res.removeListener('close', onClose);
        controllers.delete(controller);
        counts.active -= 1;
        if (!completed) {
            if (signal.aborted)
                counts.cancelled += 1;
            else
                counts.failed += 1;
        }
    }
}
//# sourceMappingURL=customRequest.js.map