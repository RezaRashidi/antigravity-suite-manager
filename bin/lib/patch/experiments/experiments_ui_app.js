/**
 * Antigravity App (Standalone) Internal Experiment Flags UI, Artifact Width & Controller.
 * Zero innerHTML (Trusted Types safe).
 */
(function (root) {
    'use strict';

    function mountAppExperiments(catalog, initialPayload, bootFlags, headless, bridgeToken) {
        if (window.__ANTIGRAVITY_SUITE_EXPERIMENTS_LOADED__) return;
        window.__ANTIGRAVITY_SUITE_EXPERIMENTS_LOADED__ = true;
        const _tok = typeof bridgeToken === 'string' ? bridgeToken : '';

        const LIST = Array.isArray(catalog) ? catalog : [];
        const WIDTH_CSS = {
            default: '56rem',
            wide: '80rem',
            full: 'none',
        };

        const state = {
            flags: Object.assign({}, initialPayload?.flags || {}),
            config: Object.assign({ artifactWidth: 'default', sidebarChatLimit: 0, contextTarget: 0, thinkingStallTimeoutSec: 100, workingStallTimeoutSec: 90 }, initialPayload?.config || {}),
            uiSeen: Boolean(initialPayload?.uiSeen),
        };
        const boot = Object.assign({}, bootFlags || state.flags);
        const _common = root?.__AntigravitySuiteUICommon || null;

        function hasPendingRestart() {
            return LIST.some((item) => item.requiresRestart && Boolean(state.flags[item.id]) !== Boolean(boot[item.id]));
        }

        function syncLocalStorage() {
            try {
                const k = 'jetski.developer.customFlagOverrides';
                let cur = {};
                try { cur = JSON.parse(window.localStorage.getItem(k) || '{}'); } catch (_) {}
                if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
                for (const item of LIST) {
                    cur[item.id] = Boolean(state.flags[item.id]);
                }
                window.localStorage.setItem(k, JSON.stringify(cur));
                if ('enable-context-usage-indicator' in state.flags) {
                    window.localStorage.setItem('contextUsageIndicatorEnabled', state.flags['enable-context-usage-indicator'] ? 'true' : 'false');
                }
                if (_common && typeof _common.setExpSnapshot === 'function') {
                    _common.setExpSnapshot({ flags: state.flags, config: state.config });
                } else {
                    globalThis.__SUITE_SIDEBAR_LIMIT = Number(state.config.sidebarChatLimit || 0);
                    globalThis.__SUITE_CONTEXT_TARGET = Number(state.config.contextTarget || 0);
                    globalThis.__SUITE_AUTO_RECOVER_STALL = state.flags['enable-auto-recover-stall'] !== false;
                    globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC = state.flags['enable-thinking-stall-watchdog'] === false
                        ? 0
                        : Number(state.config.thinkingStallTimeoutSec !== undefined ? state.config.thinkingStallTimeoutSec : 100);
                    globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC = Number(state.config.workingStallTimeoutSec !== undefined ? state.config.workingStallTimeoutSec : 90);
                }
            } catch (_) {}
        }

        function applyArtifactWidthStyle() {
            let st = document.getElementById('suite-artifact-width-style');
            if (!st) {
                st = document.createElement('style');
                st.id = 'suite-artifact-width-style';
                (document.head || document.documentElement).appendChild(st);
            }
            const enabled = state.flags['configure-artifact-width'] !== false;
            const mode = enabled ? (state.config.artifactWidth || 'default') : 'default';
            const w = WIDTH_CSS[mode] || '';
            if (!enabled || mode === 'default' || !w) {
                try { document.documentElement.style.removeProperty('--max-artifact-width'); } catch (_) {}
                st.textContent = '';
                return;
            }
            try { document.documentElement.style.setProperty('--max-artifact-width', w, 'important'); } catch (_) {}
            st.textContent = `
                :root, html, body {
                    --max-artifact-width: ${w} !important;
                }
                .max-w-\\[var\\(--max-artifact-width\\,56rem\\)\\],
                [data-testid="artifact-view"] .max-w-3xl,
                [data-testid="artifact-view"] .prose,
                [data-testid="artifact-view"] .markdown-body {
                    max-width: ${w} !important;
                }
            `;
        }

        let saveTimer = null;
        function saveConfig(immediate) {
            syncLocalStorage();
            applyArtifactWidthStyle();
            const flush = () => {
                saveTimer = null;
                const payload = { flags: state.flags, config: state.config, uiSeen: state.uiSeen };
                try { if (_tok) console.log('SAVE_EXPERIMENTS_CONFIG|' + _tok + '|' + JSON.stringify(payload)); } catch (_) {}
                try {
                    const _rb = (typeof window !== 'undefined' && window.__AGY_ROUTER_HOST__) || 'http://127.0.0.1:41999';
                    const _hdr = { 'Content-Type': 'application/json' };
                    const _stk = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
                    if (_stk) _hdr['X-Agy-Session-Token'] = String(_stk).trim();
                    fetch(_rb + '/api/experiments', {
                        method: 'POST',
                        headers: _hdr,
                        body: JSON.stringify(payload),
                    }).catch(() => {});
                } catch (_) {}
            };
            if (saveTimer) clearTimeout(saveTimer);
            if (immediate) flush();
            else saveTimer = setTimeout(flush, 180);
        }

        function triggerRestart() {
            saveConfig(true);
            if (window.antigravityMultiAccount && typeof window.antigravityMultiAccount.relaunchApp === 'function') {
                Promise.resolve(window.antigravityMultiAccount.relaunchApp()).catch(() => {
                    try { if (_tok) console.log('SUITE_RELAUNCH_APP|' + _tok); } catch (_) {}
                });
                return;
            }
            try {
                if (_tok) {
                    console.log('SUITE_RELAUNCH_APP|' + _tok);
                    return;
                }
                if (typeof fetch === 'function' && window.__AGY_SHARE_GATEWAY_CONFIG__?.isServerSession) {
                    const _rb = (typeof window !== 'undefined' && window.__AGY_ROUTER_HOST__) || window.location.origin;
                    const _hdr = { 'Content-Type': 'application/json' };
                    const _stk = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
                    if (_stk) _hdr['X-Agy-Session-Token'] = String(_stk).trim();
                    void fetch(_rb + '/api/turbo/relaunch', {
                        method: 'POST',
                        headers: _hdr,
                        body: JSON.stringify({ target: 'app' }),
                    }).catch(() => {});
                }
            } catch (_) {}
        }

        syncLocalStorage();
        applyArtifactWidthStyle();
        if (headless) return;

        function mountController() {
            const onExpSync = (ev) => {
                const cfg = ev?.detail?.config;
                if (cfg && typeof cfg === 'object') {
                    Object.assign(state.config, cfg);
                    syncLocalStorage();
                }
            };
            window.addEventListener('suite:experiments-sync', onExpSync);
            window.addEventListener('pagehide', () => window.removeEventListener('suite:experiments-sync', onExpSync), { once: true });

            root.__antigravityFlagsController = {
                getCatalog: () => LIST.slice(),
                getState: () => ({ flags: { ...state.flags }, config: { ...state.config }, pendingRestart: hasPendingRestart() }),
                setFlag: (id, val) => {
                    state.flags[id] = Boolean(val);
                    saveConfig(true);
                    try { window.dispatchEvent(new CustomEvent('suite:flags-updated', { detail: { flags: state.flags, config: state.config, pendingRestart: hasPendingRestart() } })); } catch (_) {}
                    return { flags: { ...state.flags }, pendingRestart: hasPendingRestart() };
                },
                setConfig: (patch) => {
                    if (patch && typeof patch === 'object') Object.assign(state.config, patch);
                    saveConfig(true);
                    try { window.dispatchEvent(new CustomEvent('suite:flags-updated', { detail: { flags: state.flags, config: state.config, pendingRestart: hasPendingRestart() } })); } catch (_) {}
                    return { config: { ...state.config }, pendingRestart: hasPendingRestart() };
                },
                enableRecommended: () => {
                    for (const it of LIST) state.flags[it.id] = true;
                    saveConfig(true);
                    try { window.dispatchEvent(new CustomEvent('suite:flags-updated', { detail: { flags: state.flags, config: state.config, pendingRestart: hasPendingRestart() } })); } catch (_) {}
                    return { flags: { ...state.flags }, pendingRestart: hasPendingRestart() };
                },
                relaunch: () => triggerRestart(),
                openUsage: (scope, range) => {
                    const fn = root?.__antigravitySuiteFeatures?.openUsageDashboardModal;
                    if (typeof fn === 'function') fn(scope || 'all', 'overview', '', range || '7d');
                },
                openShare: () => {
                    if (root.__antigravityShareController && typeof root.__antigravityShareController.openShare === 'function') {
                        root.__antigravityShareController.openShare();
                    }
                },
                isShareVisible: () => (root.__antigravityShareController && typeof root.__antigravityShareController.isShareVisible === 'function')
                    ? root.__antigravityShareController.isShareVisible()
                    : false,
            };
        }

        mountController();
    }

    if (root) root.__antigravityMountAppExperiments = mountAppExperiments;
})(typeof window !== 'undefined' ? window : globalThis);
