"use strict";
/**
 * Upstream catalog cache, sanitization, custom model loader, and response merger.
 */
const fs = require("fs");
const path = require("path");
const { detectModelCapabilities } = require("./modelUtils");
const { readModelConfig, writeJsonAtomic } = require("../modelStore");
const cryptoStore = require("../cryptoStore");
const { electron_1, log, logProxyDebug } = require("./proxyLog");

function generateModelPlaceholderId(model) {
    const input = (model.displayName || model.name || "custom-model").toLowerCase();
    let hash = 5381;
    for (let i = 0; i < input.length; i++) {
        hash = (hash << 5) + hash + input.charCodeAt(i);
        hash = hash & hash;
    }
    const placeholderNum = 400 + (Math.abs(hash) % 200);
    return `MODEL_PLACEHOLDER_M${placeholderNum}`;
}

function getCustomModelsPath() {
    const geminiDir = path.join(electron_1.app.getPath("home"), ".gemini", "antigravity");
    return path.join(geminiDir, "custom_models.json");
}

function toSlug(model) {
    return (
        "custom-" +
        (model.externalModelName || model.name)
            .replace(/^models\//, "")
            .replace(/[^a-zA-Z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .toLowerCase()
    );
}

function getModelsCatalogCachePath() {
    const geminiDir = path.join(electron_1.app.getPath("home"), ".gemini", "antigravity");
    return path.join(geminiDir, "cached_available_models.json");
}

let _cachedUpstreamCatalog = null;
function _resetCachedCatalogForTest() {
    _cachedUpstreamCatalog = null;
}

function isHealthyPaidCatalog(catalog) {
    if (!catalog || typeof catalog !== "object" || catalog.error) return false;
    const models = catalog.models || catalog.availableModels || catalog.available_models;
    if (!models || typeof models !== "object" || Array.isArray(models)) return false;
    const entries = Object.entries(models);
    const hasEnabledPaid = entries.some(([k, v]) => {
        if (!v || typeof v !== "object" || v.disabled === true || k.toLowerCase().endsWith("-disabled")) return false;
        const low = k.toLowerCase();
        return low.includes("5-5") || low.includes("gemini-4-neon") || low.includes("gemini-4-carbon");
    });
    const hasDisabledSort =
        Array.isArray(catalog.agentModelSorts) &&
        catalog.agentModelSorts.some(
            (s) =>
                Array.isArray(s?.groups) &&
                s.groups.some((g) => Array.isArray(g?.modelIds) && g.modelIds.some((id) => String(id).toLowerCase().endsWith("-disabled")))
        );
    return hasEnabledPaid && !hasDisabledSort;
}

function sanitizeCatalogDisabledEntries(catalog) {
    if (!catalog || typeof catalog !== "object") return catalog;
    const models = catalog.models || catalog.availableModels || catalog.available_models;
    if (models && typeof models === "object" && !Array.isArray(models)) {
        const hasEnabledPaid = Object.entries(models).some(([k, v]) => {
            if (!v || typeof v !== "object" || v.disabled === true || k.toLowerCase().endsWith("-disabled")) return false;
            const low = k.toLowerCase();
            return low.includes("5-5") || low.includes("gemini-4-neon") || low.includes("gemini-4-carbon");
        });
        if (hasEnabledPaid) {
            for (const [k, v] of Object.entries(models)) {
                if (k.toLowerCase().endsWith("-disabled") || v?.disabled === true) {
                    delete models[k];
                }
            }
            if (Array.isArray(catalog.agentModelSorts)) {
                catalog.agentModelSorts = catalog.agentModelSorts
                    .map((s) => {
                        if (!s || !Array.isArray(s.groups)) return s;
                        return {
                            ...s,
                            groups: s.groups
                                .map((g) => {
                                    if (!g || !Array.isArray(g.modelIds)) return g;
                                    const clean = g.modelIds.filter((id) => !String(id).toLowerCase().endsWith("-disabled"));
                                    if (String(s.displayName || "").toLowerCase() === "recommended") {
                                        for (const pref of [
                                            "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
                                            "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
                                            "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
                                            "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
                                            "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
                                        ]) {
                                            if (models[pref] && !clean.includes(pref)) clean.push(pref);
                                        }
                                    }
                                    return { ...g, modelIds: clean };
                                })
                                .filter((g) => !Array.isArray(g.modelIds) || g.modelIds.length > 0),
                        };
                    })
                    .filter((s) => !Array.isArray(s.groups) || s.groups.length > 0);
            }
        }
    }
    return catalog;
}

function loadCachedCatalog() {
    if (_cachedUpstreamCatalog) return _cachedUpstreamCatalog;
    try {
        const cacheFile = getModelsCatalogCachePath();
        if (fs.existsSync(cacheFile)) {
            const raw = fs.readFileSync(cacheFile, "utf8");
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === "object" && !parsed.error && (parsed.models || parsed.availableModels || parsed.available_models)) {
                _cachedUpstreamCatalog = sanitizeCatalogDisabledEntries(parsed);
                return _cachedUpstreamCatalog;
            }
        }
    } catch (e) {
        log.warn("[Proxy] Failed to load cached models catalog:", e);
    }
    return null;
}

function hasFullPaidFamilies(catalog) {
    if (!isHealthyPaidCatalog(catalog)) return false;
    const models = catalog.models || catalog.availableModels || catalog.available_models;
    let hasClaudePaid = false;
    let hasGeminiPaid = false;
    for (const [k, v] of Object.entries(models || {})) {
        if (!v || typeof v !== "object" || v.disabled === true || k.toLowerCase().endsWith("-disabled")) continue;
        const low = k.toLowerCase();
        if (low.includes("5-5")) hasClaudePaid = true;
        if (low.includes("gemini-4-neon") || low.includes("gemini-4-carbon")) hasGeminiPaid = true;
    }
    return hasClaudePaid && hasGeminiPaid;
}

function saveCachedCatalog(catalog) {
    if (!catalog || typeof catalog !== "object" || catalog.error) return;
    if (!catalog.models && !catalog.availableModels && !catalog.available_models) return;
    const prev = loadCachedCatalog();
    if (prev && isHealthyPaidCatalog(prev) && !isHealthyPaidCatalog(catalog)) return;
    if (prev && hasFullPaidFamilies(prev) && !hasFullPaidFamilies(catalog)) return;
    const clean = sanitizeCatalogDisabledEntries(JSON.parse(JSON.stringify(catalog)));
    if (clean && clean.models && typeof clean.models === "object" && !Array.isArray(clean.models)) {
        for (const [mk, mv] of Object.entries(clean.models)) {
            const ph = String(mv?.model || "");
            const m = ph.match(/^MODEL_PLACEHOLDER_M(\d+)$/i);
            if (m) {
                const n = Number(m[1]);
                if (n >= 1250 && n <= 1650) delete clean.models[mk];
            }
        }
    }
    _cachedUpstreamCatalog = clean;
    try {
        const cacheFile = getModelsCatalogCachePath();
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify(clean), "utf8");
    } catch (e) {
        log.warn("[Proxy] Failed to persist models catalog cache:", e);
    }
}

function buildModelsCatalogResponse(upstreamCatalog, customModels) {
    const base =
        upstreamCatalog && typeof upstreamCatalog === "object" && !upstreamCatalog.error
            ? JSON.parse(JSON.stringify(upstreamCatalog))
            : { models: {} };
    delete base.error;
    const mergeModels = (target) => {
        if (Array.isArray(target)) {
            const mapped = customModels.map((m) => {
                const cap = detectModelCapabilities(m, true);
                return {
                    name: "models/" + generateModelPlaceholderId(m),
                    version: "1.0",
                    displayName: m.displayName,
                    description: m.description,
                    inputTokenLimit: cap.maxTokens,
                    outputTokenLimit: cap.maxOutputTokens,
                    supportedGenerationMethods: ["generateContent", "countTokens"],
                    temperature: cap.isThinking ? undefined : 0.7,
                    topP: cap.isThinking ? undefined : 0.9,
                    topK: cap.isThinking ? undefined : 40,
                };
            });
            return [...mapped, ...target];
        } else if (target && typeof target === "object") {
            const result = { ...target };
            customModels.forEach((m) => {
                const slug = toSlug(m);
                const cap = detectModelCapabilities(m, true);
                result[slug] = {
                    displayName: m.displayName,
                    supportsImages: cap.supportsImages,
                    supportsThinking: cap.isThinking,
                    recommended: true,
                    maxTokens: cap.maxTokens,
                    maxOutputTokens: cap.maxOutputTokens,
                    tokenizerType: "LLAMA_WITH_SPECIAL",
                    model: generateModelPlaceholderId(m),
                    apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
                    modelProvider: "MODEL_PROVIDER_GOOGLE",
                    supportsVideo: false,
                    supportedMimeTypes: {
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
                        ...(cap.supportsImages
                            ? {
                                  "image/png": true,
                                  "image/jpeg": true,
                                  "image/webp": true,
                                  "image/gif": true,
                                  "image/heic": true,
                                  "image/heif": true,
                              }
                            : {}),
                    },
                };
                m._slug = slug;
            });
            return result;
        }
        return target;
    };
    let merged = false;
    if (base.models) {
        base.models = mergeModels(base.models);
        merged = true;
    }
    if (base.availableModels) {
        base.availableModels = mergeModels(base.availableModels);
        merged = true;
    }
    if (base.available_models) {
        base.available_models = mergeModels(base.available_models);
        merged = true;
    }
    if (!merged) {
        base.models = mergeModels({});
    }
    const customSlugs = customModels.map((m) => m._slug || toSlug(m)).filter(Boolean);
    if (customSlugs.length > 0) {
        let attached = false;
        if (base.agentModelSorts && Array.isArray(base.agentModelSorts)) {
            base.agentModelSorts.forEach((sort) => {
                if (sort.groups && Array.isArray(sort.groups)) {
                    sort.groups.forEach((group) => {
                        if (group.modelIds && Array.isArray(group.modelIds)) {
                            attached = true;
                            customSlugs.forEach((slug) => {
                                if (!group.modelIds.includes(slug)) {
                                    group.modelIds.push(slug);
                                }
                            });
                        }
                    });
                }
            });
        }
        if (!attached) {
            if (!base.agentModelSorts || !Array.isArray(base.agentModelSorts)) {
                base.agentModelSorts = [];
            }
            base.agentModelSorts.push({
                displayName: "Custom models",
                groups: [{ modelIds: customSlugs }],
            });
        }
    }
    return base;
}

function sendFallbackCatalog(res, reason) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const customModels = loadCustomModels();
    const cached = loadCachedCatalog();
    log.warn(`[Proxy] Using fallback models catalog (${reason}), cached available: ${!!cached}, custom count: ${customModels.length}`);
    const finalCatalog = buildModelsCatalogResponse(cached, customModels);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(finalCatalog));
}

let _customModelsCache = { filePath: "", mtimeMs: -1, ctimeMs: -1, size: -1, models: null };

function isUntouchedLegacyStarter(models = []) {
    if (!Array.isArray(models) || models.length !== 3) return false;
    const legacy = {
        "models/gpt-4o": "https://api.openai.com/v1",
        "models/claude-3-5-sonnet": "https://api.anthropic.com/v1",
        "models/llama3": "http://localhost:11434/v1",
    };
    const seen = new Set();
    let decrypted = models;
    try { decrypted = cryptoStore.decryptModels(models); } catch (_) {}
    for (const m of decrypted) {
        if (!m || typeof m !== "object") return false;
        const name = String(m.name || "");
        const expectedPrefix = legacy[name];
        if (!expectedPrefix || seen.has(name)) return false;
        seen.add(name);
        if (m.enabled === true) return false;
        const url = String(m.apiUrl || "");
        if (url && !url.startsWith(expectedPrefix)) return false;
        const key = String(m.apiKey || "").trim().toLowerCase();
        const isPlaceholderKey =
            !key || key === "none" || key.includes("your-key") || key.includes("your_") || key.includes("your-") || key.startsWith("sk-your-") || key.startsWith("sk-ant-your-");
        if (!isPlaceholderKey) return false;
    }
    return seen.size === 3;
}

function createDefaultStarterModelsPayload() {
    return [
        {
            name: "models/custom-model",
            displayName: "Custom Model",
            description: "Starter custom model template — click Edit to enter your provider Base URL, API key, and Model ID",
            provider: "custom",
            apiFormat: "openai",
            apiKey: "none",
            apiUrl: "https://api.example.com/v1/",
            externalModelName: "custom-model",
            enabled: false,
            encrypted: false,
        },
    ];
}

function loadCustomModels() {
    const filePath = getCustomModelsPath();
    const { validateCustomModel } = require("../schemaValidator");
    if (!fs.existsSync(filePath)) {
        _customModelsCache = { filePath, mtimeMs: -1, ctimeMs: -1, size: -1, models: null };
        const defaultModels = { models: createDefaultStarterModelsPayload() };
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const encrypted = cryptoStore.encryptModels(defaultModels.models);
            fs.writeFileSync(filePath, JSON.stringify({ models: encrypted }, null, 2), "utf-8");
        } catch (e) {
            log.error("[Proxy] Failed to write default custom_models.json", e);
        }
        return cryptoStore.decryptModels(defaultModels.models);
    }
    try {
        const st = fs.statSync(filePath);
        if (
            _customModelsCache.models &&
            _customModelsCache.filePath === filePath &&
            _customModelsCache.mtimeMs === st.mtimeMs &&
            _customModelsCache.ctimeMs === st.ctimeMs &&
            _customModelsCache.size === st.size
        ) {
            return _customModelsCache.models;
        }
        const models = readModelConfig(filePath);
        if (isUntouchedLegacyStarter(models)) {
            const starter = createDefaultStarterModelsPayload();
            try {
                cryptoStore.backupFile(filePath);
                const encryptedStarter = cryptoStore.encryptModels(starter);
                writeJsonAtomic(filePath, { models: encryptedStarter });
            } catch (_) {}
            const decryptedStarter = cryptoStore.decryptModels(starter);
            try {
                const newSt = fs.statSync(filePath);
                _customModelsCache = { filePath, mtimeMs: newSt.mtimeMs, ctimeMs: newSt.ctimeMs, size: newSt.size, models: decryptedStarter };
            } catch (_) {}
            return decryptedStarter;
        }
        const unprotected = (value) => typeof value === "string" && value && value !== "none" && !/^(enc:|fallback:|local-gcm:)/.test(value);
        const needsMigration = models.some(
            (m) =>
                (!m.encrypted && unprotected(m.apiKey)) ||
                (!m.encryptedHeaders && Object.values(m.customHeaders || {}).some(unprotected)) ||
                (!m.encryptedGoogleAccounts && (m.googleAccounts || []).some((account) => [account.accessToken, account.refreshToken, account.clientSecret].some(unprotected)))
        );
        if (needsMigration) {
            log.info("[Proxy] Plaintext custom_models.json detected. Migrating to encrypted format...");
            cryptoStore.backupFile(filePath);
            const encryptedModels = cryptoStore.encryptModels(models);
            for (const model of encryptedModels) {
                if (model.customHeaders && !model.encryptedHeaders) {
                    model.customHeaders = Object.fromEntries(
                        Object.entries(model.customHeaders).map(([name, value]) => [name, unprotected(value) ? cryptoStore.encryptString(value) : value])
                    );
                    model.encryptedHeaders = true;
                }
                if (model.googleAccounts && !model.encryptedGoogleAccounts) {
                    model.googleAccounts = model.googleAccounts.map((account) => {
                        const encrypted = { ...account };
                        for (const field of ["accessToken", "refreshToken", "clientSecret"]) {
                            if (unprotected(encrypted[field])) encrypted[field] = cryptoStore.encryptString(encrypted[field]);
                        }
                        return encrypted;
                    });
                    model.encryptedGoogleAccounts = true;
                }
            }
            try {
                writeJsonAtomic(filePath, { models: encryptedModels });
                log.info("[Proxy] Successfully migrated custom_models.json to encrypted format.");
            } catch (err) {
                log.error("[Proxy] Failed to write encrypted custom_models.json during migration:", err);
            }
        }
        const decrypted = cryptoStore.decryptModels(models);
        let skippedApiKey = 0;
        let skippedHeader = 0;
        let skippedAccount = 0;
        let skippedInvalid = 0;
        for (const model of decrypted) {
            if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(model.apiKey || "")) {
                model.enabled = false;
                skippedApiKey += 1;
                continue;
            }
            if (model.googleAccounts) {
                model.googleAccounts = model.googleAccounts.flatMap((account) => {
                    const decryptedAccount = { ...account };
                    for (const field of ["accessToken", "refreshToken", "clientSecret"]) {
                        const value = decryptedAccount[field];
                        if (!value) continue;
                        if (model.encryptedGoogleAccounts) decryptedAccount[field] = cryptoStore.decryptString(value);
                        if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decryptedAccount[field] || "")) {
                            skippedAccount += 1;
                            return [];
                        }
                    }
                    return [decryptedAccount];
                });
                model.encryptedGoogleAccounts = false;
            }
            if (model.encryptedHeaders && model.customHeaders) {
                let headerFailed = false;
                model.customHeaders = Object.fromEntries(
                    Object.entries(model.customHeaders).map(([key, value]) => {
                        const decryptedHeader = cryptoStore.decryptString(value);
                        if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decryptedHeader || "")) {
                            model.enabled = false;
                            headerFailed = true;
                        }
                        return [key, decryptedHeader];
                    })
                );
                if (headerFailed) skippedHeader += 1;
                model.encryptedHeaders = false;
            }
        }
        const validModels = [];
        for (let i = 0; i < decrypted.length; i++) {
            const validation = validateCustomModel(decrypted[i]);
            if (validation.valid) {
                if (decrypted[i].enabled !== false) validModels.push(decrypted[i]);
            } else {
                skippedInvalid += 1;
                logProxyDebug(`[Proxy] Skipping invalid model at index ${i}: ${validation.error}`);
            }
        }
        if (validModels.length < decrypted.length) {
            log.warn(
                `[Proxy] Loaded ${validModels.length}/${decrypted.length} valid custom models (${decrypted.length - validModels.length} skipped: apiKey=${skippedApiKey}, headers=${skippedHeader}, accounts=${skippedAccount}, invalid=${skippedInvalid})`
            );
        }
        try {
            const freshStat = fs.statSync(filePath);
            _customModelsCache = { filePath, mtimeMs: freshStat.mtimeMs, ctimeMs: freshStat.ctimeMs, size: freshStat.size, models: validModels };
        } catch (_) {}
        return validModels;
    } catch (e) {
        log.error("[Proxy] Failed to parse custom_models.json", e);
        return [];
    }
}

module.exports = {
    generateModelPlaceholderId,
    getCustomModelsPath,
    toSlug,
    getModelsCatalogCachePath,
    _resetCachedCatalogForTest,
    isHealthyPaidCatalog,
    sanitizeCatalogDisabledEntries,
    loadCachedCatalog,
    hasFullPaidFamilies,
    saveCachedCatalog,
    buildModelsCatalogResponse,
    sendFallbackCatalog,
    isUntouchedLegacyStarter,
    createDefaultStarterModelsPayload,
    loadCustomModels,
};
