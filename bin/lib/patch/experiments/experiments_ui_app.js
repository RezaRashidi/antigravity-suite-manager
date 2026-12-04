/**
 * Antigravity App (Standalone) Experiment Flags UI, Artifact Width & Fail-Open Context/Cost Pill.
 * Zero innerHTML (Trusted Types safe), styled identically to rtl_ui_app.js.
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
        const feat = root?.__antigravitySuiteFeatures || null;

        function el(tag, props, children) {
            const node = document.createElement(tag);
            if (props) {
                for (const [k, v] of Object.entries(props)) {
                    if (k === 'className') node.className = v;
                    else if (k === 'text') node.textContent = v;
                    else if (k === 'style') node.style.cssText = v;
                    else if (k === 'dataset') Object.assign(node.dataset, v);
                    else node.setAttribute(k, String(v));
                }
            }
            if (Array.isArray(children)) {
                for (const c of children) if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            }
            return node;
        }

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
                globalThis.__SUITE_SIDEBAR_LIMIT = Number(state.config.sidebarChatLimit || 0);
                globalThis.__SUITE_CONTEXT_TARGET = Number(state.config.contextTarget || 0);
                globalThis.__SUITE_AUTO_RECOVER_STALL = state.flags['enable-auto-recover-stall'] !== false;
                globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC = state.flags['enable-thinking-stall-watchdog'] === false
                    ? 0
                    : Number(state.config.thinkingStallTimeoutSec !== undefined ? state.config.thinkingStallTimeoutSec : 100);
                globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC = Number(state.config.workingStallTimeoutSec !== undefined ? state.config.workingStallTimeoutSec : 90);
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
            if (feat) feat.applyCompactLayout(Boolean(state.flags['enable-compact-layout']));
            const flush = () => {
                saveTimer = null;
                const payload = { flags: state.flags, config: state.config, uiSeen: state.uiSeen };
                try { if (_tok) console.log('SAVE_EXPERIMENTS_CONFIG|' + _tok + '|' + JSON.stringify(payload)); } catch (_) {}
                try {
                    const _rb = (typeof window !== 'undefined' && window.__AGY_ROUTER_HOST__) || 'http://127.0.0.1:41999';
                    fetch(_rb + '/api/experiments', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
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
            try { if (_tok) console.log('SUITE_RELAUNCH_APP|' + _tok); } catch (_) {}
        }

        syncLocalStorage();
        applyArtifactWidthStyle();
        if (feat) {
            feat.applyCompactLayout(Boolean(state.flags['enable-compact-layout']));
            feat.mountFileContextMenu(
                () => state.flags['enable-file-context-menu'] !== false,
                (action, filePath) => { if (_tok) console.log('SUITE_FILE_ACTION|' + _tok + '|' + JSON.stringify({ action, filePath })); }
            );
            feat.mountFullTextSearch(() => state.flags['enable-fulltext-search'] !== false);
            feat.mountSpeedTelemetry(() => state.flags['enable-speed-telemetry'] !== false);
            feat.mountStallAutoRecover?.(
                () => state.flags['enable-auto-recover-stall'] !== false,
                () => Number(state.config.workingStallTimeoutSec !== undefined ? state.config.workingStallTimeoutSec : 90)
            );
            feat.mountResponseCopyAndSave?.(
                () => state.flags['enable-clean-copy-and-save'] !== false,
                (exportPayload) => { if (_tok) console.log('SUITE_EXPORT_RESPONSE|' + _tok + '|' + JSON.stringify(exportPayload)); }
            );
            feat.mountCostIconGuard?.();
        }
        if (headless) return;

        function ensureStyles() {
            if (document.getElementById('suite-flags-widget-style')) return;
            const st = document.createElement('style');
            st.id = 'suite-flags-widget-style';
            st.textContent = `
                #suite-flags-dropdown-panel {
                    position: fixed;
                    z-index: 999999;
                    width: 344px;
                    max-height: min(540px, calc(100vh - 56px));
                    overflow-y: auto;
                    padding: 12px;
                    border-radius: 10px;
                    direction: ltr;
                    app-region: no-drag;
                    -webkit-app-region: no-drag;
                    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
                    font-size: 12.5px;
                    background-color: var(--popover, var(--card, #18181b));
                    color: var(--popover-foreground, var(--foreground, #f4f4f5));
                    border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
                    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.4);
                    box-sizing: border-box;
                    transition: transform 0.14s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.14s ease;
                    transform-origin: top right;
                }
                #suite-flags-dropdown-panel * {
                    app-region: no-drag;
                    -webkit-app-region: no-drag;
                }
                #suite-flags-dropdown-panel.ag-exp-hidden {
                    transform: scale(0.95);
                    opacity: 0;
                    pointer-events: none;
                    visibility: hidden;
                }
                #suite-flags-dropdown-panel.ag-exp-visible {
                    transform: scale(1);
                    opacity: 1;
                    pointer-events: auto;
                    visibility: visible;
                }
                .ag-exp-sep { height: 1px; background: var(--border, rgba(255,255,255,0.1)); margin: 8px -12px; }
                .ag-exp-grp { font-size: 10.5px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; opacity: 0.6; margin: 6px 0 4px; }
                .ag-exp-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 0; }
                .ag-exp-meta { display: flex; flex-direction: column; min-width: 0; }
                .ag-exp-name { font-size: 12px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .ag-exp-desc { font-size: 10.5px; opacity: 0.65; line-height: 1.25; }
                .ag-exp-badge { font-size: 9.5px; padding: 0 5px; border-radius: 999px; background: rgba(245, 158, 11, 0.16); color: #f59e0b; margin-left: 5px; }
                .ag-exp-switch { position: relative; width: 32px; height: 18px; border-radius: 999px; border: none; padding: 0; cursor: pointer; flex-shrink: 0; transition: background-color 0.15s ease; background: #52525b; }
                .ag-exp-switch[aria-checked="true"] { background: #3b82f6; }
                .ag-exp-knob { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; transition: transform 0.15s ease; pointer-events: none; }
                .ag-exp-switch[aria-checked="true"] .ag-exp-knob { transform: translateX(14px); }
                .ag-exp-btn { border: 1px solid var(--border, rgba(255,255,255,0.16)); background: transparent; color: inherit; border-radius: 6px; padding: 4px 8px; font-size: 11px; cursor: pointer; }
                .ag-exp-btn:hover { background: var(--muted, rgba(255,255,255,0.08)); }
                .ag-exp-restart { background: #f59e0b; color: #18181b; border: none; border-radius: 6px; padding: 5px 10px; font-size: 11.5px; font-weight: 600; cursor: pointer; }
                .ag-exp-restart:hover { filter: brightness(1.06); }
                .ag-exp-dot { position: absolute; top: 3px; right: 3px; width: 5px; height: 5px; border-radius: 50%; background: #f59e0b; display: none; pointer-events: none; }
            `;
            (document.head || document.documentElement).appendChild(st);
        }

        function initPanel() {
            ensureStyles();

            const dot = el('span', { className: 'ag-exp-dot' });
            const btnLabel = el('span', { text: 'Flags', style: 'opacity:0.88;' });
            const topBtn = el('button', {
                id: 'suite-flags-topbar-btn',
                type: 'button',
                title: 'Experiment Flags & Context/Cost Settings',
                className: 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
                style: 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;',
            }, [btnLabel, dot]);

            const shareCountBadge = el('span', {
                id: 'suite-share-count-badge',
                style: 'display:none;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:600;line-height:1.3;background:rgba(148,163,184,0.16);border:1px solid rgba(148,163,184,0.3);color:inherit;opacity:0.85;',
            });
            const shareBtn = el('button', {
                id: 'suite-share-topbar-btn',
                type: 'button',
                title: 'Share Active Chat over LAN Browser Link',
                className: 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
                style: 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;',
            }, [el('span', { text: 'Share', style: 'opacity:0.88;' }), shareCountBadge]);
            shareBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (feat && typeof feat.openShareChatModal === 'function') feat.openShareChatModal();
            });

            function applyShareCounts(counts) {
                if (!counts || typeof counts !== 'object') return;
                const limited = Math.max(0, Number(counts.limited || 0));
                const full = Math.max(0, Number(counts.full || 0));
                const srv = Number(counts.server || 0) > 0 ? 1 : 0;
                const total = Math.max(limited + full, Number(counts.total || 0));
                if (total <= 0 && !srv) {
                    shareCountBadge.style.display = 'none';
                    shareCountBadge.textContent = '';
                    shareBtn.title = 'Share Active Chat or Configure Server Mode';
                    return;
                }
                const parts = [];
                if (srv) parts.push('Srv');
                if (limited > 0) parts.push(`${limited} Ltd`);
                if (full > 0) parts.push(`${full} Full`);
                shareCountBadge.textContent = parts.join(' · ') || String(total);
                shareCountBadge.style.display = 'inline-flex';
                shareBtn.title = `Active LAN Shares: ${total} (${limited} Limited, ${full} Full Access)${srv ? ' · Server Mode: ON' : ''}`;
            }

            let shareHasActiveOrServer = false;

            let lastBadgeFetchAt = 0;
            function isShareUiVisible() {
                if (state.flags['enable-lan-chat-share'] === false) return false;
                if (window.__AGY_SHARE_GATEWAY_CONFIG__ && window.__AGY_SHARE_GATEWAY_CONFIG__.allowShare === false) return false;
                return true;
            }
            async function refreshShareBadge(force) {
                if (!isShareUiVisible()) return;
                const now = Date.now();
                if (!force && now - lastBadgeFetchAt < 4000) return;
                lastBadgeFetchAt = now;
                try {
                    const rb = (typeof window !== 'undefined' && window.__AGY_ROUTER_HOST__) || 'http://127.0.0.1:41999';
                    const r = await fetch(`${rb}/api/share/list`);
                    if (!r.ok) return;
                    const j = await r.json();
                    if (j && j.counts) {
                        const sActive = Boolean(j.server?.enabled);
                        shareHasActiveOrServer = Number(j.counts.total || 0) > 0 || sActive;
                        applyShareCounts({ ...j.counts, serverEnabled: sActive });
                    } else if (Array.isArray(j?.shares)) {
                        let limited = 0, full = 0;
                        for (const s of j.shares) { if (s?.scope === 'full') full += 1; else limited += 1; }
                        shareHasActiveOrServer = (limited + full) > 0 || Boolean(j?.server?.enabled);
                        applyShareCounts({ total: limited + full, limited, full, serverEnabled: Boolean(j?.server?.enabled) });
                    }
                } catch (_) {}
            }

            const usageBtn = el('button', {
                id: 'suite-usage-topbar-btn',
                type: 'button',
                title: 'Multi-Account Usage & Spend Dashboard',
                className: 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
                style: 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;',
            }, [el('span', { text: 'Usage', style: 'opacity:0.88;' })]);
            usageBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (feat) feat.openUsageDashboardModal('all');
            });

            const isServerSess = Boolean(window.__AGY_SHARE_GATEWAY_CONFIG__?.isServerSession);
            const logoutBtn = isServerSess ? el('button', {
                id: 'suite-server-logout-btn',
                type: 'button',
                title: 'Sign Out of Server Mode Session',
                className: 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
                style: 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;opacity:0.85;',
            }, [el('span', { text: 'Logout' })]) : null;
            if (logoutBtn) {
                logoutBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    try { await fetch('/_auth/logout', { method: 'POST' }); } catch (_) {}
                    window.location.assign('/_auth/login');
                });
            }

            const wrapper = el('div', {
                id: 'suite-flags-topbar-wrapper',
                className: 'relative flex items-center gap-1',
                style: 'app-region:no-drag;-webkit-app-region:no-drag;',
            }, [shareBtn, usageBtn, topBtn, logoutBtn].filter(Boolean));

            const switchRefs = new Map();
            const widthBtns = new Map();
            const thinkingBtns = new Map();
            const workingBtns = new Map();
            const sbLimitBtns = new Map();
            const ctxTargetBtns = new Map();
            let widthRow = null;
            let thinkingRow = null;
            let workingRow = null;
            let restartBanner = null;

            const panelBody = el('div', {});
            const groups = [
                { key: 'ui', title: 'Editor & UI (Live)' },
                { key: 'fork', title: 'Conversation Forking' },
                { key: 'agent', title: 'Agent & Telemetry (Restart Required)' },
            ];

            for (const g of groups) {
                const items = LIST.filter((it) => it.group === g.key);
                if (!items.length) continue;
                panelBody.appendChild(el('div', { className: 'ag-exp-grp', text: g.title }));
                for (const it of items) {
                    const checked = Boolean(state.flags[it.id]);
                    const sw = el('button', {
                        type: 'button',
                        role: 'switch',
                        'aria-checked': checked ? 'true' : 'false',
                        className: 'ag-exp-switch',
                    }, [el('span', { className: 'ag-exp-knob' })]);
                    sw.addEventListener('click', () => {
                        state.flags[it.id] = !state.flags[it.id];
                        saveConfig(false);
                        refreshUi();
                    });
                    switchRefs.set(it.id, sw);

                    const nameEl = el('div', { className: 'ag-exp-name' }, [el('span', { text: it.label })]);
                    if (it.requiresRestart) nameEl.appendChild(el('span', { className: 'ag-exp-badge', text: 'Restart' }));
                    const row = el('div', { className: 'ag-exp-item' }, [
                        el('div', { className: 'ag-exp-meta' }, [nameEl, el('div', { className: 'ag-exp-desc', text: it.description })]),
                        sw,
                    ]);
                    panelBody.appendChild(row);

                    if (it.hasWidthOption) {
                        const segWrap = el('div', { style: 'display:flex;gap:4px;' });
                        for (const opt of [
                            { id: 'default', label: 'Default' },
                            { id: 'wide', label: 'Wide' },
                            { id: 'full', label: 'Full' },
                        ]) {
                            const wb = el('button', { type: 'button', className: 'ag-exp-btn', text: opt.label });
                            wb.addEventListener('click', () => {
                                state.config.artifactWidth = opt.id;
                                saveConfig(false);
                                refreshUi();
                            });
                            widthBtns.set(opt.id, wb);
                            segWrap.appendChild(wb);
                        }
                        widthRow = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 6px;' }, [
                            el('span', { style: 'font-size:11px;opacity:0.75;', text: 'Artifact Pane Width' }),
                            segWrap,
                        ]);
                        panelBody.appendChild(widthRow);
                    }

                    if (it.hasThinkingTimeoutOption) {
                        const tWrap = el('div', { style: 'display:flex;gap:4px;' });
                        for (const opt of [
                            { v: 0, l: 'Off' },
                            { v: 60, l: '60s' },
                            { v: 100, l: '100s' },
                            { v: 150, l: '150s' },
                            { v: 240, l: '240s' },
                        ]) {
                            const tb = el('button', { type: 'button', className: 'ag-exp-btn', text: opt.l });
                            tb.addEventListener('click', () => {
                                state.config.thinkingStallTimeoutSec = opt.v;
                                saveConfig(false);
                                refreshUi();
                            });
                            thinkingBtns.set(opt.v, tb);
                            tWrap.appendChild(tb);
                        }
                        thinkingRow = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 6px;' }, [
                            el('span', { style: 'font-size:11px;opacity:0.75;', text: 'Stall Timeout' }),
                            tWrap,
                        ]);
                        panelBody.appendChild(thinkingRow);
                    }

                    if (it.hasWorkingStallOption) {
                        const wWrap = el('div', { style: 'display:flex;gap:4px;' });
                        for (const opt of [
                            { v: 0, l: 'Off' },
                            { v: 60, l: '60s' },
                            { v: 90, l: '90s' },
                            { v: 120, l: '120s' },
                            { v: 180, l: '180s' },
                        ]) {
                            const wb = el('button', { type: 'button', className: 'ag-exp-btn', text: opt.l });
                            wb.addEventListener('click', () => {
                                state.config.workingStallTimeoutSec = opt.v;
                                saveConfig(false);
                                refreshUi();
                            });
                            workingBtns.set(opt.v, wb);
                            wWrap.appendChild(wb);
                        }
                        workingRow = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 6px;' }, [
                            el('span', { style: 'font-size:11px;opacity:0.75;', text: 'Auto-Resume' }),
                            wWrap,
                        ]);
                        panelBody.appendChild(workingRow);
                    }
                }
            }

            // Sidebar Chats / Project selector & Experimental Context Target selector
            const sbWrap = el('div', { style: 'display:flex;gap:4px;' });
            for (const opt of [
                { v: 0, l: 'Default (6)' },
                { v: 10, l: '10' },
                { v: 20, l: '20' },
                { v: -1, l: 'All' },
            ]) {
                const b = el('button', { type: 'button', className: 'ag-exp-btn', text: opt.l });
                b.addEventListener('click', () => { state.config.sidebarChatLimit = opt.v; saveConfig(false); refreshUi(); });
                sbLimitBtns.set(opt.v, b);
                sbWrap.appendChild(b);
            }
            panelBody.appendChild(el('div', { className: 'ag-exp-grp', text: 'Sidebar & Context Caps' }));
            panelBody.appendChild(el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 4px;' }, [
                el('span', { style: 'font-size:11px;opacity:0.78;', text: 'Chats / Project' }),
                sbWrap,
            ]));

            const ctWrap = el('div', { style: 'display:flex;gap:4px;' });
            for (const opt of [
                { v: 0, l: 'Default' },
                { v: 256000, l: '256K' },
                { v: 500000, l: '500K' },
                { v: 1000000, l: '1M' },
            ]) {
                const b = el('button', { type: 'button', className: 'ag-exp-btn', text: opt.l });
                b.addEventListener('click', () => { state.config.contextTarget = opt.v; saveConfig(false); refreshUi(); });
                ctxTargetBtns.set(opt.v, b);
                ctWrap.appendChild(b);
            }
            panelBody.appendChild(el('div', { style: 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 6px;' }, [
                el('span', { style: 'font-size:11px;opacity:0.78;', text: 'Context Target' }),
                ctWrap,
            ]));

            const restartBtn = el('button', { type: 'button', className: 'ag-exp-restart', text: 'Restart App' });
            restartBtn.addEventListener('click', triggerRestart);
            restartBanner = el('div', {
                style: 'display:none;align-items:center;justify-content:space-between;gap:8px;padding:8px;border-radius:8px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.3);margin-top:8px;',
            }, [
                el('span', { style: 'font-size:11px;color:#fbbf24;', text: 'Server/boot flag changed — restart to apply' }),
                restartBtn,
            ]);

            const enableAllBtn = el('button', { type: 'button', className: 'ag-exp-btn', text: 'Enable All Safe' });
            enableAllBtn.addEventListener('click', () => {
                for (const it of LIST) state.flags[it.id] = true;
                saveConfig(true);
                refreshUi();
            });
            const quickRestartBtn = el('button', { type: 'button', className: 'ag-exp-btn', text: 'Restart App' });
            quickRestartBtn.addEventListener('click', triggerRestart);

            const panel = el('div', {
                id: 'suite-flags-dropdown-panel',
                className: 'ag-exp-hidden',
            }, [
                el('div', { style: 'display:flex;align-items:center;justify-content:space-between;' }, [
                    el('span', { style: 'font-size:11px;font-weight:700;letter-spacing:0.04em;', text: 'ANTIGRAVITY EXPERIMENTS' }),
                    el('span', { style: 'font-size:10.5px;opacity:0.6;', text: `${LIST.length} Flags` }),
                ]),
                el('div', { className: 'ag-exp-sep' }),
                panelBody,
                restartBanner,
                el('div', { className: 'ag-exp-sep' }),
                el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:6px;' }, [
                    enableAllBtn,
                    quickRestartBtn,
                ]),
            ]);

            function refreshUi() {
                shareBtn.style.display = isShareUiVisible() ? 'inline-flex' : 'none';
                for (const [id, sw] of switchRefs.entries()) {
                    sw.setAttribute('aria-checked', state.flags[id] ? 'true' : 'false');
                }
                if (widthRow) {
                    const enabled = state.flags['configure-artifact-width'] !== false;
                    widthRow.style.opacity = enabled ? '1' : '0.4';
                    widthRow.style.pointerEvents = enabled ? 'auto' : 'none';
                    for (const [wid, wb] of widthBtns.entries()) {
                        const active = state.config.artifactWidth === wid;
                        wb.style.borderColor = active ? '#3b82f6' : '';
                        wb.style.background = active ? 'rgba(59,130,246,0.18)' : '';
                    }
                }
                if (thinkingRow) {
                    const enabled = state.flags['enable-thinking-stall-watchdog'] !== false;
                    thinkingRow.style.opacity = enabled ? '1' : '0.4';
                    thinkingRow.style.pointerEvents = enabled ? 'auto' : 'none';
                    const curSec = state.config.thinkingStallTimeoutSec !== undefined ? Number(state.config.thinkingStallTimeoutSec) : 100;
                    for (const [tv, tb] of thinkingBtns.entries()) {
                        const active = curSec === tv;
                        tb.style.borderColor = active ? '#3b82f6' : '';
                        tb.style.background = active ? 'rgba(59,130,246,0.18)' : '';
                    }
                }
                if (workingRow) {
                    const enabled = state.flags['enable-auto-recover-stall'] !== false;
                    workingRow.style.opacity = enabled ? '1' : '0.4';
                    workingRow.style.pointerEvents = enabled ? 'auto' : 'none';
                    const curSec = state.config.workingStallTimeoutSec !== undefined ? Number(state.config.workingStallTimeoutSec) : 90;
                    for (const [wv, wb] of workingBtns.entries()) {
                        const active = curSec === wv;
                        wb.style.borderColor = active ? '#3b82f6' : '';
                        wb.style.background = active ? 'rgba(59,130,246,0.18)' : '';
                    }
                }
                for (const [sv, sb] of sbLimitBtns.entries()) {
                    const active = Number(state.config.sidebarChatLimit || 0) === sv;
                    sb.style.borderColor = active ? '#3b82f6' : '';
                    sb.style.background = active ? 'rgba(59,130,246,0.18)' : '';
                }
                for (const [cv, cb] of ctxTargetBtns.entries()) {
                    const active = Number(state.config.contextTarget || 0) === cv;
                    cb.style.borderColor = active ? '#3b82f6' : '';
                    cb.style.background = active ? 'rgba(59,130,246,0.18)' : '';
                }
                const pending = hasPendingRestart();
                dot.style.display = pending ? 'inline-block' : 'none';
                if (restartBanner) restartBanner.style.display = pending ? 'flex' : 'none';
            }

            let isOpen = false;
            function positionPanel() {
                const r = topBtn.getBoundingClientRect();
                panel.style.top = (r.bottom + 6) + 'px';
                panel.style.left = Math.max(8, Math.min(window.innerWidth - 352, r.right - 344)) + 'px';
            }
            function closePanel() {
                isOpen = false;
                panel.classList.remove('ag-exp-visible');
                panel.classList.add('ag-exp-hidden');
            }
            topBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (isOpen) { closePanel(); return; }
                refreshUi();
                positionPanel();
                isOpen = true;
                panel.classList.remove('ag-exp-hidden');
                panel.classList.add('ag-exp-visible');
                if (!state.uiSeen) { state.uiSeen = true; saveConfig(false); }
            });
            document.addEventListener('click', (e) => {
                if (isOpen && !panel.contains(e.target) && !wrapper.contains(e.target)) closePanel();
            });
            document.addEventListener('keydown', (e) => {
                if (isOpen && e.key === 'Escape') closePanel();
            });
            window.addEventListener('resize', () => { if (isOpen) positionPanel(); });
            window.addEventListener('suite:experiments-sync', (ev) => {
                const cfg = ev?.detail?.config;
                if (cfg && typeof cfg === 'object') {
                    Object.assign(state.config, cfg);
                    syncLocalStorage();
                    refreshUi();
                }
            });

            function attach() {
                if (!document.getElementById('suite-flags-topbar-wrapper')) {
                    const rtlWrap = document.getElementById('rtl-topbar-wrapper');
                    if (rtlWrap && rtlWrap.parentElement) {
                        rtlWrap.parentElement.insertBefore(wrapper, rtlWrap);
                    } else {
                        const anchor =
                            document.querySelector('[data-testid="titlebar-more-actions"]') ||
                            document.querySelector('[data-testid="install-editor"]');
                        if (anchor && anchor.parentElement) anchor.parentElement.appendChild(wrapper);
                    }
                }
                if (!document.getElementById('suite-flags-dropdown-panel') && document.body) {
                    document.body.appendChild(panel);
                }
            }

            refreshUi();
            attach();
            void refreshShareBadge(true);
            window.addEventListener('suite:share-counts', (ev) => {
                if (ev?.detail) shareHasActiveOrServer = Number(ev.detail.total || 0) > 0 || Boolean(ev.detail.serverEnabled);
                applyShareCounts(ev?.detail);
            });
            window.addEventListener('focus', () => { if (!document.hidden) void refreshShareBadge(false); });
            let shareBadgeTid = null;
            const scheduleShareBadgePoll = () => {
                if (shareBadgeTid) clearTimeout(shareBadgeTid);
                shareBadgeTid = setTimeout(() => {
                    if (!document.hidden && isShareUiVisible()) void refreshShareBadge(false);
                    scheduleShareBadgePoll();
                }, shareHasActiveOrServer ? 15000 : 60000);
                if (shareBadgeTid && typeof shareBadgeTid.unref === 'function') shareBadgeTid.unref();
            };
            scheduleShareBadgePoll();
            let attachTimer = null;
            const obs = new MutationObserver(() => {
                if (document.hidden || (document.getElementById('suite-flags-topbar-wrapper') && document.getElementById('suite-flags-dropdown-panel'))) return;
                if (attachTimer) return;
                attachTimer = setTimeout(() => { attachTimer = null; attach(); }, 300);
            });
            if (document.body) obs.observe(document.body, { childList: true, subtree: true });
        }

        let expMounted = false;
        let waitTimer = null;
        let waitObs = null;
        const tryInitPanel = () => {
            if (expMounted) return true;
            if (document.getElementById('root')?.children?.length && (document.querySelector('#rtl-topbar-wrapper') || document.querySelector('[data-testid="titlebar-more-actions"]') || document.querySelector('[data-testid="install-editor"]'))) {
                expMounted = true;
                if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
                if (waitObs) { try { waitObs.disconnect(); } catch (_) {} waitObs = null; }
                initPanel();
                return true;
            }
            return false;
        };
        if (!tryInitPanel()) {
            let waitAttempts = 0;
            try {
                if (typeof MutationObserver === 'function' && (document.body || document.documentElement)) {
                    waitObs = new MutationObserver(() => { void tryInitPanel(); });
                    waitObs.observe(document.body || document.documentElement, { childList: true, subtree: true });
                }
            } catch (_) {}
            waitTimer = setInterval(() => {
                waitAttempts += 1;
                if (tryInitPanel() || waitAttempts > 120) {
                    if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
                    if (waitObs) { try { waitObs.disconnect(); } catch (_) {} waitObs = null; }
                }
            }, 350);
        }
    }

    if (root) root.__antigravityMountAppExperiments = mountAppExperiments;
})(typeof window !== 'undefined' ? window : globalThis);
