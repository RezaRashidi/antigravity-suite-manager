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
Object.defineProperty(exports, "__esModule", { value: true });
exports.startProxy = startProxy;
exports.stopProxy = stopProxy;
exports.getProxyPort = getProxyPort;
exports.loadCustomModels = loadCustomModels;
exports.isHealthyPaidCatalog = isHealthyPaidCatalog;
exports.sanitizeCatalogDisabledEntries = sanitizeCatalogDisabledEntries;
exports.loadCachedCatalog = loadCachedCatalog;
exports.saveCachedCatalog = saveCachedCatalog;
exports._resetCachedCatalogForTest = () => { _cachedUpstreamCatalog = null; };
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
let electron_1;
try {
    electron_1 = require("electron");
} catch (_) {
    electron_1 = { app: { getPath: () => process.env.REAL_HOME || require('os').homedir(), getAppPath: () => process.cwd() } };
}
const electron_log_1 = __importDefault(require("electron-log"));
const DEBUG_PROXY_LOGS = process.env.AGY_PROXY_DEBUG === '1';
function logProxyDebug(...args) {
    if (DEBUG_PROXY_LOGS) electron_log_1.default.info(...args);
}
let _sharedErrLogger = undefined;
function tryLogProxyError(entry) {
    try {
        if (_sharedErrLogger === undefined) {
            _sharedErrLogger = null;
            for (const rel of ['../router/error_logger.js', '../../../bin/lib/patch/router/error_logger.js']) {
                try {
                    _sharedErrLogger = require(path.join(__dirname, rel));
                    break;
                } catch (_) {}
            }
        }
        if (_sharedErrLogger && typeof _sharedErrLogger.logModelError === 'function') {
            _sharedErrLogger.logModelError({ source: 'model_proxy', ...entry });
        }
    } catch (_) {}
}
function extractProxyReqModel(reqBody) {
    try {
        if (!reqBody) return 'unknown';
        const s = Buffer.isBuffer(reqBody) ? reqBody.toString('utf8', 0, Math.min(reqBody.length, 4096)) : String(reqBody).slice(0, 4096);
        return s.match(/"(?:model|modelName|model_name)":\s*"([^"]+)"/)?.[1] || 'unknown';
    } catch (_) {
        return 'unknown';
    }
}
// ─── Imports ──────────────────────────────────────────────────────────────
let server = null;
let proxyPort = 0;
let startingProxy = null;
let stoppingProxy = null;
// Shared cross-turn state
const shared_1 = require("./proxy/shared");
// Model configuration & capability detection
const modelUtils_1 = require("./proxy/modelUtils");
// Custom request transport and model storage
const customRequest_1 = require("./proxy/customRequest");
const modelStore_1 = require("./modelStore");
const listen_1 = require("./proxy/listen");
const proxyAgent_1 = require("./proxy/proxyAgent");
// Dynamic imports (stays require for Electron-specific modules)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const cryptoStore = require('./cryptoStore');
// ─── Model Helpers ────────────────────────────────────────────────────────
function generateModelPlaceholderId(model) {
    const input = (model.displayName || model.name || 'custom-model').toLowerCase();
    let hash = 5381;
    for (let i = 0; i < input.length; i++) {
        hash = (hash << 5) + hash + input.charCodeAt(i);
        hash = hash & hash; // Force 32-bit integer
    }
    const placeholderNum = 400 + (Math.abs(hash) % 200);
    return `MODEL_PLACEHOLDER_M${placeholderNum}`;
}
function getCustomModelsPath() {
    const geminiDir = path.join(electron_1.app.getPath('home'), '.gemini', 'antigravity');
    return path.join(geminiDir, 'custom_models.json');
}
function toSlug(model) {
    return ('custom-' +
        (model.externalModelName || model.name)
            .replace(/^models\//, '')
            .replace(/[^a-zA-Z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .toLowerCase());
}
function getModelsCatalogCachePath() {
    const geminiDir = path.join(electron_1.app.getPath('home'), '.gemini', 'antigravity');
    return path.join(geminiDir, 'cached_available_models.json');
}
let _cachedUpstreamCatalog = null;
function isHealthyPaidCatalog(catalog) {
    if (!catalog || typeof catalog !== 'object' || catalog.error) return false;
    const models = catalog.models || catalog.availableModels || catalog.available_models;
    if (!models || typeof models !== 'object' || Array.isArray(models)) return false;
    const entries = Object.entries(models);
    const hasEnabledPaid = entries.some(([k, v]) => {
        if (!v || typeof v !== 'object' || v.disabled === true || k.toLowerCase().endsWith('-disabled')) return false;
        const low = k.toLowerCase();
        return low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon');
    });
    const hasDisabledSort = Array.isArray(catalog.agentModelSorts) && catalog.agentModelSorts.some((s) =>
        Array.isArray(s?.groups) && s.groups.some((g) =>
            Array.isArray(g?.modelIds) && g.modelIds.some((id) => String(id).toLowerCase().endsWith('-disabled'))
        )
    );
    return hasEnabledPaid && !hasDisabledSort;
}
function sanitizeCatalogDisabledEntries(catalog) {
    if (!catalog || typeof catalog !== 'object') return catalog;
    const models = catalog.models || catalog.availableModels || catalog.available_models;
    if (models && typeof models === 'object' && !Array.isArray(models)) {
        const hasEnabledPaid = Object.entries(models).some(([k, v]) => {
            if (!v || typeof v !== 'object' || v.disabled === true || k.toLowerCase().endsWith('-disabled')) return false;
            const low = k.toLowerCase();
            return low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon');
        });
        if (hasEnabledPaid) {
            for (const [k, v] of Object.entries(models)) {
                if (k.toLowerCase().endsWith('-disabled') || v?.disabled === true) {
                    delete models[k];
                }
            }
            if (Array.isArray(catalog.agentModelSorts)) {
                catalog.agentModelSorts = catalog.agentModelSorts.map((s) => {
                    if (!s || !Array.isArray(s.groups)) return s;
                    return {
                        ...s,
                        groups: s.groups.map((g) => {
                            if (!g || !Array.isArray(g.modelIds)) return g;
                            const clean = g.modelIds.filter((id) => !String(id).toLowerCase().endsWith('-disabled'));
                            if (String(s.displayName || '').toLowerCase() === 'recommended') {
                                for (const pref of [
                                    'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
                                    'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
                                    'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
                                    'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
                                    'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
                                ]) {
                                    if (models[pref] && !clean.includes(pref)) clean.push(pref);
                                }
                            }
                            return { ...g, modelIds: clean };
                        }).filter((g) => !Array.isArray(g.modelIds) || g.modelIds.length > 0),
                    };
                }).filter((s) => !Array.isArray(s.groups) || s.groups.length > 0);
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
            const raw = fs.readFileSync(cacheFile, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !parsed.error && (parsed.models || parsed.availableModels || parsed.available_models)) {
                _cachedUpstreamCatalog = sanitizeCatalogDisabledEntries(parsed);
                return _cachedUpstreamCatalog;
            }
        }
    } catch (e) {
        electron_log_1.default.warn('[Proxy] Failed to load cached models catalog:', e);
    }
    return null;
}
function hasFullPaidFamilies(catalog) {
    if (!isHealthyPaidCatalog(catalog)) return false;
    const models = catalog.models || catalog.availableModels || catalog.available_models;
    let hasClaudePaid = false;
    let hasGeminiPaid = false;
    for (const [k, v] of Object.entries(models || {})) {
        if (!v || typeof v !== 'object' || v.disabled === true || k.toLowerCase().endsWith('-disabled')) continue;
        const low = k.toLowerCase();
        if (low.includes('5-5')) hasClaudePaid = true;
        if (low.includes('gemini-4-neon') || low.includes('gemini-4-carbon')) hasGeminiPaid = true;
    }
    return hasClaudePaid && hasGeminiPaid;
}
function saveCachedCatalog(catalog) {
    if (!catalog || typeof catalog !== 'object' || catalog.error) return;
    if (!catalog.models && !catalog.availableModels && !catalog.available_models) return;
    const prev = loadCachedCatalog();
    if (prev && isHealthyPaidCatalog(prev) && !isHealthyPaidCatalog(catalog)) {
        return;
    }
    if (prev && hasFullPaidFamilies(prev) && !hasFullPaidFamilies(catalog)) {
        return;
    }
    const clean = sanitizeCatalogDisabledEntries(JSON.parse(JSON.stringify(catalog)));
    _cachedUpstreamCatalog = clean;
    try {
        const cacheFile = getModelsCatalogCachePath();
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify(clean), 'utf8');
    } catch (e) {
        electron_log_1.default.warn('[Proxy] Failed to persist models catalog cache:', e);
    }
}
function buildModelsCatalogResponse(upstreamCatalog, customModels) {
    const base = upstreamCatalog && typeof upstreamCatalog === 'object' && !upstreamCatalog.error
        ? JSON.parse(JSON.stringify(upstreamCatalog))
        : { models: {} };
    delete base.error;
    const mergeModels = (target) => {
        if (Array.isArray(target)) {
            const mapped = customModels.map((m) => {
                const cap = (0, modelUtils_1.detectModelCapabilities)(m, true);
                return {
                    name: 'models/' + generateModelPlaceholderId(m),
                    version: '1.0',
                    displayName: m.displayName,
                    description: m.description,
                    inputTokenLimit: cap.maxTokens,
                    outputTokenLimit: cap.maxOutputTokens,
                    supportedGenerationMethods: ['generateContent', 'countTokens'],
                    temperature: cap.isThinking ? undefined : 0.7,
                    topP: cap.isThinking ? undefined : 0.9,
                    topK: cap.isThinking ? undefined : 40,
                };
            });
            return [...mapped, ...target];
        }
        else if (target && typeof target === 'object') {
            const result = { ...target };
            customModels.forEach((m) => {
                const slug = toSlug(m);
                const cap = (0, modelUtils_1.detectModelCapabilities)(m, true);
                const entry = {
                    displayName: m.displayName,
                    supportsImages: cap.supportsImages,
                    supportsThinking: cap.isThinking,
                    recommended: true,
                    maxTokens: cap.maxTokens,
                    maxOutputTokens: cap.maxOutputTokens,
                    tokenizerType: 'LLAMA_WITH_SPECIAL',
                    model: generateModelPlaceholderId(m),
                    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                    modelProvider: 'MODEL_PROVIDER_GOOGLE',
                    supportsVideo: false,
                    supportedMimeTypes: {
                        'text/plain': true,
                        'text/markdown': true,
                        'text/html': true,
                        'text/css': true,
                        'text/xml': true,
                        'text/csv': true,
                        'application/json': true,
                        'application/pdf': true,
                        'application/x-javascript': true,
                        'application/x-typescript': true,
                        'application/x-python-code': true,
                        'application/x-ipynb+json': true,
                        ...(cap.supportsImages ? {
                            'image/png': true,
                            'image/jpeg': true,
                            'image/webp': true,
                            'image/gif': true,
                            'image/heic': true,
                            'image/heif': true,
                        } : {})
                    }
                };
                result[slug] = entry;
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
                displayName: 'Custom models',
                groups: [{ modelIds: customSlugs }]
            });
        }
    }
    return base;
}
function sendFallbackCatalog(res, reason) {
    if (res.headersSent) return;
    const customModels = loadCustomModels();
    const cached = loadCachedCatalog();
    electron_log_1.default.warn(`[Proxy] Using fallback models catalog (${reason}), cached available: ${!!cached}, custom count: ${customModels.length}`);
    const finalCatalog = buildModelsCatalogResponse(cached, customModels);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(finalCatalog));
}
// ─── Model Loading ────────────────────────────────────────────────────────
let _customModelsCache = { filePath: '', mtimeMs: -1, ctimeMs: -1, size: -1, models: null };
function isUntouchedLegacyStarter(models = []) {
    if (!Array.isArray(models) || models.length !== 3) return false;
    const legacy = {
        'models/gpt-4o': 'https://api.openai.com/v1',
        'models/claude-3-5-sonnet': 'https://api.anthropic.com/v1',
        'models/llama3': 'http://localhost:11434/v1',
    };
    const seen = new Set();
    let decrypted = models;
    try { decrypted = cryptoStore.decryptModels(models); } catch (_) {}
    for (const m of decrypted) {
        if (!m || typeof m !== 'object') return false;
        const name = String(m.name || '');
        const expectedPrefix = legacy[name];
        if (!expectedPrefix || seen.has(name)) return false;
        seen.add(name);
        if (m.enabled === true) return false;
        const url = String(m.apiUrl || '');
        if (url && !url.startsWith(expectedPrefix)) return false;
        const key = String(m.apiKey || '').trim().toLowerCase();
        const isPlaceholderKey = !key || key === 'none' || key.includes('your-key') || key.includes('your_') || key.includes('your-') || key.startsWith('sk-your-') || key.startsWith('sk-ant-your-');
        if (!isPlaceholderKey) return false;
    }
    return seen.size === 3;
}

function createDefaultStarterModelsPayload() {
    return [
        {
            name: 'models/custom-model',
            displayName: 'Custom Model',
            description: 'Starter custom model template — click Edit to enter your provider Base URL, API key, and Model ID',
            provider: 'custom',
            apiFormat: 'openai',
            apiKey: 'none',
            apiUrl: 'https://api.example.com/v1/',
            externalModelName: 'custom-model',
            enabled: false,
            encrypted: false,
        },
    ];
}

function loadCustomModels() {
    const filePath = getCustomModelsPath();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { validateCustomModel } = require('./schemaValidator');
    if (!fs.existsSync(filePath)) {
        _customModelsCache = { filePath, mtimeMs: -1, ctimeMs: -1, size: -1, models: null };
        const defaultModels = { models: createDefaultStarterModelsPayload() };
        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const encrypted = cryptoStore.encryptModels(defaultModels.models);
            fs.writeFileSync(filePath, JSON.stringify({ models: encrypted }, null, 2), 'utf-8');
        }
        catch (e) {
            electron_log_1.default.error('[Proxy] Failed to write default custom_models.json', e);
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
        const models = (0, modelStore_1.readModelConfig)(filePath);
        if (isUntouchedLegacyStarter(models)) {
            const starter = createDefaultStarterModelsPayload();
            try {
                cryptoStore.backupFile(filePath);
                const encryptedStarter = cryptoStore.encryptModels(starter);
                (0, modelStore_1.writeJsonAtomic)(filePath, { models: encryptedStarter });
            } catch (_) {}
            const decryptedStarter = cryptoStore.decryptModels(starter);
            try {
                const newSt = fs.statSync(filePath);
                _customModelsCache = { filePath, mtimeMs: newSt.mtimeMs, ctimeMs: newSt.ctimeMs, size: newSt.size, models: decryptedStarter };
            } catch (_) {}
            return decryptedStarter;
        }
        // Auto-migration check
        const unprotected = (value) => typeof value === 'string' && value && value !== 'none' && !/^(enc:|fallback:|local-gcm:)/.test(value);
        const needsMigration = models.some((m) => (!m.encrypted && unprotected(m.apiKey)) ||
            (!m.encryptedHeaders && Object.values(m.customHeaders || {}).some(unprotected)) ||
            (!m.encryptedGoogleAccounts && (m.googleAccounts || []).some((account) => [account.accessToken, account.refreshToken, account.clientSecret].some(unprotected))));
        if (needsMigration) {
            electron_log_1.default.info('[Proxy] Plaintext custom_models.json detected. Migrating to encrypted format...');
            cryptoStore.backupFile(filePath);
            const encryptedModels = cryptoStore.encryptModels(models);
            for (const model of encryptedModels) {
                if (model.customHeaders && !model.encryptedHeaders) {
                    model.customHeaders = Object.fromEntries(Object.entries(model.customHeaders).map(([name, value]) => [name, unprotected(value) ? cryptoStore.encryptString(value) : value]));
                    model.encryptedHeaders = true;
                }
                if (model.googleAccounts && !model.encryptedGoogleAccounts) {
                    model.googleAccounts = model.googleAccounts.map((account) => {
                        const encrypted = { ...account };
                        for (const field of ['accessToken', 'refreshToken', 'clientSecret'])
                            if (unprotected(encrypted[field]))
                                encrypted[field] = cryptoStore.encryptString(encrypted[field]);
                        return encrypted;
                    });
                    model.encryptedGoogleAccounts = true;
                }
            }
            try {
                (0, modelStore_1.writeJsonAtomic)(filePath, { models: encryptedModels });
                electron_log_1.default.info('[Proxy] Successfully migrated custom_models.json to encrypted format.');
                // Continue through validation and enabled filtering below.
            }
            catch (err) {
                electron_log_1.default.error('[Proxy] Failed to write encrypted custom_models.json during migration:', err);
            }
        }
        const decrypted = cryptoStore.decryptModels(models);
        let skippedApiKey = 0;
        let skippedHeader = 0;
        let skippedAccount = 0;
        let skippedInvalid = 0;
        for (const model of decrypted) {
            if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(model.apiKey || '')) {
                model.enabled = false;
                skippedApiKey += 1;
                continue;
            }
            if (model.googleAccounts) {
                model.googleAccounts = model.googleAccounts.flatMap((account) => {
                    const decryptedAccount = { ...account };
                    for (const field of ['accessToken', 'refreshToken', 'clientSecret']) {
                        const value = decryptedAccount[field];
                        if (!value)
                            continue;
                        if (model.encryptedGoogleAccounts)
                            decryptedAccount[field] = cryptoStore.decryptString(value);
                        if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decryptedAccount[field] || '')) {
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
                model.customHeaders = Object.fromEntries(Object.entries(model.customHeaders).map(([key, value]) => {
                    const decryptedHeader = cryptoStore.decryptString(value);
                    if (/^(DECRYPTION_FAILED|enc:|fallback:|local-gcm:)/.test(decryptedHeader || '')) {
                        model.enabled = false;
                        headerFailed = true;
                    }
                    return [key, decryptedHeader];
                }));
                if (headerFailed) skippedHeader += 1;
                model.encryptedHeaders = false;
            }
        }
        // Validate all models
        const validModels = [];
        for (let i = 0; i < decrypted.length; i++) {
            const validation = validateCustomModel(decrypted[i]);
            if (validation.valid) {
                if (decrypted[i].enabled !== false)
                    validModels.push(decrypted[i]);
            }
            else {
                skippedInvalid += 1;
                logProxyDebug(`[Proxy] Skipping invalid model at index ${i}: ${validation.error}`);
            }
        }
        if (validModels.length < decrypted.length) {
            electron_log_1.default.warn(`[Proxy] Loaded ${validModels.length}/${decrypted.length} valid custom models (${decrypted.length - validModels.length} skipped: apiKey=${skippedApiKey}, headers=${skippedHeader}, accounts=${skippedAccount}, invalid=${skippedInvalid})`);
        }
        try {
            const freshStat = fs.statSync(filePath);
            _customModelsCache = {
                filePath,
                mtimeMs: freshStat.mtimeMs,
                ctimeMs: freshStat.ctimeMs,
                size: freshStat.size,
                models: validModels,
            };
        } catch (_) {}
        return validModels;
    }
    catch (e) {
        electron_log_1.default.error('[Proxy] Failed to parse custom_models.json', e);
        return [];
    }
}
// ─── Multi-Account Forwarding Bridge ─────────────────────────────────────
const MULTI_ACCOUNT_PORT = 41999;
let _multiAccountAvailable = null;
let _lastMultiAccountCheck = 0;

function isMultiAccountAvailable() {
    const ttl = _multiAccountAvailable === true ? 15000 : 300;
    if (_multiAccountAvailable !== null && Date.now() - _lastMultiAccountCheck < ttl) {
        return _multiAccountAvailable;
    }
    _lastMultiAccountCheck = Date.now();
    try {
        const testReq = http.request({
            hostname: '127.0.0.1',
            port: MULTI_ACCOUNT_PORT,
            path: '/healthz',
            method: 'GET',
            timeout: 250,
        }, (testRes) => {
            _multiAccountAvailable = (testRes.statusCode === 200);
        });
        testReq.on('error', () => { _multiAccountAvailable = false; });
        testReq.on('timeout', () => { testReq.destroy(); _multiAccountAvailable = false; });
        testReq.end();
    } catch (_) {
        _multiAccountAvailable = false;
    }
    return _multiAccountAvailable ?? true;
}

function checkMultiAccountNow() {
    if (_multiAccountAvailable === true && Date.now() - _lastMultiAccountCheck < 15000) {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        _lastMultiAccountCheck = Date.now();
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            _multiAccountAvailable = ok;
            resolve(ok);
        };
        try {
            const testReq = http.request({
                hostname: '127.0.0.1',
                port: MULTI_ACCOUNT_PORT,
                path: '/healthz',
                method: 'GET',
                timeout: 150,
            }, (testRes) => {
                testRes.resume();
                finish(testRes.statusCode === 200);
            });
            testReq.on('error', () => finish(false));
            testReq.on('timeout', () => { try { testReq.destroy(); } catch (_) {} finish(false); });
            testReq.end();
        } catch (_) {
            finish(false);
        }
    });
}

// ─── Google Proxy ─────────────────────────────────────────────────────────
function proxyToGoogle(req, res, reqBody, allowMultiAccount = true) {
    const isCloudCodeUrl = req.url.includes('v1internal') || req.url.includes('daily-cloudcode');
    if (isCloudCodeUrl && allowMultiAccount && _multiAccountAvailable !== true) {
        checkMultiAccountNow().then((ok) => _proxyToGoogleWithMode(req, res, reqBody, allowMultiAccount, ok));
        return;
    }
    _proxyToGoogleWithMode(req, res, reqBody, allowMultiAccount, isCloudCodeUrl && allowMultiAccount && isMultiAccountAvailable());
}

function _proxyToGoogleWithMode(req, res, reqBody, allowMultiAccount, useMultiAccount) {
    const isCloudCodeUrl = req.url.includes('v1internal') || req.url.includes('daily-cloudcode');
    const targetUrl = useMultiAccount
        ? `http://127.0.0.1:${MULTI_ACCOUNT_PORT}`
        : (isCloudCodeUrl
            ? 'https://daily-cloudcode-pa.googleapis.com'
            : 'https://generativelanguage.googleapis.com');
    const parsedUrl = new URL(req.url, targetUrl);
    const headers = {
        ...req.headers,
    };
    headers['host'] = isCloudCodeUrl ? 'daily-cloudcode-pa.googleapis.com' : 'generativelanguage.googleapis.com';
    delete headers['connection'];
    delete headers['keep-alive'];
    const isGeneration = req.url.includes('generateContent') || req.url.includes('streamGenerateContent');
    const shouldBufferAndModify = isCloudCodeUrl && !isGeneration;
    const transport = useMultiAccount ? http : https;
    const options = {
        method: req.method,
        headers: headers,
        agent: useMultiAccount ? undefined : (0, proxyAgent_1.getProxyAgent)(),
    };
    const proxyReq = transport.request(parsedUrl, options, (proxyRes) => {
        const reqModel = extractProxyReqModel(reqBody);
        if (shouldBufferAndModify) {
            const responseChunks = [];
            proxyRes.on('data', (chunk) => responseChunks.push(chunk));
            proxyRes.on('end', () => {
                const fullResBody = Buffer.concat(responseChunks);
                let text;
                const encoding = proxyRes.headers['content-encoding'];
                if (encoding === 'gzip') {
                    try {
                        const zlib = require('zlib');
                        text = zlib.gunzipSync(fullResBody).toString('utf-8');
                    }
                    catch (e) {
                        electron_log_1.default.error('[Proxy] gunzipSync failed:', e);
                        text = fullResBody.toString('utf-8');
                    }
                }
                else {
                    text = fullResBody.toString('utf-8');
                }
                if (!useMultiAccount && (proxyRes.statusCode || 200) >= 400) {
                    tryLogProxyError({ category: 'http_error', statusCode: proxyRes.statusCode, model: reqModel, path: req.url, error: `Upstream HTTP ${proxyRes.statusCode}`, bodySnippet: text });
                }
                logProxyDebug(`[Proxy] Response for ${req.url} (status: ${proxyRes.statusCode}, encoding: ${encoding}, length: ${text.length})`);
                // P0-3: Response body content is NOT logged to disk. Only metadata.
                const proxyHost = req.headers.host || 'localhost';
                text = text.replace(/https:(\/\/)daily-cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
                text = text.replace(/https:(\/\/)cloudcode-pa\.googleapis\.com/g, `http:$1${proxyHost}`);
                text = text.replace(/https:(\/\/)generativelanguage\.googleapis\.com/g, `http:$1${proxyHost}`);
                const modifiedHeaders = { ...proxyRes.headers };
                delete modifiedHeaders['content-encoding'];
                const modifiedBuffer = Buffer.from(text, 'utf-8');
                modifiedHeaders['content-length'] = String(modifiedBuffer.length);
                res.writeHead(proxyRes.statusCode || 200, modifiedHeaders);
                res.end(modifiedBuffer);
            });
            proxyRes.on('error', (err) => {
                electron_log_1.default.error('[Proxy] Upstream response error:', err.message);
                tryLogProxyError({ category: 'network_error', statusCode: proxyRes.statusCode || 0, model: reqModel, path: req.url, error: err.message });
                if (!res.headersSent) {
                    res.writeHead(502, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'Upstream stream error: ' + err.message } }));
                } else if (!res.destroyed && !res.writableEnded) {
                    res.destroy(err);
                }
            });
        }
        else {
            const isErr = (proxyRes.statusCode || 200) >= 400 && !useMultiAccount;
            const errChunks = isErr ? [] : null;
            let errLen = 0;
            if (isErr) {
                proxyRes.on('data', (ch) => { if (errLen < 8192) { errChunks.push(ch); errLen += ch.length; } });
                proxyRes.on('end', () => {
                    const txt = Buffer.concat(errChunks).toString('utf8');
                    tryLogProxyError({ category: 'http_error', statusCode: proxyRes.statusCode, model: reqModel, path: req.url, error: `Upstream HTTP ${proxyRes.statusCode}`, bodySnippet: txt });
                });
            }
            res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
            proxyRes.on('error', (err) => {
                electron_log_1.default.error('[Proxy] Upstream stream error:', err.message);
                tryLogProxyError({ category: 'network_error', statusCode: proxyRes.statusCode || 0, model: reqModel, path: req.url, error: err.message });
                if (!res.destroyed && !res.writableEnded) {
                    res.destroy(err);
                }
            });
            proxyRes.pipe(res);
        }
    });
    // P0-5: Register upstream inactivity timeout upfront and close downstream socket on half-open hangs.
    proxyReq.setTimeout(120000, () => {
        electron_log_1.default.error('[Proxy] Google proxy request timed out after 120s');
        tryLogProxyError({ category: 'stream_timeout', statusCode: 504, model: extractProxyReqModel(reqBody), path: req.url, error: 'Google proxy request timed out after 120s' });
        proxyReq.destroy();
        if (!res.headersSent) {
            res.writeHead(504, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Google API request timed out' } }));
        } else if (!res.destroyed && !res.writableEnded) {
            res.destroy(new Error('Google API stream timed out'));
        }
    });
    res.on('close', () => {
        if (!res.writableEnded && !proxyReq.destroyed) proxyReq.destroy();
    });
    proxyReq.on('error', async (err) => {
        if (useMultiAccount && allowMultiAccount && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET') && !res.headersSent) {
            _multiAccountAvailable = null;
            _lastMultiAccountCheck = 0;
            let recovered = await checkMultiAccountNow();
            if (!recovered) {
                await new Promise(r => setTimeout(r, 150));
                _multiAccountAvailable = null;
                _lastMultiAccountCheck = 0;
                recovered = await checkMultiAccountNow();
            }
            if (res.destroyed || res.writableEnded || res.headersSent) return;
            if (recovered) {
                electron_log_1.default.warn('[Proxy] MultiAccountRouter transient error recovered; retrying via router:', err.message);
                return _proxyToGoogleWithMode(req, res, reqBody, false, true);
            }
            _multiAccountAvailable = false;
            electron_log_1.default.warn('[Proxy] MultiAccountRouter unreachable, falling back directly to Google:', err.message);
            return _proxyToGoogleWithMode(req, res, reqBody, false, false);
        }
        electron_log_1.default.error('[Proxy] Google Forwarding Error:', err);
        tryLogProxyError({ category: 'network_error', statusCode: 500, model: extractProxyReqModel(reqBody), path: req.url, error: err && err.message ? err.message : String(err) });
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Proxy forwarding failed: ' + err.message } }));
        } else if (!res.destroyed && !res.writableEnded) {
            res.destroy(err);
        }
    });
    if (reqBody) {
        proxyReq.write(reqBody);
    }
    proxyReq.end();
}
// ─── File Data Resolver ────────────────────────────────────────────────────
async function resolveFileData(body, reqHeaders) {
    const contents = body.contents;
    if (!contents)
        return;
    const authHeader = (reqHeaders['authorization'] || reqHeaders['Authorization'] || '');
    for (const item of contents) {
        if (!item.parts)
            continue;
        for (let i = 0; i < item.parts.length; i++) {
            const p = item.parts[i];
            const fd = p.fileData;
            if (!fd?.fileUri)
                continue;
            try {
                const uri = fd.fileUri;
                let fileContent = '';
                if (uri.startsWith('file://')) {
                    const fp = uri.replace('file://', '').replace(/\//g, path.sep);
                    if (fs.existsSync(fp))
                        fileContent = fs.readFileSync(fp, 'utf-8');
                }
                else if (authHeader && uri.startsWith('https://')) {
                    fileContent = await downloadFileContent(uri, authHeader);
                }
                if (fileContent) {
                    item.parts[i] = { text: '[File content]:\n\n' + fileContent };
                }
            }
            catch (e) {
                electron_log_1.default.warn('[Proxy] File resolve failed:', e.message);
            }
        }
    }
}
function downloadFileContent(url, authHeader) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        (u.protocol === 'https:' ? https : http).request({
            hostname: u.hostname, path: u.pathname + u.search,
            method: 'GET', headers: { 'Authorization': authHeader }, timeout: 30000,
        }, (res) => {
            if (res.statusCode !== 200) {
                reject(new Error('HTTP ' + res.statusCode));
                return;
            }
            let d = '';
            res.on('data', (c) => d += c.toString());
            res.on('end', () => resolve(d));
        }).on('error', reject).end();
    });
}
// ─── Custom Model Request Handler ─────────────────────────────────────────
function handleCustomModelRequest(res, model, body, isStream, cloudEnvelope = true) {
    void (0, customRequest_1.runCustomModelRequest)(res, model, body, isStream, loadCustomModels(), cloudEnvelope);
}
function readVarint(buf, offset) {
    let result = 0;
    let shift = 0;
    let bytes = 0;
    while (offset + bytes < buf.length) {
        const byte = buf[offset + bytes];
        result |= (byte & 0x7f) << shift;
        bytes++;
        if (!(byte & 0x80))
            break;
        shift += 7;
    }
    return { value: result >>> 0, bytes };
}
function encodeVarint(value) {
    const parts = [];
    let v = value >>> 0;
    do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v !== 0)
            b |= 0x80;
        parts.push(b);
    } while (v !== 0);
    return Buffer.from(parts);
}
function parseProto(buf, offset, end) {
    const fields = [];
    let pos = offset;
    while (pos < end) {
        const start = pos;
        const tagVarint = readVarint(buf, pos);
        const tag = tagVarint.value;
        const wireType = tag & 0x07;
        const fieldNum = tag >>> 3;
        pos += tagVarint.bytes;
        if (wireType === 0) {
            const v = readVarint(buf, pos);
            fields.push({ tag, wireType, fieldNum, value: v.value, start, end: pos + v.bytes });
            pos += v.bytes;
        }
        else if (wireType === 2) {
            const lenVarint = readVarint(buf, pos);
            pos += lenVarint.bytes;
            const len = lenVarint.value;
            const children = parseProto(buf, pos, pos + len);
            const hasChildren = children.length > 0;
            fields.push({ tag, wireType, fieldNum, value: hasChildren ? children : buf.subarray(pos, pos + len), start, end: pos + len });
            pos += len;
        }
        else if (wireType === 1) {
            fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 8), start, end: pos + 8 });
            pos += 8;
        }
        else if (wireType === 5) {
            fields.push({ tag, wireType, fieldNum, value: buf.subarray(pos, pos + 4), start, end: pos + 4 });
            pos += 4;
        }
        else {
            break;
        }
    }
    return fields;
}
function encodeProtoBuf(fields) {
    const parts = [];
    for (const field of fields) {
        const tagBuf = encodeVarint(field.tag);
        const data = field.value;
        const lenBuf = encodeVarint(data.length);
        parts.push(tagBuf, lenBuf, data);
    }
    return Buffer.concat(parts);
}
function findModelEntryFieldTag(fields) {
    const tagCounts = new Map();
    for (const f of fields) {
        if (f.wireType === 2) {
            tagCounts.set(f.tag, (tagCounts.get(f.tag) || 0) + 1);
        }
    }
    let bestTag = null;
    let bestCount = 0;
    for (const [tag, count] of tagCounts) {
        if (count > bestCount) {
            bestCount = count;
            bestTag = tag;
        }
    }
    if (bestTag !== null && bestCount >= 2) {
        // Verify it has nested messages
        const sample = fields.find((f) => f.tag === bestTag && Array.isArray(f.value));
        if (sample)
            return bestTag;
    }
    return bestTag;
}
function extractFieldMapping(entry) {
    const mapping = new Map();
    for (const f of entry) {
        if (f.wireType === 2 && Buffer.isBuffer(f.value)) {
            mapping.set(f.fieldNum, 'string');
        }
        else if (f.wireType === 0) {
            mapping.set(f.fieldNum, 'varint');
        }
        else if (f.wireType === 2 && Array.isArray(f.value)) {
            mapping.set(f.fieldNum, 'bytes');
        }
    }
    return mapping;
}
function encodeModelEntryForGetModels(name, displayName, mapping) {
    const fields = [];
    for (const [fieldNum, protoType] of mapping) {
        if (protoType === 'string') {
            const tag = (fieldNum << 3) | 2;
            if (fieldNum === 1) {
                fields.push({ tag, value: Buffer.from(name, 'utf-8') });
            }
            else if (fieldNum === 2) {
                fields.push({ tag, value: Buffer.from(displayName, 'utf-8') });
            }
            else {
                fields.push({ tag, value: Buffer.alloc(0) });
            }
        }
        else if (protoType === 'varint') {
            const tag = (fieldNum << 3) | 0;
            fields.push({ tag, value: encodeVarint(0) });
        }
        else {
            const tag = (fieldNum << 3) | 2;
            fields.push({ tag, value: Buffer.alloc(0) });
        }
    }
    return encodeProtoBuf(fields);
}
// ─── GetAvailableModels Proxy Handler ───────────────────────────────────────
function handleGetAvailableModelsProxy(res, reqBody, lsUrl) {
    let lsParsed;
    try {
        lsParsed = new URL(lsUrl);
        if (!['http:', 'https:'].includes(lsParsed.protocol))
            throw new Error('Invalid protocol');
    }
    catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid language server URL' } }));
        return;
    }
    const client = lsParsed.protocol === 'https:' ? https : http;
    const options = {
        method: 'POST',
        hostname: lsParsed.hostname,
        port: lsParsed.port || (lsParsed.protocol === 'https:' ? '443' : '80'),
        path: lsParsed.pathname + lsParsed.search,
        headers: {
            'Content-Type': 'application/grpc-web+proto',
            'Accept': 'application/grpc-web+proto',
            'Content-Length': String(reqBody.length),
        },
        rejectUnauthorized: false,
    };
    const lsReq = client.request(options, (lsRes) => {
        const chunks = [];
        lsRes.on('data', (chunk) => chunks.push(chunk));
        lsRes.on('end', () => {
            const responseBuf = Buffer.concat(chunks);
            const customModels = loadCustomModels();
            let modifiedBuf = responseBuf;
            if (customModels.length > 0 && responseBuf.length > 6) {
                try {
                    const flags = responseBuf[0];
                    const msgLen = responseBuf.readUInt32BE(1);
                    if (5 + msgLen <= responseBuf.length) {
                        const msgBody = responseBuf.subarray(5, 5 + msgLen);
                        const parsed = parseProto(msgBody, 0, msgBody.length);
                        const modelTag = findModelEntryFieldTag(parsed);
                        if (modelTag !== null) {
                            const sampleEntry = parsed.find((f) => f.tag === modelTag && Array.isArray(f.value));
                            if (sampleEntry && Array.isArray(sampleEntry.value)) {
                                const fieldMapping = extractFieldMapping(sampleEntry.value);
                                const newParts = [msgBody];
                                for (const m of customModels) {
                                    const placeholderId = generateModelPlaceholderId(m);
                                    const entry = encodeModelEntryForGetModels('models/' + placeholderId, m.displayName, fieldMapping);
                                    const tagBuf = encodeVarint(modelTag);
                                    const lenBuf = encodeVarint(entry.length);
                                    newParts.push(tagBuf, lenBuf, entry);
                                    electron_log_1.default.info(`[Proxy] Injected into GetAvailableModels: ${m.displayName} => ${placeholderId}`);
                                }
                                const newMsgBody = Buffer.concat(newParts);
                                const newHeader = Buffer.alloc(5);
                                newHeader[0] = flags;
                                newHeader.writeUInt32BE(newMsgBody.length, 1);
                                modifiedBuf = Buffer.concat([newHeader, newMsgBody]);
                            }
                        }
                    }
                }
                catch (err) {
                    electron_log_1.default.error('[Proxy] Failed to inject models into GetAvailableModels:', err);
                }
            }
            res.writeHead(lsRes.statusCode || 200, {
                'Content-Type': 'application/grpc-web+proto',
                'Content-Length': String(modifiedBuf.length),
            });
            res.end(modifiedBuf);
        });
        lsRes.on('error', (err) => {
            electron_log_1.default.error('[Proxy] LS error for GetAvailableModels:', err.message);
            if (!res.headersSent) {
                res.writeHead(502);
                res.end();
            }
        });
    });
    lsReq.setTimeout(30000, () => {
        electron_log_1.default.error('[Proxy] GetAvailableModels forward timed out');
        lsReq.destroy();
        if (!res.headersSent) {
            res.writeHead(504);
            res.end();
        }
    });
    lsReq.on('error', (err) => {
        electron_log_1.default.error('[Proxy] GetAvailableModels forward error:', err.message);
        if (!res.headersSent) {
            res.writeHead(502);
            res.end();
        }
    });
    lsReq.write(reqBody);
    lsReq.end();
}
// ─── Main Request Handler ─────────────────────────────────────────────────
let globalManagementHandler = null;
function handleRequest(req, res) {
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
            const useMa = isMultiAccountAvailable();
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
                // P0-5: Timeout for fetchAvailableModels forward request (5s in restricted regions)
                googleReq.setTimeout(5000, () => {
                    electron_log_1.default.error("[Proxy] fetchAvailableModels forward request timed out");
                    googleReq.destroy();
                    sendFallbackCatalog(res, "timeout");
                });
                const googleChunks = [];
                googleRes.on("data", (chunk) => googleChunks.push(chunk));
                googleRes.on("end", () => {
                    try {
                        let rawGoogleBuf = Buffer.concat(googleChunks);
                        const gEnc = String(googleRes.headers['content-encoding'] || '').toLowerCase();
                        if (gEnc === 'gzip') {
                            try { rawGoogleBuf = require('zlib').gunzipSync(rawGoogleBuf); } catch (_) {}
                        } else if (gEnc === 'deflate') {
                            try { rawGoogleBuf = require('zlib').inflateSync(rawGoogleBuf); } catch (_) {}
                        }
                        const googleBody = rawGoogleBuf.toString('utf-8');
                        logProxyDebug(`[Proxy] fetchAvailableModels response status: ${googleRes.statusCode}, body length: ${googleBody.length}`);
                        if (googleRes.statusCode === 200 && googleBody && googleBody.length > 50) {
                            const googleJson = JSON.parse(googleBody);
                            if (!googleJson.error && (googleJson.models || googleJson.availableModels || googleJson.available_models)) {
                                saveCachedCatalog(googleJson);
                                const customModels = loadCustomModels();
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
            googleReq.on("error", (err) => {
                electron_log_1.default.error("[Proxy] Forwarding fetchAvailableModels failed:", err);
                sendFallbackCatalog(res, `forward error: ${err.message}`);
            });
            if (fullBody && fullBody.length > 0) {
                googleReq.write(fullBody);
            }
            googleReq.end();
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
            const mdlOptions = { method: 'GET', headers: mdlHeaders };
            const googleReq = https.request(parsedUrl, mdlOptions, (googleRes) => {
                // P0-5: Timeout for models list forward request (5s)
                googleReq.setTimeout(5000, () => {
                    electron_log_1.default.error('[Proxy] Models list forward request timed out');
                    googleReq.destroy();
                    if (!res.headersSent) {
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
                    }
                });
                let googleBody = '';
                googleRes.on('data', (chunk) => (googleBody += chunk));
                googleRes.on('end', () => {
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