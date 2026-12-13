"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CODEX_BACKEND_URL = exports.CODEX_MODELS = void 0;
exports.ensureFreshCodexCredentials = ensureFreshCodexCredentials;
exports.buildCodexModelCatalog = buildCodexModelCatalog;
exports.resolveCodexModelId = resolveCodexModelId;
exports.resolveCodexModelSpec = resolveCodexModelSpec;
exports.fetchLiveCodexModels = fetchLiveCodexModels;
exports.acquireCodexAccount = acquireCodexAccount;
exports.releaseCodexAccount = releaseCodexAccount;

const http = require("node:http");
const https = require("node:https");
const codexOAuth = require("./codexOAuth");

exports.CODEX_BACKEND_URL = "https://chatgpt.com/backend-api/codex/responses";
exports.CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0";

exports.CODEX_MODELS = [
    { id: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", placeholder: "MODEL_PLACEHOLDER_M1450", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", placeholder: "MODEL_PLACEHOLDER_M1451", maxTokens: 500000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", placeholder: "MODEL_PLACEHOLDER_M1452", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "gpt-6.1-terra", displayName: "GPT-6.1-Terra", placeholder: "MODEL_PLACEHOLDER_M1453", maxTokens: 500000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "gpt-6.1-sol", displayName: "GPT-6.1-Sol", placeholder: "MODEL_PLACEHOLDER_M1454", maxTokens: 500000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-6-astra", displayName: "GPT-6-Astra", placeholder: "MODEL_PLACEHOLDER_M1455", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-6-sol", displayName: "GPT-6-Sol", placeholder: "MODEL_PLACEHOLDER_M1456", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-6-luna", displayName: "GPT-6-Luna", placeholder: "MODEL_PLACEHOLDER_M1457", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", placeholder: "MODEL_PLACEHOLDER_M1458", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5.6-terra", displayName: "GPT-5.6-Terra", placeholder: "MODEL_PLACEHOLDER_M1459", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", placeholder: "MODEL_PLACEHOLDER_M1460", maxTokens: 272000, maxOutputTokens: 128000, supportsThinking: true, supportedReasoningLevels: ["low", "medium", "high", "xhigh"] },
];

const _dynamicCodexPlaceholderMap = new Map();
const _codexCatalogCache = new Map();

const CODEX_REASONING_TIERS = [
    { key: "low", label: "Low", displayName: "Low", level: 1 },
    { key: "medium", label: "Medium", displayName: "Medium", level: 2 },
    { key: "high", label: "High", displayName: "High", level: 3 },
    { key: "xhigh", label: "XHigh", displayName: "Extra High", level: 100 },
];
const CODEX_CANONICAL_SLOTS = new Map(exports.CODEX_MODELS.map((m, idx) => [m.id, idx]));
const _codexDynamicBaseSlot = new Map();

function resolveCodexSlotIndex(baseId) {
    const clean = String(baseId || "").trim();
    if (CODEX_CANONICAL_SLOTS.has(clean)) return CODEX_CANONICAL_SLOTS.get(clean);
    if (_codexDynamicBaseSlot.has(clean)) return _codexDynamicBaseSlot.get(clean);
    const used = new Set([...CODEX_CANONICAL_SLOTS.values(), ..._codexDynamicBaseSlot.values()]);
    let hash = 2166136261;
    for (let i = 0; i < clean.length; i++) {
        hash ^= clean.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    const baseOffset = exports.CODEX_MODELS.length; // 11 -> M1494..M1529 (9 slots * 4 tiers)
    const span = 9;
    let slot = baseOffset + (hash % span);
    for (let step = 0; step < span; step++) {
        const cand = baseOffset + ((slot - baseOffset + step) % span);
        if (!used.has(cand)) {
            slot = cand;
            break;
        }
    }
    _codexDynamicBaseSlot.set(clean, slot);
    return slot;
}

const CODEX_SUPPORTED_MIME_TYPES = {
    "text/plain": true,
    "text/markdown": true,
    "text/html": true,
    "text/css": true,
    "text/xml": true,
    "text/csv": true,
    "application/json": true,
    "application/pdf": true,
    "application/x-javascript": true,
    "application/x-typescript": true,
    "application/x-python-code": true,
    "application/x-ipynb+json": true,
    "image/png": true,
    "image/jpeg": true,
    "image/webp": true,
    "image/gif": true,
};

function parseCodexEffortSuffix(raw) {
    const str = String(raw || "").trim();
    const m = str.match(/^(.*?)(?:-(low|medium|high|xhigh|max)|\s*\((Low|Medium|High|XHigh|Max)\))$/i);
    if (!m) return { base: str, effort: "" };
    return {
        base: String(m[1] || "").trim(),
        effort: String(m[2] || m[3] || "").toLowerCase(),
    };
}

function resolveCodexModelSpec(rawModel) {
    const clean = String(rawModel || "").trim().replace(/^models\//, "");
    if (!clean) return { model: "", effort: "" };
    const mapped = _dynamicCodexPlaceholderMap.get(clean);
    if (mapped && typeof mapped === "object") {
        return { model: mapped.model || "", effort: mapped.effort || "" };
    }
    if (typeof mapped === "string" && mapped) {
        const parsed = parseCodexEffortSuffix(mapped);
        return { model: parsed.base || mapped, effort: parsed.effort };
    }
    const parsed = parseCodexEffortSuffix(clean);
    const phMatch = clean.toUpperCase().match(/^MODEL_PLACEHOLDER_M(\d+)$/);
    if (phMatch) {
        const pNum = Number(phMatch[1]);
        if (pNum >= 1450 && pNum <= 1529) {
            const offset = pNum - 1450;
            const slot = Math.floor(offset / 4);
            const tierIdx = offset % 4;
            const tierKey = CODEX_REASONING_TIERS[tierIdx]?.key || "";
            if (slot >= 0 && slot < exports.CODEX_MODELS.length) {
                return { model: exports.CODEX_MODELS[slot].id, effort: tierKey };
            }
        }
    }
    const byPlaceholder = exports.CODEX_MODELS.find((m) => m.placeholder === clean);
    if (byPlaceholder) return { model: byPlaceholder.id, effort: parsed.effort };
    const stripped = parsed.base.replace(/^codex-/, "");
    const byId = exports.CODEX_MODELS.find((m) => m.id === parsed.base || m.id === stripped);
    if (byId) return { model: byId.id, effort: parsed.effort };
    // Map display name variants back to slug, e.g. "GPT-6.3-Astra" -> "gpt-6.3-astra"
    const byDisplay = exports.CODEX_MODELS.find((m) => m.displayName.toLowerCase() === stripped.toLowerCase());
    if (byDisplay) return { model: byDisplay.id, effort: parsed.effort };
    // Match normalized display/slug variants like "GPT-6.3 Astra (Extra High)" or "GPT-6.3 Astra"
    const normStr = stripped.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "");
    const byNorm = exports.CODEX_MODELS.find((m) => m.id === normStr);
    if (byNorm) return { model: byNorm.id, effort: parsed.effort };
    return { model: stripped.includes(" ") ? normStr : stripped, effort: parsed.effort };
}

function resolveCodexModelId(rawModel) {
    return resolveCodexModelSpec(rawModel).model;
}

const accountCooldowns = new Map();
const refreshInflight = new Map();

function pickCodexQuotaInfo(account) {
    const quotas = Array.isArray(account?.quotas) ? account.quotas : [];
    if (!quotas.length) return null;
    let bestFrac = null;
    let bestReset = "";
    for (const q of quotas) {
        if (!q || typeof q !== "object") continue;
        const f = typeof q.fraction === "number"
            ? q.fraction
            : (typeof q.percent === "number" ? q.percent / 100 : null);
        if (typeof f !== "number" || !Number.isFinite(f)) continue;
        const clamped = Math.max(0, Math.min(1, f));
        if (bestFrac === null || clamped < bestFrac) {
            bestFrac = clamped;
            bestReset = String(q.reset_time || q.resetTime || "").trim();
        }
    }
    if (bestFrac === null) return null;
    const out = { remainingFraction: bestFrac };
    if (bestReset && !Number.isNaN(Date.parse(bestReset))) {
        out.resetTime = new Date(bestReset).toISOString();
    }
    return out;
}

function buildCodexModelCatalog(providerLabel = "codex_oauth", customList = null, account = null) {
    const srcList = Array.isArray(customList) && customList.length > 0 ? customList : exports.CODEX_MODELS;
    const sharedQuotaInfo = pickCodexQuotaInfo(account);
    const models = {};
    const groupedModels = {};
    const sortedModelIds = [];
    const displayOrderKeys = ["high", "xhigh", "medium", "low"];

    // Use deterministic slot-based placeholders (M1450..M1529) so Free vs Plus switches never collide on M1450+
    srcList.slice(0, 18).forEach((m) => {
        const baseId = typeof m === "string" ? m : String(m.id || m.slug || "").trim();
        if (!baseId) return;
        const baseName = (typeof m === "object" && (m.displayName || m.display_name)) || baseId;
        const rawEfforts = Array.isArray(m?.supportedReasoningLevels)
            ? m.supportedReasoningLevels.map((x) => {
                const eff = String(typeof x === "string" ? x : x?.effort || "").toLowerCase();
                return eff === "max" ? "xhigh" : eff;
            }).filter(Boolean)
            : ["low", "medium", "high", "xhigh"];
        const allowedTiers = CODEX_REASONING_TIERS.filter((t) => rawEfforts.includes(t.key));
        const tiers = allowedTiers.length > 0 ? allowedTiers : CODEX_REASONING_TIERS;
        const slot = resolveCodexSlotIndex(baseId);
        const supportedThinkingLevels = [];
        const variantByKey = new Map();

        tiers.forEach((tier) => {
            const tierIdx = CODEX_REASONING_TIERS.findIndex((t) => t.key === tier.key);
            const pNum = 1450 + (slot * 4) + (tierIdx >= 0 ? tierIdx : 0);
            if (pNum > 1529) return;
            const variantId = `${baseId}-${tier.key}`;
            const placeholder = `MODEL_PLACEHOLDER_M${pNum}`;
            _dynamicCodexPlaceholderMap.set(placeholder, { model: baseId, effort: tier.key });
            models[variantId] = {
                displayName: `${baseName} (${tier.label})`,
                model: placeholder,
                maxTokens: (typeof m === "object" && (m.maxTokens || m.context_window)) || 272000,
                maxOutputTokens: (typeof m === "object" && (m.maxOutputTokens || m.max_output_tokens)) || 128000,
                supportsImages: true,
                supportsThinking: true,
                thinkingLevel: tier.level,
                supportsVideo: false,
                recommended: true,
                apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
                modelProvider: "MODEL_PROVIDER_GOOGLE",
                tokenizerType: "LLAMA_WITH_SPECIAL",
                supportedMimeTypes: CODEX_SUPPORTED_MIME_TYPES,
                provider: providerLabel,
                reasoningEffort: tier.key,
                ...(sharedQuotaInfo ? { quotaInfo: { ...sharedQuotaInfo } } : {}),
            };
            supportedThinkingLevels.push({
                thinkingSuffix: tier.key,
                thinkingDisplayName: tier.displayName,
            });
            variantByKey.set(tier.key, variantId);
        });

        if (supportedThinkingLevels.length > 0) {
            groupedModels[baseId] = {
                displayName: baseName,
                supportedThinkingLevels,
            };
        }
        for (const ok of displayOrderKeys) {
            const vid = variantByKey.get(ok);
            if (vid) sortedModelIds.push(vid);
        }
    });

    const defaultVariant = sortedModelIds.find((id) => id.endsWith("-medium"))
        || sortedModelIds.find((id) => id.endsWith("-high"))
        || sortedModelIds[0]
        || "";
    return {
        models,
        groupedModels,
        defaultAgentModelId: defaultVariant || undefined,
        agentModelSorts: [
            {
                displayName: "Recommended",
                groups: sortedModelIds.length ? [{ modelIds: sortedModelIds }] : [],
            },
        ],
        defaultOverrideModelConfig: defaultVariant && models[defaultVariant] ? { modelOrAlias: { model: models[defaultVariant].model } } : undefined,
        deprecatedModelIds: {},
    };
}

async function fetchLiveCodexModels(account, options = {}) {
    if (!account) return exports.CODEX_MODELS;
    const cacheKey = String(account.id || account.email || "default").toLowerCase();
    const cached = _codexCatalogCache.get(cacheKey);
    if (!options.force && cached && (Date.now() - cached.ts) < 300000) {
        return cached.models;
    }
    let creds;
    try {
        creds = await ensureFreshCodexCredentials(account, options);
    } catch {
        return cached?.models || exports.CODEX_MODELS;
    }
    if (!creds?.accessToken || creds.isApiKey) {
        return cached?.models || exports.CODEX_MODELS;
    }
    const urlStr = String(options.modelsUrl || process.env.ANTIGRAVITY_CODEX_MODELS_URL || exports.CODEX_MODELS_URL).trim();
    const list = await new Promise((resolve) => {
        try {
            const u = new URL(urlStr);
            const isHttp = u.protocol === "http:";
            const transport = isHttp ? http : https;
            const agent = isHttp ? undefined : codexOAuth.resolveCodexProxyAgent(options);
            const headers = {
                "Authorization": `Bearer ${creds.accessToken}`,
                "originator": "codex_cli_rs",
                "Accept": "application/json",
            };
            if (creds.chatgptAccountId) headers["ChatGPT-Account-Id"] = creds.chatgptAccountId;
            let settled = false;
            let ended = false;
            const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
            const req = transport.request(u, { method: "GET", ...(agent ? { agent } : {}), headers, timeout: 3500 }, (res) => {
                const chunks = [];
                let size = 0;
                const MAX_MODELS_BYTES = 4 * 1024 * 1024;
                res.on("data", (c) => {
                    size += c.length;
                    if (size <= MAX_MODELS_BYTES) chunks.push(c);
                });
                res.on("end", () => {
                    ended = true;
                    if ((res.statusCode || 500) >= 400) return finish(null);
                    try {
                        let rawBuf = Buffer.concat(chunks);
                        const enc = String(res.headers["content-encoding"] || "").toLowerCase().trim();
                        const zlibMod = require("zlib");
                        if (enc === "gzip" || enc === "x-gzip") rawBuf = zlibMod.gunzipSync(rawBuf);
                        else if (enc === "deflate") rawBuf = zlibMod.inflateSync(rawBuf);
                        else if (enc === "br" && typeof zlibMod.brotliDecompressSync === "function") rawBuf = zlibMod.brotliDecompressSync(rawBuf);
                        const j = JSON.parse(rawBuf.toString("utf8"));
                        const arr = Array.isArray(j?.models) ? j.models : (Array.isArray(j?.data) ? j.data : []);
                        const visible = arr
                            .filter((m) => m && m.slug && m.visibility !== "hide" && m.supported_in_api !== false)
                            .map((m) => ({
                                id: m.slug,
                                displayName: m.display_name || m.slug,
                                maxTokens: Number(m.context_window) || 272000,
                                maxOutputTokens: Number(m.max_output_tokens) || 128000,
                                supportsThinking: true,
                                supportedReasoningLevels: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [],
                            }));
                        finish(visible.length > 0 ? visible : null);
                    } catch {
                        finish(null);
                    }
                });
                res.on("error", () => finish(null));
                res.once("close", () => { if (!ended) finish(null); });
            });
            req.on("timeout", () => req.destroy());
            req.on("error", () => finish(null));
            req.end();
        } catch {
            resolve(null);
        }
    });
    const finalModels = Array.isArray(list) && list.length > 0 ? list : (cached?.models || exports.CODEX_MODELS);
    if (Array.isArray(list) && list.length > 0) {
        _codexCatalogCache.set(cacheKey, { ts: Date.now(), models: finalModels });
        if (typeof options.onModelsFetched === "function") {
            try { await options.onModelsFetched(finalModels, account); } catch {}
        }
    }
    return finalModels;
}

async function ensureFreshCodexCredentials(account, options = {}) {
    if (!account) throw new Error("Missing Codex account");
    if (account.apiKey || account.api_key) {
        return {
            accessToken: account.apiKey || account.api_key,
            chatgptAccountId: "",
            isApiKey: true,
        };
    }
    const tokenObj = account.token && typeof account.token === "object" ? account.token : account;
    const accessToken = tokenObj.accessToken || tokenObj.access_token || "";
    const refreshToken = tokenObj.refreshToken || tokenObj.refresh_token || "";
    const expiresAt = Number(tokenObj.expiresAt || tokenObj.expires_at || 0);
    const chatgptAccountId = String(account.chatgptAccountId || account.chatgpt_account_id || tokenObj.chatgpt_account_id || "");

    const needsRefresh = (Boolean(options.forceRefresh) || !accessToken || (expiresAt > 0 && Date.now() >= expiresAt - 300000)) && Boolean(refreshToken);
    if (!needsRefresh && accessToken) {
        return { accessToken, chatgptAccountId, isApiKey: false };
    }
    if (!refreshToken) {
        if (accessToken) return { accessToken, chatgptAccountId, isApiKey: false };
        throw new Error("Codex account has neither access token nor refresh token");
    }

    const key = String(account.id || account.email || refreshToken.slice(0, 12));
    if (!refreshInflight.has(key)) {
        refreshInflight.set(
            key,
            codexOAuth.refreshCodexToken(refreshToken, options).finally(() => refreshInflight.delete(key))
        );
    }
    const refreshed = await refreshInflight.get(key);
    if (tokenObj === account.token) {
        account.token.access_token = refreshed.accessToken;
        account.token.refresh_token = refreshed.refreshToken;
        account.token.expires_at = refreshed.expiresAt;
        if (refreshed.chatgptAccountId) account.chatgpt_account_id = refreshed.chatgptAccountId;
    } else {
        account.accessToken = refreshed.accessToken;
        account.refreshToken = refreshed.refreshToken;
        account.expiresAt = refreshed.expiresAt;
        if (refreshed.chatgptAccountId) account.chatgptAccountId = refreshed.chatgptAccountId;
    }
    if (typeof options.onRefreshed === "function") {
        try { await options.onRefreshed(account, refreshed); } catch {}
    }
    return {
        accessToken: refreshed.accessToken,
        chatgptAccountId: refreshed.chatgptAccountId || chatgptAccountId,
        isApiKey: false,
    };
}

async function acquireCodexAccount(accounts = [], options = {}) {
    const enabled = (accounts || []).filter((a) => a && a.enabled !== false && !a.is_disabled);
    if (!enabled.length) throw new Error("No enabled Codex accounts configured");
    const now = Date.now();
    const healthy = enabled.filter((a) => {
        const until = accountCooldowns.get(a.id || a.email) || 0;
        return until <= now;
    });
    const candidates = healthy.length ? healthy : enabled;
    const chosen = candidates[0];
    const creds = await ensureFreshCodexCredentials(chosen, options);
    return {
        account: chosen,
        ...creds,
        release(outcome = {}) {
            releaseCodexAccount(chosen, outcome);
        },
    };
}

function releaseCodexAccount(account, outcome = {}) {
    if (!account) return;
    const key = account.id || account.email;
    const status = Number(outcome.status || 0);
    if (status === 429 || status === 401 || status === 403 || status >= 500) {
        const ms = Number(outcome.retryAfterMs) || (status === 429 ? 60000 : 300000);
        accountCooldowns.set(key, Date.now() + ms);
    } else if (status >= 200 && status < 300) {
        accountCooldowns.delete(key);
    }
}
