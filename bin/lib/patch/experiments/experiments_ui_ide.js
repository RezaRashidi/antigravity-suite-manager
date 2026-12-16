/**
 * Antigravity IDE Internal Experiment Flags UI, Artifact Width & Controller.
 * Pure DOM builders (Trusted Types safe, zero innerHTML).
 */
(function (root) {
    'use strict';

    function mountIdeExperiments(catalog, initialPayload, bootFlags, headless, bridgeToken) {
        if (window.__ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_LOADED__) return;
        window.__ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_LOADED__ = true;
        const _tok = typeof bridgeToken === 'string' ? bridgeToken : '';

        const LIST = Array.isArray(catalog) ? catalog : [];
        const WIDTH_CSS = { default: '56rem', wide: '80rem', full: 'none' };
        const state = {
            flags: Object.assign({}, initialPayload?.flags || {}),
            config: Object.assign({ artifactWidth: 'default', sidebarChatLimit: 0, contextTarget: 0, thinkingStallTimeoutSec: 100, workingStallTimeoutSec: 90 }, initialPayload?.config || {}),
            uiSeen: Boolean(initialPayload?.uiSeen),
        };
        const boot = Object.assign({}, bootFlags || state.flags);
        const _common = root?.__AntigravitySuiteUICommon || null;
        const ideExpScope = _common?.scope || ((typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
            ? new window.__AntigravityRuntimeTS.DisposableScope()
            : { add() { return () => {}; }, on() { return () => {}; }, interval() { return () => {}; }, dispose() {} });

        if (!_common && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pagehide', () => {
                ideExpScope.dispose();
                window.__ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_LOADED__ = false;
            }, { once: true });
        }

        function el(tag, css, children, attrs) {
            const node = document.createElement(tag);
            if (css) node.style.cssText = css;
            if (attrs) {
                for (const [k, v] of Object.entries(attrs)) {
                    if (k === 'text') node.textContent = v;
                    else if (k === 'className') node.className = v;
                    else node.setAttribute(k, String(v));
                }
            }
            if (Array.isArray(children)) {
                for (const c of children) if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            } else if (typeof children === 'string') {
                node.textContent = children;
            }
            return node;
        }

        function hasPendingRestart() {
            return LIST.some((it) => it.requiresRestart && Boolean(state.flags[it.id]) !== Boolean(boot[it.id]));
        }

        function syncLocalStorage() {
            try {
                const k = 'jetski.developer.customFlagOverrides';
                let cur = {};
                try { cur = JSON.parse(window.localStorage.getItem(k) || '{}'); } catch (_) {}
                if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
                for (const it of LIST) cur[it.id] = Boolean(state.flags[it.id]);
                window.localStorage.setItem(k, JSON.stringify(cur));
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
            st.textContent = `:root, html, body { --max-artifact-width: ${w} !important; } .max-w-\\[var\\(--max-artifact-width\\,56rem\\)\\], [data-testid="artifact-view"] .max-w-3xl, [data-testid="artifact-view"] .prose, [data-testid="artifact-view"] .markdown-body { max-width: ${w} !important; }`;
        }

        let saveTimer = null;
        ideExpScope.add(() => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } });
        function emitUpdated() {
            try { window.dispatchEvent(new CustomEvent('suite:flags-updated', { detail: { flags: state.flags, config: state.config, pendingRestart: hasPendingRestart() } })); } catch (_) {}
        }
        function saveConfig(immediate) {
            syncLocalStorage();
            applyArtifactWidthStyle();
            emitUpdated();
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
            try { if (_tok) console.log('SUITE_RELAUNCH_IDE|' + _tok); } catch (_) {}
        }

        syncLocalStorage();
        applyArtifactWidthStyle();
        if (headless) return;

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
        let isOpen = false;

        function closePanel() {
            const p = document.getElementById('antigravity-flags-settings-panel');
            if (p) p.style.display = 'none';
            isOpen = false;
        }

        function syncUi() {
            const btn = document.getElementById('antigravity-flags-statusbar-btn');
            const pending = hasPendingRestart();
            if (btn) {
                btn.textContent = pending ? '⚙ Flags •' : '⚙ Flags';
                const isIdeDark = /\bvs-dark\b|\bhc-black\b|\bdark\b/i.test((document.body?.className || '') + ' ' + (document.documentElement?.className || ''));
                btn.style.color = pending ? (isIdeDark ? '#fbbf24' : '#b45309') : (isIdeDark ? '#38bdf8' : '#0284c7');
            }
            for (const [id, sw] of switchRefs.entries()) {
                const on = Boolean(state.flags[id]);
                sw.style.background = on ? 'var(--vscode-button-background, #3b82f6)' : '#64748b';
                const knob = sw.firstElementChild;
                if (knob) knob.style.left = on ? '19px' : '3px';
            }
            if (widthRow) {
                const enabled = state.flags['configure-artifact-width'] !== false;
                widthRow.style.opacity = enabled ? '1' : '0.4';
                widthRow.style.pointerEvents = enabled ? 'auto' : 'none';
                for (const [wid, wb] of widthBtns.entries()) {
                    const active = state.config.artifactWidth === wid;
                    wb.style.borderColor = active ? '#3b82f6' : 'rgba(128,128,128,0.35)';
                    wb.style.background = active ? 'rgba(59,130,246,0.22)' : 'transparent';
                }
            }
            if (thinkingRow) {
                const enabled = state.flags['enable-thinking-stall-watchdog'] !== false;
                thinkingRow.style.opacity = enabled ? '1' : '0.4';
                thinkingRow.style.pointerEvents = enabled ? 'auto' : 'none';
                const curSec = state.config.thinkingStallTimeoutSec !== undefined ? Number(state.config.thinkingStallTimeoutSec) : 100;
                for (const [tv, tb] of thinkingBtns.entries()) {
                    const active = curSec === tv;
                    tb.style.borderColor = active ? '#3b82f6' : 'rgba(128,128,128,0.35)';
                    tb.style.background = active ? 'rgba(59,130,246,0.22)' : 'transparent';
                }
            }
            if (workingRow) {
                const enabled = state.flags['enable-auto-recover-stall'] !== false;
                workingRow.style.opacity = enabled ? '1' : '0.4';
                workingRow.style.pointerEvents = enabled ? 'auto' : 'none';
                const curSec = state.config.workingStallTimeoutSec !== undefined ? Number(state.config.workingStallTimeoutSec) : 90;
                for (const [wv, wb] of workingBtns.entries()) {
                    const active = curSec === wv;
                    wb.style.borderColor = active ? '#3b82f6' : 'rgba(128,128,128,0.35)';
                    wb.style.background = active ? 'rgba(59,130,246,0.22)' : 'transparent';
                }
            }
            for (const [sv, sb] of sbLimitBtns.entries()) {
                const active = Number(state.config.sidebarChatLimit || 0) === sv;
                sb.style.borderColor = active ? '#3b82f6' : 'rgba(128,128,128,0.35)';
                sb.style.background = active ? 'rgba(59,130,246,0.22)' : 'transparent';
            }
            for (const [cv, cb] of ctxTargetBtns.entries()) {
                const active = Number(state.config.contextTarget || 0) === cv;
                cb.style.borderColor = active ? '#3b82f6' : 'rgba(128,128,128,0.35)';
                cb.style.background = active ? 'rgba(59,130,246,0.22)' : 'transparent';
            }
            if (restartBanner) restartBanner.style.display = pending ? 'flex' : 'none';
        }

        function ensurePanel() {
            let panel = document.getElementById('antigravity-flags-settings-panel');
            if (panel) return panel;

            const body = el('div', 'display:flex;flex-direction:column;gap:8px;max-height:420px;overflow-y:auto;padding-right:2px;');
            for (const grp of [
                { key: 'ui', title: 'Editor & UI (Live)' },
                { key: 'fork', title: 'Conversation Forking' },
                { key: 'agent', title: 'Agent & Modules' },
            ]) {
                const items = LIST.filter((it) => it.group === grp.key);
                if (!items.length) continue;
                body.appendChild(el('div', 'font-size:10px;font-weight:700;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-top:4px;', grp.title));
                for (const it of items) {
                    const on = Boolean(state.flags[it.id]);
                    const knob = el('span', `width:14px;height:14px;background:#fff;border-radius:50%;position:absolute;top:2px;left:${on ? '19px' : '3px'};transition:left 0.18s;`);
                    const sw = el('button', `width:36px;height:18px;border-radius:9px;border:none;cursor:pointer;position:relative;flex-shrink:0;background:${on ? '#3b82f6' : '#64748b'};`, [knob], { type: 'button' });
                    sw.addEventListener('click', () => {
                        state.flags[it.id] = !state.flags[it.id];
                        saveConfig(false);
                        syncUi();
                    });
                    switchRefs.set(it.id, sw);

                    body.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:10px;', [
                        el('div', 'display:flex;flex-direction:column;min-width:0;', [
                            el('span', 'font-size:12px;font-weight:500;', it.label + (it.requiresRestart ? ' (Restart)' : '')),
                            el('span', 'font-size:10.5px;opacity:0.68;', it.description),
                        ]),
                        sw,
                    ]));

                    if (it.hasWidthOption) {
                        const segs = el('div', 'display:flex;gap:4px;');
                        for (const opt of [{ id: 'default', label: 'Default' }, { id: 'wide', label: 'Wide' }, { id: 'full', label: 'Full' }]) {
                            const b = el('button', 'padding:3px 7px;border-radius:5px;border:1px solid rgba(128,128,128,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', opt.label, { type: 'button' });
                            b.addEventListener('click', () => {
                                state.config.artifactWidth = opt.id;
                                saveConfig(false);
                                syncUi();
                            });
                            widthBtns.set(opt.id, b);
                            segs.appendChild(b);
                        }
                        widthRow = el('div', 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 4px;', [
                            el('span', 'font-size:11px;opacity:0.75;', 'Artifact Pane Width'),
                            segs,
                        ]);
                        body.appendChild(widthRow);
                    }

                    if (it.hasThinkingTimeoutOption) {
                        const tSegs = el('div', 'display:flex;gap:4px;');
                        for (const opt of [{ v: 0, l: 'Off' }, { v: 60, l: '60s' }, { v: 100, l: '100s' }, { v: 150, l: '150s' }, { v: 240, l: '240s' }]) {
                            const tb = el('button', 'padding:3px 7px;border-radius:5px;border:1px solid rgba(128,128,128,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', opt.l, { type: 'button' });
                            tb.addEventListener('click', () => {
                                state.config.thinkingStallTimeoutSec = opt.v;
                                saveConfig(false);
                                syncUi();
                            });
                            thinkingBtns.set(opt.v, tb);
                            tSegs.appendChild(tb);
                        }
                        thinkingRow = el('div', 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 4px;', [
                            el('span', 'font-size:11px;opacity:0.75;', 'Stall Timeout'),
                            tSegs,
                        ]);
                        body.appendChild(thinkingRow);
                    }

                    if (it.hasWorkingStallOption) {
                        const wSegs = el('div', 'display:flex;gap:4px;');
                        for (const opt of [{ v: 0, l: 'Off' }, { v: 60, l: '60s' }, { v: 90, l: '90s' }, { v: 120, l: '120s' }, { v: 180, l: '180s' }]) {
                            const wb = el('button', 'padding:3px 7px;border-radius:5px;border:1px solid rgba(128,128,128,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', opt.l, { type: 'button' });
                            wb.addEventListener('click', () => {
                                state.config.workingStallTimeoutSec = opt.v;
                                saveConfig(false);
                                syncUi();
                            });
                            workingBtns.set(opt.v, wb);
                            wSegs.appendChild(wb);
                        }
                        workingRow = el('div', 'display:flex;align-items:center;justify-content:space-between;padding:2px 0 4px;', [
                            el('span', 'font-size:11px;opacity:0.75;', 'Auto-Resume'),
                            wSegs,
                        ]);
                        body.appendChild(workingRow);
                    }
                }
            }

            const sbSegs = el('div', 'display:flex;gap:4px;');
            for (const opt of [{ v: 0, l: 'Default' }, { v: 10, l: '10' }, { v: 20, l: '20' }, { v: -1, l: 'All' }]) {
                const b = el('button', 'padding:3px 7px;border-radius:5px;border:1px solid rgba(128,128,128,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', opt.l, { type: 'button' });
                b.addEventListener('click', () => { state.config.sidebarChatLimit = opt.v; saveConfig(false); syncUi(); });
                sbLimitBtns.set(opt.v, b);
                sbSegs.appendChild(b);
            }
            body.appendChild(el('div', 'font-size:10px;font-weight:700;opacity:0.6;text-transform:uppercase;letter-spacing:0.05em;margin-top:4px;', 'Sidebar & Context Caps'));
            body.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;padding:2px 0;', [
                el('span', 'font-size:11px;opacity:0.78;', 'Chats / Project'),
                sbSegs,
            ]));

            const ctSegs = el('div', 'display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;');
            for (const opt of [{ v: 0, l: 'Default' }, { v: 128000, l: '128K' }, { v: 160000, l: '160K' }, { v: 192000, l: '192K' }, { v: 256000, l: '256K' }, { v: 500000, l: '500K' }, { v: 1000000, l: '1M' }]) {
                const b = el('button', 'padding:3px 7px;border-radius:5px;border:1px solid rgba(128,128,128,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', opt.l, { type: 'button' });
                b.addEventListener('click', () => { state.config.contextTarget = opt.v; saveConfig(false); syncUi(); });
                ctxTargetBtns.set(opt.v, b);
                ctSegs.appendChild(b);
            }
            body.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding:2px 0 4px;', [
                el('span', 'font-size:11px;opacity:0.78;', 'Google Context Target'),
                ctSegs,
            ]));

            const restartBtn = el('button', 'padding:4px 10px;border:none;border-radius:6px;background:#f59e0b;color:#18181b;font-size:11px;font-weight:700;cursor:pointer;', 'Restart IDE', { type: 'button' });
            restartBtn.addEventListener('click', triggerRestart);
            restartBanner = el('div', 'display:none;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:7px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.32);margin-top:8px;', [
                el('span', 'font-size:11px;color:var(--vscode-editorWarning-foreground,#d97706);', 'Boot/server flag changed'),
                restartBtn,
            ]);

            const enableBtn = el('button', 'padding:4px 8px;border:1px solid rgba(128,128,128,0.35);border-radius:6px;background:transparent;color:inherit;font-size:11px;cursor:pointer;', 'Enable All Safe', { type: 'button' });
            enableBtn.addEventListener('click', () => { for (const it of LIST) state.flags[it.id] = true; saveConfig(true); syncUi(); });
            const relaunchBtn = el('button', 'padding:4px 8px;border:1px solid rgba(128,128,128,0.35);border-radius:6px;background:transparent;color:inherit;font-size:11px;cursor:pointer;', 'Restart IDE', { type: 'button' });
            relaunchBtn.addEventListener('click', triggerRestart);

            const closeX = el('span', 'cursor:pointer;font-size:16px;opacity:0.7;padding:0 4px;', '✕');
            closeX.addEventListener('click', closePanel);

            panel = el('div', 'display:none;position:fixed;bottom:max(16px,env(safe-area-inset-bottom,16px));right:8px;z-index:2147483580;background:var(--vscode-editorWidget-background,#1e1e1e);color:var(--vscode-editorWidget-foreground,#d4d4d4);border:1px solid var(--vscode-editorWidget-border,#454545);border-radius:10px;padding:14px;width:356px;max-width:calc(100vw - 16px);max-height:calc(100dvh - 48px);overflow-y:auto;box-sizing:border-box;box-shadow:0 10px 30px rgba(0,0,0,0.45);font-size:12.5px;direction:ltr;font-family:var(--vscode-font-family,system-ui,sans-serif);', [
                el('div', 'display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid rgba(128,128,128,0.2);padding-bottom:8px;margin-bottom:8px;', [
                    el('span', 'font-weight:700;font-size:12px;', 'Experiment Flags'),
                    closeX,
                ]),
                body,
                restartBanner,
                el('div', 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;border-top:1px solid rgba(128,128,128,0.2);padding-top:8px;margin-top:8px;', [
                    enableBtn,
                    relaunchBtn,
                ]),
            ], { id: 'antigravity-flags-settings-panel' });

            document.body.appendChild(panel);
            return panel;
        }

        root.__antigravityFlagsController = {
            getCatalog: () => LIST.slice(),
            getState: () => ({ flags: { ...state.flags }, config: { ...state.config }, pendingRestart: hasPendingRestart() }),
            setFlag: (id, val) => {
                state.flags[id] = Boolean(val);
                saveConfig(true);
                syncUi();
                return { flags: { ...state.flags }, pendingRestart: hasPendingRestart() };
            },
            setConfig: (patch) => {
                if (patch && typeof patch === 'object') Object.assign(state.config, patch);
                saveConfig(true);
                syncUi();
                return { config: { ...state.config }, pendingRestart: hasPendingRestart() };
            },
            enableRecommended: () => {
                for (const it of LIST) state.flags[it.id] = true;
                saveConfig(true);
                syncUi();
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

        ideExpScope.on(document, 'click', (e) => {
            if (!isOpen) return;
            const panel = document.getElementById('antigravity-flags-settings-panel');
            const btn = document.getElementById('antigravity-flags-statusbar-btn');
            if (panel && panel.contains(e.target)) return;
            if (btn && (btn === e.target || btn.contains(e.target))) return;
            closePanel();
        });
        ideExpScope.on(document, 'keydown', (e) => { if (isOpen && e.key === 'Escape') closePanel(); });

        ideExpScope.on(window, 'suite:experiments-sync', (ev) => {
            const cfg = ev?.detail?.config;
            if (cfg && typeof cfg === 'object') {
                Object.assign(state.config, cfg);
                syncLocalStorage();
                syncUi();
            }
        });
        syncUi();
    }

    if (root) root.__antigravityMountIdeExperiments = mountIdeExperiments;
})(typeof window !== 'undefined' ? window : globalThis);
