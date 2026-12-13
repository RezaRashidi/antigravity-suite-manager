"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.mapGeminiToCodex = mapGeminiToCodex;
exports.mapCodexToGemini = mapCodexToGemini;
exports.mapCodexChunkToGemini = mapCodexChunkToGemini;
exports.mapGeminiToolsToCodex = mapGeminiToolsToCodex;

const utils_1 = require("./utils");
const images_1 = require("./images");
const shared_1 = require("../shared");

let callCounter = 0;
function nextCallId() {
    callCounter = (callCounter + 1) % 1000000;
    return `call_codex_${Date.now()}_${callCounter}`;
}

function mapGeminiToolsToCodex(geminiTools) {
    if (!Array.isArray(geminiTools)) return [];
    const out = [];
    for (const group of geminiTools) {
        if (!group || !Array.isArray(group.functionDeclarations)) continue;
        for (const fn of group.functionDeclarations) {
            if (!fn || !fn.name) continue;
            const rawParams = fn.parametersJsonSchema ?? fn.parameters;
            const params = rawParams ? JSON.parse(JSON.stringify(rawParams)) : { type: "object", properties: {} };
            (0, utils_1.fixParamTypes)(params);
            out.push({
                type: "function",
                name: fn.name,
                description: fn.description || "",
                parameters: params,
            });
        }
    }
    return out;
}

function extractEffort(geminiBody, explicitEffort = "") {
    if (typeof explicitEffort === "string" && explicitEffort.trim()) {
        const e = explicitEffort.trim().toLowerCase();
        if (["low", "medium", "high", "xhigh", "max"].includes(e)) return e;
    }
    const tc = geminiBody?.generationConfig?.thinkingConfig;
    if (!tc) return undefined;
    if (typeof tc.thinkingLevel === "string") {
        const lvl = tc.thinkingLevel.toLowerCase();
        if (lvl.includes("max")) return "max";
        if (lvl.includes("xhigh")) return "xhigh";
        if (lvl.includes("high")) return "high";
        if (lvl.includes("medium")) return "medium";
        if (lvl.includes("low") || lvl.includes("minimal")) return "low";
    }
    const budget = Number(tc.thinkingBudget || 0);
    if (budget >= 32000) return "xhigh";
    if (budget >= 16000) return "high";
    if (budget >= 4000) return "medium";
    if (budget > 0) return "low";
    return undefined;
}

function mapGeminiToCodex(geminiBody, modelName, stateKey = modelName, options = {}) {
    let instructions = "";
    if (geminiBody?.systemInstruction?.parts) {
        instructions = geminiBody.systemInstruction.parts.map((p) => p.text || "").join("");
    }
    if (!instructions.trim()) {
        instructions = "You are a helpful coding assistant.";
    }

    const input = [];
    const callIdQueueByName = new Map();
    const recordCallId = (name, id) => {
        if (!callIdQueueByName.has(name)) callIdQueueByName.set(name, []);
        callIdQueueByName.get(name).push(id);
    };
    const popCallId = (name, fallbackId) => {
        const list = callIdQueueByName.get(name);
        if (list && list.length > 0) return list.shift();
        const saved = shared_1.modelToolCallIds.get(stateKey)?.[name];
        return saved || fallbackId;
    };

    const contentsList = Array.isArray(geminiBody?.contents) ? geminiBody.contents : [];
    for (let msgIdx = 0; msgIdx < contentsList.length; msgIdx++) {
        const item = contentsList[msgIdx];
        const parts = Array.isArray(item?.parts) ? item.parts : [];
        if (!parts.length) continue;

        const isModel = item.role === "model";
        const contentItems = [];

        const role = isModel ? "assistant" : "user";
        if (!isModel) {
            (0, images_1.assertUserImageParts)(parts, role);
        }
        for (let partIdx = 0; partIdx < parts.length; partIdx++) {
            const p = parts[partIdx];
            if (p.thought && p.text) {
                continue;
            }
            if (typeof p.text === "string" && p.text.length > 0) {
                contentItems.push({
                    type: isModel ? "output_text" : "input_text",
                    text: p.text,
                });
            } else if (!isModel && (0, images_1.hasImagePart)(p)) {
                const src = (0, images_1.getImageSource)(p);
                if (src) {
                    contentItems.push({
                        type: "input_image",
                        image_url: src.type === "url" ? src.url : `data:${src.media_type};base64,${src.data}`,
                    });
                }
            } else if (p.fileData && !isModel) {
                const fd = p.fileData;
                try {
                    const url = new URL(fd.fileUri);
                    if (url.protocol === "file:") {
                        const fileContent = (0, utils_1.readSafeLocalFileUri)(fd.fileUri);
                        contentItems.push({ type: "input_text", text: `[File content from ${fd.fileUri}]:\n${fileContent}` });
                    } else {
                        contentItems.push({ type: "input_text", text: `[File reference: ${fd.fileUri} (${fd.mimeType})]` });
                    }
                } catch {
                    contentItems.push({ type: "input_text", text: `[File reference: ${fd.fileUri} (${fd.mimeType})]` });
                }
            } else if (p.functionCall) {
                if (contentItems.length > 0) {
                    input.push({ type: "message", role: isModel ? "assistant" : "user", content: [...contentItems] });
                    contentItems.length = 0;
                }
                const cid = p.functionCall.id || `call_codex_h_${msgIdx}_${partIdx}`;
                recordCallId(p.functionCall.name, cid);
                let origName = p.functionCall.name;
                let origArgs = p.functionCall.args || {};
                const translatedInfo = shared_1.translatedToolCalls.get(cid);
                if (translatedInfo) {
                    origName = translatedInfo.originalName;
                    origArgs = { CommandLine: translatedInfo.cmd, Cwd: translatedInfo.cwd };
                }
                input.push({
                    type: "function_call",
                    call_id: cid,
                    name: origName,
                    arguments: typeof origArgs === "string" ? origArgs : JSON.stringify(origArgs),
                });
            } else if (p.functionResponse) {
                if (contentItems.length > 0) {
                    input.push({ type: "message", role: "user", content: [...contentItems] });
                    contentItems.length = 0;
                }
                const cid = p.functionResponse.id || popCallId(p.functionResponse.name, `call_codex_h_${msgIdx}_${partIdx}`);
                const respVal = p.functionResponse.response;
                const translatedInfo = shared_1.translatedToolCalls.get(cid);
                const outStr = translatedInfo
                    ? (0, utils_1.formatTranslatedResponse)(translatedInfo, respVal)
                    : (typeof respVal === "string"
                        ? respVal
                        : JSON.stringify(respVal?.result !== undefined ? respVal.result : (respVal || {})));
                input.push({
                    type: "function_call_output",
                    call_id: cid,
                    output: outStr,
                });
            }
        }

        if (contentItems.length > 0) {
            input.push({
                type: "message",
                role: isModel ? "assistant" : "user",
                content: contentItems,
            });
        }
    }

    const tools = mapGeminiToolsToCodex(geminiBody?.tools);
    const effort = extractEffort(geminiBody, options.effort);
    const rawSummary = typeof options.reasoningSummary === "string" ? options.reasoningSummary.trim().toLowerCase() : "";
    const summaryMode = (rawSummary === "auto" || rawSummary === "concise" || rawSummary === "detailed" || rawSummary === "none")
        ? rawSummary
        : "detailed";
    const promptCacheKey = typeof options.promptCacheKey === "string" ? options.promptCacheKey.trim() : "";
    const payload = {
        model: String(modelName || "gpt-6.3-astra").replace(/^models\//, ""),
        instructions,
        input,
        store: false,
        stream: options.stream !== false,
    };
    if (promptCacheKey) payload.prompt_cache_key = promptCacheKey;
    if (tools.length > 0) {
        payload.tools = tools;
        payload.parallel_tool_calls = true;
    }
    if (effort) {
        payload.reasoning = summaryMode === "none" ? { effort } : { effort, summary: summaryMode };
    }
    return payload;
}

function buildUsageMetadata(usage) {
    if (!usage || typeof usage !== "object") return undefined;
    const promptTokenCount = Number(usage.input_tokens || usage.prompt_tokens || 0);
    const rawOutputTokens = Number(usage.output_tokens || usage.completion_tokens || 0);
    const thoughtsTokenCount = Number(usage.output_tokens_details?.reasoning_tokens || usage.completion_tokens_details?.reasoning_tokens || 0);
    const candidatesTokenCount = Math.max(0, rawOutputTokens - thoughtsTokenCount);
    const totalTokenCount = Number(usage.total_tokens || (promptTokenCount + rawOutputTokens));
    const cachedContentTokenCount = Number(
        usage.input_tokens_details?.cached_tokens ??
        usage.prompt_tokens_details?.cached_tokens ??
        usage.cache_read_input_tokens ??
        usage.cached_tokens ??
        0
    );
    return {
        promptTokenCount,
        candidatesTokenCount,
        totalTokenCount,
        ...(thoughtsTokenCount > 0 ? { thoughtsTokenCount } : {}),
        ...(cachedContentTokenCount > 0 ? { cachedContentTokenCount } : {}),
    };
}

function safeParseToolArgs(name, rawArgs, toolSchemas) {
    let parsed = {};
    if (typeof rawArgs === "string" && rawArgs.trim()) {
        try { parsed = JSON.parse(rawArgs); } catch { parsed = { raw: rawArgs }; }
    } else if (rawArgs && typeof rawArgs === "object") {
        parsed = rawArgs;
    }
    return (0, utils_1.normalizeToolArgs)(name, parsed, toolSchemas);
}

function mapCodexToGemini(resp, stateKey = "", toolSchemas) {
    if (resp?.error || resp?.status === "failed") {
        const errObj = resp?.error || {};
        return {
            _failed: true,
            error: {
                code: errObj.code || "response_failed",
                message: errObj.message || "Codex upstream response failed",
            },
        };
    }
    const parts = [];
    const output = Array.isArray(resp?.output) ? resp.output : [];
    for (const item of output) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "reasoning") {
            const summaryTxt = Array.isArray(item.summary) ? item.summary.map((s) => s?.text || "").join("") : "";
            const contentTxt = Array.isArray(item.content) ? item.content.map((c) => c?.text || "").join("") : "";
            const thought = summaryTxt || contentTxt;
            if (thought) parts.push({ text: thought, thought: true });
        } else if (item.type === "message" && Array.isArray(item.content)) {
            for (const c of item.content) {
                if ((c?.type === "output_text" || c?.type === "text") && c.text) {
                    parts.push({ text: c.text });
                }
            }
        } else if (item.type === "function_call" && item.name) {
            const args = safeParseToolArgs(item.name, item.arguments, toolSchemas);
            const callId = item.call_id || item.id || "";
            if (stateKey) {
                const map = shared_1.modelToolCallIds.get(stateKey) || {};
                map[item.name] = callId;
                shared_1.modelToolCallIds.set(stateKey, map);
                (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.toolCallIds, stateKey);
            }
            const translated = (0, utils_1.translateToolCallToNative)(item.name, args, toolSchemas);
            if (translated.name !== item.name) {
                translated.args = (0, utils_1.normalizeToolArgs)(translated.name, translated.args, toolSchemas);
                if (callId) {
                    shared_1.translatedToolCalls.set(callId, {
                        originalName: item.name,
                        translatedName: translated.name,
                        cmd: args.CommandLine || "",
                        cwd: args.Cwd || "",
                    });
                    (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.translatedCalls, callId);
                }
            }
            parts.push({ functionCall: { name: translated.name, id: callId, args: translated.args } });
        }
    }
    if (!parts.length && typeof resp?.output_text === "string" && resp.output_text) {
        parts.push({ text: resp.output_text });
    }
    const finishReason = resp?.status === "incomplete" ? "MAX_TOKENS" : "STOP";
    const usageMetadata = buildUsageMetadata(resp?.usage);
    return {
        candidates: [{ content: { role: "model", parts }, finishReason, index: 0 }],
        ...(usageMetadata ? { usageMetadata } : {}),
    };
}

function getOrCreateStreamCtx(streamKey) {
    let ctx = shared_1.activeStreamContexts.get(streamKey);
    if (!ctx) {
        ctx = { accumulatedText: "", accumulatedReasoning: "", toolCalls: {}, codexItems: new Map() };
        shared_1.activeStreamContexts.set(streamKey, ctx);
    }
    if (!ctx.codexItems) ctx.codexItems = new Map();
    (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.streamCtx, streamKey);
    return ctx;
}

function resolveCodexItemEntry(ctx, event, item = null) {
    const primaryKey = String(event.item_id ?? item?.id ?? event.output_index ?? item?.call_id ?? "0");
    let entry = ctx.codexItems.get(primaryKey);
    if (!entry && event.output_index !== undefined && event.output_index !== null) {
        entry = ctx.codexItems.get(String(event.output_index));
    }
    return { key: primaryKey, entry };
}

function mapCodexChunkToGemini(event, stateKey = "", streamKey = stateKey, toolSchemas) {
    if (!event || typeof event !== "object") return null;
    const type = String(event.type || "");
    const ctx = getOrCreateStreamCtx(streamKey);

    if (type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.length > 0) {
        ctx.accumulatedText += event.delta;
        return { content: { role: "model", parts: [{ text: event.delta }] }, index: 0 };
    }

    if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof event.delta === "string" && event.delta.length > 0) {
        ctx.accumulatedReasoning += event.delta;
        return { content: { role: "model", parts: [{ text: event.delta, thought: true }] }, index: 0 };
    }

    if (type === "response.reasoning_summary_part.added" && ctx.accumulatedReasoning && !ctx.accumulatedReasoning.endsWith("\n")) {
        ctx.accumulatedReasoning += "\n\n";
        return { content: { role: "model", parts: [{ text: "\n\n", thought: true }] }, index: 0 };
    }

    if (type === "response.output_item.added" && event.item?.type === "function_call") {
        const item = event.item;
        const itemKey = String(item.id ?? event.output_index ?? item.call_id ?? "0");
        const entry = {
            name: item.name || "",
            callId: item.call_id || item.id || nextCallId(),
            arguments: typeof item.arguments === "string" ? item.arguments : "",
            emitted: false,
        };
        ctx.codexItems.set(itemKey, entry);
        if (event.output_index !== undefined && event.output_index !== null) {
            ctx.codexItems.set(String(event.output_index), entry);
        }
        return null;
    }

    if (type === "response.function_call_arguments.delta") {
        const { key: itemKey, entry: found } = resolveCodexItemEntry(ctx, event);
        const entry = found || { name: "", callId: itemKey, arguments: "", emitted: false };
        if (typeof event.delta === "string") entry.arguments += event.delta;
        ctx.codexItems.set(itemKey, entry);
        return null;
    }

    if ((type === "response.output_item.done" && event.item?.type === "function_call") || type === "response.function_call_arguments.done") {
        const item = event.item || {};
        const { key: itemKey, entry: found } = resolveCodexItemEntry(ctx, event, item);
        const entry = found || { name: "", callId: nextCallId(), arguments: "", emitted: false };
        if (entry.emitted) return null;
        const name = item.name || entry.name;
        if (!name) return null;
        const rawArgs = (typeof item.arguments === "string" && item.arguments)
            ? item.arguments
            : ((typeof event.arguments === "string" && event.arguments) ? event.arguments : entry.arguments);
        const callId = item.call_id || entry.callId || nextCallId();
        entry.emitted = true;
        ctx.codexItems.set(itemKey, entry);
        const parsedArgs = safeParseToolArgs(name, rawArgs, toolSchemas);
        if (stateKey) {
            const map = shared_1.modelToolCallIds.get(stateKey) || {};
            map[name] = callId;
            shared_1.modelToolCallIds.set(stateKey, map);
            (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.toolCallIds, stateKey);
        }
        const translated = (0, utils_1.translateToolCallToNative)(name, parsedArgs, toolSchemas);
        if (translated.name !== name) {
            translated.args = (0, utils_1.normalizeToolArgs)(translated.name, translated.args, toolSchemas);
            shared_1.translatedToolCalls.set(callId, {
                originalName: name,
                translatedName: translated.name,
                cmd: parsedArgs.CommandLine || "",
                cwd: parsedArgs.Cwd || "",
            });
            (0, shared_1.touchStateTimestamp)(shared_1.stateTimestamps.translatedCalls, callId);
        }
        return {
            content: {
                role: "model",
                parts: [{ functionCall: { name: translated.name, id: callId, args: translated.args } }],
            },
            index: 0,
        };
    }

    if (type === "response.completed" || type === "response.incomplete") {
        shared_1.activeStreamContexts.delete(streamKey);
        const resp = event.response || event;
        if (resp?.status === "failed" || resp?.error || event.error) {
            const errObj = resp?.error || event.error || {};
            return {
                _failed: true,
                error: {
                    code: errObj.code || "response_failed",
                    message: errObj.message || "Codex upstream response failed",
                },
            };
        }
        const finishReason = (type === "response.incomplete" || resp?.status === "incomplete") ? "MAX_TOKENS" : "STOP";
        const usageMetadata = buildUsageMetadata(resp?.usage);
        return {
            content: { role: "model", parts: [] },
            finishReason,
            index: 0,
            ...(usageMetadata ? { usageMetadata } : {}),
        };
    }

    if (type === "response.failed" || type === "error") {
        shared_1.activeStreamContexts.delete(streamKey);
        const resp = event.response || event;
        const errObj = resp?.error || event.error || event;
        return {
            _failed: true,
            error: {
                code: errObj.code || (type === "error" ? "stream_error" : "response_failed"),
                message: errObj.message || "Codex upstream response failed",
            },
        };
    }

    return null;
}
