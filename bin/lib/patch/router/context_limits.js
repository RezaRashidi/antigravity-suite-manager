'use strict';
/**
 * Shared context window sanitization and per-account / per-model resolution
 * for non-Google providers (Custom Endpoints, Gemini API Keys, OpenAI Codex).
 * Global experiments.json contextTarget stays strictly scoped to Google OAuth.
 */

const CONTEXT_MIN = 8192;
const CONTEXT_MAX = 2000000;
const CONTEXT_PRESETS = [0, 64000, 128000, 160000, 200000, 256000, 400000, 500000, 1000000];

function sanitizeContextWindow(raw) {
    if (raw === undefined || raw === null || raw === '') return 0;
    let num;
    if (typeof raw === 'string') {
        const s = raw.trim().toLowerCase();
        if (!s || s === 'auto' || s === 'default' || s === '0') return 0;
        if (s.endsWith('k')) num = Math.round(parseFloat(s.slice(0, -1)) * 1000);
        else if (s.endsWith('m')) num = Math.round(parseFloat(s.slice(0, -1)) * 1000000);
        else num = Math.round(Number(s));
    } else {
        num = Math.round(Number(raw));
    }
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(CONTEXT_MAX, Math.max(CONTEXT_MIN, num));
}

function normalizeModelKeyForContext(raw) {
    return String(raw || '')
        .trim()
        .replace(/^models\//i, '')
        .replace(/^custom-/i, '')
        .replace(/\s*\((?:low|medium|high|extra high|xhigh|max)\)\s*$/i, '')
        .toLowerCase();
}

function stripThinkingSuffixForContext(slug) {
    return String(slug || '').replace(/-(?:minimal|low|medium|high|xhigh|max|tiered)$/i, '');
}

function sanitizeModelContextWindowsMap(rawMap) {
    const out = {};
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
    for (const [k, v] of Object.entries(rawMap)) {
        const key = normalizeModelKeyForContext(k);
        if (!key) continue;
        const clean = sanitizeContextWindow(v);
        if (clean > 0) out[key] = clean;
    }
    return out;
}

function resolveEffectiveContextWindow(account, modelId = '', fallbackDefault = 200000) {
    const fallbackClean = sanitizeContextWindow(fallbackDefault) || 200000;
    if (!account || typeof account !== 'object') return fallbackClean;

    const rawLow = String(modelId || '').trim().replace(/^models\//i, '').toLowerCase();
    const normLow = normalizeModelKeyForContext(modelId);
    const baseLow = stripThinkingSuffixForContext(normLow);
    const modelMap = account.model_context_windows;

    if (modelMap && typeof modelMap === 'object' && !Array.isArray(modelMap)) {
        for (const cand of [rawLow, normLow, baseLow]) {
            if (!cand) continue;
            const hit = sanitizeContextWindow(modelMap[cand]);
            if (hit > 0) return hit;
        }
    }

    if (Array.isArray(account.discovered_models) && normLow) {
        const matched = account.discovered_models.find((m) => {
            if (!m || typeof m !== 'object') return false;
            const mid = normalizeModelKeyForContext(m.id || m.name);
            return mid && (mid === normLow || mid === baseLow);
        });
        if (matched) {
            const explicitDisc = sanitizeContextWindow(matched.contextWindow);
            if (explicitDisc > 0) return explicitDisc;
        }
    }

    const acctCtx = sanitizeContextWindow(account.context_window);
    if (acctCtx > 0) return acctCtx;

    return fallbackClean;
}

module.exports = {
    CONTEXT_MIN,
    CONTEXT_MAX,
    CONTEXT_PRESETS,
    sanitizeContextWindow,
    normalizeModelKeyForContext,
    sanitizeModelContextWindowsMap,
    resolveEffectiveContextWindow,
};
