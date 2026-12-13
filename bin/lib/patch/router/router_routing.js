'use strict';
/**
 * Background utility classification, cascade ID extraction, token resolution, and non-Google provider dispatch.
 */
const { getBindings, getActiveAccountEmail, logTraffic, requireParentCompat } = require('./bindings.js');
const {
    loadAllAccounts,
    isAccountHealthy,
    doesAccountHaveQuota,
    getAccountProvider,
    resolveEffectiveBackgroundConfig,
} = require('./accounts.js');
const { refreshGoogleToken } = require('./oauth.js');
const { getProxyAgent } = require('./proxy_agent.js');
const { recordProviderCatalogModels, injectCrossProviderHiddenModels } = require('./catalog_preserve.js');
const { routerState } = require('./router_watchdog.js');

function isInternalBackgroundModel(modelName) {
    const m = String(modelName || '').trim().toLowerCase();
    if (!m) return false;
    return m === 'gemini-3.5-flash-lite' ||
        m === 'gemini-3.1-flash-lite' ||
        m === 'gemini-2.5-flash-lite' ||
        m === 'gemini-4-hydrogen-sonar' ||
        m.startsWith('tab_');
}

const UTILITY_SYSTEM_RE = /(?:conversation\s+title\s+generator|short\s+conversation\s+title|chapter\s+title|generate\s+(?:a\s+)?worktree\s+name|informative\s+commit\s+message|(?:generate|create|write)\s+(?:a\s+)?(?:concise|short|brief)\s+(?:conversation\s+|chat\s+)?title|title\s+for\s+this\s+(?:conversation|chat|session|thread)|name\s+this\s+(?:conversation|chat)|summarize\s+(?:the\s+|this\s+)?(?:conversation|chat|context)|write\s+a\s+(?:short\s+)?commit\s+message|inline\s+(?:autocomplete|completion))/i;
const UTILITY_USER_PROMPT_RE = /^\s*(?:please\s+)?(?:(?:generate|create|write)\s+(?:a\s+)?(?:concise|short|brief)\s+(?:conversation\s+|chat\s+)?title|title\s+for\s+this\s+(?:conversation|chat|session|thread)|name\s+this\s+(?:conversation|chat)|summarize\s+(?:the\s+|this\s+)?(?:conversation|chat|context)|generate\s+(?:a\s+)?worktree\s+name|write\s+a\s+(?:short\s+|informative\s+)?commit\s+message)/i;

function classifyUtilityRequest(modelName, bodyStr = '', parsedBody = null) {
    if (isInternalBackgroundModel(modelName)) return true;
    const raw = typeof bodyStr === 'string' ? bodyStr : '';
    if (!raw || raw.length > 131072) return false;
    let obj = parsedBody;
    if (!obj) {
        try { obj = JSON.parse(raw); } catch (_) { return false; }
    }
    const inner = (obj && typeof obj.request === 'object' && obj.request) ? obj.request : obj;
    if (!inner || typeof inner !== 'object') return false;
    if (Array.isArray(inner.tools) && inner.tools.length > 0) return false;
    const sysTxt = extractSystemInstructionText(obj, '');
    if (UTILITY_SYSTEM_RE.test(sysTxt)) return true;
    const contents = Array.isArray(inner.contents) ? inner.contents : [];
    if (contents.length > 0 && contents.length <= 2) {
        const tailText = contents
            .flatMap((c) => (Array.isArray(c?.parts) ? c.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')) : []))
            .join('\n')
            .slice(0, 600);
        if (UTILITY_USER_PROMPT_RE.test(tailText)) return true;
    }
    return false;
}

function pickBestGoogleUtilityAccount(accountsSnapshot, preferredAccountId = '') {
    const all = Object.values(accountsSnapshot || {}).filter((a) => a && getAccountProvider(a) === 'google_oauth');
    const pref = String(preferredAccountId || '').trim().toLowerCase();
    if (pref) {
        const match = all.find((a) => String(a.email || '').toLowerCase() === pref && isAccountHealthy(a, accountsSnapshot));
        if (match) return match;
    }
    const healthy = all.filter((a) => isAccountHealthy(a, accountsSnapshot));
    if (!healthy.length) return null;
    const isFree = (a) => {
        const tt = String(a.tier_type || a.tier || '').toLowerCase();
        return tt === 'free' || tt === 'free pro';
    };
    return healthy.find((a) => isFree(a) && doesAccountHaveQuota(a, 'gemini-2.5-flash-lite').ok)
        || healthy.find((a) => doesAccountHaveQuota(a, 'gemini-2.5-flash-lite').ok)
        || healthy.find(isFree)
        || healthy[0];
}

function resolveBackgroundRoute({ requestedModel = '', bodyStr = '', parsedBody = null, activeAccount = null, accountsSnapshot = {}, policy = null } = {}) {
    if (!activeAccount) return null;
    const activeProv = getAccountProvider(activeAccount);
    if (activeProv === 'google_oauth') return null;
    if (!classifyUtilityRequest(requestedModel, bodyStr, parsedBody)) return null;

    const cfg = resolveEffectiveBackgroundConfig(activeAccount, policy);
    if (cfg.mode === 'active') return null;

    if (cfg.mode === 'google') {
        const googleAcc = pickBestGoogleUtilityAccount(accountsSnapshot, cfg.accountId);
        if (!googleAcc) return null;
        const reqLower = String(requestedModel || '').toLowerCase();
        const rawCustom = String(cfg.modelId || '').trim();
        const googleModelOverride = rawCustom.toLowerCase().startsWith('gemini-') ? rawCustom : '';
        const nextModel = reqLower.startsWith('tab_')
            ? requestedModel
            : (googleModelOverride || (isInternalBackgroundModel(requestedModel) ? requestedModel : 'gemini-2.5-flash-lite'));
        return {
            account: googleAcc,
            provider: 'google_oauth',
            model: nextModel,
            bodyModelOverride: nextModel,
            mode: 'google',
        };
    }

    if (cfg.mode === 'custom') {
        const targetId = String(cfg.accountId || '').trim().toLowerCase();
        const chosenAcc = targetId ? accountsSnapshot[targetId] : activeAccount;
        if (chosenAcc && isAccountHealthy(chosenAcc, accountsSnapshot)) {
            const chosenProv = getAccountProvider(chosenAcc);
            let nextModel = cfg.modelId || requestedModel;
            if (chosenProv === 'google_oauth' && (!nextModel || /^MODEL_PLACEHOLDER_M\d+$/i.test(nextModel) || !nextModel.toLowerCase().startsWith('gemini-'))) {
                nextModel = 'gemini-2.5-flash-lite';
            }
            return {
                account: chosenAcc,
                provider: chosenProv,
                model: nextModel || requestedModel,
                bodyModelOverride: chosenProv === 'google_oauth' ? nextModel : null,
                mode: 'custom',
            };
        }
        const fbGoogle = pickBestGoogleUtilityAccount(accountsSnapshot, '');
        if (fbGoogle) {
            return {
                account: fbGoogle,
                provider: 'google_oauth',
                model: 'gemini-2.5-flash-lite',
                bodyModelOverride: 'gemini-2.5-flash-lite',
                mode: 'google_fallback',
            };
        }
    }
    return null;
}

function rewriteRequestModelInBody(rawBodyStr, nextModel) {
    if (!nextModel || typeof rawBodyStr !== 'string') return rawBodyStr;
    try {
        const parsed = JSON.parse(rawBodyStr);
        if (parsed && typeof parsed === 'object') {
            parsed.model = nextModel;
            return JSON.stringify(parsed);
        }
    } catch (_) {}
    return rawBodyStr.replace(/("(?:model|modelName|model_name)"\s*:\s*")([^"]+)(")/, (_, p1, _m, p3) => `${p1}${nextModel}${p3}`);
}

function extractRateLimitResetTime(rawText = '') {
    try {
        const parsed = JSON.parse(String(rawText || ''));
        const details = parsed?.error?.details || parsed?.details || [];
        for (const d of details) {
            const ts = d?.metadata?.quotaResetTimeStamp || d?.metadata?.resetTime;
            if (ts) return String(ts);
        }
    } catch (_) {}
    const m = String(rawText || '').match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/);
    return m ? m[0] : '';
}

function extractSystemInstructionText(parsed, bodyStr) {
    try {
        const si = parsed?.request?.systemInstruction || parsed?.systemInstruction;
        if (typeof si === 'string') return si;
        if (Array.isArray(si?.parts)) {
            return si.parts.map(p => (typeof p?.text === 'string' ? p.text : '')).join('\n');
        }
        if (si && typeof si === 'object') return JSON.stringify(si);
    } catch (_) {}
    return bodyStr ? bodyStr.slice(0, 32768) : '';
}

function extractCascadeId(bodyStr, bindings = {}, lastCascadeId = null) {
    if (!bodyStr || typeof bodyStr !== 'string') return { cascadeId: null, source: 'none' };
    let parsed = null;
    try {
        parsed = JSON.parse(bodyStr);
        const direct = parsed.cascadeId || parsed.conversationId || parsed.cascade_id || parsed.conversation_id;
        if (direct && typeof direct === 'string') return { cascadeId: direct, source: 'explicit' };
    } catch (_) {
        const match = bodyStr.match(/"(?:cascadeId|conversationId|cascade_id|conversation_id)":\s*"([a-zA-Z0-9_\-]+)"/);
        if (match) return { cascadeId: match[1], source: 'explicit' };
    }

    const sysText = extractSystemInstructionText(parsed, bodyStr);
    const artMatch = sysText.match(/Artifact Directory Path:\s*[^\n"]*?[\\/]brain[\\/]([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    if (artMatch && artMatch[1]) {
        return { cascadeId: artMatch[1], source: 'artifact_dir' };
    }

    const traj = parsed?.trajectoryId || parsed?.trajectory_id || (() => {
        const tm = bodyStr.match(/"(?:trajectoryId|trajectory_id)":\s*"([a-zA-Z0-9_\-]+)"/);
        return tm ? tm[1] : null;
    })();
    if (traj && bindings && bindings[traj]) {
        return { cascadeId: traj, source: 'binding' };
    }

    if (bindings && typeof bindings === 'object') {
        const matched = [];
        for (const bid of Object.keys(bindings)) {
            if (!bid.startsWith('__') && bid !== 'default' && bid.length >= 8 && bodyStr.includes(bid)) {
                matched.push(bid);
            }
        }
        if (matched.length === 1) {
            return { cascadeId: matched[0], source: 'binding' };
        }
        if (matched.length > 1) {
            matched.sort((a, b) => {
                const aLast = (lastCascadeId && a === lastCascadeId) ? 1 : 0;
                const bLast = (lastCascadeId && b === lastCascadeId) ? 1 : 0;
                if (aLast !== bLast) return bLast - aLast;
                const aSys = (sysText && sysText.includes(a)) ? 1 : 0;
                const bSys = (sysText && sysText.includes(b)) ? 1 : 0;
                if (aSys !== bSys) return bSys - aSys;
                const aTs = Date.parse(bindings[a]?.updated_at || '') || 0;
                const bTs = Date.parse(bindings[b]?.updated_at || '') || 0;
                if (aTs !== bTs) return bTs - aTs;
                return b.length - a.length;
            });
            return { cascadeId: matched[0], source: 'binding' };
        }
    }

    return { cascadeId: null, source: 'none' };
}

async function resolveTokenForAccount(email, forceRefresh = false) {
    if (!email) return null;
    const accounts = loadAllAccounts();
    let target = null;
    if (email === 'Primary (Native)') {
        target = Object.values(accounts).find(a => a.is_primary);
    } else {
        target = accounts[email.toLowerCase()];
    }
    if (!target) return null;
    const prov = getAccountProvider(target);
    if (prov === 'gemini_api_key' || prov === 'openai_api_key') {
        return target.api_key || null;
    }
    if (prov === 'custom_endpoint') {
        return target.api_key || 'custom-endpoint-local';
    }
    if (!target.token) return null;
    if (prov === 'codex_oauth') {
        return target.token.access_token || null;
    }
    const expiryMs = target.token.expiry ? new Date(target.token.expiry).getTime() : 0;
    if (forceRefresh || !expiryMs || expiryMs - Date.now() < 300000) return await refreshGoogleToken(target, forceRefresh);
    return target.token.access_token || null;
}

async function resolveTokenForCascade(cascadeId) {
    let email = cascadeId ? (getBindings()[cascadeId]?.email || null) : null;
    if (!email) email = getActiveAccountEmail(loadAllAccounts());
    return await resolveTokenForAccount(email);
}

async function handleNonGoogleProviderRequest(ctx) {
    const {
        req, res, resolvedAcc, resolvedProvider, isModelListRpc, isGen, isQuotaRpc,
        isUtilityReq, cascadeId, requestedModel, bodyStr, bindings, accountsSnapshot,
        reqClientTarget, useProxyAgent,
    } = ctx;
        if (isModelListRpc) {
            try {
                let catalogObj = null;
                if (resolvedProvider === 'codex_oauth' || resolvedProvider === 'openai_api_key') {
                    let accForCatalog = resolvedAcc;
                    if (resolvedProvider === 'codex_oauth' && !(accForCatalog.quotas && accForCatalog.quotas.length)) {
                        try {
                            const mar = require('./bindings.js').requireParentCompat('multi_account_router');
                            const list = typeof mar?.loadAllAccountsWithQuotasSync === 'function' ? mar.loadAllAccountsWithQuotasSync() : [];
                            const cached = list.find((a) => a?.email?.toLowerCase() === String(accForCatalog.email || '').toLowerCase());
                            if (cached?.quotas?.length) accForCatalog = cached;
                        } catch (_) {}
                    }
                    const needLiveQuota = resolvedProvider === 'codex_oauth' && !(accForCatalog.quotas && accForCatalog.quotas.length);
                    const [qRes, builtCat] = await Promise.all([
                        needLiveQuota
                            ? Promise.race([
                                require('./telemetry.js').fetchCodexAccountQuotas(accForCatalog, false),
                                new Promise((r) => setTimeout(() => r(null), 2600)),
                            ]).catch(() => null)
                            : Promise.resolve(null),
                        require('./codex_router.js').getCodexCatalogAsync(resolvedProvider, accForCatalog, {
                            agent: useProxyAgent ? getProxyAgent() : null,
                        }),
                    ]);
                    catalogObj = builtCat;
                    if (qRes?.buckets?.length) {
                        require('./telemetry.js').updateCodexAccountQuotasCache(accForCatalog.email, qRes.buckets, { plan: qRes.plan });
                    }
                    const effectiveBuckets = (Array.isArray(qRes?.buckets) && qRes.buckets.length)
                        ? qRes.buckets
                        : (Array.isArray(accForCatalog?.quotas) ? accForCatalog.quotas : []);
                    if (effectiveBuckets.length && catalogObj?.models) {
                        let minFrac = null;
                        let bestReset = '';
                        for (const b of effectiveBuckets) {
                            const f = typeof b?.fraction === 'number' ? b.fraction : (typeof b?.percent === 'number' ? b.percent / 100 : null);
                            if (typeof f === 'number' && Number.isFinite(f)) {
                                const cl = Math.max(0, Math.min(1, f));
                                if (minFrac === null || cl < minFrac) {
                                    minFrac = cl;
                                    bestReset = String(b.reset_time || b.resetTime || '').trim();
                                }
                            }
                        }
                        if (minFrac !== null) {
                            const qi = { remainingFraction: minFrac };
                            if (bestReset && !Number.isNaN(Date.parse(bestReset))) qi.resetTime = new Date(bestReset).toISOString();
                            for (const mCfg of Object.values(catalogObj.models)) {
                                if (mCfg && typeof mCfg === 'object') mCfg.quotaInfo = { ...qi };
                            }
                        }
                    }
                } else if (resolvedProvider === 'gemini_api_key') {
                    const byok = require('./gemini_byok.js');
                    const cacheKey = `${resolvedAcc.email}:${resolvedAcc.api_key ? resolvedAcc.api_key.slice(-6) : ''}`;
                    const cached = routerState.geminiKeyCatalogCache.get(cacheKey);
                    const applyFreshByokQuota = (cat) => {
                        if (!cat || typeof cat !== 'object' || !cat.models) return cat;
                        const qi = byok.pickGeminiByokQuotaInfo(resolvedAcc);
                        const modelsCopy = {};
                        for (const [k, v] of Object.entries(cat.models)) {
                            modelsCopy[k] = (v && typeof v === 'object') ? { ...v, quotaInfo: { ...qi } } : v;
                        }
                        return { ...cat, models: modelsCopy };
                    };
                    const cleanStoredSlugs = Array.isArray(resolvedAcc.available_models)
                        ? resolvedAcc.available_models.filter((id) => id && !byok.NON_CHAT_GEMINI_SLUG_RE.test(id))
                        : [];
                    if (cached && (Date.now() - cached.ts) < 300000) {
                        catalogObj = applyFreshByokQuota(cached.catalog);
                    } else if (cleanStoredSlugs.length > 0) {
                        catalogObj = byok.buildModelCatalogFromDeveloperModels(
                            cleanStoredSlugs.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })),
                            resolvedAcc
                        );
                        routerState.geminiKeyCatalogCache.set(cacheKey, { ts: Date.now(), catalog: catalogObj });
                        void byok.fetchDeveloperModels(resolvedAcc.api_key, {
                            baseUrl: resolvedAcc.base_url,
                            proxyAgent: useProxyAgent ? getProxyAgent() : null,
                            account: resolvedAcc,
                        }).then((disc) => {
                            if (disc?.ok && disc.catalog) {
                                byok.syncGeminiAccountModelsDisk(resolvedAcc, disc.models);
                                routerState.geminiKeyCatalogCache.set(cacheKey, { ts: Date.now(), catalog: disc.catalog });
                            }
                        }).catch(() => {});
                    } else {
                        const disc = await byok.fetchDeveloperModels(resolvedAcc.api_key, {
                            baseUrl: resolvedAcc.base_url,
                            proxyAgent: useProxyAgent ? getProxyAgent() : null,
                            timeoutMs: 3500,
                            account: resolvedAcc,
                        });
                        if (disc.ok && disc.catalog) {
                            byok.syncGeminiAccountModelsDisk(resolvedAcc, disc.models);
                            catalogObj = disc.catalog;
                            routerState.geminiKeyCatalogCache.set(cacheKey, { ts: Date.now(), catalog: catalogObj });
                        }
                    }
                } else if (resolvedProvider === 'custom_endpoint') {
                    catalogObj = require('./custom_endpoint_router.js').buildCustomEndpointCatalog(resolvedAcc);
                }
                if (catalogObj) {
                    const pkey = `${resolvedProvider}:${String(resolvedAcc.email || '').toLowerCase()}`;
                    recordProviderCatalogModels(pkey, catalogObj.models);
                    const responseCatalog = { ...catalogObj, models: { ...(catalogObj.models || {}) } };
                    injectCrossProviderHiddenModels(responseCatalog, resolvedAcc, accountsSnapshot);
                    logTraffic(`[PROVIDER_CATALOG] [${resolvedAcc.email}] (${resolvedProvider}) -> ${Object.keys(responseCatalog.models || {}).length} variants`);
                    const outBuf = Buffer.from(JSON.stringify(responseCatalog), 'utf8');
                    res.writeHead(200, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Content-Length': outBuf.length,
                        'X-Agy-Provider-Catalog': resolvedProvider,
                    });
                    res.end(outBuf);
                    return;
                }
                if (isModelListRpc) {
                    const emptyCatalog = { userTier: resolvedProvider, models: {}, deprecatedModelIds: {} };
                    injectCrossProviderHiddenModels(emptyCatalog, resolvedAcc, accountsSnapshot);
                    const outBuf = Buffer.from(JSON.stringify(emptyCatalog), 'utf8');
                    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': outBuf.length });
                    res.end(outBuf);
                    return;
                }
            } catch (_) {}
        }
        if (isGen) {
            const isStreamGen = req.url.includes('streamGenerateContent');
            if (resolvedProvider === 'gemini_api_key') {
                return await require('./gemini_byok.js').forwardDeveloperApiGenerate(req, res, bodyStr, {
                    account: resolvedAcc,
                    accountsMap: accountsSnapshot,
                    model: requestedModel,
                    cascadeId,
                    isStream: isStreamGen,
                    isUtility: isUtilityReq,
                    clientTarget: reqClientTarget,
                    getProxyAgent,
                });
            }
            if (resolvedProvider === 'codex_oauth' || resolvedProvider === 'openai_api_key') {
                return await require('./codex_router.js').forwardCodexRequest(req, res, bodyStr, {
                    account: resolvedAcc,
                    accountsMap: accountsSnapshot,
                    model: requestedModel,
                    cascadeId,
                    isStream: isStreamGen,
                    isUtility: isUtilityReq,
                    clientTarget: reqClientTarget,
                    getProxyAgent,
                });
            }
            if (resolvedProvider === 'custom_endpoint') {
                return await require('./custom_endpoint_router.js').forwardCustomEndpointRequest(req, res, bodyStr, {
                    account: resolvedAcc,
                    model: requestedModel,
                    cascadeId,
                    isStream: isStreamGen,
                    isUtility: isUtilityReq,
                    clientTarget: reqClientTarget,
                });
            }
        }
        // Quota/eligibility stubs for non-Google provider accounts
        if (resolvedProvider === 'codex_oauth' && isQuotaRpc) {
            let codexBuckets = Array.isArray(resolvedAcc.quotas) ? resolvedAcc.quotas : [];
            let codexPlan = resolvedAcc.plan || '';
            if (!codexBuckets.length) {
                try {
                    const mar = require('./bindings.js').requireParentCompat('multi_account_router');
                    const list = typeof mar?.loadAllAccountsWithQuotasSync === 'function' ? mar.loadAllAccountsWithQuotasSync() : [];
                    const cached = list.find((a) => a?.email?.toLowerCase() === String(resolvedAcc.email || '').toLowerCase());
                    if (cached?.quotas?.length) {
                        codexBuckets = cached.quotas;
                        if (!codexPlan && cached.plan) codexPlan = cached.plan;
                    }
                } catch (_) {}
            }
            if (!codexBuckets.length) {
                try {
                    const qRes = await Promise.race([
                        require('./telemetry.js').fetchCodexAccountQuotas(resolvedAcc, false),
                        new Promise((r) => setTimeout(() => r(null), 2800)),
                    ]).catch(() => null);
                    if (Array.isArray(qRes?.buckets) && qRes.buckets.length) {
                        codexBuckets = qRes.buckets;
                        if (qRes.plan) codexPlan = qRes.plan;
                        require('./telemetry.js').updateCodexAccountQuotasCache(resolvedAcc.email, codexBuckets, { plan: codexPlan });
                    }
                } catch (_) {}
            }
            const protoBuckets = codexBuckets.map((b) => {
                const frac = typeof b.fraction === 'number' ? b.fraction : (typeof b.percent === 'number' ? b.percent / 100 : 1);
                const rt = String(b.reset_time || b.resetTime || '').trim();
                const hasValidRt = Boolean(rt && !Number.isNaN(Date.parse(rt)));
                const disp = String(b.label || (b.window === '5h' ? '5-Hour Window' : 'Weekly Window'));
                return {
                    bucketId: String(b.family || b.window || 'codex'),
                    displayName: disp,
                    description: `${disp}: ${Math.round(Math.max(0, Math.min(1, frac)) * 100)}% remaining`,
                    window: String(b.window || (b.family === 'codex_5h' ? '5h' : 'weekly')),
                    remainingFraction: Math.max(0, Math.min(1, frac)),
                    ...(hasValidRt ? { resetTime: new Date(rt).toISOString() } : {}),
                };
            });
            const availCodex = (Array.isArray(resolvedAcc.available_models) ? resolvedAcc.available_models : []).slice(0, 6);
            const quotaBody = Buffer.from(JSON.stringify({
                description: `ChatGPT Codex usage limits (${codexPlan || 'OAuth'})`,
                groups: protoBuckets.length ? [{
                    displayName: 'GPT / Codex Models',
                    description: availCodex.length ? `Models within this group: ${availCodex.join(', ')}` : 'ChatGPT Codex quota windows',
                    buckets: protoBuckets,
                }] : [],
            }), 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': quotaBody.length });
            res.end(quotaBody);
            return;
        }
        if (resolvedProvider === 'custom_endpoint' && isQuotaRpc) {
            const epLabel = String(resolvedAcc.label || resolvedAcc.email || 'Custom Endpoint').trim();
            const quotaBody = Buffer.from(JSON.stringify({
                description: `${epLabel} (Custom Endpoint)`,
                groups: [],
            }), 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': quotaBody.length });
            res.end(quotaBody);
            return;
        }
        if (resolvedProvider === 'gemini_api_key' && isQuotaRpc) {
            const byok = require('./gemini_byok.js');
            const qInfo = byok.pickGeminiByokQuotaInfo(resolvedAcc);
            const availGem = (Array.isArray(resolvedAcc.available_models) ? resolvedAcc.available_models : [])
                .filter((id) => id && !byok.NON_CHAT_GEMINI_SLUG_RE.test(id))
                .slice(0, 6);
            const quotaBody = Buffer.from(JSON.stringify({
                description: 'Gemini Developer API (BYOK)',
                groups: [{
                    displayName: 'Gemini Developer API (BYOK)',
                    description: availGem.length ? `Models within this group: ${availGem.join(', ')}` : 'Gemini Developer API Key models',
                    buckets: [{
                        bucketId: 'gemini-byok-api',
                        displayName: 'API Key Availability',
                        description: qInfo.remainingFraction > 0 ? 'API key healthy (RPM/TPM tier limits enforced by Google AI)' : 'Temporary cooldown after HTTP 429 / error',
                        window: '5h',
                        remainingFraction: qInfo.remainingFraction,
                        ...(qInfo.resetTime ? { resetTime: qInfo.resetTime } : {}),
                    }],
                }],
            }), 'utf8');
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': quotaBody.length });
            res.end(quotaBody);
            return;
        }
        const isCatalogReq = Boolean(req.url && (req.url.includes('fetchAvailableModels') || req.url.includes('getAvailableModels')));
        const stubPayload = isCatalogReq
            ? { userTier: resolvedProvider, models: {}, deprecatedModelIds: {} }
            : (req.url && req.url.includes('retrieveUserQuota')
                ? { groups: [] }
                : { userTier: resolvedProvider, buckets: [] });
        const stub = Buffer.from(JSON.stringify(stubPayload), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': stub.length });
        res.end(stub);
        return;
}

module.exports = {
    isInternalBackgroundModel,
    classifyUtilityRequest,
    pickBestGoogleUtilityAccount,
    resolveBackgroundRoute,
    rewriteRequestModelInBody,
    extractRateLimitResetTime,
    extractSystemInstructionText,
    extractCascadeId,
    resolveTokenForAccount,
    resolveTokenForCascade,
    handleNonGoogleProviderRequest,
};
