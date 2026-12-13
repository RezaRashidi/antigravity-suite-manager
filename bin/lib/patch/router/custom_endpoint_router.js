// Multi-Account Router adapter for URL-fetched Custom Model Endpoints (provider === 'custom_endpoint').
const fs = require('fs');
const path = require('path');
const { getAccountProvider } = require('./accounts.js');
const { resolveEffectiveContextWindow } = require('./context_limits.js');
const { logTraffic } = require('./bindings.js');
const { recordStreamStart, recordStreamUsageChunk, recordStreamEnd } = require('./usage_live.js');

function resolveModelProxyPath(relPath) {
    const candidates = [
        path.join(__dirname, '..', 'modelPatch', relPath),
        path.join(__dirname, '..', '..', '..', '..', 'vendor', 'antigravity-model-proxy', 'dist', relPath),
    ];
    for (const p of candidates) {
        try {
            if (fs.existsSync(p)) return p;
        } catch (_) {}
    }
    throw new Error(`Missing modelProxy module: ${relPath}`);
}

function normalizeCustomEndpointSlug(raw) {
    return String(raw || '')
        .trim()
        .replace(/^models\//, '')
        .toLowerCase();
}

function getEndpointModelsList(account) {
    if (!account || getAccountProvider(account) !== 'custom_endpoint') return [];
    const disc = Array.isArray(account.discovered_models) ? account.discovered_models : [];
    if (disc.length > 0) {
        return disc
            .filter((m) => m && m.id && m.enabled !== false)
            .map((m) => {
                const id = String(m.id).replace(/^models\//, '').trim();
                const nativeCw = Number(m.contextWindow || 0) || 128000;
                return {
                    id,
                    displayName: String(m.displayName || m.id || '').trim(),
                    contextWindow: resolveEffectiveContextWindow(account, id, nativeCw),
                    maxOutputTokens: Number(m.maxOutputTokens || 16384) || 16384,
                    supportsThinking: Boolean(m.supportsThinking),
                    supportsVision: m.supportsVision !== false,
                };
            });
    }
    const avail = Array.isArray(account.available_models) ? account.available_models : [];
    return avail
        .map((id) => String(id || '').replace(/^models\//, '').trim())
        .filter(Boolean)
        .map((id) => ({
            id,
            displayName: id,
            contextWindow: resolveEffectiveContextWindow(account, id, 128000),
            maxOutputTokens: 16384,
            supportsThinking: /(?:reason|think|r1|o[134]|opus|sonnet-4|gpt-5|gpt-6)/i.test(id),
            supportsVision: true,
        }));
}

const CUSTOM_PLACEHOLDER_MIN = 1250;
const CUSTOM_PLACEHOLDER_MAX = 1449;
const CUSTOM_MIME_TYPES = {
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
};
const CUSTOM_IMAGE_MIME_TYPES = {
    'image/png': true,
    'image/jpeg': true,
    'image/webp': true,
    'image/gif': true,
};

function makeCustomUiKey(modelId) {
    return `custom-${String(modelId || '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()}`;
}

function getIndexedEndpointModels(account) {
    const capacity = CUSTOM_PLACEHOLDER_MAX - CUSTOM_PLACEHOLDER_MIN + 1;
    const modelsList = getEndpointModelsList(account).slice(0, capacity);
    const usedKeys = new Set();
    return modelsList.map((m, idx) => {
        const baseKey = makeCustomUiKey(m.id);
        let uiKey = baseKey;
        if (usedKeys.has(uiKey)) {
            let n = 2;
            while (usedKeys.has(`${baseKey}--${n}`)) n++;
            uiKey = `${baseKey}--${n}`;
        }
        usedKeys.add(uiKey);
        return {
            model: m,
            uiKey,
            placeholder: `MODEL_PLACEHOLDER_M${CUSTOM_PLACEHOLDER_MIN + idx}`,
        };
    });
}

function buildCustomEndpointCatalog(account) {
    const indexed = getIndexedEndpointModels(account);
    const models = {};
    const groupedModels = {};
    const sortedModelIds = [];

    indexed.forEach(({ model: m, uiKey, placeholder }) => {
        const supportedMimeTypes = m.supportsVision
            ? { ...CUSTOM_MIME_TYPES, ...CUSTOM_IMAGE_MIME_TYPES }
            : { ...CUSTOM_MIME_TYPES };
        models[uiKey] = {
            displayName: m.displayName || m.id,
            model: placeholder,
            maxTokens: m.contextWindow || 128000,
            maxOutputTokens: m.maxOutputTokens || 16384,
            supportsImages: m.supportsVision !== false,
            supportsThinking: Boolean(m.supportsThinking),
            supportsVideo: false,
            recommended: true,
            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
            tokenizerType: 'LLAMA_WITH_SPECIAL',
            supportedMimeTypes,
            quotaInfo: { remainingFraction: 1 },
        };
        sortedModelIds.push(uiKey);
    });

    const defaultId = sortedModelIds[0] || '';
    const defaultConst = defaultId && models[defaultId] ? models[defaultId].model : '';
    return {
        models,
        groupedModels,
        defaultAgentModelId: defaultId || undefined,
        agentModelSorts: sortedModelIds.length ? [{ displayName: 'Recommended', groups: [{ modelIds: sortedModelIds }] }] : [],
        defaultOverrideModelConfig: defaultConst ? { modelOrAlias: { model: defaultConst } } : undefined,
        deprecatedModelIds: {},
    };
}

function resolveModelFromCustomEndpoint(requestedModel, account) {
    const raw = String(requestedModel || '').trim();
    const reqClean = normalizeCustomEndpointSlug(raw);
    const indexed = getIndexedEndpointModels(account);
    if (!indexed.length) return null;
    if (!raw) return indexed[0].model;

    // 1. Check scoped placeholder index (MODEL_PLACEHOLDER_M1250..M1449)
    const phMatch = raw.match(/^MODEL_PLACEHOLDER_M(\d+)$/i);
    if (phMatch) {
        const phNum = Number(phMatch[1]);
        const idx = phNum - CUSTOM_PLACEHOLDER_MIN;
        if (phNum >= CUSTOM_PLACEHOLDER_MIN && phNum <= CUSTOM_PLACEHOLDER_MAX && idx >= 0 && idx < indexed.length) {
            return indexed[idx].model;
        }
        return null;
    }
    // 2. Direct model id match first (disambiguates collisions like a/b vs a-b)
    for (const entry of indexed) {
        if (entry.model.id.toLowerCase() === reqClean) return entry.model;
    }
    // 3. Unique custom UI key or displayName match
    for (const entry of indexed) {
        const dispLow = String(entry.model.displayName || '').trim().toLowerCase();
        if (entry.uiKey === reqClean || (dispLow && dispLow === reqClean)) {
            return entry.model;
        }
    }
    return null;
}

async function forwardCustomEndpointRequest(req, res, bodyStr, options = {}) {
    const account = options.account;
    const isStream = Boolean(options.isStream);
    let parsedBody = {};
    try {
        parsedBody = bodyStr ? JSON.parse(bodyStr) : {};
    } catch (_) {
        parsedBody = {};
    }
    const innerBody = (parsedBody && typeof parsedBody.request === 'object' && parsedBody.request) ? parsedBody.request : parsedBody;
    const reqModel = String(options.model || parsedBody.model || innerBody.model || '').trim();
    const targetModel = resolveModelFromCustomEndpoint(reqModel, account);
    if (!targetModel) {
        const availHint = getEndpointModelsList(account).slice(0, 6).map((m) => m.id).join(', ');
        if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            error: {
                message: availHint
                    ? `Model "${reqModel || 'default'}" not found on Custom Endpoint "${account.label || account.email}". Enabled: ${availHint}`
                    : 'No enabled models configured for this Custom Endpoint account.',
            },
        }));
        return;
    }

    const { runCustomModelRequest } = require(resolveModelProxyPath(path.join('proxy', 'customRequest.js')));
    let resolveFileData = null;
    try {
        ({ resolveFileData } = require(resolveModelProxyPath(path.join('proxy', 'googleUpstream.js'))));
    } catch (_) {}
    const modelDescriptor = {
        name: `models/${targetModel.id}`,
        displayName: targetModel.displayName || targetModel.id,
        externalModelName: targetModel.id,
        provider: String(account.provider_preset || 'custom').trim() || 'custom',
        apiFormat: String(account.api_format || 'openai').trim() || 'openai',
        apiUrl: String(account.base_url || account.api_url || '').trim(),
        apiKey: String(account.api_key || 'none').trim() || 'none',
        customHeaders: (account.custom_headers && typeof account.custom_headers === 'object') ? account.custom_headers : {},
        allowUnauthorized: Boolean(account.allow_unauthorized),
        contextWindow: targetModel.contextWindow || 128000,
        maxOutputTokens: targetModel.maxOutputTokens || 16384,
        supportsThinking: Boolean(targetModel.supportsThinking),
        supportsVision: targetModel.supportsVision !== false,
        enabled: true,
    };
    const cloudEnvelope = Boolean(parsedBody && typeof parsedBody.request === 'object');
    const cascadeId = String(options.cascadeId || '').trim();
    const usageMeta = {
        account: String(account.email || '').trim(),
        provider: 'custom_endpoint',
        model: targetModel.id,
    };
    try { recordStreamStart(cascadeId, targetModel.id, usageMeta); } catch (_) {}
    logTraffic(`[CUSTOM_ENDPOINT] [${account.email}] req=${reqModel || 'default'} -> model=${modelDescriptor.externalModelName} (${modelDescriptor.apiFormat})`);
    if (typeof resolveFileData === 'function' && innerBody && Array.isArray(innerBody.contents)) {
        try { await resolveFileData(innerBody, {}); } catch (_) {}
    }
    try {
        await runCustomModelRequest(res, modelDescriptor, innerBody, isStream, [modelDescriptor], cloudEnvelope, {
            onUsageChunk: (chunkStr) => {
                try { recordStreamUsageChunk(cascadeId, chunkStr, targetModel.id, usageMeta); } catch (_) {}
            },
        });
    } finally {
        try { recordStreamEnd(cascadeId, usageMeta); } catch (_) {}
    }
}

module.exports = {
    getEndpointModelsList,
    buildCustomEndpointCatalog,
    resolveModelFromCustomEndpoint,
    forwardCustomEndpointRequest,
};
