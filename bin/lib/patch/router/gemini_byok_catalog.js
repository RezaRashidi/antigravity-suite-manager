'use strict';
/**
 * Gemini BYOK catalog discovery, placeholder mapping, and model spec resolution.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const {
    loadAllAccounts,
    getAccountRateLimit,
    saveAccountToDisk,
} = require('./accounts.js');

const DEFAULT_DEV_API_ORIGIN = 'https://generativelanguage.googleapis.com';

const GEMINI_BYOK_MIME_TYPES = {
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
    'image/png': true,
    'image/jpeg': true,
    'image/webp': true,
    'image/gif': true,
};

const _geminiPlaceholderByAccount = new Map();
function getAccountPlaceholderMap(account, create = false) {
    const key = String(account?.email || '__default__').trim().toLowerCase() || '__default__';
    let map = _geminiPlaceholderByAccount.get(key);
    if (!map && create) {
        if (_geminiPlaceholderByAccount.size >= 64) {
            const firstKey = _geminiPlaceholderByAccount.keys().next().value;
            if (firstKey !== undefined) _geminiPlaceholderByAccount.delete(firstKey);
        }
        map = new Map();
        _geminiPlaceholderByAccount.set(key, map);
    }
    return map || null;
}

const NON_CHAT_GEMINI_SLUG_RE = /(?:-tts\b|-image\b|imagen|embedding|aqa|lyria|nano-banana|transcribe|live-translate|deep-research|robotics|computer-use|decision|learnlm|antigravity-preview)/i;

const GOOGLE_CLOUD_CODE_PLACEHOLDER_MAP = {
    MODEL_PLACEHOLDER_M18: 'gemini-3-flash-preview',
    MODEL_PLACEHOLDER_M19: 'gemini-2.5-flash-lite',
    MODEL_PLACEHOLDER_M28: 'gemini-2.5-flash-lite',
    MODEL_PLACEHOLDER_M50: 'gemini-3.1-flash-lite',
    MODEL_PLACEHOLDER_M198: 'gemini-2.5-flash-lite',
    MODEL_PLACEHOLDER_M322: 'gemini-3.8-flash',
    MODEL_PLACEHOLDER_M427: 'gemini-4-carbon',
    MODEL_PLACEHOLDER_M437: 'gemini-4-carbon',
    MODEL_PLACEHOLDER_M438: 'gemini-4-carbon',
    MODEL_PLACEHOLDER_M525: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M526: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M527: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M528: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M530: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M531: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M532: 'gemini-4-neon',
    MODEL_PLACEHOLDER_M533: 'gemini-4-neon',
    MODEL_PLACEHOLDER_M534: 'gemini-4-neon',
    MODEL_PLACEHOLDER_M535: 'gemini-4-neon',
    MODEL_PLACEHOLDER_M537: 'gemini-4-neon',
    MODEL_PLACEHOLDER_M578: 'gemini-4-hydrogen',
    MODEL_PLACEHOLDER_M667: 'gemini-2.5-pro',
    MODEL_PLACEHOLDER_M669: 'gemini-2.5-flash',
    MODEL_PLACEHOLDER_M681: 'gemini-4-argon',
};

const GEMINI_DEV_HEALTHY_PREFERENCE = [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-3-flash-preview',
    'gemini-3.1-pro-preview',
    'gemini-4-neon',
];

const GEMINI_CANONICAL_SLOTS = [
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-4-carbon',
    'gemini-4-argon',
    'gemini-3-flash-preview',
    'gemini-3.1-pro-preview',
    'gemini-4-neon',
    'gemini-pro-latest',
    'gemini-flash-latest',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite-preview',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-omni-pro',
    'gemini-omni-flash',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it',
    'gemma-3-27b-it',
];

const GEMINI_THINKING_TIERS = [
    { key: 'low', label: 'Low', displayName: 'Low', level: 1, apiLevel: 'LOW', budget: 2048 },
    { key: 'medium', label: 'Medium', displayName: 'Medium', level: 2, apiLevel: 'MEDIUM', budget: 8192 },
    { key: 'high', label: 'High', displayName: 'High', level: 3, apiLevel: 'HIGH', budget: 24576 },
    { key: 'xhigh', label: 'XHigh', displayName: 'Extra High', level: 100, apiLevel: 'HIGH', budget: 24576 },
];
const GEMINI_SORT_ORDER_KEYS = ['high', 'xhigh', 'medium', 'low'];

function resolveDevApiOrigin(baseUrl) {
    const raw = String(baseUrl || process.env.ANTIGRAVITY_GEMINI_API_ORIGIN || DEFAULT_DEV_API_ORIGIN).trim();
    return raw.replace(/\/+$/, '');
}

function sanitizeIncomingHeaders(headers, targetHost) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
        const kl = k.toLowerCase();
        if (kl === 'host' || kl === 'content-length' || kl === 'connection' || kl === 'keep-alive' || kl === 'x-goog-api-key' || kl === 'authorization') continue;
        out[k] = v;
    }
    if (targetHost) out.host = targetHost;
    return out;
}

function sendJsonResponse(res, status, payload) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
}

function bufferStream(stream, limit = 512 * 1024) {
    return new Promise((resolve) => {
        const chunks = [];
        let size = 0;
        const finish = () => {
            const raw = Buffer.concat(chunks);
            try {
                const { decodeUpstreamBuffer } = require('./upstream_http.js');
                resolve(decodeUpstreamBuffer(raw, stream?.headers?.['content-encoding']).toString('utf8'));
            } catch (_) {
                resolve(raw.toString('utf8'));
            }
        };
        stream.on('data', (c) => {
            size += c.length;
            if (size <= limit) chunks.push(c);
        });
        stream.on('end', finish);
        stream.on('error', finish);
    });
}

function geminiSlugRank(slug) {
    const s = String(slug || '').toLowerCase();
    if (s === 'gemini-4-hydrogen') return 1;
    if (s.startsWith('gemini-3.8-flash')) return 2;
    if (s === 'gemini-3.5-flash') return 3;
    if (s === 'gemini-3.5-flash-lite') return 4;
    if (s === 'gemini-flash-lite-latest') return 5;
    if (s === 'gemini-4-carbon') return 6;
    if (s === 'gemini-4-argon') return 7;
    if (s === 'gemini-4-neon') return 8;
    if (s.startsWith('gemini-3.1-pro')) return 9;
    if (s.startsWith('gemini-3-flash')) return 10;
    if (s === 'gemini-flash-latest') return 11;
    if (s.startsWith('gemini-3.1-flash-lite')) return 12;
    if (s.startsWith('gemini-2.5-') || s.includes('2.5')) return 40;
    if (s.startsWith('gemini-')) return 20;
    return 50;
}

function formatGeminiDisplayName(slug, apiDisplayName) {
    const raw = String(apiDisplayName || '').trim();
    if (raw && raw.toLowerCase() !== String(slug || '').toLowerCase()) return raw;
    return String(slug || '')
        .split('-')
        .filter(Boolean)
        .map((w) => (/^\d+(?:\.\d+)?$/.test(w) ? w : (w.charAt(0).toUpperCase() + w.slice(1))))
        .join(' ');
}

function isThinkingCapableGeminiModel(slug, m = null) {
    const s = String(slug || '').trim();
    if (!s || /^gemma-/i.test(s)) return false;
    if (m && typeof m.thinking === 'boolean') return m.thinking;
    return /gemini-(?:2\.5|3|4|omni|flash-latest|pro-latest|flash-lite-latest)/i.test(s);
}

function pickGeminiByokQuotaInfo(account = null) {
    const now = Date.now();
    if (account?.email) {
        const rl = getAccountRateLimit(account.email);
        if (rl) {
            const out = { remainingFraction: 0 };
            const resetRaw = rl.resetTime || (rl.expiresAtMs ? new Date(rl.expiresAtMs).toISOString() : '');
            if (resetRaw && !Number.isNaN(Date.parse(resetRaw))) out.resetTime = new Date(resetRaw).toISOString();
            return out;
        }
        if (account.unhealthy_until) {
            const untilMs = Date.parse(account.unhealthy_until);
            if (Number.isFinite(untilMs) && untilMs > now) {
                return { remainingFraction: 0, resetTime: new Date(untilMs).toISOString() };
            }
        }
    }
    return { remainingFraction: 1 };
}

function syncGeminiAccountModelsDisk(account, rawModels) {
    if (!account || !account.email || !Array.isArray(rawModels)) return false;
    const seen = new Set();
    const cleaned = [];
    for (const item of rawModels) {
        const slug = String(typeof item === 'string' ? item : item?.name || '').trim().replace(/^models\//, '');
        if (!slug || NON_CHAT_GEMINI_SLUG_RE.test(slug) || seen.has(slug)) continue;
        if (typeof item === 'object' && Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) {
            continue;
        }
        seen.add(slug);
        cleaned.push(slug);
    }
    const prev = Array.isArray(account.available_models) ? account.available_models : [];
    if (prev.length === cleaned.length && prev.every((v, i) => v === cleaned[i])) return false;
    account.available_models = cleaned;
    account.model_count = cleaned.length;
    try {
        const all = loadAllAccounts();
        const stored = all[String(account.email).toLowerCase()];
        if (stored) {
            stored.available_models = cleaned;
            stored.model_count = cleaned.length;
            return saveAccountToDisk(stored);
        }
        return saveAccountToDisk({ ...account });
    } catch (_) {
        return false;
    }
}

function buildModelCatalogFromDeveloperModels(devModels = [], account = null) {
    const models = {};
    const groupedModels = {};
    const sortedModelIds = [];
    const usable = [];
    const seenSlugs = new Set();
    for (const m of devModels) {
        const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
        if (!methods.includes('generateContent')) continue;
        const fullName = String(m.name || '').trim();
        const slug = fullName.replace(/^models\//, '');
        if (!slug || NON_CHAT_GEMINI_SLUG_RE.test(slug) || seenSlugs.has(slug)) continue;
        seenSlugs.add(slug);
        usable.push({ m, slug });
    }
    usable.sort((a, b) => (geminiSlugRank(a.slug) - geminiSlugRank(b.slug)) || a.slug.localeCompare(b.slug));
    const quotaInfo = pickGeminiByokQuotaInfo(account);
    const BYOK_PLACEHOLDER_MIN = 1530;
    const BYOK_PLACEHOLDER_MAX = 1650;
    let nextPlaceholderNum = BYOK_PLACEHOLDER_MIN;
    const accPhMap = getAccountPlaceholderMap(account, true);
    accPhMap.clear();
    usable.forEach(({ m, slug }) => {
        if (nextPlaceholderNum > BYOK_PLACEHOLDER_MAX) return;
        const baseName = formatGeminiDisplayName(slug, m.displayName);
        const { resolveEffectiveContextWindow } = require('./context_limits.js');
        const maxTokens = resolveEffectiveContextWindow(account, slug, Number(m.inputTokenLimit) || 1048576);
        const maxOutputTokens = Number(m.outputTokenLimit) || 65536;
        const wantsThinking = isThinkingCapableGeminiModel(slug, m);
        const hasFullTierBlock = wantsThinking && (nextPlaceholderNum + GEMINI_THINKING_TIERS.length - 1) <= BYOK_PLACEHOLDER_MAX;
        if (hasFullTierBlock) {
            const variantByKey = new Map();
            const supportedThinkingLevels = [];
            GEMINI_THINKING_TIERS.forEach((tier) => {
                const pNum = nextPlaceholderNum++;
                const variantId = `${slug}-${tier.key}`;
                const placeholder = `MODEL_PLACEHOLDER_M${pNum}`;
                accPhMap.set(placeholder, { slug, tier: tier.key });
                models[variantId] = {
                    displayName: `${baseName} (${tier.displayName})`,
                    model: placeholder,
                    maxTokens,
                    maxOutputTokens,
                    supportsImages: true,
                    supportsVideo: true,
                    supportsThinking: true,
                    thinkingLevel: tier.level,
                    recommended: true,
                    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                    modelProvider: 'MODEL_PROVIDER_GOOGLE',
                    tokenizerType: 'LLAMA_WITH_SPECIAL',
                    supportedMimeTypes: GEMINI_BYOK_MIME_TYPES,
                    quotaInfo: { ...quotaInfo },
                };
                supportedThinkingLevels.push({ thinkingSuffix: tier.key, thinkingDisplayName: tier.displayName });
                variantByKey.set(tier.key, variantId);
            });
            if (supportedThinkingLevels.length > 0) {
                groupedModels[slug] = { displayName: baseName, supportedThinkingLevels };
            }
            for (const ok of GEMINI_SORT_ORDER_KEYS) {
                const vid = variantByKey.get(ok);
                if (vid) sortedModelIds.push(vid);
            }
            return;
        }
        const placeholder = `MODEL_PLACEHOLDER_M${nextPlaceholderNum++}`;
        accPhMap.set(placeholder, { slug, tier: '' });
        models[slug] = {
            displayName: baseName,
            model: placeholder,
            maxTokens,
            maxOutputTokens,
            supportsImages: true,
            supportsVideo: false,
            supportsThinking: false,
            recommended: true,
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
            tokenizerType: 'LLAMA_WITH_SPECIAL',
            supportedMimeTypes: GEMINI_BYOK_MIME_TYPES,
            quotaInfo: { ...quotaInfo },
        };
        sortedModelIds.push(slug);
    });
    const sorts = sortedModelIds.length > 0 ? [{ displayName: 'Recommended', groups: [{ modelIds: sortedModelIds }] }] : [];
    const defaultSlug = GEMINI_DEV_HEALTHY_PREFERENCE.find((k) => Boolean(groupedModels[k] || models[k]))
        || Object.keys(groupedModels)[0]
        || Object.keys(models)[0]
        || '';
    const defaultVariant = (defaultSlug && models[`${defaultSlug}-high`])
        ? `${defaultSlug}-high`
        : ((defaultSlug && models[`${defaultSlug}-medium`]) ? `${defaultSlug}-medium` : (models[defaultSlug] ? defaultSlug : (sortedModelIds[0] || '')));
    const defaultId = defaultVariant && models[defaultVariant] ? models[defaultVariant].model : '';
    return {
        models,
        groupedModels,
        defaultAgentModelId: defaultVariant || undefined,
        agentModelSorts: sorts,
        defaultOverrideModelConfig: defaultId ? { modelOrAlias: { model: defaultId } } : undefined,
        deprecatedModelIds: {},
    };
}

function fetchDeveloperModels(apiKey, options = {}) {
    return new Promise((resolve) => {
        const key = String(apiKey || '').trim();
        if (!key) return resolve({ ok: false, error: 'Missing Gemini API key', models: [] });
        const origin = resolveDevApiOrigin(options.baseUrl);
        const u = new URL(`${origin}/v1beta/models?pageSize=200`);
        const isHttp = u.protocol === 'http:';
        const transport = isHttp ? http : https;
        const reqOpts = {
            hostname: u.hostname,
            port: u.port || (isHttp ? 80 : 443),
            path: u.pathname + u.search,
            method: 'GET',
            headers: { 'x-goog-api-key': key, Accept: 'application/json' },
            timeout: Number(options.timeoutMs || 12000),
        };
        if (options.proxyAgent && !isHttp) reqOpts.agent = options.proxyAgent;
        const req = transport.request(reqOpts, (res) => {
            const chunks = [];
            let size = 0;
            const MAX_MODELS_BYTES = 4 * 1024 * 1024;
            res.on('data', (c) => {
                size += c.length;
                if (size > MAX_MODELS_BYTES) {
                    req.destroy(new Error('Model discovery response too large'));
                    return;
                }
                chunks.push(c);
            });
            res.on('error', (err) => resolve({ ok: false, error: err?.message || 'Model discovery stream error', models: [] }));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let parsed = {};
                try { parsed = text ? JSON.parse(text) : {}; } catch (_) {}
                if (res.statusCode >= 200 && res.statusCode < 300 && Array.isArray(parsed.models)) {
                    return resolve({ ok: true, statusCode: res.statusCode, models: parsed.models, catalog: buildModelCatalogFromDeveloperModels(parsed.models, options.account || null) });
                }
                return resolve({
                    ok: false,
                    statusCode: res.statusCode,
                    error: parsed?.error?.message || text || `HTTP ${res.statusCode}`,
                    models: [],
                });
            });
        });
        req.on('timeout', () => req.destroy(new Error('Model discovery timeout')));
        req.on('error', (err) => resolve({ ok: false, error: err.message, models: [] }));
        req.end();
    });
}

function pickSafeGeminiDevFallback(account = null, excludeSlugs = new Set()) {
    const avail = Array.isArray(account?.available_models)
        ? account.available_models.filter((id) => id && !NON_CHAT_GEMINI_SLUG_RE.test(id) && !excludeSlugs.has(id))
        : [];
    if (avail.length > 0) {
        const sorted = avail.slice().sort((a, b) => geminiSlugRank(a) - geminiSlugRank(b));
        return sorted[0];
    }
    const pref = GEMINI_DEV_HEALTHY_PREFERENCE.find((id) => !excludeSlugs.has(id));
    return pref || 'gemini-3.5-flash-lite';
}

function stripGeminiVariantSuffix(modelId) {
    const raw = String(modelId || '').trim().replace(/^models\//, '');
    const paren = raw.match(/^(.*?)\s*\((Low|Medium|High|Extra High|XHigh|Max)\)\s*$/i);
    if (paren && paren[1]) {
        const tRaw = paren[2].toLowerCase();
        const tier = (tRaw === 'extra high' || tRaw === 'max') ? 'xhigh' : tRaw;
        return {
            slug: paren[1].trim().toLowerCase().replace(/\s+/g, '-').replace(/(?:-(?:high|medium|low|xhigh|max|tiered))+$/i, ''),
            tier,
        };
    }
    const tiered = raw.match(/^(.*?)(?:-(?:tiered-)?(low|medium|high|xhigh|max))$/i);
    const cleanedSlug = raw.replace(/(?:-(?:high|medium|low|xhigh|max|tiered))+$/i, '');
    if (tiered) {
        const rawTier = tiered[2].toLowerCase();
        return { slug: cleanedSlug, tier: rawTier === 'max' ? 'xhigh' : rawTier };
    }
    return { slug: cleanedSlug, tier: '' };
}

function resolveGeminiByokModelSpec(modelName, account = null) {
    const m = String(modelName || '').trim().replace(/^models\//, '');
    if (!m) return { slug: pickSafeGeminiDevFallback(account), tier: '' };
    const accPhMap = getAccountPlaceholderMap(account, false) || (!account ? getAccountPlaceholderMap(null, false) : null);
    if (accPhMap && accPhMap.has(m)) {
        const entry = accPhMap.get(m);
        const avail = Array.isArray(account?.available_models)
            ? account.available_models.filter((id) => id && !NON_CHAT_GEMINI_SLUG_RE.test(id))
            : [];
        if (avail.length === 0 || avail.includes(entry.slug)) return { ...entry };
        return { slug: pickSafeGeminiDevFallback(account), tier: entry.tier || '' };
    }
    const mappedStatic = GOOGLE_CLOUD_CODE_PLACEHOLDER_MAP[m];
    if (mappedStatic) {
        const avail = Array.isArray(account?.available_models)
            ? account.available_models.filter((id) => id && !NON_CHAT_GEMINI_SLUG_RE.test(id))
            : [];
        if (avail.length === 0 || avail.includes(mappedStatic)) return { slug: mappedStatic, tier: '' };
        return { slug: avail.slice().sort((a, b) => geminiSlugRank(a) - geminiSlugRank(b))[0], tier: '' };
    }
    const pm = m.match(/^MODEL_PLACEHOLDER_M(\d+)$/);
    if (pm) {
        const rawIdx = Number(pm[1]);
        if (rawIdx >= 1530 && rawIdx <= 1829) {
            const slot = Math.floor((rawIdx - 1530) / 4);
            const tierIdx = (rawIdx - 1530) % 4;
            const tier = GEMINI_THINKING_TIERS[tierIdx]?.key || 'high';
            const avail = Array.isArray(account?.available_models)
                ? account.available_models.filter((id) => id && !NON_CHAT_GEMINI_SLUG_RE.test(id))
                : [];
            const canonSlug = GEMINI_CANONICAL_SLOTS[slot];
            if (canonSlug && (avail.length === 0 || avail.includes(canonSlug))) {
                return { slug: canonSlug, tier };
            }
            const sorted = avail.slice().sort((a, b) => geminiSlugRank(a) - geminiSlugRank(b));
            if (sorted[slot]) return { slug: sorted[slot], tier };
            if (sorted[0]) return { slug: sorted[0], tier };
        } else if (rawIdx >= 1470 && rawIdx < 1530) {
            const idx = rawIdx - 1470;
            const filtered = (Array.isArray(account?.available_models) ? account.available_models : [])
                .filter((id) => id && !NON_CHAT_GEMINI_SLUG_RE.test(id))
                .sort((a, b) => geminiSlugRank(a) - geminiSlugRank(b));
            if (idx >= 0 && idx < filtered.length && filtered[idx]) return { slug: filtered[idx], tier: '' };
            if (filtered[0]) return { slug: filtered[0], tier: '' };
        }
        return { slug: pickSafeGeminiDevFallback(account), tier: '' };
    }
    if (NON_CHAT_GEMINI_SLUG_RE.test(m)) return { slug: pickSafeGeminiDevFallback(account), tier: '' };
    return stripGeminiVariantSuffix(m);
}

function mapCloudCodeModelToDevSlug(modelName, account = null) {
    return resolveGeminiByokModelSpec(modelName, account).slug;
}

module.exports = {
    DEFAULT_DEV_API_ORIGIN,
    GEMINI_THINKING_TIERS,
    NON_CHAT_GEMINI_SLUG_RE,
    resolveDevApiOrigin,
    sanitizeIncomingHeaders,
    sendJsonResponse,
    bufferStream,
    pickGeminiByokQuotaInfo,
    syncGeminiAccountModelsDisk,
    buildModelCatalogFromDeveloperModels,
    fetchDeveloperModels,
    pickSafeGeminiDevFallback,
    resolveGeminiByokModelSpec,
    mapCloudCodeModelToDevSlug,
};
