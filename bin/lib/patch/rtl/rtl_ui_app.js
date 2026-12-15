/**
 * Antigravity App (Standalone) RTL Topbar Control UI
 * No network calls, no third-party telemetry, debounced config saves, system font autocomplete.
 */
(function (root) {
    'use strict';

    function mountAppRtl(fontBase64, rtlConfig, systemFonts, headless, bridgeToken, initialUserFontAssets) {
        if (window.__ANTIGRAVITY_SUITE_RTL_LOADED__) return;
        window.__ANTIGRAVITY_SUITE_RTL_LOADED__ = true;
        const _rtlTok = typeof bridgeToken === 'string' ? bridgeToken : '';

        const engine = window.__antigravityRtlEngine;
        const styles = window.__antigravityRtlStyles;
        if (!engine || !styles) return;

        let liveUserFontAssets = (initialUserFontAssets && typeof initialUserFontAssets === 'object')
            ? initialUserFontAssets
            : (window.__AGY_RTL_USER_FONTS__ || null);
        let lastFontsRefreshAt = 0;

        function getFonts() {
            const cached = window.__AGY_RTL_FONTS__;
            if (cached && (Array.isArray(cached) || (Array.isArray(cached.all) && cached.all.length > 0))) {
                return cached;
            }
            if (systemFonts && (Array.isArray(systemFonts) || (Array.isArray(systemFonts.all) && systemFonts.all.length > 0))) {
                return systemFonts;
            }
            return cached || systemFonts || { all: [], fa: [], en: [], code: [] };
        }

        function requestFontsRefresh(force) {
            const now = Date.now();
            if (!force && (now - lastFontsRefreshAt) < 1500) return false;
            lastFontsRefreshAt = now;
            try {
                if (_rtlTok) {
                    console.log('REFRESH_RTL_FONTS|' + _rtlTok);
                    return true;
                }
                if (typeof fetch === 'function' && window.__AGY_SHARE_GATEWAY_CONFIG__?.isServerSession) {
                    const base = (window.__AGY_ROUTER_HOST__ || window.location.origin || '').replace(/\/$/, '');
                    void fetch(base + '/api/turbo/rtl-fonts?refresh=1')
                        .then((r) => (r.ok ? r.json() : null))
                        .then((d) => {
                            if (d && d.ok !== false && d.fonts && window.__antigravityRtlController?.syncExternal) {
                                window.__antigravityRtlController.syncExternal(null, d.fonts, d.userFontAssets);
                            }
                        })
                        .catch(() => {});
                    return true;
                }
            } catch (_) {}
            return false;
        }

        function init() {
            const state = {
                isRTL: rtlConfig.isRTL !== false,
                forceRTL: Boolean(rtlConfig.forceRTL),
                faFont: rtlConfig.faFont || '',
                enFont: rtlConfig.enFont || '',
                codeFont: rtlConfig.codeFont || '',
                lh: rtlConfig.lh || '1.6',
                fs: rtlConfig.fs || '16',
                fw: rtlConfig.fw || '',
                panelSeen: Boolean(rtlConfig.panelSeen)
            };

            const rtlScope = (typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
                ? new window.__AntigravityRuntimeTS.DisposableScope()
                : null;

            let baseFontStyle = document.getElementById('antigravity-rtl-base-font');
            if (!baseFontStyle) {
                baseFontStyle = document.createElement('style');
                baseFontStyle.id = 'antigravity-rtl-base-font';
                baseFontStyle.textContent = styles.buildBaseFontCSS(fontBase64 || '');
                document.head.appendChild(baseFontStyle);
            }

            let rtlStyle = document.getElementById('antigravity-rtl-style');
            if (!rtlStyle) {
                rtlStyle = document.createElement('style');
                rtlStyle.id = 'antigravity-rtl-style';
                document.head.appendChild(rtlStyle);
            }

            let saveTimer = null;
            function saveConfig(immediate) {
                const flush = () => {
                    saveTimer = null;
                    try {
                        if (_rtlTok) {
                            console.log('SAVE_RTL_CONFIG|' + _rtlTok + '|' + JSON.stringify(state));
                            return;
                        }
                        if (typeof fetch === 'function' && window.__AGY_SHARE_GATEWAY_CONFIG__?.isServerSession) {
                            const base = (window.__AGY_ROUTER_HOST__ || window.location.origin || '').replace(/\/$/, '');
                            void fetch(base + '/api/turbo/rtl', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify(state),
                            }).catch(() => {});
                        }
                    } catch (_) {}
                };
                if (saveTimer) clearTimeout(saveTimer);
                if (immediate) flush();
                else saveTimer = setTimeout(flush, 250);
            }

            function applyStyles() {
                if (!fontBase64 && state.isRTL && typeof styles.ensureGoogleFontLink === 'function') {
                    styles.ensureGoogleFontLink(document);
                }
                rtlStyle.textContent = state.isRTL
                    ? styles.buildDynamicCSS(state, fontBase64 || '', liveUserFontAssets)
                    : styles.buildDisabledCSS();
            }

            const watcher = engine.createWatcher(
                document,
                () => ({ isRTL: state.isRTL, forceRTL: state.forceRTL }),
                () => {}
            );

            function refreshAll() {
                try { window.dispatchEvent(new CustomEvent('suite:rtl-updated', { detail: { ...state } })); } catch (_) {}
                applyStyles();
                if (!state.isRTL) engine.clearAll(document);
                watcher.flushAll();
            }

            function setRTLActive(active) {
                state.isRTL = Boolean(active);
                saveConfig(true);
                refreshAll();
            }

            engine.onToggleShortcut(document, () => setRTLActive(!state.isRTL));
            if (rtlScope) {
                rtlScope.add(() => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } });
                rtlScope.add(() => watcher?.disconnect?.());
                if (typeof window.addEventListener === 'function') {
                    window.addEventListener('pagehide', () => rtlScope.dispose(), { once: true });
                }
            }
            root.__antigravityRtlController = {
                getState: () => ({ ...state }),
                getFonts: () => getFonts(),
                refreshFonts: () => requestFontsRefresh(true),
                getWeightOptions: () => (typeof styles.getAvailableWeights === 'function' ? styles.getAvailableWeights(getFonts(), state.faFont) : [{ value: '', label: 'Auto' }]),
                getLineHeightOptions: () => (typeof styles.getLineHeightOptions === 'function' ? styles.getLineHeightOptions() : [{ value: '1.6', label: '1.6 (Default)' }]),
                getFontSizeOptions: () => (typeof styles.getFontSizeOptions === 'function' ? styles.getFontSizeOptions() : [{ value: '16', label: '16px (Default)' }]),
                update: (patch, immediate = true) => {
                    if (patch && typeof patch === 'object') Object.assign(state, patch);
                    saveConfig(immediate);
                    refreshAll();
                    return { ...state };
                },
                syncExternal: (nextCfg, nextFonts, nextUserFontAssets) => {
                    if (nextFonts && typeof nextFonts === 'object') {
                        window.__AGY_RTL_FONTS__ = nextFonts;
                    }
                    if (nextUserFontAssets !== undefined) {
                        liveUserFontAssets = nextUserFontAssets;
                        window.__AGY_RTL_USER_FONTS__ = nextUserFontAssets;
                    }
                    if (nextCfg && typeof nextCfg === 'object') {
                        Object.assign(state, nextCfg);
                    }
                    refreshAll();
                    try { window.dispatchEvent(new CustomEvent('suite:rtl-fonts-updated', { detail: { fonts: getFonts() } })); } catch (_) {}
                    return { ...state };
                },
                toggle: () => { setRTLActive(!state.isRTL); return { ...state }; },
                refresh: () => refreshAll(),
            };
            refreshAll();
        }

        if (document.readyState === 'loading' && !document.head) {
            document.addEventListener('DOMContentLoaded', init, { once: true });
        } else {
            init();
        }
    }

    if (root) {
        root.__antigravityMountAppRtl = mountAppRtl;
    }
})(typeof window !== 'undefined' ? window : globalThis);
