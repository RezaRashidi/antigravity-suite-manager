/**
 * Antigravity IDE RTL Client UI
 * Injected into workbench window & chat subframes.
 * Uses pure DOM builders (Trusted Types safe), debounced saves, and system font autocomplete.
 */
(function (root) {
    'use strict';

    function mountIdeRtl(fontBase64, rtlConfig, systemFonts, headless, bridgeToken, initialUserFontAssets) {
        if (systemFonts && Array.isArray(systemFonts.all) && systemFonts.all.length > 0) {
            window.__AGY_RTL_FONTS__ = systemFonts;
        }
        if (initialUserFontAssets !== undefined) {
            window.__AGY_RTL_USER_FONTS__ = initialUserFontAssets;
        }
        if (window.__antigravity_rtl_injected) return;
        window.__antigravity_rtl_injected = true;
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
            if (cached && Array.isArray(cached.all) && cached.all.length > 0) return cached;
            if (systemFonts && (Array.isArray(systemFonts) || (Array.isArray(systemFonts.all) && systemFonts.all.length > 0))) return systemFonts;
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

        let baseFontStyle = document.getElementById('antigravity-rtl-base-font');
        if (!baseFontStyle) {
            baseFontStyle = document.createElement('style');
            baseFontStyle.id = 'antigravity-rtl-base-font';
            baseFontStyle.textContent = styles.buildBaseFontCSS(fontBase64 || '');
            (document.head || document.documentElement).appendChild(baseFontStyle);
        }

        let rtlStyle = document.getElementById('antigravity-rtl-style');
        if (!rtlStyle) {
            rtlStyle = document.createElement('style');
            rtlStyle.id = 'antigravity-rtl-style';
            (document.head || document.documentElement).appendChild(rtlStyle);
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
            if (!fontBase64 && state.isRTL && typeof styles.ensureGoogleFontLink === 'function') {
                styles.ensureGoogleFontLink(document);
            }
            rtlStyle.textContent = state.isRTL
                ? styles.buildDynamicCSS(state, fontBase64 || '', liveUserFontAssets)
                : styles.buildDisabledCSS();
        }

        function el(tag, css, children, attrs) {
            const node = document.createElement(tag);
            if (css) node.style.cssText = css;
            if (attrs) Object.assign(node, attrs);
            if (Array.isArray(children)) {
                for (const c of children) {
                    if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
                }
            } else if (typeof children === 'string') {
                node.textContent = children;
            }
            return node;
        }

        const fontMenus = [];
        let isPanelOpen = false;

        function closePanel() {
            const panel = document.getElementById('antigravity-rtl-settings-panel');
            if (panel) panel.style.display = 'none';
            for (const fm of fontMenus) fm.close();
            isPanelOpen = false;
        }

        function ensureSettingsPanel() {
            let panel = document.getElementById('antigravity-rtl-settings-panel');
            if (panel) return panel;

            panel = el('div', `
                display: none;
                position: fixed;
                z-index: 100000;
                bottom: 28px;
                right: 12px;
                width: 280px;
                background: var(--vscode-editorWidget-background, #1e293b);
                color: var(--vscode-editorWidget-foreground, #f3f4f6);
                border: 1px solid var(--vscode-widget-border, #334155);
                border-radius: 10px;
                box-shadow: 0 14px 34px rgba(0, 0, 0, 0.55);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 12px;
                padding: 12px 14px;
                direction: ltr;
                box-sizing: border-box;
                user-select: none;
            `, null, { id: 'antigravity-rtl-settings-panel' });

            const closeBtn = el('button', 'background:none;border:none;color:inherit;cursor:pointer;font-size:15px;line-height:1;opacity:0.7;padding:2px;', '✕', { id: 'rtl-panel-close-btn', type: 'button', title: 'Close' });
            const header = el('div', 'display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--vscode-widget-border, rgba(255,255,255,0.14));', [
                el('div', null, [
                    el('span', 'font-weight:600;font-size:12px;display:block;', 'Antigravity RTL'),
                    el('span', 'font-size:10px;opacity:0.65;', 'Alt+R to toggle')
                ]),
                closeBtn
            ]);
            panel.appendChild(header);

            const toggleLabel = el('span', 'font-weight:500;font-size:12px;', state.isRTL ? 'Enabled' : 'Disabled', { id: 'rtl-panel-toggle-label' });
            const masterKnob = el('span', `display:block;width:16px;height:16px;border-radius:50%;background:#ffffff;position:absolute;top:3px;left:${state.isRTL ? '21px' : '3px'};transition:left 0.18s;`, null, { id: 'rtl-panel-master-knob' });
            const masterBtn = el('button', `cursor:pointer;width:40px;height:22px;border-radius:11px;border:none;background:${state.isRTL ? 'var(--vscode-button-background, #3b82f6)' : '#64748b'};position:relative;padding:0;outline:none;`, [masterKnob], { id: 'rtl-panel-master-btn', type: 'button' });
            panel.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;', [toggleLabel, masterBtn]));

            const panelBody = el('div', `display:flex;flex-direction:column;gap:8px;opacity:${state.isRTL ? '1' : '0.4'};pointer-events:${state.isRTL ? 'auto' : 'none'};`, null, { id: 'rtl-panel-body' });

            const forceKnob = el('span', `display:block;width:12px;height:12px;border-radius:50%;background:#ffffff;position:absolute;top:3px;left:${state.forceRTL ? '19px' : '3px'};transition:left 0.18s;`, null, { id: 'rtl-panel-force-knob' });
            const forceBtn = el('button', `cursor:pointer;width:34px;height:18px;border-radius:9px;border:none;background:${state.forceRTL ? 'var(--vscode-button-background, #3b82f6)' : '#64748b'};position:relative;padding:0;outline:none;`, [forceKnob], { id: 'rtl-panel-force-btn', type: 'button' });
            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;', [
                el('span', 'font-size:11px;opacity:0.85;', 'Force RTL', { title: 'Force RTL direction (tables stay intact)' }),
                forceBtn
            ]));

            const inputStyle = 'width:136px;padding:4px 8px;font-size:11px;border-radius:5px;border:1px solid var(--vscode-input-border,#334155);background:var(--vscode-input-background,#0f172a);color:var(--vscode-input-foreground,#f3f4f6);outline:none;box-sizing:border-box;';
            const faInput = el('input', inputStyle, null, { id: 'rtl-panel-fa-font', type: 'text', placeholder: 'Default: Vazirmatn', value: state.faFont });
            const selectStyle = inputStyle + 'cursor:pointer;padding:3px 6px;';
            const fwSelect = el('select', selectStyle, null, { id: 'rtl-panel-fw' });
            const enInput = el('input', inputStyle, null, { id: 'rtl-panel-en-font', type: 'text', placeholder: 'Default: System', value: state.enFont });
            const codeInput = el('input', inputStyle, null, { id: 'rtl-panel-code-font', type: 'text', placeholder: 'Default: System', value: state.codeFont });
            const lhInput = el('select', selectStyle, null, { id: 'rtl-panel-lh' });
            const fsInput = el('select', selectStyle, null, { id: 'rtl-panel-fs' });

            function fillSelectOptions(sel, opts, currentVal) {
                sel.textContent = '';
                let hasSaved = currentVal === '';
                for (const o of opts) {
                    if (o.value === currentVal) hasSaved = true;
                    sel.appendChild(el('option', null, o.label, { value: o.value }));
                }
                if (!hasSaved && currentVal) {
                    sel.appendChild(el('option', null, currentVal, { value: currentVal }));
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

            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [el('span', 'font-size:11px;', 'FA Font'), faInput]));
            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [el('span', 'font-size:11px;', 'Weight'), fwSelect]));
            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [el('span', 'font-size:11px;', 'EN Font'), enInput]));
            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [el('span', 'font-size:11px;', 'Code Font'), codeInput]));
            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [el('span', 'font-size:11px;', 'Line Height'), lhInput]));
            panelBody.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [el('span', 'font-size:11px;', 'Font Size'), fsInput]));

            panel.appendChild(panelBody);
            document.body.appendChild(panel);

            closeBtn.addEventListener('click', closePanel);
            masterBtn.addEventListener('click', () => setRTLActive(!state.isRTL));
            forceBtn.addEventListener('click', () => {
                if (!state.isRTL) return;
                state.forceRTL = !state.forceRTL;
                saveConfig(true);
                refreshAll();
            });

            for (const [inp, key, kind] of [[faInput, 'faFont', 'fa'], [enInput, 'enFont', 'en'], [codeInput, 'codeFont', 'code']]) {
                inp.addEventListener('focus', () => { void requestFontsRefresh(false); });
                inp.addEventListener('input', () => {
                    state[key] = inp.value.trim();
                    if (key === 'faFont') rebuildWeightOptions();
                    saveConfig(false);
                    applyStyles();
                });
                if (typeof styles.attachFontAutocomplete === 'function') {
                    fontMenus.push(styles.attachFontAutocomplete(document, inp, kind, getFonts, (chosen) => {
                        state[key] = chosen.trim();
                        if (key === 'faFont') rebuildWeightOptions();
                        saveConfig(true);
                        applyStyles();
                    }, true));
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

            return panel;
        }

        function syncPanelAndStatusBar() {
            const toggleLabel = document.getElementById('rtl-panel-toggle-label');
            if (toggleLabel) toggleLabel.textContent = state.isRTL ? 'Enabled' : 'Disabled';
            const masterBtn = document.getElementById('rtl-panel-master-btn');
            const masterKnob = document.getElementById('rtl-panel-master-knob');
            if (masterBtn && masterKnob) {
                masterBtn.style.background = state.isRTL ? 'var(--vscode-button-background, #3b82f6)' : '#64748b';
                masterKnob.style.left = state.isRTL ? '21px' : '3px';
            }
            const panelBody = document.getElementById('rtl-panel-body');
            if (panelBody) {
                panelBody.style.opacity = state.isRTL ? '1' : '0.4';
                panelBody.style.pointerEvents = state.isRTL ? 'auto' : 'none';
            }
            const forceBtn = document.getElementById('rtl-panel-force-btn');
            const forceKnob = document.getElementById('rtl-panel-force-knob');
            if (forceBtn && forceKnob) {
                forceBtn.style.background = state.forceRTL ? 'var(--vscode-button-background, #3b82f6)' : '#64748b';
                forceKnob.style.left = state.forceRTL ? '19px' : '3px';
            }
            try { window.dispatchEvent(new CustomEvent('suite:rtl-updated', { detail: { ...state } })); } catch (_) {}
        }

        function tryInsertStatusBarItem() {
            // Consolidated inside Turbo modal; no separate statusbar item mounted.
        }

        const watcher = engine.createWatcher(
            document,
            () => ({ isRTL: state.isRTL, forceRTL: state.forceRTL }),
            () => {}
        );

        function refreshAll() {
            applyStyles();
            if (!state.isRTL) engine.clearAll(document);
            watcher.flushAll();
            syncPanelAndStatusBar();
        }

        function setRTLActive(active) {
            state.isRTL = Boolean(active);
            saveConfig(true);
            refreshAll();
        }

        const ideRtlScope = (typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
            ? new window.__AntigravityRuntimeTS.DisposableScope()
            : null;
        const onDocClick = (e) => {
            if (!isPanelOpen) return;
            const panel = document.getElementById('antigravity-rtl-settings-panel');
            const item = document.getElementById('antigravity-rtl-statusbar-btn');
            const fontMenu = document.getElementById('ag-rtl-font-menu');
            if (fontMenu && fontMenu.contains(e.target)) return;
            if (panel && panel.contains(e.target)) return;
            if (item && (item === e.target || item.contains(e.target))) return;
            closePanel();
        };
        const onDocKeydown = (e) => {
            if (isPanelOpen && e.key === 'Escape') closePanel();
        };
        if (ideRtlScope) {
            ideRtlScope.on(document, 'click', onDocClick);
            ideRtlScope.on(document, 'keydown', onDocKeydown);
            ideRtlScope.add(() => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } });
            ideRtlScope.add(() => watcher?.disconnect?.());
            if (typeof window.addEventListener === 'function') {
                window.addEventListener('pagehide', () => ideRtlScope.dispose(), { once: true });
            }
        } else {
            document.addEventListener('click', onDocClick);
            document.addEventListener('keydown', onDocKeydown);
        }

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
                const faEl = document.getElementById('rtl-panel-fa-font');
                if (faEl) faEl.value = state.faFont || '';
                const enEl = document.getElementById('rtl-panel-en-font');
                if (enEl) enEl.value = state.enFont || '';
                const codeEl = document.getElementById('rtl-panel-code-font');
                if (codeEl) codeEl.value = state.codeFont || '';
                const lhEl = document.getElementById('rtl-panel-lh');
                if (lhEl) lhEl.value = state.lh || '1.6';
                const fsEl = document.getElementById('rtl-panel-fs');
                if (fsEl) fsEl.value = state.fs || '16';
                const fwEl = document.getElementById('rtl-panel-fw');
                if (fwEl) fwEl.value = state.fw || '';
                refreshAll();
                try { window.dispatchEvent(new CustomEvent('suite:rtl-fonts-updated', { detail: { fonts: getFonts() } })); } catch (_) {}
                return { ...state };
            },
            toggle: () => { setRTLActive(!state.isRTL); return { ...state }; },
            refresh: () => refreshAll(),
        };
        refreshAll();
    }

    if (root) {
        root.__antigravityMountIdeRtl = mountIdeRtl;
    }
})(typeof window !== 'undefined' ? window : globalThis);
