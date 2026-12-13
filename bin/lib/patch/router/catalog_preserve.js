'use strict';

// Cross-provider & cross-tier model catalog preservation so concurrent chats
// and subagents keep working in Language Server across account/provider switches
// without polluting the UI model picker dropdown (agentModelSorts / groupedModels).

const fs = require('fs');
const path = require('path');
const os = require('os');
const { getAccountProvider } = require('./accounts.js');
const { isAddonPatchEnabled } = require('./addon_gate.js');

let _knownModelCatalog = {};
let _knownModelSorts = [];
let _knownCatalogMeta = {};
let _catalogSeededFromDisk = false;
const _cachedProviderModels = new Map();
const _googleCatalogCache = new Map();
const GOOGLE_CATALOG_CACHE_TTL_MS = 90000;
const GOOGLE_CATALOG_REVALIDATE_MS = 20000;

function isDisabledCatalogModel(modelId, modelObj) {
    const id = String(modelId || '').toLowerCase();
    return id.endsWith('-disabled') || Boolean(modelObj && modelObj.disabled === true);
}

function isDeadLegacyOrchestratorVariant(modelId) {
    const id = String(modelId || '').toLowerCase();
    return id.startsWith('gemini-pro-orchestrator-') || id === 'gemini-flash-worker-agy';
}

function hasOrchestratorCapablePaidModel(modelsMap) {
    if (!modelsMap || typeof modelsMap !== 'object') return false;
    return Object.entries(modelsMap).some(([id, obj]) => {
        if (isDisabledCatalogModel(id, obj)) return false;
        const low = id.toLowerCase();
        return low.startsWith('gemini-4-neon-') || low.startsWith('gemini-4-carbon-') || low.startsWith('claude-opus-5-5-');
    });
}

function buildCanonicalOrchestratorModel(modelsMap) {
    const template = modelsMap?.['gemini-4-neon-high'] || modelsMap?.['gemini-4-carbon-high'] || modelsMap?.['claude-opus-5-5-high'] || null;
    const base = (template && typeof template === 'object') ? { ...template } : {};
    delete base.quotaInfo;
    delete base.disabled;
    delete base.tagTitle;
    delete base.isDefault;
    return {
        ...base,
        displayName: 'Orchestrator',
        model: 'MODEL_PLACEHOLDER_M667',
        recommended: true,
        supportsImages: true,
        supportsThinking: true,
        maxTokens: base.maxTokens || 1000000,
        maxOutputTokens: base.maxOutputTokens || 65535,
    };
}

function getModelFamilyPrefix(modelId) {
    return String(modelId || '').toLowerCase()
        .replace(/-(?:disabled|low|medium|high|xhigh|max|tiered-high|tiered-xhigh|tiered|sonar|preview)$/g, '');
}

function resetModelCatalogCacheForTest() {
    _knownModelCatalog = {};
    _knownModelSorts = [];
    _knownCatalogMeta = {};
    _catalogSeededFromDisk = false;
    _cachedProviderModels.clear();
    _googleCatalogCache.clear();
}

function recordGoogleCatalogResponse(email, rawBody) {
    const key = String(email || 'primary').trim().toLowerCase() || 'primary';
    if (!rawBody || typeof rawBody !== 'string') return;
    _googleCatalogCache.set(key, { ts: Date.now(), rawBody });
}

function invalidateGoogleCatalogCache(email) {
    if (!email) {
        _googleCatalogCache.clear();
        return;
    }
    _googleCatalogCache.delete(String(email).trim().toLowerCase());
}

function getCachedGoogleCatalogResponse(email, mergeOptions = {}) {
    const key = String(email || 'primary').trim().toLowerCase() || 'primary';
    const entry = _googleCatalogCache.get(key);
    if (!entry || !entry.rawBody) return null;
    const ageMs = Date.now() - entry.ts;
    if (ageMs > GOOGLE_CATALOG_CACHE_TTL_MS) {
        _googleCatalogCache.delete(key);
        return null;
    }
    const merged = mergeModelCatalogResponse(entry.rawBody, mergeOptions);
    return {
        body: merged,
        stale: ageMs > GOOGLE_CATALOG_REVALIDATE_MS,
        ageMs,
    };
}

function seedModelCatalogFromDisk() {
    if (_catalogSeededFromDisk) return;
    _catalogSeededFromDisk = true;
    if (process.env.ANTIGRAVITY_TEST === '1' || process.env.NODE_TEST_CONTEXT) return;
    try {
        const home = process.env.REAL_HOME || os.homedir();
        const cachePath = path.join(home, '.gemini', 'antigravity', 'cached_available_models.json');
        if (!fs.existsSync(cachePath)) return;
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object') {
            updateModelCatalogCache(parsed.models, parsed, { skipLegacyOrchestrator: true });
        }
    } catch (_) {}
}

function sanitizeSortsList(sorts, modelsMap) {
    if (!Array.isArray(sorts)) return [];
    const hasEnabledPaid = Object.entries(modelsMap || _knownModelCatalog || {}).some(([id, m]) => {
        if (isDisabledCatalogModel(id, m)) return false;
        const low = id.toLowerCase();
        return low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon');
    });
    const enabledFamilies = new Set();
    for (const [id, m] of Object.entries(modelsMap || _knownModelCatalog || {})) {
        if (!isDisabledCatalogModel(id, m)) enabledFamilies.add(getModelFamilyPrefix(id));
    }
    return sorts.map((sort) => {
        if (!sort || !Array.isArray(sort.groups)) return sort;
        const groups = sort.groups.map((grp) => {
            if (!grp || !Array.isArray(grp.modelIds)) return grp;
            const seen = new Set();
            const cleanIds = [];
            for (const mid of grp.modelIds) {
                const s = String(mid || '');
                if (!s || seen.has(s)) continue;
                const isDis = s.toLowerCase().endsWith('-disabled');
                if (isDis && (hasEnabledPaid || enabledFamilies.has(getModelFamilyPrefix(s)))) continue;
                seen.add(s);
                cleanIds.push(s);
            }
            return { ...grp, modelIds: cleanIds };
        }).filter((g) => !Array.isArray(g.modelIds) || g.modelIds.length > 0);
        return { ...sort, groups };
    }).filter((s) => !Array.isArray(s.groups) || s.groups.length > 0);
}

function buildRecommendedSortIds(modelsMap) {
    const preferredOrder = [
        'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-neon-medium', 'gemini-4-neon-low',
        'gemini-4-carbon-medium', 'gemini-4-carbon-high', 'gemini-4-carbon-low',
        'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
        'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
        'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
    ];
    const ids = [];
    const seen = new Set();
    for (const k of preferredOrder) {
        if (modelsMap[k] && !isDisabledCatalogModel(k, modelsMap[k])) {
            seen.add(k);
            ids.push(k);
        }
    }
    for (const [k, v] of Object.entries(modelsMap)) {
        if (seen.has(k) || isDisabledCatalogModel(k, v)) continue;
        if (v && v.recommended !== false && !k.startsWith('tab_') && !k.includes('lite') && !k.includes('sonar')) {
            seen.add(k);
            ids.push(k);
        }
    }
    return ids;
}

function stripCatalogQuotaInfo(modelObj) {
    if (!modelObj || typeof modelObj !== 'object') return modelObj;
    if (!Object.prototype.hasOwnProperty.call(modelObj, 'quotaInfo')) return modelObj;
    const copy = { ...modelObj };
    delete copy.quotaInfo;
    return copy;
}

function isForeignPlaceholderModel(modelObj) {
    const ph = String(modelObj?.model || '');
    const m = ph.match(/^MODEL_PLACEHOLDER_M(\d+)$/i);
    if (!m) return false;
    const n = Number(m[1]);
    return n >= 1250 && n <= 1650;
}

function updateModelCatalogCache(modelsMap, fullCatalogObj = null, cacheOptions = {}) {
    if (!modelsMap || typeof modelsMap !== 'object' || Array.isArray(modelsMap)) return;
    let addedPaid = false;
    const skipLegacyOrch = Boolean(cacheOptions.skipLegacyOrchestrator);
    for (const [k, v] of Object.entries(modelsMap)) {
        if (!v || typeof v !== 'object' || isDisabledCatalogModel(k, v)) continue;
        if (isForeignPlaceholderModel(v)) continue;
        if (skipLegacyOrch && isDeadLegacyOrchestratorVariant(k)) continue;
        const prev = _knownModelCatalog[k];
        if (!prev || (!v.disabled && prev.disabled) || (v.recommended && !prev.recommended) || Object.prototype.hasOwnProperty.call(prev, 'quotaInfo')) {
            _knownModelCatalog[k] = stripCatalogQuotaInfo(v);
        }
        const low = k.toLowerCase();
        if (low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon')) {
            addedPaid = true;
        }
    }
    if (fullCatalogObj && typeof fullCatalogObj === 'object') {
        const metaKeys = [
            'defaultAgentModelId', 'commandModelIds', 'imageGenerationModelIds',
            'mqueryModelIds', 'webSearchModelIds', 'commitMessageModelIds',
            'audioTranscriptionModelIds', 'experimentIds', 'tieredModelIds', 'groupedModels'
        ];
        const hasDisabledSort = Array.isArray(fullCatalogObj.agentModelSorts) && fullCatalogObj.agentModelSorts.some((s) =>
            Array.isArray(s?.groups) && s.groups.some((g) =>
                Array.isArray(g?.modelIds) && g.modelIds.some((id) => String(id).toLowerCase().endsWith('-disabled'))
            )
        );
        if (Array.isArray(fullCatalogObj.agentModelSorts) && fullCatalogObj.agentModelSorts.length > 0 && (!hasDisabledSort || _knownModelSorts.length === 0)) {
            const cleanedSorts = sanitizeSortsList(fullCatalogObj.agentModelSorts, _knownModelCatalog);
            const hasRecIds = cleanedSorts.some((s) => String(s?.displayName || '').toLowerCase() === 'recommended' && Array.isArray(s?.groups) && s.groups.some((g) => (g.modelIds || []).length > 0));
            if (hasRecIds && (!hasDisabledSort || addedPaid || _knownModelSorts.length === 0)) {
                _knownModelSorts = cleanedSorts;
            }
        }
        for (const mk of metaKeys) {
            if (fullCatalogObj[mk] !== undefined && (!_knownCatalogMeta[mk] || !hasDisabledSort || addedPaid)) {
                _knownCatalogMeta[mk] = fullCatalogObj[mk];
            }
        }
    }
}

function recordProviderCatalogModels(providerKey, modelsMap) {
    if (!providerKey || !modelsMap || typeof modelsMap !== 'object') return;
    const saved = {};
    for (const [k, v] of Object.entries(modelsMap)) {
        if (!v || typeof v !== 'object' || isDisabledCatalogModel(k, v)) continue;
        if (v.recommended === false && !isForeignPlaceholderModel(v)) continue;
        saved[k] = stripCatalogQuotaInfo(v);
    }
    if (Object.keys(saved).length > 0) {
        _cachedProviderModels.set(String(providerKey).toLowerCase(), saved);
    }
}

function collectUsedPlaceholders(modelsMap) {
    const used = new Set();
    for (const v of Object.values(modelsMap || {})) {
        const ph = String(v?.model || '');
        if (ph) used.add(ph);
    }
    return used;
}

function addHiddenModelMap(targetModels, usedPlaceholders, sourceMap, options = {}) {
    if (!targetModels || !sourceMap || typeof sourceMap !== 'object') return false;
    let added = false;
    const skipLegacyOrch = Boolean(options.skipLegacyOrchestrator);
    for (const [k, v] of Object.entries(sourceMap)) {
        if (!v || typeof v !== 'object' || isDisabledCatalogModel(k, v)) continue;
        if (skipLegacyOrch && isDeadLegacyOrchestratorVariant(k)) continue;
        if (targetModels[k]) continue;
        const ph = String(v.model || '');
        if (ph && usedPlaceholders.has(ph)) continue;
        targetModels[k] = { ...stripCatalogQuotaInfo(v), recommended: false };
        if (ph) usedPlaceholders.add(ph);
        added = true;
    }
    return added;
}

function buildSyncModelsForAccount(acc) {
    if (!acc || typeof acc !== 'object') return null;
    const prov = getAccountProvider(acc);
    if (prov === 'codex_oauth' || prov === 'openai_api_key') {
        if (!isAddonPatchEnabled('codex')) return null;
        try {
            const codexRouter = require('./codex_router.js');
            if (typeof codexRouter.buildCodexCatalogSync === 'function') {
                return codexRouter.buildCodexCatalogSync(prov, acc)?.models || null;
            }
        } catch (_) {}
        return null;
    }
    if (prov === 'gemini_api_key') {
        if (!isAddonPatchEnabled('gemini_key')) return null;
        try {
            const byok = require('./gemini_byok.js');
            const cleanSlugs = Array.isArray(acc.available_models)
                ? acc.available_models.filter((id) => id && !byok.NON_CHAT_GEMINI_SLUG_RE.test(id))
                : [];
            if (cleanSlugs.length > 0) {
                return byok.buildModelCatalogFromDeveloperModels(
                    cleanSlugs.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })),
                    acc
                )?.models || null;
            }
        } catch (_) {}
        return null;
    }
    if (prov === 'custom_endpoint') {
        if (!isAddonPatchEnabled('models')) return null;
        try {
            const epRouter = require('./custom_endpoint_router.js');
            return epRouter.buildCustomEndpointCatalog(acc)?.models || null;
        } catch (_) {}
        return null;
    }
    return null;
}

/**
 * Retains models from inactive providers/tiers in `catalog.models` with
 * `recommended: false` (never modifying `agentModelSorts` or `groupedModels`),
 * so Language Server never throws `unknown model key ...: model not found` for
 * concurrent chats or subagents when switching accounts/providers.
 */
function injectCrossProviderHiddenModels(catalogObj, activeAccount = null, accountsSnapshot = null) {
    if (!catalogObj || typeof catalogObj !== 'object') return false;
    if (!catalogObj.models || typeof catalogObj.models !== 'object' || Array.isArray(catalogObj.models)) {
        return false;
    }
    seedModelCatalogFromDisk();
    const activeProv = activeAccount ? getAccountProvider(activeAccount) : 'google_oauth';
    const activeKey = activeAccount?.email ? `${activeProv}:${String(activeAccount.email).toLowerCase()}` : '';
    const usedPlaceholders = collectUsedPlaceholders(catalogObj.models);
    let modified = false;

    if (activeProv !== 'google_oauth') {
        if (addHiddenModelMap(catalogObj.models, usedPlaceholders, _knownModelCatalog, { skipLegacyOrchestrator: true })) {
            modified = true;
        }
    }

    for (const [pkey, pmodels] of _cachedProviderModels.entries()) {
        if (activeKey && pkey === activeKey) continue;
        if (addHiddenModelMap(catalogObj.models, usedPlaceholders, pmodels)) {
            modified = true;
        }
    }

    if (accountsSnapshot && typeof accountsSnapshot === 'object') {
        for (const acc of Object.values(accountsSnapshot)) {
            if (!acc || typeof acc !== 'object') continue;
            const prov = getAccountProvider(acc);
            if (prov === 'google_oauth') continue;
            const pkey = `${prov}:${String(acc.email || '').toLowerCase()}`;
            if (activeKey && pkey === activeKey) continue;
            if (_cachedProviderModels.has(pkey)) continue;
            const builtModels = buildSyncModelsForAccount(acc);
            if (builtModels) {
                recordProviderCatalogModels(pkey, builtModels);
                if (addHiddenModelMap(catalogObj.models, usedPlaceholders, builtModels)) {
                    modified = true;
                }
            }
        }
    }
    return modified;
}

function mergeModelCatalogResponse(rawBody, mergeOptions = {}) {
    try {
        seedModelCatalogFromDisk();
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== 'object' || !parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) {
            return rawBody;
        }
        const isFallback = Boolean(mergeOptions.isFallback);
        const upstreamHasLegacyOrch = Object.keys(parsed.models).some((id) => isDeadLegacyOrchestratorVariant(id) && !isDisabledCatalogModel(id, parsed.models[id]));
        const isPaidAccount = mergeOptions.isPaidAccount === true || (mergeOptions.isPaidAccount !== false && Object.keys(_knownModelCatalog).some((id) => {
            const low = id.toLowerCase();
            return (low.includes('5-5') || low.includes('gemini-4-neon') || low.includes('gemini-4-carbon')) && parsed.models[id] && !isDisabledCatalogModel(id, parsed.models[id]);
        }));
        if (!isFallback && isPaidAccount && !upstreamHasLegacyOrch) {
            for (const ck of Object.keys(_knownModelCatalog)) {
                if (isDeadLegacyOrchestratorVariant(ck)) delete _knownModelCatalog[ck];
            }
        }
        updateModelCatalogCache(parsed.models, parsed, { skipLegacyOrchestrator: !upstreamHasLegacyOrch });
        let modified = false;

        const enabledFamilies = new Set();
        for (const [k, v] of Object.entries(_knownModelCatalog)) {
            if (!isDisabledCatalogModel(k, v)) enabledFamilies.add(getModelFamilyPrefix(k));
        }
        const hasAnyCachedEnabled = Object.keys(_knownModelCatalog).length > 0;

        for (const [k, v] of Object.entries(parsed.models)) {
            if (isDisabledCatalogModel(k, v) && (isPaidAccount || isFallback || hasAnyCachedEnabled || enabledFamilies.has(getModelFamilyPrefix(k)))) {
                delete parsed.models[k];
                modified = true;
            }
        }

        const promoteCached = isFallback || isPaidAccount;
        for (const [k, v] of Object.entries(_knownModelCatalog)) {
            if (isDeadLegacyOrchestratorVariant(k) && !upstreamHasLegacyOrch) continue;
            if (!parsed.models[k] && !isDisabledCatalogModel(k, v)) {
                const cleanCached = stripCatalogQuotaInfo(v);
                parsed.models[k] = { ...cleanCached, recommended: promoteCached ? (cleanCached.recommended !== undefined ? cleanCached.recommended : true) : false };
                modified = true;
            }
        }

        const hasOrchestratorTrigger = Boolean(
            (parsed.models['gemini-pro-orchestrator'] && !isDisabledCatalogModel('gemini-pro-orchestrator', parsed.models['gemini-pro-orchestrator'])) ||
            (parsed.models['gemini-pro-coordinator'] && !isDisabledCatalogModel('gemini-pro-coordinator', parsed.models['gemini-pro-coordinator']))
        );
        const allowOrchestratorTrigger = Boolean(isPaidAccount && hasOrchestratorCapablePaidModel(parsed.models));
        if (allowOrchestratorTrigger && !hasOrchestratorTrigger) {
            parsed.models['gemini-pro-orchestrator'] = buildCanonicalOrchestratorModel(parsed.models);
            modified = true;
        }

        for (const [mk, mv] of Object.entries(_knownCatalogMeta)) {
            if (parsed[mk] === undefined && mv !== undefined) {
                parsed[mk] = mv;
                modified = true;
            }
        }

        const rawSorts = Array.isArray(parsed.agentModelSorts) ? parsed.agentModelSorts : [];
        if (isFallback || isPaidAccount || rawSorts.length === 0) {
            const existingSorts = sanitizeSortsList(rawSorts, parsed.models);
            const cachedSorts = sanitizeSortsList(_knownModelSorts, parsed.models);
            let nextSorts = existingSorts.length > 0 ? existingSorts : cachedSorts;

            const recExisting = nextSorts.find((s) => String(s?.displayName || '').toLowerCase() === 'recommended');
            const recCached = cachedSorts.find((s) => String(s?.displayName || '').toLowerCase() === 'recommended');
            const desiredRecIds = recCached?.groups?.[0]?.modelIds?.length
                ? recCached.groups[0].modelIds.filter((id) => parsed.models[id] && !isDisabledCatalogModel(id, parsed.models[id]))
                : buildRecommendedSortIds(parsed.models);

            if (!recExisting && desiredRecIds.length > 0) {
                nextSorts = [{ displayName: 'Recommended', groups: [{ modelIds: desiredRecIds }] }, ...nextSorts];
                modified = true;
            } else if (recExisting && Array.isArray(recExisting.groups) && recExisting.groups[0] && Array.isArray(recExisting.groups[0].modelIds)) {
                const curIds = recExisting.groups[0].modelIds;
                const curSet = new Set(curIds);
                if (allowOrchestratorTrigger && parsed.models['gemini-pro-orchestrator'] && !curSet.has('gemini-pro-orchestrator') && !curSet.has('gemini-pro-coordinator')) {
                    curIds.unshift('gemini-pro-orchestrator');
                    curSet.add('gemini-pro-orchestrator');
                    modified = true;
                }
                for (const id of desiredRecIds) {
                    if (!curSet.has(id) && parsed.models[id] && !isDisabledCatalogModel(id, parsed.models[id])) {
                        curIds.push(id);
                        curSet.add(id);
                        modified = true;
                    }
                }
            }

            if (JSON.stringify(parsed.agentModelSorts || []) !== JSON.stringify(nextSorts)) {
                parsed.agentModelSorts = nextSorts;
                modified = true;
            }
        }

        if (injectCrossProviderHiddenModels(parsed, mergeOptions.activeAccount || null, mergeOptions.accountsSnapshot || null)) {
            modified = true;
        }

        return modified ? JSON.stringify(parsed) : rawBody;
    } catch (_) {
        return rawBody;
    }
}

module.exports = {
    resetModelCatalogCacheForTest,
    recordGoogleCatalogResponse,
    invalidateGoogleCatalogCache,
    getCachedGoogleCatalogResponse,
    seedModelCatalogFromDisk,
    updateModelCatalogCache,
    recordProviderCatalogModels,
    injectCrossProviderHiddenModels,
    mergeModelCatalogResponse,
    isDisabledCatalogModel,
    isDeadLegacyOrchestratorVariant,
    hasOrchestratorCapablePaidModel,
    sanitizeSortsList,
    buildRecommendedSortIds,
};
