'use strict';

const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const PRICES_URL = 'https://models.dev/api.json';
const CACHE_TTL_MS = 24 * 3600 * 1000;
const RETRY_MS = 3600 * 1000;

// Fallback USD per 1M tokens + context window limits (matches Python usage/pricing.py)
const FALLBACK_RATES = {
    'gemini-2.5-pro': { name: 'Gemini 2.5 Pro', input: 1.25, output: 10.0, cache_read: 0.3125, context_limit: 1048576 },
    'gemini-2.5-flash': { name: 'Gemini 2.5 Flash', input: 0.3, output: 2.5, cache_read: 0.075, context_limit: 1048576 },
    'gemini-2.5-flash-lite': { name: 'Gemini 2.5 Flash Lite', input: 0.1, output: 0.4, cache_read: 0.025, context_limit: 1048576 },
    'gemini-3-pro': { name: 'Gemini 3 Pro', input: 2.0, output: 12.0, cache_read: 0.2, context_limit: 1048576 },
    'gemini-3.5-flash': { name: 'Gemini 3.5 Flash', input: 0.5, output: 3.0, cache_read: 0.05, context_limit: 1048576 },
    'gemini-3.8-flash': { name: 'Gemini 3.8 Flash', input: 0.5, output: 3.0, cache_read: 0.05, context_limit: 1048576 },
    'gemini-4-carbon': { name: 'Gemini 4 Carbon', input: 0.5, output: 3.0, cache_read: 0.05, context_limit: 1048576 },
    'gemini-4-argon': { name: 'Gemini 4 Argon', input: 0.5, output: 3.0, cache_read: 0.05, context_limit: 1048576 },
    'gemini-4-hydrogen': { name: 'Gemini 4 Hydrogen', input: 2.0, output: 12.0, cache_read: 0.2, context_limit: 1048576 },
    'gemini-4-neon': { name: 'Gemini 4 Neon', input: 2.0, output: 12.0, cache_read: 0.2, context_limit: 1048576 },
    'claude-sonnet-4-5': { name: 'Claude Sonnet 4.5', input: 3.0, output: 15.0, cache_read: 0.3, context_limit: 200000 },
    'claude-sonnet-4-6': { name: 'Claude Sonnet 4.6', input: 3.0, output: 15.0, cache_read: 0.3, context_limit: 200000 },
    'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5', input: 3.0, output: 15.0, cache_read: 0.3, context_limit: 200000 },
    'claude-opus-4-5': { name: 'Claude Opus 4.5', input: 5.0, output: 25.0, cache_read: 0.5, context_limit: 200000 },
    'claude-opus-4-6': { name: 'Claude Opus 4.6', input: 5.0, output: 25.0, cache_read: 0.5, context_limit: 200000 },
    'claude-haiku-4-5': { name: 'Claude Haiku 4.5', input: 1.0, output: 5.0, cache_read: 0.1, context_limit: 200000 },
    'gpt-5.4': { name: 'GPT-5.4', input: 2.5, output: 15.0, cache_read: 0.25, context_limit: 272000 },
    'gpt-5.3-codex': { name: 'GPT-5.3 Codex', input: 1.75, output: 14.0, cache_read: 0.175, context_limit: 272000 },
    'gpt-5.2-codex': { name: 'GPT-5.2 Codex', input: 1.75, output: 14.0, cache_read: 0.175, context_limit: 272000 },
    'gpt-5.1-codex': { name: 'GPT-5.1 Codex', input: 1.25, output: 10.0, cache_read: 0.125, context_limit: 272000 },
    'gpt-5.1-codex-mini': { name: 'GPT-5.1 Codex Mini', input: 0.25, output: 2.0, cache_read: 0.025, context_limit: 272000 },
    'gpt-5-codex': { name: 'GPT-5 Codex', input: 1.25, output: 10.0, cache_read: 0.125, context_limit: 272000 },
    'gpt-5': { name: 'GPT-5', input: 1.25, output: 10.0, cache_read: 0.125, context_limit: 272000 },
    'gpt-5-mini': { name: 'GPT-5 Mini', input: 0.25, output: 2.0, cache_read: 0.025, context_limit: 272000 },
    'gpt-4.1': { name: 'GPT-4.1', input: 2.0, output: 8.0, cache_read: 0.5, context_limit: 1000000 },
    'gpt-4.1-mini': { name: 'GPT-4.1 Mini', input: 0.4, output: 1.6, cache_read: 0.1, context_limit: 1000000 },
    'gpt-4o': { name: 'GPT-4o', input: 2.5, output: 10.0, cache_read: 1.25, context_limit: 128000 },
    'gpt-4o-mini': { name: 'GPT-4o Mini', input: 0.15, output: 0.6, cache_read: 0.075, context_limit: 128000 },
    'o3': { name: 'OpenAI o3', input: 2.0, output: 8.0, cache_read: 0.5, context_limit: 200000 },
    'o4-mini': { name: 'OpenAI o4 Mini', input: 1.1, output: 4.4, cache_read: 0.275, context_limit: 200000 },
    'codex-mini': { name: 'Codex Mini', input: 1.5, output: 6.0, cache_read: 0.375, context_limit: 200000 },
    'codex-legacy': { name: 'Codex (Legacy)', input: 1.75, output: 14.0, cache_read: 0.175, context_limit: 272000 },
    'deepseek-chat': { name: 'DeepSeek Chat', input: 0.27, output: 1.1, cache_read: 0.07, context_limit: 128000 },
    'deepseek-reasoner': { name: 'DeepSeek Reasoner', input: 0.55, output: 2.19, cache_read: 0.14, context_limit: 128000 },
    'deepseek-r1': { name: 'DeepSeek R1', input: 0.55, output: 2.19, cache_read: 0.14, context_limit: 128000 },
    'grok-4': { name: 'Grok 4', input: 3.0, output: 15.0, cache_read: 0.75, context_limit: 256000 },
    'grok-3': { name: 'Grok 3', input: 3.0, output: 15.0, cache_read: 0.75, context_limit: 131072 },
    'gpt-oss-120b': { name: 'GPT OSS 120B', input: 0.15, output: 0.6, cache_read: 0.15, context_limit: 131072 },
    'internal-orchestrator': { name: 'Orchestrator', input: 0, output: 0, cache_read: 0, context_limit: 1048576 },
};

// Host internal placeholder model IDs -> readable canonical names
const MODEL_PLACEHOLDER_MAP = {
    model_placeholder_m525: 'gemini-4-hydrogen-high',
    model_placeholder_m526: 'gemini-4-hydrogen-medium',
    model_placeholder_m527: 'gemini-4-hydrogen-low',
    model_placeholder_m528: 'gemini-4-hydrogen-xhigh',
    model_placeholder_m529: 'gemini-4-hydrogen-minimal',
    model_placeholder_m532: 'gemini-4-neon-high',
    model_placeholder_m533: 'gemini-4-neon-medium',
    model_placeholder_m534: 'gemini-4-neon-low',
    model_placeholder_m535: 'gemini-4-neon-xhigh',
    model_placeholder_m417: 'gemini-4-argon',
    model_placeholder_m418: 'gemini-4-argon-low',
    model_placeholder_m419: 'gemini-4-argon-high',
    model_placeholder_m427: 'gemini-4-carbon',
    model_placeholder_m437: 'gemini-4-carbon-low',
    model_placeholder_m438: 'gemini-4-carbon-high',
    model_placeholder_m537: 'internal-orchestrator',
    model_placeholder_m667: 'internal-orchestrator',
    model_placeholder_m681: 'internal-orchestrator',
};

let _codexResolverHook = null;
function getCodexResolver() {
    if (_codexResolverHook !== null) return _codexResolverHook;
    for (const cand of [
        path.join(__dirname, '..', 'modelPatch', 'codexAccounts.js'),
        path.join(__dirname, '..', '..', '..', '..', 'vendor', 'antigravity-model-proxy', 'dist', 'codexAccounts.js'),
    ]) {
        try {
            if (fs.existsSync(cand)) {
                const mod = require(cand);
                if (typeof mod?.resolveCodexModelSpec === 'function') {
                    _codexResolverHook = mod.resolveCodexModelSpec;
                    return _codexResolverHook;
                }
            }
        } catch (_) {}
    }
    _codexResolverHook = false;
    return false;
}

/** Resolve internal host model_placeholder_m* identifiers to readable model slugs. */
function resolvePlaceholderModel(name) {
    if (typeof name !== 'string' || !name) return 'unknown';
    const trimmed = name.trim();
    const low = trimmed.toLowerCase();
    const mapped = MODEL_PLACEHOLDER_MAP[low];
    if (mapped) return mapped;
    const phMatch = low.match(/^model_placeholder_m(\d+)$/);
    if (phMatch) {
        const num = Number(phMatch[1]);
        if (num >= 1450 && num <= 1529) {
            const resolver = getCodexResolver();
            if (typeof resolver === 'function') {
                const spec = resolver(trimmed.toUpperCase());
                if (spec && spec.model) {
                    return spec.effort ? `${spec.model}-${spec.effort}` : spec.model;
                }
            }
            return `codex-placeholder-m${num}`;
        }
        if (num >= 1250 && num <= 1449) return `custom-placeholder-m${num}`;
        if (num >= 1530 && num <= 1650) return `gemini-byok-placeholder-m${num}`;
    }
    return trimmed;
}

/** Format a raw or placeholder model name into a clean, readable display title. */
function displayModelName(name) {
    const resolved = resolvePlaceholderModel(name);
    if (!resolved || resolved === 'unknown') return 'Unknown';
    if (resolved === 'internal-orchestrator') return 'Orchestrator';
    if (/^codex-legacy(?:-(minimal|low|medium|high|xhigh))?$/i.test(resolved)) {
        const m = resolved.match(/-(minimal|low|medium|high|xhigh)$/i);
        const eff = m ? ` (${m[1].toLowerCase() === 'xhigh' ? 'XHigh' : m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase()})` : '';
        return `Codex${eff}`;
    }
    if (resolved === 'custom-legacy') return 'Custom Endpoint';
    if (resolved === 'gemini-byok-legacy') return 'Gemini BYOK';
    let s = resolved.replace(/^.*\//, '').replace(/@.*$/, '').replace(/\[[^\]]+\]$/, '');
    s = s.replace(/^model_(?:vertex|anthropic|openai|google)_/i, '').replace(/^model_/i, '').replace(/^custom-/i, '');
    s = s.replace(/_/g, '-');
    const variantMatch = s.match(/-(minimal|low|medium|high|xhigh)$/i);
    const variant = variantMatch ? variantMatch[1] : null;
    if (variantMatch) s = s.slice(0, -variantMatch[0].length);
    const parts = s.split('-').filter(Boolean).map((p) => {
        if (/^(?:gpt|oss|llm|byok)$/i.test(p)) return p.toUpperCase();
        if (/^o[134]$/i.test(p)) return p.toLowerCase();
        if (/^\d+(\.\d+)?$/.test(p)) return p;
        return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
    });
    const base = parts.join(' ').replace(/\b(\d+) (\d+)\b/g, '$1.$2');
    if (!variant) return base || resolved;
    const vLabel = variant.toLowerCase() === 'xhigh' ? 'XHigh' : variant.charAt(0).toUpperCase() + variant.slice(1).toLowerCase();
    return `${base} (${vLabel})`;
}

function getCacheFile() {
    const rh = process.env.REAL_HOME || os.homedir();
    return path.join(rh, '.config', 'antigravity', 'model_prices.json');
}

function normalizeModelKey(name) {
    if (typeof name !== 'string' || !name) return 'unknown';
    let s = resolvePlaceholderModel(name).trim().toLowerCase();
    const freeTag = /(?::free|-free)$/i.test(s);
    s = s.replace(/^.*\//, '').replace(/@.*$/, '').replace(/\[[^\]]+\]/g, '');
    if (freeTag) s = s.replace(/:free$/i, '-free');
    while (true) {
        const next = s.replace(/\s*\([^()]*\)\s*$/, '');
        if (next === s) break;
        s = next;
    }
    s = s.replace(/^model_(?:vertex|anthropic|openai|google)_/, '').replace(/^model_/, '').replace(/^custom-/, '');
    s = s.replace(/[^a-z0-9.\-]+/g, '-').replace(/^-+|-+$/g, '');
    s = s.replace(/^model-(?:vertex|anthropic|openai|google)-/, '').replace(/^model-/, '');
    while (true) {
        const next = s.replace(/-(?:minimal|low|medium|high|xhigh|thinking|preview|latest|tiered|maas)$/, '');
        if (next === s) break;
        s = next;
    }
    return s || 'unknown';
}

function safeNum(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000 ? v : null;
}

function safeContextLimit(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 1024 && v <= 16000000 ? Math.round(v) : null;
}

const MODELS_DEV_PROVIDERS = [
    'google-vertex', 'google', 'anthropic', 'google-vertex-anthropic',
    'openai', 'deepseek', 'xai', 'mistral', 'groq', 'openrouter',
    'togetherai', 'fireworks-ai', 'alibaba', 'cohere', 'perplexity',
];

function extractModelsDevRates(api) {
    const out = {};
    if (!api || typeof api !== 'object') return out;
    for (const provider of MODELS_DEV_PROVIDERS) {
        const models = api[provider] && api[provider].models;
        if (!models || typeof models !== 'object') continue;
        for (const [id, info] of Object.entries(models)) {
            if (!info || typeof info !== 'object' || !info.cost) continue;
            const input = safeNum(info.cost.input);
            const output = safeNum(info.cost.output);
            if (input === null || output === null || (input === 0 && output === 0)) continue;
            const cr = safeNum(info.cost.cache_read);
            const ctx = safeContextLimit(info.limit && info.limit.context) || (id.toLowerCase().includes('claude') ? 200000 : 1048576);
            const key = normalizeModelKey(id);
            if (!out[key]) {
                out[key] = {
                    name: String(info.name || id).slice(0, 80),
                    input,
                    output,
                    cache_read: cr !== null ? cr : input,
                    context_limit: ctx,
                };
            }
        }
    }
    return out;
}

let _inFlightRefresh = null;
let _lastAttemptTs = 0;
let _cachedPriceFileSig = '';
let _cachedPriceObj = null;

function readCachedPrices() {
    const file = getCacheFile();
    let st = null;
    try { st = fs.statSync(file); } catch (_) {}
    const sig = st ? `${file}:${st.mtimeMs}:${st.size}` : `${file}:missing`;
    if (_cachedPriceObj && _cachedPriceFileSig === sig) {
        return _cachedPriceObj;
    }
    let cached = {};
    let fetchedAt = 0;
    let source = 'fallback';
    try {
        if (st) {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (parsed && parsed.models && typeof parsed.models === 'object') {
                cached = parsed.models;
                fetchedAt = Number(parsed.fetchedAt || 0);
                if (Object.keys(cached).length > 0) source = 'models.dev (cached)';
            }
        }
    } catch (_) {}
    const models = { ...FALLBACK_RATES, ...cached };
    const sortedKeys = Object.keys(models).sort((a, b) => b.length - a.length);
    _cachedPriceFileSig = sig;
    _cachedPriceObj = { source, fetchedAt, models, rawModels: cached, sortedKeys };
    return _cachedPriceObj;
}

function triggerBackgroundRefresh(force = false) {
    if (process.env.ANTIGRAVITY_NO_PRICE_FETCH === '1') return Promise.resolve(false);
    const now = Date.now();
    const cur = readCachedPrices();
    const ageMs = cur.fetchedAt > 1e12 ? (now - cur.fetchedAt) : (now - cur.fetchedAt * 1000);
    const raw = cur.rawModels || {};
    const hasOpenAiRates = Boolean(cur.source !== 'fallback' && (raw['gpt-5.3-codex'] || raw['gpt-4o']) && raw['gpt-4.1']);
    if (!force && cur.fetchedAt > 0 && ageMs < CACHE_TTL_MS && hasOpenAiRates) return Promise.resolve(false);
    if (!force && (now - _lastAttemptTs) < RETRY_MS) return Promise.resolve(false);
    if (_inFlightRefresh) return _inFlightRefresh;

    _lastAttemptTs = now;
    let agent;
    try { agent = require('./proxy_agent.js').getProxyAgent(); } catch (_) {}
    _inFlightRefresh = new Promise((resolve) => {
        const req = https.get(PRICES_URL, { headers: { Accept: 'application/json', 'User-Agent': 'antigravity-suite-manager' }, ...(agent ? { agent } : {}), timeout: 5000 }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                resolve(false);
                return;
            }
            const chunks = [];
            let size = 0;
            res.on('data', (c) => {
                size += c.length;
                if (size > 32 * 1024 * 1024) {
                    req.destroy();
                    resolve(false);
                    return;
                }
                chunks.push(c);
            });
            res.on('error', () => resolve(false));
            res.on('end', () => {
                try {
                    const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    const extracted = extractModelsDevRates(raw);
                    if (Object.keys(extracted).length > 0) {
                        const file = getCacheFile();
                        fs.mkdirSync(path.dirname(file), { recursive: true });
                        const rand = Math.random().toString(36).slice(2, 8);
                        const tmp = `${file}.${process.pid}.${Date.now()}.${rand}.tmp`;
                        fs.writeFileSync(tmp, JSON.stringify({ source: PRICES_URL, fetchedAt: Math.floor(Date.now() / 1000), models: extracted }, null, 2));
                        fs.renameSync(tmp, file);
                        resolve(true);
                        return;
                    }
                } catch (_) {}
                resolve(false);
            });
        });
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.on('error', () => resolve(false));
    }).finally(() => { _inFlightRefresh = null; });

    return _inFlightRefresh;
}

function buildCompactTable(priceData = readCachedPrices()) {
    const rows = {};
    for (const [k, row] of Object.entries(priceData.models || {})) {
        if (!row || typeof row.input !== 'number' || typeof row.output !== 'number') continue;
        const cr = typeof row.cache_read === 'number' ? row.cache_read : (typeof row.cacheRead === 'number' ? row.cacheRead : row.input);
        rows[k] = [row.input, row.output, cr];
    }
    return rows;
}

function resolveModelRate(modelName, priceData = readCachedPrices()) {
    const models = priceData.models || FALLBACK_RATES;
    const rawStr = String(modelName || '').trim().toLowerCase();
    const norm = normalizeModelKey(modelName);
    if (/(?::free|-free)$/i.test(rawStr) || norm.endsWith('-free')) {
        return { name: displayModelName(modelName), input: 0, output: 0, cache_read: 0, context_limit: 200000, normalized: norm };
    }
    if (models[norm]) return { ...models[norm], normalized: norm };
    const sortedKeys = Array.isArray(priceData.sortedKeys)
        ? priceData.sortedKeys
        : Object.keys(models).sort((a, b) => b.length - a.length);
    for (const k of sortedKeys) {
        if (norm === k || norm.startsWith(k + '-')) return { ...models[k], normalized: norm };
    }
    if (norm.includes('opus')) return { ...FALLBACK_RATES['claude-opus-4-6'], normalized: norm };
    if (norm.includes('haiku')) return { ...FALLBACK_RATES['claude-haiku-4-5'], normalized: norm };
    if (norm.includes('claude') || norm.includes('sonnet')) return { ...FALLBACK_RATES['claude-sonnet-4-6'], normalized: norm };
    if (norm.includes('codex') || norm.includes('gpt-6') || norm.includes('gpt-5')) {
        return { ...(norm.includes('mini') ? FALLBACK_RATES['gpt-5-mini'] : FALLBACK_RATES['gpt-5.3-codex']), normalized: norm };
    }
    if (norm.includes('gpt-4o')) return { ...(norm.includes('mini') ? FALLBACK_RATES['gpt-4o-mini'] : FALLBACK_RATES['gpt-4o']), normalized: norm };
    if (norm.includes('gpt-4')) return { ...FALLBACK_RATES['gpt-4.1'], normalized: norm };
    if (/\bo4-mini\b/.test(norm)) return { ...FALLBACK_RATES['o4-mini'], normalized: norm };
    if (/\bo[134]\b/.test(norm)) return { ...FALLBACK_RATES['o3'], normalized: norm };
    if (norm.includes('deepseek')) return { ...(norm.includes('r1') || norm.includes('reason') ? FALLBACK_RATES['deepseek-r1'] : FALLBACK_RATES['deepseek-chat']), normalized: norm };
    if (norm.includes('grok')) return { ...FALLBACK_RATES['grok-4'], normalized: norm };
    if (norm.includes('flash') || norm.includes('carbon') || norm.includes('argon')) return { ...FALLBACK_RATES['gemini-3.8-flash'], normalized: norm };
    if (norm.includes('gemini') || norm.includes('hydrogen') || norm.includes('neon')) return { ...FALLBACK_RATES['gemini-4-hydrogen'], normalized: norm };
    return { name: modelName || 'Unknown', input: 0, output: 0, cache_read: 0, context_limit: 200000, normalized: norm };
}

/** Reconcile host placeholder model vs provider account metadata (prevents Codex/Custom chats showing Google host aliases). */
function resolveEffectiveTurnModel({ rtModel = '', transcriptModel = '', provider = 'google_oauth', accountLabel = '', customModels = [] } = {}) {
    const cleanedRt = String(rtModel || '').trim();
    if (cleanedRt && cleanedRt !== 'unknown') {
        const resRt = resolvePlaceholderModel(cleanedRt);
        if (resRt && resRt !== 'unknown') return resRt;
    }
    const rawTr = String(transcriptModel || '').trim();
    const resTr = resolvePlaceholderModel(rawTr);
    const prov = String(provider || 'google_oauth').toLowerCase();
    if (prov === 'google_oauth') return resTr || 'unknown';

    const lowTr = String(resTr || '').toLowerCase();
    const isGoogleHostPlaceholder = /^gemini-4-(?:hydrogen|neon|argon|carbon)|^gemini-3\.|^claude-(?:sonnet|opus)-5-5|^internal-orchestrator|^model_placeholder_m[0-9]{1,3}$/.test(lowTr);

    if (prov === 'codex_oauth' || prov === 'openai_api_key') {
        if (!resTr || resTr === 'unknown' || isGoogleHostPlaceholder || lowTr.startsWith('gemini-') || lowTr.startsWith('claude-')) {
            const effMatch = lowTr.match(/-(minimal|low|medium|high|xhigh)$/);
            return effMatch ? `codex-legacy-${effMatch[1]}` : 'codex-legacy';
        }
        return resTr;
    }
    if (prov === 'custom_endpoint') {
        if (!resTr || resTr === 'unknown') return 'custom-legacy';
        if (Array.isArray(customModels) && customModels.length > 0) {
            const matched = customModels.find((m) => {
                const id = String(m?.id || m || '').trim().toLowerCase();
                return id && (lowTr === id || lowTr === `custom-${id.replace(/[^a-z0-9._-]+/g, '-')}`);
            });
            if (matched) return String(matched.id || matched);
        }
        if (isGoogleHostPlaceholder) {
            if (Array.isArray(customModels) && customModels.length === 1) {
                return String(customModels[0]?.id || customModels[0] || 'custom-legacy');
            }
            return accountLabel ? `custom-${String(accountLabel).trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}` : 'custom-legacy';
        }
        return resTr;
    }
    if (prov === 'gemini_api_key') {
        if (!resTr || resTr === 'unknown' || /^model_placeholder_m[0-9]+$/.test(lowTr)) return 'gemini-byok-legacy';
        return resTr;
    }
    return resTr || 'unknown';
}

module.exports = {
    FALLBACK_RATES,
    MODEL_PLACEHOLDER_MAP,
    getCacheFile,
    resolvePlaceholderModel,
    displayModelName,
    normalizeModelKey,
    readCachedPrices,
    extractModelsDevRates,
    triggerBackgroundRefresh,
    buildCompactTable,
    resolveModelRate,
    resolveEffectiveTurnModel,
};
