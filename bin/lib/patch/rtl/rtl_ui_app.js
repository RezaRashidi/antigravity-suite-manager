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
            } catch (_) {}
            return false;
        }

        function isAntigravityReady() {
            try {
                if (!document || !document.body) return false;
                if (headless) return true;
                const r = document.getElementById('root');
                if (!r || !r.children || r.children.length === 0) return false;
                return Boolean(
                    document.querySelector('[role="navigation"]') ||
                    document.querySelector('[role="main"]') ||
                    document.querySelector('[contenteditable="true"]') ||
                    document.querySelector('.leading-relaxed, [data-testid="artifact-view"], .markdown-body')
                );
            } catch (_) {
                return false;
            }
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

            let widgetStyle = document.getElementById('rtl-widget-style');
            if (!widgetStyle) {
                widgetStyle = document.createElement('style');
                widgetStyle.id = 'rtl-widget-style';
                widgetStyle.textContent = `
                    #rtl-dropdown-panel.ag-rtl-panel {
                        position: fixed;
                        z-index: 999999;
                        width: 268px;
                        padding: 12px;
                        border-radius: 10px;
                        direction: ltr;
                        app-region: no-drag;
                        -webkit-app-region: no-drag;
                        font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
                        font-size: 13px;
                        background-color: var(--popover, var(--card, #18181b));
                        color: var(--popover-foreground, var(--foreground, #f4f4f5));
                        border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
                        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
                        box-sizing: border-box;
                        transition: transform 0.14s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.14s ease;
                        transform-origin: top right;
                    }
                    #rtl-dropdown-panel * {
                        app-region: no-drag;
                        -webkit-app-region: no-drag;
                    }
                    #rtl-dropdown-panel.ag-rtl-hidden {
                        transform: scale(0.95);
                        opacity: 0;
                        pointer-events: none;
                        visibility: hidden;
                    }
                    #rtl-dropdown-panel.ag-rtl-visible {
                        transform: scale(1);
                        opacity: 1;
                        pointer-events: auto;
                        visibility: visible;
                    }
                    .ag-rtl-sep {
                        height: 1px;
                        background-color: var(--border, rgba(255, 255, 255, 0.1));
                        margin: 8px -12px;
                    }
                    .ag-rtl-row {
                        display: flex;
                        align-items: center;
                        justify-content: space-between;
                        gap: 8px;
                        min-height: 28px;
                        padding: 0 2px;
                    }
                    .ag-rtl-label {
                        font-size: 12px;
                        font-weight: 500;
                        opacity: 0.88;
                        white-space: nowrap;
                    }
                    .ag-rtl-input {
                        width: 128px;
                        height: 24px;
                        padding: 3px 8px;
                        font-size: 12px;
                        border-radius: 5px;
                        background-color: var(--muted, #27272a);
                        color: var(--foreground, #f4f4f5);
                        border: 1px solid var(--border, rgba(255, 255, 255, 0.15));
                        outline: none;
                        box-sizing: border-box;
                    }
                    .ag-rtl-input:focus {
                        border-color: var(--color-primary, var(--primary, #3b82f6));
                    }
                    .ag-rtl-switch {
                        position: relative;
                        display: inline-flex;
                        align-items: center;
                        width: 40px;
                        height: 22px;
                        padding: 0;
                        border: none;
                        border-radius: 9999px;
                        cursor: pointer;
                        background-color: rgba(156, 163, 175, 0.4);
                        transition: background-color 0.18s ease;
                        outline: none;
                        flex-shrink: 0;
                    }
                    .ag-rtl-switch[aria-checked="true"] {
                        background-color: var(--color-primary, var(--primary, #2563eb));
                    }
                    .ag-rtl-knob {
                        width: 16px;
                        height: 16px;
                        border-radius: 9999px;
                        background: #ffffff;
                        box-shadow: 0 1px 2px rgba(0,0,0,0.3);
                        transition: transform 0.18s ease;
                        transform: translateX(3px);
                    }
                    .ag-rtl-switch[aria-checked="true"] .ag-rtl-knob {
                        transform: translateX(21px);
                    }
                    .ag-rtl-kbd {
                        display: inline-flex;
                        align-items: center;
                        justify-content: center;
                        min-width: 18px;
                        height: 18px;
                        padding: 0 5px;
                        font-size: 10px;
                        font-weight: 600;
                        color: var(--muted-foreground, #a1a1aa);
                        background-color: var(--muted, rgba(255,255,255,0.08));
                        border: 1px solid var(--border, rgba(255,255,255,0.15));
                        border-radius: 4px;
                    }
                    .ag-rtl-disabled {
                        opacity: 0.42;
                        pointer-events: none;
                    }
                `;
                document.head.appendChild(widgetStyle);
            }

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
                    try { if (_rtlTok) console.log('SAVE_RTL_CONFIG|' + _rtlTok + '|' + JSON.stringify(state)); } catch (_) {}
                };
                if (saveTimer) clearTimeout(saveTimer);
                if (immediate) flush();
                else saveTimer = setTimeout(flush, 250);
            }

            function applyStyles() {
                if (state.isRTL && typeof styles.ensureGoogleFontLink === 'function') {
                    styles.ensureGoogleFontLink(document);
                }
                rtlStyle.textContent = state.isRTL
                    ? styles.buildDynamicCSS(state, '', liveUserFontAssets)
                    : styles.buildDisabledCSS();
            }

            function el(tag, props, children) {
                const node = document.createElement(tag);
                if (props) {
                    for (const k of Object.keys(props)) {
                        if (k === 'className') node.className = props[k];
                        else if (k === 'text') node.textContent = props[k];
                        else if (k === 'style') node.style.cssText = props[k];
                        else if (k.startsWith('aria-') || k === 'role' || k === 'type' || k === 'id' || k === 'title' || k === 'placeholder' || k === 'min' || k === 'max' || k === 'step') {
                            node.setAttribute(k, String(props[k]));
                        } else {
                            node[k] = props[k];
                        }
                    }
                }
                if (Array.isArray(children)) {
                    for (const c of children) {
                        if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
                    }
                }
                return node;
            }

            const topbarBtn = el('button', {
                id: 'rtl-topbar-btn',
                type: 'button',
                title: 'Antigravity RTL (Alt+R)',
                className: 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
                style: 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;'
            }, [
                el('span', { text: 'RTL', style: 'opacity:0.88;' })
            ]);

            const widgetWrapper = el('div', {
                id: 'rtl-topbar-wrapper',
                className: 'relative inline-flex items-center',
                style: 'app-region: no-drag;'
            }, [topbarBtn]);

            const isMac = /Mac/i.test(navigator.userAgent || navigator.platform || '');
            const kbdGroup = el('span', { style: 'display:inline-flex;align-items:center;gap:4px;' }, [
                el('kbd', { className: 'ag-rtl-kbd', text: isMac ? '⌥' : 'Alt' }),
                el('kbd', { className: 'ag-rtl-kbd', text: 'R' })
            ]);

            const toggleLabel = el('span', { id: 'rtl-toggle-label', className: 'ag-rtl-label', text: state.isRTL ? 'Enabled' : 'Disabled' });
            const toggleBtn = el('button', {
                id: 'rtl-toggle-btn',
                type: 'button',
                role: 'switch',
                'aria-checked': state.isRTL ? 'true' : 'false',
                className: 'ag-rtl-switch'
            }, [el('span', { id: 'rtl-toggle-knob', className: 'ag-rtl-knob' })]);

            const forceBtn = el('button', {
                id: 'rtl-force-btn',
                type: 'button',
                role: 'switch',
                'aria-checked': state.forceRTL ? 'true' : 'false',
                className: 'ag-rtl-switch'
            }, [el('span', { id: 'rtl-force-knob', className: 'ag-rtl-knob' })]);
            const forceRow = el('div', {
                id: 'rtl-force-row',
                className: `ag-rtl-row ${state.isRTL ? '' : 'ag-rtl-disabled'}`
            }, [
                el('span', { className: 'ag-rtl-label', text: 'Force RTL', title: 'Force RTL direction (tables stay intact)' }),
                forceBtn
            ]);

            const faInput = el('input', { id: 'rtl-fafont-input', type: 'text', placeholder: 'Default: Vazirmatn', className: 'ag-rtl-input', value: state.faFont });
            const selectStyle = 'cursor:pointer;padding:2px 6px;';
            const fwSelect = el('select', { id: 'rtl-fw-select', className: 'ag-rtl-input', style: selectStyle });
            const enInput = el('input', { id: 'rtl-enfont-input', type: 'text', placeholder: 'Default: System', className: 'ag-rtl-input', value: state.enFont });
            const codeInput = el('input', { id: 'rtl-codefont-input', type: 'text', placeholder: 'Default: System', className: 'ag-rtl-input', value: state.codeFont });
            const lhInput = el('select', { id: 'rtl-lh-input', className: 'ag-rtl-input', style: selectStyle });
            const fsInput = el('select', { id: 'rtl-fs-input', className: 'ag-rtl-input', style: selectStyle });

            function fillSelectOptions(sel, opts, currentVal) {
                sel.textContent = '';
                let hasSaved = currentVal === '';
                for (const o of opts) {
                    if (o.value === currentVal) hasSaved = true;
                    sel.appendChild(el('option', { value: o.value, text: o.label }));
                }
                if (!hasSaved && currentVal) {
                    sel.appendChild(el('option', { value: currentVal, text: currentVal }));
                }
                sel.value = currentVal || '';
            }
            function rebuildWeightOptions() {
                const opts = typeof styles.getAvailableWeights === 'function'
                    ? styles.getAvailableWeights(getFonts(), state.faFont)
                    : [{ value: '', label: 'Auto' }];
                fillSelectOptions(fwSelect, opts, state.fw);
            }
            rebuildWeightOptions();
            fillSelectOptions(lhInput, typeof styles.getLineHeightOptions === 'function' ? styles.getLineHeightOptions() : [{ value: '1.6', label: '1.6 (Default)' }], state.lh);
            fillSelectOptions(fsInput, typeof styles.getFontSizeOptions === 'function' ? styles.getFontSizeOptions() : [{ value: '16', label: '16px (Default)' }], state.fs);

            const settingsWrapper = el('div', {
                id: 'rtl-settings-wrapper',
                className: state.isRTL ? '' : 'ag-rtl-disabled',
                style: 'display:flex;flex-direction:column;gap:6px;'
            }, [
                el('div', { className: 'ag-rtl-row' }, [el('span', { className: 'ag-rtl-label', text: 'FA/AR Font' }), faInput]),
                el('div', { className: 'ag-rtl-row' }, [el('span', { className: 'ag-rtl-label', text: 'Font Weight' }), fwSelect]),
                el('div', { className: 'ag-rtl-row' }, [el('span', { className: 'ag-rtl-label', text: 'EN Font' }), enInput]),
                el('div', { className: 'ag-rtl-row' }, [el('span', { className: 'ag-rtl-label', text: 'Code Font' }), codeInput]),
                el('div', { className: 'ag-rtl-row' }, [el('span', { className: 'ag-rtl-label', text: 'Line Height' }), lhInput]),
                el('div', { className: 'ag-rtl-row' }, [el('span', { className: 'ag-rtl-label', text: 'Font Size' }), fsInput])
            ]);

            const dropdownPanel = el('div', {
                id: 'rtl-dropdown-panel',
                className: 'ag-rtl-panel ag-rtl-hidden'
            }, [
                el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding-bottom:2px;' }, [
                    el('span', { style: 'font-size:11px;font-weight:600;letter-spacing:0.04em;opacity:0.7;', text: 'ANTIGRAVITY RTL' }),
                    kbdGroup
                ]),
                el('div', { className: 'ag-rtl-sep' }),
                el('div', { style: 'display:flex;flex-direction:column;gap:6px;' }, [
                    el('div', { className: 'ag-rtl-row' }, [toggleLabel, toggleBtn]),
                    forceRow
                ]),
                el('div', { className: 'ag-rtl-sep' }),
                settingsWrapper
            ]);

            function attachElements() {
                // Consolidated inside Turbo modal; no separate topbar button mounted.
            }

            const watcher = engine.createWatcher(
                document,
                () => ({ isRTL: state.isRTL, forceRTL: state.forceRTL }),
                () => {}
            );

            function syncUiControls() {
                toggleLabel.textContent = state.isRTL ? 'Enabled' : 'Disabled';
                toggleBtn.setAttribute('aria-checked', state.isRTL ? 'true' : 'false');
                forceBtn.setAttribute('aria-checked', state.forceRTL ? 'true' : 'false');
                forceRow.classList.toggle('ag-rtl-disabled', !state.isRTL);
                settingsWrapper.classList.toggle('ag-rtl-disabled', !state.isRTL);
                try { window.dispatchEvent(new CustomEvent('suite:rtl-updated', { detail: { ...state } })); } catch (_) {}
            }

            function refreshAll() {
                syncUiControls();
                applyStyles();
                if (!state.isRTL) engine.clearAll(document);
                watcher.flushAll();
            }

            function setRTLActive(active) {
                state.isRTL = Boolean(active);
                saveConfig(true);
                refreshAll();
            }

            toggleBtn.addEventListener('click', () => setRTLActive(!state.isRTL));
            forceBtn.addEventListener('click', () => {
                if (!state.isRTL) return;
                state.forceRTL = !state.forceRTL;
                saveConfig(true);
                refreshAll();
            });

            const fontMenus = [];
            for (const [inp, key, kind] of [[faInput, 'faFont', 'fa'], [enInput, 'enFont', 'en'], [codeInput, 'codeFont', 'code']]) {
                const applyFont = (val, immediate) => {
                    state[key] = val.trim();
                    if (key === 'faFont') rebuildWeightOptions();
                    saveConfig(immediate);
                    applyStyles();
                };
                inp.addEventListener('focus', () => { void requestFontsRefresh(false); });
                inp.addEventListener('input', () => applyFont(inp.value, false));
                if (typeof styles.attachFontAutocomplete === 'function') {
                    fontMenus.push(styles.attachFontAutocomplete(document, inp, kind, getFonts, (chosen) => {
                        applyFont(chosen, true);
                    }, false));
                }
            }
            fwSelect.addEventListener('change', () => {
                state.fw = fwSelect.value;
                saveConfig(true);
                applyStyles();
            });
            lhInput.addEventListener('change', () => {
                state.lh = lhInput.value;
                saveConfig(true);
                applyStyles();
            });
            fsInput.addEventListener('change', () => {
                state.fs = fsInput.value;
                saveConfig(true);
                applyStyles();
            });

            let isDropdownOpen = false;

            function updateDropdownPosition() {
                const rect = topbarBtn.getBoundingClientRect();
                dropdownPanel.style.top = (rect.bottom + 6) + 'px';
                dropdownPanel.style.right = Math.max(8, window.innerWidth - rect.right) + 'px';
            }

            function toggleDropdown(show) {
                const next = show !== undefined ? show : !isDropdownOpen;
                if (next === isDropdownOpen) return;
                isDropdownOpen = next;
                if (next) {
                    if (!state.panelSeen) {
                        state.panelSeen = true;
                        syncUiControls();
                        saveConfig(true);
                    }
                    updateDropdownPosition();
                    dropdownPanel.classList.remove('ag-rtl-hidden');
                    dropdownPanel.classList.add('ag-rtl-visible');
                    topbarBtn.classList.add('bg-muted/60');
                    topbarBtn.setAttribute('aria-expanded', 'true');
                } else {
                    for (const fm of fontMenus) fm.close();
                    dropdownPanel.classList.remove('ag-rtl-visible');
                    dropdownPanel.classList.add('ag-rtl-hidden');
                    topbarBtn.classList.remove('bg-muted/60');
                    topbarBtn.setAttribute('aria-expanded', 'false');
                }
            }

            topbarBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleDropdown();
            });
            dropdownPanel.addEventListener('click', (e) => e.stopPropagation());
            document.addEventListener('click', (e) => {
                if (!isDropdownOpen) return;
                const fontMenu = document.getElementById('ag-rtl-font-menu');
                if (fontMenu && fontMenu.contains(e.target)) return;
                if (!dropdownPanel.contains(e.target) && !topbarBtn.contains(e.target)) {
                    toggleDropdown(false);
                }
            });
            document.addEventListener('keydown', (e) => {
                if (isDropdownOpen && e.key === 'Escape') toggleDropdown(false);
            });
            window.addEventListener('resize', () => {
                if (isDropdownOpen) updateDropdownPosition();
            }, { passive: true });

            engine.onToggleShortcut(document, () => setRTLActive(!state.isRTL));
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
                    faInput.value = state.faFont || '';
                    enInput.value = state.enFont || '';
                    codeInput.value = state.codeFont || '';
                    rebuildWeightOptions();
                    lhInput.value = state.lh || '1.6';
                    fsInput.value = state.fs || '16';
                    refreshAll();
                    try { window.dispatchEvent(new CustomEvent('suite:rtl-fonts-updated', { detail: { fonts: getFonts() } })); } catch (_) {}
                    return { ...state };
                },
                toggle: () => { setRTLActive(!state.isRTL); return { ...state }; },
                refresh: () => refreshAll(),
            };
            refreshAll();
        }

        let mounted = false;
        let timer = null;
        let startupObs = null;

        function tryMount() {
            if (mounted) return;
            if (isAntigravityReady()) {
                mounted = true;
                if (timer) clearInterval(timer);
                if (startupObs) try { startupObs.disconnect(); } catch (_) {}
                init();
            }
        }

        tryMount();
        if (!mounted) {
            let attempts = 0;
            try {
                startupObs = new MutationObserver(() => tryMount());
                startupObs.observe(document.documentElement || document.body, { childList: true, subtree: true });
            } catch (_) {}
            timer = setInterval(() => {
                attempts++;
                if (attempts > 120) {
                    clearInterval(timer);
                    if (startupObs) try { startupObs.disconnect(); } catch (_) {}
                    return;
                }
                tryMount();
            }, 350);
        }
    }

    if (root) {
        root.__antigravityMountAppRtl = mountAppRtl;
    }
})(typeof window !== 'undefined' ? window : globalThis);
