// Multi-Account Router: Telemetry & Live Quota Summaries
const http = require('http'), fs = require('fs');
const { refreshGoogleToken } = require('./oauth.js');
const { getAuthenticUserAgent } = require('./ua.js');
const { bufferedUpstreamRequest } = require('./upstream_http.js');
const { logTraffic } = require('./bindings.js');
const { classifyHttpError, markAccountUnhealthy, clearAccountUnhealthy, markAccountBypassed, recordAccountRateLimit, clearAccountRateLimit } = require('./accounts.js');
const { isGeoOrRegionBlockedTier } = require('./eligibility_middleware.js');
let _quotaCache = { timestamp: 0, accounts: [] }, _cachedLs = null, _dirCache = {};

function findLanguageServerInfo() {
    if (_cachedLs && (Date.now() - _cachedLs.ts < 300000)) return _cachedLs;
    try {
        let lsPort = null;
        try {
            const ls = require('../languageServer');
            if (typeof ls?.getLsPort === 'function') lsPort = ls.getLsPort();
        } catch (_) {}

        for (const pid of fs.readdirSync('/proc')) {
            if (!/^\d+$/.test(pid)) continue;
            try {
                const cmd = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8');
                if (cmd.includes('language_server') && cmd.includes('--csrf_token')) {
                    const mCsrf = cmd.match(/--csrf_token\0([0-9a-fA-F-]+)/) || cmd.match(/--csrf_token=([0-9a-fA-F-]+)/);
                    if (!mCsrf) continue;

                    if (lsPort && typeof lsPort === 'number') {
                        _cachedLs = { ports: [lsPort], csrf: mCsrf[1], ts: Date.now() };
                        return _cachedLs;
                    }

                    const mBridge = cmd.match(/--host_bridge_url=https?:\/\/127\.0\.0\.1:(\d+)/);
                    const bridgePort = mBridge ? parseInt(mBridge[1], 10) : null;

                    const net = fs.readFileSync('/proc/' + pid + '/net/tcp', 'utf8'), ports = [];
                    for (const line of net.split('\n')) {
                        const m = line.trim().split(/\s+/);
                        if (m[1] && m[1].startsWith('0100007F:') && m[3] === '0A') {
                            const p = parseInt(m[1].split(':')[1], 16);
                            if (p && p !== bridgePort && p > 1024 && p !== 6379 && p !== 27017 && !ports.includes(p)) {
                                ports.push(p);
                            }
                        }
                    }
                    if (ports.length) { _cachedLs = { ports, csrf: mCsrf[1], ts: Date.now() }; return _cachedLs; }
                }
            } catch (_) {}
        }
    } catch (_) {}
    return _cachedLs;
}

function parseGroupsToBuckets(groups) {
    const buckets = [], seen = new Set();
    for (const g of groups || []) {
        const dn = g.displayName || '';
        const fam = dn.includes('Argon') ? 'argon' : (dn.includes('Gemini') ? 'gemini' : ((dn.includes('Claude') || dn.includes('GPT')) ? 'claude' : 'other'));
        for (const b of g.buckets || []) {
            const win = (b.window || '').toLowerCase().includes('5h') ? '5h' : 'weekly';
            // Proto3 omits numeric 0 fields; treat omitted remainingFraction with resetTime or exhaustion description as 0%.
            const hasNumFrac = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction);
            const hasReset = typeof b.resetTime === 'string' && b.resetTime.trim().length > 0;
            const descLow = String(b.description || '').toLowerCase();
            const isExhaustedDesc = /limit reached|exhausted|refresh in|quota.*0%/i.test(descLow);
            const rawFrac = hasNumFrac ? b.remainingFraction : ((hasReset || isExhaustedDesc) ? 0 : 1.0);
            const frac = Math.max(0, Math.min(1, rawFrac));
            const k = `${fam}:${win}`;
            if (seen.has(k)) continue;
            seen.add(k);
            buckets.push({ family: fam, window: win, fraction: frac, percent: Math.round(frac * 100), label: b.displayName || (win === '5h' ? 'Five Hour Limit' : 'Weekly Limit'), reset_time: b.resetTime || '', description: b.description || '' });
        }
    }
    return buckets;
}

async function fetchLanguageServerTelemetry() {
    const ls = findLanguageServerInfo();
    if (!ls?.ports?.length) return null;
    for (const port of ls.ports) {
        for (const client of [http, https]) {
            const res = await new Promise((resolve) => {
                const req = client.request({ hostname: '127.0.0.1', port, method: 'POST', rejectUnauthorized: false, path: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': ls.csrf, 'Content-Length': 2 }, timeout: 800 }, (r) => {
                    let d = ''; r.on('data', c => d += c);
                    r.on('end', () => {
                        try {
                            const groups = JSON.parse(d)?.response?.groups || [];
                            resolve(groups.length ? { groups, buckets: parseGroupsToBuckets(groups) } : null);
                        } catch (_) { resolve(null); }
                    });
                });
                req.on('error', () => resolve(null));
                req.write('{}'); req.end();
            });
            if (res) {
                try {
                    const lca = await new Promise((resolveLca) => {
                        const lcaReq = client.request({ hostname: '127.0.0.1', port, method: 'POST', rejectUnauthorized: false, path: '/exa.language_server_pb.LanguageServerService/GetLoadCodeAssist', headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': ls.csrf, 'Content-Length': 2 }, timeout: 800 }, (r) => {
                            let d = ''; r.on('data', c => d += c);
                            r.on('end', () => {
                                try { resolveLca(JSON.parse(d)?.response || null); } catch (_) { resolveLca(null); }
                            });
                        });
                        lcaReq.on('error', () => resolveLca(null));
                        lcaReq.write('{}'); lcaReq.end();
                    });
                    if (lca) {
                        const paid = lca.paidTier || lca.g1Tier || lca.currentTier;
                        if (paid?.name) res.plan = paid.name;
                        if (paid?.id) res.tierId = paid.id;
                    }
                } catch (_) {}
                return res;
            }
        }
    }
    return null;
}

function parseModelsToQuotaBuckets(models = {}) {
    const groups = new Map(); // family -> { primary: [], fallback: [] }
    for (const [rawId, m] of Object.entries(models || {})) {
        if (!rawId || !m || typeof m !== 'object') continue;
        if (rawId.endsWith('-disabled') || m.disabled) continue;
        const qi = m.quotaInfo;
        if (!qi || typeof qi !== 'object') continue;
        // Proto3 omits remainingFraction: 0; treat missing remainingFraction with resetTime as exhausted (0%).
        const hasNumFrac = typeof qi.remainingFraction === 'number' && Number.isFinite(qi.remainingFraction);
        const hasReset = typeof qi.resetTime === 'string' && qi.resetTime.trim().length > 0;
        if (!hasNumFrac && !hasReset) continue;
        const rawFrac = hasNumFrac ? qi.remainingFraction : 0;
        const idLow = rawId.toLowerCase();
        const fam = idLow.includes('argon')
            ? 'argon'
            : ((idLow.includes('claude') || idLow.includes('gpt') || idLow.includes('oss')) ? 'claude' : 'gemini');
        if (!groups.has(fam)) groups.set(fam, { primary: [], fallback: [] });
        const bucketEntry = {
            frac: Math.max(0, Math.min(1, rawFrac)),
            resetTime: String(qi.resetTime || ''),
        };
        const isBackgroundPreview = idLow.startsWith('tab_') || idLow.startsWith('chat_');
        groups.get(fam)[isBackgroundPreview ? 'fallback' : 'primary'].push(bucketEntry);
    }

    const order = ['gemini', 'argon', 'claude'];
    const out = [];
    for (const fam of order) {
        const g = groups.get(fam);
        if (!g) continue;
        const list = g.primary.length ? g.primary : g.fallback;
        if (!list.length) continue;
        let minFrac = list[0].frac;
        let resetTime = list[0].resetTime;
        for (const item of list) {
            if (item.frac < minFrac) minFrac = item.frac;
            if (!resetTime && item.resetTime) resetTime = item.resetTime;
        }
        const resetMs = resetTime ? (Date.parse(resetTime) - Date.now()) : NaN;
        const win = (Number.isFinite(resetMs) && resetMs > 0 && resetMs <= 24 * 3600 * 1000) ? '5h' : 'weekly';
        out.push({
            family: fam,
            window: win,
            fraction: minFrac,
            percent: Math.round(minFrac * 100),
            label: win === '5h' ? 'Five Hour Limit' : 'Weekly Limit',
            reset_time: resetTime,
            description: '',
        });
    }
    return out;
}

function classifyAccountTier(models = {}) {
    const modelIds = Object.keys(models || {}).filter(Boolean);
    const hasFreeNotice = modelIds.some(k => {
        const m = models[k] || {};
        const tt = String(m.tagTitle || '').toLowerCase();
        const td = String(m.tagDescription || '').toLowerCase();
        return k.endsWith('-disabled') ||
            tt === 'paid pro' ||
            td.includes('not included with your current plan') ||
            td.includes('available on paid');
    });
    const enabledIds = modelIds.filter(k => !k.endsWith('-disabled') && !models[k]?.disabled);
    const modelList = enabledIds.map(k => models[k]?.displayName || k).filter(Boolean);
    const hasPaidExclusive = !hasFreeNotice && enabledIds.some(k =>
        k.includes('5-5') || k.includes('gemini-4-neon') || k.includes('gemini-4-carbon')
    );
    const tierType = hasPaidExclusive ? 'Paid Pro' : 'Free';
    return {
        tierType,
        models: modelList,
        modelIds: enabledIds,
        modelCount: enabledIds.length,
        buckets: parseModelsToQuotaBuckets(models),
    };
}

async function fetchAccountModels(token, projectId = '', accountKey = 'default') {
    const proj = (typeof projectId === 'string' && projectId.trim() && projectId.trim() !== 'default')
        ? projectId.trim()
        : 'aicode-consumers';
    const body = JSON.stringify({ project: proj });
    const r = await bufferedUpstreamRequest({
        hostname: 'daily-cloudcode-pa.googleapis.com',
        port: 443,
        method: 'POST',
        path: '/v1internal:fetchAvailableModels',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(body)
        },
        body,
        timeout: 5000,
        accountKey,
    });
    try {
        if (r.ok && r.statusCode === 200) {
            const parsed = JSON.parse(r.text);
            const models = parsed.models || {};
            try { require('./server.js').updateModelCatalogCache?.(models, parsed); } catch (_) {}
            return classifyAccountTier(models);
        }
    } catch (_) {}
    return { tierType: null, models: [], modelIds: [], modelCount: 0 };
}

function parseLoadCodeAssistInfo(rawBody = '', statusCode = 200) {
    const out = {
        isGeoBlocked: false,
        bypassReason: '',
        requiresVerification: false,
        verifyMessage: '',
        verifyUrl: '',
        hasCurrentTier: false,
        planNotice: '',
        planNoticeUrl: '',
        paidTierId: '',
        cloudaicompanionProject: '',
    };
    const rawStr = String(rawBody || '');
    let json = null;
    try { json = JSON.parse(rawStr); } catch (_) { json = null; }
    if (!json || typeof json !== 'object') {
        if (/verify your account|VALIDATION_REQUIRED/i.test(rawStr)) {
            out.requiresVerification = true;
            out.verifyMessage = 'Verify your account to continue.';
        } else if (statusCode === 403 && /location|region|country|not.*available|UNSUPPORTED_LOCATION|ineligible/i.test(rawStr)) {
            out.isGeoBlocked = true;
            out.bypassReason = 'UNSUPPORTED_LOCATION';
        }
        return out;
    }

    const curTier = (json.currentTier && typeof json.currentTier === 'object') ? json.currentTier : null;
    out.hasCurrentTier = Boolean(curTier && curTier.id);

    const rawIneligible = Array.isArray(json.ineligibleTiers)
        ? json.ineligibleTiers
        : (Array.isArray(json.ineligible_tiers) ? json.ineligible_tiers : []);
    const verifyTier = rawIneligible.find((t) => {
        if (!t || typeof t !== 'object') return false;
        const code = String(t.reasonCode || t.reason_code || '').toUpperCase();
        const msg = String(t.reasonMessage || t.reason_message || t.validationErrorMessage || '');
        const vUrl = String(t.validationUrl || t.validation_url || '').trim();
        return code === 'VALIDATION_REQUIRED' || Boolean(vUrl) || /verify your account|VALIDATION_REQUIRED/i.test(msg);
    });
    if (verifyTier || (!out.hasCurrentTier && /verify your account|VALIDATION_REQUIRED/i.test(rawStr))) {
        out.requiresVerification = true;
        out.verifyMessage = String(
            verifyTier?.validationErrorMessage ||
            verifyTier?.reasonMessage ||
            verifyTier?.reason_message ||
            'Verify your account to continue.'
        ).trim();
        out.verifyUrl = String(verifyTier?.validationUrl || verifyTier?.validation_url || '').trim();
    }

    const blocked = rawIneligible.filter(isGeoOrRegionBlockedTier);
    const scalarGeo = (statusCode === 403 || json.ineligible || json.error?.code === 403 || json.error?.code === 7 || json.error?.status === 'PERMISSION_DENIED')
        && !/verify your account|VALIDATION_REQUIRED/i.test(rawStr);
    if (blocked.length > 0 || scalarGeo) {
        out.isGeoBlocked = true;
        out.bypassReason = String(blocked[0]?.reasonCode || blocked[0]?.reason_code || 'GEO_BLOCKED');
    }

    const paidTier = (json.paidTier && typeof json.paidTier === 'object') ? json.paidTier : null;
    out.paidTierId = String(paidTier?.id || '');
    out.cloudaicompanionProject = typeof json.cloudaicompanionProject === 'string'
        ? json.cloudaicompanionProject.trim()
        : (json.cloudaicompanionProject?.id ? String(json.cloudaicompanionProject.id).trim() : '');
    const upgradeText = String(paidTier?.upgradeSubscriptionText || curTier?.upgradeSubscriptionText || '').trim();
    const upgradeUri = String(paidTier?.upgradeSubscriptionUri || curTier?.upgradeSubscriptionUri || '').trim();
    if (/ineligible|not eligible/i.test(upgradeText) || /why-am-i-ineligible/i.test(upgradeUri)) {
        out.planNotice = upgradeText || 'This account is ineligible for higher rate limits through a Google AI plan at this time.';
        out.planNoticeUrl = /^https:\/\//i.test(upgradeUri) ? upgradeUri : '';
    }
    return out;
}

async function fetchAccountLoadCodeAssistOnce(token, timeoutMs = 6500, accountKey = 'default') {
    const body = JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } });
    const r = await bufferedUpstreamRequest({
        hostname: 'daily-cloudcode-pa.googleapis.com',
        port: 443,
        method: 'POST',
        path: '/v1internal:loadCodeAssist',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(body)
        },
        body,
        timeout: timeoutMs,
        accountKey,
    });
    if (!r.ok || r.statusCode <= 0) return null;
    return parseLoadCodeAssistInfo(r.text, r.statusCode);
}

async function fetchAccountLoadCodeAssist(token, accountKey = 'default') {
    const first = await fetchAccountLoadCodeAssistOnce(token, 6500, accountKey);
    if (first !== null) return first;
    return await fetchAccountLoadCodeAssistOnce(token, 6500, accountKey);
}

async function warmUpCodeAssist(token, accountKey = 'default') {
    const body = JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } });
    const r = await bufferedUpstreamRequest({
        hostname: 'daily-cloudcode-pa.googleapis.com',
        port: 443,
        method: 'POST',
        path: '/v1internal:loadCodeAssist',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(body)
        },
        body,
        timeout: 5000,
        accountKey,
    });
    return Boolean(r.ok && r.statusCode === 200);
}

async function fetchDirectAccountQuotas(account, force = false, retriedAuth = false) {
    if (!account?.token) return { status: 'no_token', buckets: [] };
    const em = account.email;
    const cached = _dirCache[em];
    if (!force && cached && account.license_status === 'ok' && (Date.now() - cached.ts < 28000)) return cached.data;
    const token = await refreshGoogleToken(account);
    if (!token) {
        const oauthErr = account._oauthError;
        const isTestEnv = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
        if (oauthErr === 'invalid_grant' || (!account.refresh_token && !account.token?.refresh_token)) {
            logTraffic(`[QUOTA] [${em}] Auth token resolution failed (${oauthErr || 'missing'})`);
            markAccountUnhealthy(em, 'auth_failed', 'Logged out or token revoked (invalid_grant). Please log in again.', isTestEnv ? (10 * 60 * 1000) : undefined, account);
            return { status: 'auth_failed', message: 'Logged out or token revoked (invalid_grant). Please log in again.', buckets: [] };
        }
        return { status: 'refresh_failed', message: `OAuth refresh failed (${oauthErr || 'network error'})`, buckets: [] };
    }
    let knownProj = String(account.cloudaicompanion_project || '').trim();
    const shouldCheckLcaFirst = !knownProj || force || account.license_status !== 'ok';
    let preFetchedLca = null;
    if (shouldCheckLcaFirst) {
        preFetchedLca = await fetchAccountLoadCodeAssist(token, em).catch(() => null);
        if (preFetchedLca?.cloudaicompanionProject) {
            knownProj = preFetchedLca.cloudaicompanionProject;
        }
    }
    const lcaPromise = shouldCheckLcaFirst ? Promise.resolve(preFetchedLca) : Promise.resolve(null);
    const modelInfoPromise = fetchAccountModels(token, knownProj, em).catch(() => ({ tierType: null, models: [], modelIds: [], modelCount: 0 }));

    const quotaReqBody = knownProj ? JSON.stringify({ project: knownProj }) : '{}';
    const quotaReqOpts = {
        hostname: 'daily-cloudcode-pa.googleapis.com',
        port: 443,
        method: 'POST',
        path: '/v1internal:retrieveUserQuotaSummary',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': getAuthenticUserAgent(),
            'Accept-Encoding': 'gzip',
            'Content-Length': Buffer.byteLength(quotaReqBody),
        },
        body: quotaReqBody,
        timeout: 7000,
        accountKey: em,
    };

    const res = await bufferedUpstreamRequest(quotaReqOpts);
    if (!res.ok) {
        logTraffic(`[QUOTA] [${em}] Network Error: ${res.error}`);
        return { status: 'network_error', message: `Refresh failed: ${res.error || 'network error'}`, buckets: [] };
    }

    const body = res.text || '';
    let data = { status: 'unknown', buckets: [] };
    let quotaSummaryOk = false;
    const mapQuota403Reason = (status, rawText) => {
        const classified = classifyHttpError(status, rawText);
        if (classified.reason === 'verify_required' || classified.reason === 'tos_violation' || classified.reason === 'no_license' || classified.reason === 'auth_failed' || classified.reason === 'google_blocked') {
            return classified;
        }
        if (/PERMISSION_DENIED|"error"\s*:/i.test(String(rawText || ''))) {
            return { reason: 'no_license', message: 'Subscription Required', errorBadge: 'NO LIC', persist: true };
        }
        return classified;
    };
    try {
        if (res.statusCode === 200) {
            const cleared = clearAccountUnhealthy(em, { onlySource: 'quota' });
            if (force) clearAccountRateLimit(em);
            const buckets = parseGroupsToBuckets(JSON.parse(body).groups || []);
            quotaSummaryOk = buckets.length > 0;
            if (!cleared && account.unhealthy_source === 'generation' && account.license_status && account.license_status !== 'ok') {
                data = {
                    status: account.license_status,
                    message: account.license_message || '',
                    error_badge: account.error_badge || '',
                    reason_code: account.reason_code || '',
                    verify_url: account.verify_url || '',
                    appeal_url: account.appeal_url || '',
                    action_url: account.action_url || '',
                    action_label: account.action_label || '',
                    buckets,
                };
                logTraffic(`[QUOTA] [${em}] HTTP 200 | Preserving generation block (${account.license_status}) alongside ${buckets.length} quota buckets`);
            } else {
                data = { status: 'ok', buckets };
                logTraffic(`[QUOTA] [${em}] HTTP 200 | Buckets: ${buckets.length}`);
            }
        } else if (res.statusCode === 403) {
            const preClassified = classifyHttpError(403, body);
            const needsWarmup = preClassified.reason === 'forbidden_transient';
            const preLca = needsWarmup
                ? (preFetchedLca !== null || shouldCheckLcaFirst ? preFetchedLca : await fetchAccountLoadCodeAssist(token, em).catch(() => null))
                : null;
            if (preLca?.cloudaicompanionProject) knownProj = preLca.cloudaicompanionProject;
            const warmed = Boolean(needsWarmup && preLca && preLca.hasCurrentTier && !preLca.requiresVerification);
            let finalStatus = 403;
            let finalBody = body;
            let recovered200 = false;
            if (warmed) {
                try {
                    const retryBody = knownProj ? JSON.stringify({ project: knownProj }) : '{}';
                    const retryRes = await bufferedUpstreamRequest({
                        ...quotaReqOpts,
                        headers: {
                            ...quotaReqOpts.headers,
                            'Content-Length': Buffer.byteLength(retryBody),
                        },
                        body: retryBody,
                    });
                    if (retryRes.ok && retryRes.statusCode === 200) {
                        const cleared = clearAccountUnhealthy(em, { onlySource: 'quota' });
                        const buckets = parseGroupsToBuckets(JSON.parse(retryRes.text).groups || []);
                        quotaSummaryOk = buckets.length > 0;
                        if (!cleared && account.unhealthy_source === 'generation' && account.license_status && account.license_status !== 'ok') {
                            data = {
                                status: account.license_status,
                                message: account.license_message || '',
                                error_badge: account.error_badge || '',
                                reason_code: account.reason_code || '',
                                verify_url: account.verify_url || '',
                                appeal_url: account.appeal_url || '',
                                action_url: account.action_url || '',
                                action_label: account.action_label || '',
                                buckets,
                            };
                        } else {
                            data = { status: 'ok', buckets };
                        }
                        logTraffic(`[QUOTA] [${em}] Recovered 403 via loadCodeAssist warmup | Buckets: ${buckets.length}`);
                        recovered200 = true;
                    } else if (retryRes.ok && retryRes.statusCode > 0) {
                        finalStatus = retryRes.statusCode;
                        finalBody = retryRes.text || body;
                    }
                } catch (_) {}
            }
            if (!recovered200) {
                const classified = mapQuota403Reason(finalStatus, finalBody);
                const lcaResolve = (preFetchedLca !== null || shouldCheckLcaFirst)
                    ? lcaPromise
                    : fetchAccountLoadCodeAssist(token, em).catch(() => null);
                const [minfo, lcaEarly] = await Promise.all([modelInfoPromise, lcaResolve]);
                if (lcaEarly?.cloudaicompanionProject) knownProj = lcaEarly.cloudaicompanionProject;
                if (lcaEarly && lcaEarly.requiresVerification && !lcaEarly.hasCurrentTier) {
                    const vMsg = lcaEarly.verifyMessage || 'Verify your account to continue.';
                    const vUrl = lcaEarly.verifyUrl || 'https://accounts.google.com/ServiceLogin';
                    markAccountUnhealthy(em, 'verify_required', vMsg, undefined, account, { persist: true, verifyUrl: vUrl });
                    data = { status: 'verify_required', message: vMsg, verify_url: vUrl, buckets: [] };
                    logTraffic(`[QUOTA] [${em}] loadCodeAssist reported VALIDATION_REQUIRED -> verify_required`);
                } else if (lcaEarly === null && account.license_status === 'verify_required') {
                    data = {
                        status: 'verify_required',
                        message: account.license_message || 'Verify your account to continue.',
                        verify_url: account.verify_url || '',
                        buckets: [],
                    };
                    logTraffic(`[QUOTA] [${em}] loadCodeAssist timed out; preserving existing verify_required status`);
                } else if (classified.reason !== 'verify_required' && classified.reason !== 'tos_violation' && classified.reason !== 'google_blocked' && minfo && minfo.modelCount > 0 && Array.isArray(minfo.buckets) && minfo.buckets.length > 0 && (lcaEarly !== null || account.license_status === 'ok')) {
                    if (clearAccountUnhealthy(em, { onlySource: 'quota' }) || account.unhealthy_source !== 'generation') {
                        data = { status: 'ok', buckets: minfo.buckets, quota_source: 'fetchAvailableModels' };
                        logTraffic(`[QUOTA] [${em}] HTTP 403 (${classified.reason}) recovered via Free fetchAvailableModels | Models: ${minfo.modelCount} | Buckets: ${minfo.buckets.length}`);
                    } else {
                        data = {
                            status: account.license_status,
                            message: account.license_message || '',
                            error_badge: account.error_badge || '',
                            reason_code: account.reason_code || '',
                            verify_url: account.verify_url || '',
                            appeal_url: account.appeal_url || '',
                            action_url: account.action_url || '',
                            action_label: account.action_label || '',
                            buckets: minfo.buckets,
                        };
                    }
                } else if (lcaEarly === null && classified.reason !== 'verify_required' && classified.reason !== 'tos_violation' && classified.reason !== 'google_blocked') {
                    data = { status: 'refresh_failed', message: 'Verification status unavailable (loadCodeAssist timeout)', buckets: [] };
                    logTraffic(`[QUOTA] [${em}] loadCodeAssist unavailable; deferring status update`);
                } else {
                    markAccountUnhealthy(em, classified.reason, classified.message, undefined, account, {
                        persist: classified.persist,
                        verifyUrl: classified.verifyUrl,
                        appealUrl: classified.appealUrl,
                        actionUrl: classified.actionUrl,
                        actionLabel: classified.actionLabel,
                        errorBadge: classified.errorBadge,
                        reasonCode: classified.reasonCode,
                        source: 'quota',
                    });
                    data = {
                        status: classified.reason,
                        message: classified.message,
                        error_badge: classified.errorBadge || '',
                        reason_code: classified.reasonCode || '',
                        verify_url: classified.verifyUrl || '',
                        appeal_url: classified.appealUrl || '',
                        action_url: classified.actionUrl || '',
                        action_label: classified.actionLabel || '',
                        buckets: [],
                    };
                    logTraffic(`[QUOTA] [${em}] HTTP 403 (${classified.reason}) | Body: ${String(finalBody || '').slice(0, 150)}`);
                }
            }
        } else if (res.statusCode === 401) {
            if (!retriedAuth && (account.token?.refresh_token || account.refresh_token)) {
                const freshToken = await refreshGoogleToken(account, true);
                if (freshToken && freshToken !== token) {
                    logTraffic(`[QUOTA] [${em}] HTTP 401 recovered via forced OAuth refresh; retrying quota check`);
                    return await fetchDirectAccountQuotas(account, true, true);
                }
            }
            if (retriedAuth || account._oauthError === 'invalid_grant' || !(account.token?.refresh_token || account.refresh_token)) {
                const isTestEnv = process.env.ANTIGRAVITY_TEST === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
                markAccountUnhealthy(em, 'auth_failed', 'Logged out or HTTP 401 Unauthorized. Please log in again.', isTestEnv ? (10 * 60 * 1000) : undefined, account);
                data = { status: 'auth_failed', message: 'Logged out or HTTP 401 Unauthorized. Please log in again.', buckets: [] };
                logTraffic(`[QUOTA] [${em}] HTTP 401 (Auth Failed) | Body: ${body.slice(0, 150)}`);
            } else {
                data = { status: 'refresh_failed', message: `Temporary HTTP 401 (${account._oauthError || 'refresh unavailable'})`, buckets: [] };
                logTraffic(`[QUOTA] [${em}] HTTP 401 transient (${account._oauthError || 'no fresh token'})`);
            }
        } else if (res.statusCode === 429) {
            let rlReset = '';
            let rlMsg = 'Resource Exhausted (HTTP 429)';
            try {
                const parsed429 = JSON.parse(body);
                rlMsg = parsed429?.error?.message || rlMsg;
                const dets = parsed429?.error?.details || parsed429?.details || [];
                for (const d of dets) {
                    const ts = d?.metadata?.quotaResetTimeStamp || d?.metadata?.resetTime;
                    if (ts) { rlReset = String(ts); break; }
                }
            } catch (_) {}
            recordAccountRateLimit(em, { statusCode: 429, message: rlMsg, resetTime: rlReset, source: 'quota_refresh' });
            data = {
                status: 'rate_limited_429',
                message: rlMsg,
                rate_limit_error: {
                    statusCode: 429,
                    model: '',
                    message: rlMsg,
                    resetTime: rlReset,
                    source: 'quota_refresh',
                    at: new Date().toISOString(),
                },
                buckets: [],
            };
            logTraffic(`[QUOTA] [${em}] HTTP 429 (Rate Limited): ${rlMsg}`);
        } else {
            data = { status: 'refresh_failed', message: `Refresh failed (HTTP ${res.statusCode})`, buckets: [] };
            logTraffic(`[QUOTA] [${em}] HTTP ${res.statusCode} | Body: ${body.slice(0, 150)}`);
        }
    } catch (_) {}
    try {
        const minfo = await modelInfoPromise;
        if (data.status === 'rate_limited_429') {
            const freshBuckets = (minfo?.buckets?.length) ? minfo.buckets : (_dirCache[em]?.data?.buckets || []);
            data.buckets = freshBuckets;
            const hasRemaining = freshBuckets.length > 0 && freshBuckets.some(b => (b.fraction ?? 0) > 0);
            data.status = hasRemaining ? 'ok' : 'exhausted';
        } else if ((!data.buckets || !data.buckets.length) && data.status === 'ok' && minfo?.buckets?.length) {
            data.buckets = minfo.buckets;
        } else if (data.status === 'ok' && minfo?.buckets?.length) {
            const presentFamilies = new Set((data.buckets || []).map(b => b.family));
            for (const mb of minfo.buckets) {
                if (mb && (mb.fraction ?? 1) === 0 && !presentFamilies.has(mb.family)) {
                    data.buckets.push(mb);
                    presentFamilies.add(mb.family);
                }
            }
        }
        data.tier_type = minfo.tierType;
        data.available_models = minfo.models;
        data.available_model_ids = minfo.modelIds || [];
        data.model_count = minfo.modelCount;
    } catch (_) {
        if (data.status === 'rate_limited_429') {
            const prevBuckets = _dirCache[em]?.data?.buckets || [];
            data.buckets = prevBuckets;
            data.status = (prevBuckets.length && prevBuckets.some(b => (b.fraction ?? 0) > 0)) ? 'ok' : 'exhausted';
        }
    }
    if (account.is_bypassed) {
        data.is_bypassed = true;
    }
    try {
        const lca = await lcaPromise;
        if (lca) {
            if (lca.cloudaicompanionProject) knownProj = lca.cloudaicompanionProject;
            if (lca.requiresVerification && !lca.hasCurrentTier && !quotaSummaryOk && data.status !== 'verify_required') {
                const vMsg = lca.verifyMessage || 'Verify your account to continue.';
                const vUrl = lca.verifyUrl || 'https://accounts.google.com/ServiceLogin';
                markAccountUnhealthy(em, 'verify_required', vMsg, undefined, account, { persist: true, verifyUrl: vUrl });
                data.status = 'verify_required';
                data.message = vMsg;
                data.verify_url = vUrl;
                data.buckets = [];
                logTraffic(`[QUOTA] [${em}] loadCodeAssist reported VALIDATION_REQUIRED -> verify_required`);
            }
            if (lca.isGeoBlocked) {
                data.is_bypassed = true;
                if (!account.is_bypassed) {
                    try { markAccountBypassed(em, true); } catch (_) {}
                    logTraffic(`[QUOTA] [${em}] Region block detected (${lca.bypassReason || 'GEO'}) -> Region Bypass enabled`);
                }
            }
            data.plan_notice = lca.planNotice || '';
            data.plan_notice_url = lca.planNoticeUrl || '';
        }
    } catch (_) {}
    if (knownProj) data.cloudaicompanion_project = knownProj;
    if (data.status === 'ok' || !_dirCache[em]?.data?.buckets?.length) {
        _dirCache[em] = { ts: Date.now(), data };
    }
    return data;
}

async function forceRefreshLanguageServerQuota() {
    const ls = findLanguageServerInfo();
    if (!ls?.ports?.length) return false;
    for (const port of ls.ports) {
        for (const client of [http, https]) {
            try {
                await new Promise((resolve) => {
                    const req = client.request({
                        hostname: '127.0.0.1',
                        port,
                        method: 'POST',
                        rejectUnauthorized: false,
                        path: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
                        headers: {
                            'Content-Type': 'application/json',
                            'Connect-Protocol-Version': '1',
                            'x-codeium-csrf-token': ls.csrf,
                        },
                        timeout: 1200
                    }, (r) => {
                        r.on('data', () => {});
                        r.on('end', resolve);
                    });
                    req.on('error', resolve);
                    req.write(JSON.stringify({ forceRefresh: true }));
                    req.end();
                });
            } catch (_) {}
        }
    }
    return true;
}

module.exports = { _quotaCache, classifyAccountTier, fetchAccountModels, fetchAccountLoadCodeAssist, parseLoadCodeAssistInfo, parseGroupsToBuckets, parseModelsToQuotaBuckets, fetchLanguageServerTelemetry, fetchDirectAccountQuotas, forceRefreshLanguageServerQuota, findLanguageServerInfo };
