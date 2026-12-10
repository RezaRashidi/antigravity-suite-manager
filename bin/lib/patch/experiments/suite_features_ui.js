/**
 * Shared Pure-DOM Client Features for Antigravity App & IDE:
 * 1. Compact Layout CSS
 * 2. File Context Menu (#L:C attach, copy, open, reveal)
 * 3. Full-Text Conversation Search inside native picker
 * 4. Speed, TTFT, Cache Drop Anomaly & Per-Turn Telemetry
 * 5. Multi-Account Usage Dashboard Popover Modal (with 53-week heatmap)
 * Zero innerHTML (Trusted Types compliant).
 */
(function (root) {
    'use strict';

    const getRouterBase = () => (typeof window !== 'undefined' && window.__AGY_ROUTER_HOST__) || 'http://127.0.0.1:41999';

    const _uiAttachCallbacks = new Set();
    let _uiAttachObs = null;
    let _uiAttachTid = null;
    function registerUiAttachCallback(fn) {
        if (typeof fn !== 'function') return;
        _uiAttachCallbacks.add(fn);
        if (_uiAttachObs || typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
        if (!document.body) {
            if (document.addEventListener) {
                document.addEventListener('DOMContentLoaded', () => registerUiAttachCallback(fn), { once: true });
            }
            return;
        }
        const scheduleAttachFlush = () => {
            if (_uiAttachTid || document.hidden) return;
            _uiAttachTid = setTimeout(() => {
                _uiAttachTid = null;
                if (document.hidden) return;
                for (const cb of _uiAttachCallbacks) { try { cb(); } catch (_) {} }
            }, 250);
        };
        _uiAttachObs = new MutationObserver((mutations) => {
            if (document.hidden) return;
            for (let i = 0; i < mutations.length; i++) {
                const added = mutations[i].addedNodes;
                if (!added || !added.length) continue;
                for (let j = 0; j < added.length; j++) {
                    if (added[j].nodeType === 1) {
                        scheduleAttachFlush();
                        return;
                    }
                }
            }
        });
        _uiAttachObs.observe(document.body, { childList: true, subtree: true });
    }

    function el(tag, css, children, attrs) {
        const node = document.createElement(tag);
        if (css) node.style.cssText = css;
        if (attrs) {
            for (const [k, v] of Object.entries(attrs)) {
                if (k === 'className') node.className = v;
                else if (k === 'text') node.textContent = v;
                else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
            }
        }
        if (Array.isArray(children)) {
            for (const c of children) if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        } else if (typeof children === 'string') {
            node.textContent = children;
        }
        return node;
    }

    function fmtTok(v) {
        const n = Number(v || 0);
        if (!Number.isFinite(n) || n <= 0) return '0';
        if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2).replace(/\.?0+$/, '') + 'M';
        if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'k';
        return String(Math.round(n));
    }

    function fmtUsd(v) {
        const n = Number(v || 0);
        if (!Number.isFinite(n) || n <= 0) return '$0.00';
        return n >= 1 ? '$' + n.toFixed(2) : '$' + n.toFixed(n < 0.01 ? 4 : 3);
    }

    function fmtMs(ms) {
        const n = Number(ms || 0);
        if (!Number.isFinite(n) || n <= 0) return '-';
        if (n >= 60000) return `${Math.floor(n / 60000)}m ${Math.round((n % 60000) / 1000)}s`;
        if (n >= 1000) return `${(n / 1000).toFixed(2)}s`;
        return `${Math.round(n)}ms`;
    }

    function fmtResetCountdown(ms) {
        const n = Number(ms || 0);
        if (!Number.isFinite(n) || n <= 0) return 'resetting';
        const hrs = Math.floor(n / 3600000);
        const mins = Math.floor((n % 3600000) / 60000);
        if (hrs >= 24) return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
        if (hrs > 0) return `${hrs}h ${mins}m`;
        return `${Math.max(1, mins)}m`;
    }

    function isDarkSurface(surfaceEl) {
        const cl = (document.body?.className || '') + ' ' + (document.documentElement?.className || '') + ' ' + (document.body?.dataset?.agyTheme || '');
        if (/\bdark\b|vscode-dark|dark-theme/i.test(cl)) return true;
        if (/\blight\b|vscode-light|light-theme/i.test(cl)) return false;
        try {
            const bg = getComputedStyle(surfaceEl || document.body).backgroundColor;
            const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            if (m) {
                const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
                return lum < 0.5;
            }
        } catch (_) {}
        return true;
    }

    function getComposerInput() {
        return document.querySelector('[aria-label="Message input"], [contenteditable="true"][role="textbox"], textarea[placeholder*="Ask"]');
    }

    async function applyContextTargetSetting(val) {
        const target = Number(val || 0);
        globalThis.__SUITE_CONTEXT_TARGET = target;
        try { window.dispatchEvent(new CustomEvent('suite:experiments-sync', { detail: { config: { contextTarget: target } } })); } catch (_) {}
        try {
            await fetch(`${getRouterBase()}/api/experiments`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ config: { contextTarget: target } }),
            });
        } catch (_) {}
    }

    function getComposerDraft(box = getComposerInput()) {
        if (!box) return '';
        return (box.isContentEditable ? (box.innerText || box.textContent || '') : (box.value || '')).trim();
    }

    function insertAndSendPrompt(promptText, statusEl, onDone, opts = {}) {
        const box = getComposerInput();
        if (!box) {
            if (statusEl) statusEl.textContent = 'Chat input not found.';
            return false;
        }
        const rootScope = box.closest('.surface-composer, [data-testid="composer"]') || document;
        const activeBtn = rootScope.querySelector('[data-testid="chat-composer-send-wrapper"] button');
        const activeLabel = (activeBtn?.getAttribute?.('aria-label') || activeBtn?.title || '').toLowerCase();
        if (!opts.ignoreActiveStop && activeBtn && /(stop|cancel|abort)/.test(activeLabel)) {
            if (statusEl) statusEl.textContent = 'Wait for current response to finish first.';
            return false;
        }
        const existing = getComposerDraft(box);
        if (existing && existing !== promptText) {
            if (statusEl) statusEl.textContent = 'Clear draft text in composer first.';
            return false;
        }
        if (!existing) {
            box.focus();
            try {
                if (box.isContentEditable) {
                    document.execCommand('insertText', false, promptText);
                } else {
                    const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
                    if (proto && proto.set) proto.set.call(box, promptText);
                    else box.value = promptText;
                    box.dispatchEvent(new Event('input', { bubbles: true }));
                }
            } catch (_) {}
        }
        if (statusEl) statusEl.textContent = opts.statusMessage || `Triggering ${promptText}...`;
        setTimeout(() => {
            const sendBtn =
                rootScope.querySelector('[data-testid="chat-composer-send-wrapper"] button:not([disabled])') ||
                document.querySelector('[data-testid="chat-composer-send-wrapper"] button:not([disabled]), button[aria-label="Send"]:not([disabled])');
            const sendLabel = (sendBtn?.getAttribute?.('aria-label') || sendBtn?.title || '').toLowerCase();
            if (sendBtn && typeof sendBtn.click === 'function' && !/(stop|cancel|abort)/.test(sendLabel)) {
                sendBtn.click();
            } else {
                box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            }
            if (typeof onDone === 'function') onDone();
        }, 90);
        return true;
    }

    function triggerCompactChat(statusEl, onDone) {
        return insertAndSendPrompt('/compact', statusEl, onDone, { statusMessage: 'Triggering /compact...' });
    }

    function detectActiveCascadeId(refEl) {
        try {
            if (typeof window.__antigravityDetectCascadeId === 'function') {
                const cid = window.__antigravityDetectCascadeId(refEl);
                if (cid && cid !== 'default') return cid;
            }
        } catch (_) {}
        const m = (window.location.pathname + window.location.hash + window.location.href).match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i);
        return m ? m[0] : '';
    }

    function navigateToConversation(cascadeId) {
        if (!cascadeId) return;
        const row = document.querySelector(`[data-cascade-id="${cascadeId}"]`);
        if (row && typeof row.click === 'function') {
            row.click();
            return;
        }
        // Fallback: check React provider router on #root / input box
        try {
            const anchor = document.querySelector('[aria-label="Message input"], #root > div') || document.body?.firstElementChild;
            const fk = anchor && Object.keys(anchor).find((k) => k.startsWith('__reactFiber$'));
            for (let n = fk ? anchor[fk] : null; n; n = n.return) {
                const val = n.tag === 10 ? n.memoizedProps?.value : null;
                if (val && typeof val.navigate === 'function' && typeof val.buildRouteTree === 'function') {
                    void val.navigate({ to: '/conversation/$cascadeId', params: { cascadeId } }).catch(() => {});
                    return;
                }
            }
        } catch (_) {}
    }

    // 1. Compact Layout
    function applyCompactLayout(enabled) {
        let st = document.getElementById('suite-compact-layout-style');
        if (!st) {
            st = document.createElement('style');
            st.id = 'suite-compact-layout-style';
            (document.head || document.documentElement).appendChild(st);
        }
        if (!enabled) {
            delete document.documentElement.dataset.suiteCompact;
            st.textContent = '';
            return;
        }
        document.documentElement.dataset.suiteCompact = '1';
        st.textContent = `
            html[data-suite-compact="1"] [data-testid="agent-response"],
            html[data-suite-compact="1"] [data-testid="user-input-step"] {
                line-height: 1.42 !important;
            }
            html[data-suite-compact="1"] [data-testid="agent-response"] :is(p, li, pre, code) {
                line-height: 1.42 !important;
            }
            html[data-suite-compact="1"] [data-testid="agent-response"] p + p {
                margin-top: 0.45em !important;
            }
            html[data-suite-compact="1"] [data-testid="agent-response"] :is([data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], div.group.min-h-8) {
                min-height: 24px !important;
                padding-top: 2px !important;
                padding-bottom: 2px !important;
            }
            html[data-suite-compact="1"] [data-testid="conversation-row-sidebar"] {
                padding-top: 3px !important;
                padding-bottom: 3px !important;
                min-height: 26px !important;
            }
        `;
    }

    // 2. File Context Menu (#L:C)
    function parseFileReference(rawUri, sourceEl) {
        let s = String(rawUri || '').trim();
        if (!s) return null;
        s = s.replace(/^file:\/\//i, '');
        let lineAnchor = '';
        const lm = s.match(/(#L\d+(?:-L?\d+)?)$/i);
        if (lm) {
            lineAnchor = lm[1];
            s = s.slice(0, -lm[1].length);
        } else {
            const cm = s.match(/:(\d+)(?::(\d+))?$/);
            if (cm) {
                lineAnchor = cm[2] ? `#L${cm[1]}:${cm[2]}` : `#L${cm[1]}`;
                s = s.slice(0, -cm[0].length);
            }
        }
        try { s = decodeURIComponent(s); } catch (_) {}
        if (!s || !s.startsWith('/')) {
            const textHint = String(sourceEl?.textContent || '').trim();
            const hm = textHint.match(/(#L\d+(?:-L?\d+)?)/i);
            if (hm && !lineAnchor) lineAnchor = hm[1];
        }
        return { cleanPath: s, lineAnchor, fullRef: s + lineAnchor };
    }

    function insertTextIntoComposer(text) {
        const box = document.querySelector('[aria-label="Message input"], [contenteditable="true"][role="textbox"], textarea[placeholder*="Ask"]');
        if (!box) {
            try { navigator.clipboard?.writeText(text); } catch (_) {}
            return false;
        }
        box.focus();
        try {
            if (box.isContentEditable) {
                document.execCommand('insertText', false, text + ' ');
            } else {
                const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
                const next = (box.value ? box.value + ' ' : '') + text + ' ';
                if (proto && proto.set) proto.set.call(box, next);
                else box.value = next;
                box.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    function mountFileContextMenu(isEnabledFn, sendFileActionFn) {
        if (window.__SUITE_FILE_MENU_MOUNTED__) return;
        window.__SUITE_FILE_MENU_MOUNTED__ = true;
        let menuNode = null;
        const dispatchAction = typeof sendFileActionFn === 'function' ? sendFileActionFn : null;
        function closeMenu() {
            if (menuNode) { menuNode.remove(); menuNode = null; }
        }
        document.addEventListener('click', (e) => {
            if (menuNode && !menuNode.contains(e.target)) closeMenu();
        }, true);
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); }, true);

        window.addEventListener('contextmenu', (e) => {
            if (!isEnabledFn()) return;
            const target = e.target?.closest?.('a[href^="file://"], [data-uri^="file://"], [data-uri^="/"], [data-path^="/"]');
            if (!target) return;
            const rawUri = target.getAttribute('data-uri') || target.getAttribute('href') || target.getAttribute('data-path') || '';
            const info = parseFileReference(rawUri, target);
            if (!info || !info.cleanPath) return;

            e.preventDefault();
            e.stopPropagation();
            closeMenu();

            menuNode = el('div', 'position:fixed;z-index:9999999;min-width:195px;padding:5px;border-radius:9px;background:var(--vscode-menu-background,var(--vscode-editorWidget-background,var(--popover,var(--card,var(--agy-dropdown-bg,#ffffff)))));color:var(--vscode-menu-foreground,var(--popover-foreground,var(--foreground,var(--agy-dropdown-text,#1f2937))));border:1px solid var(--vscode-menu-border,var(--card-border,var(--border,var(--agy-dropdown-border,rgba(128,128,128,0.22)))));box-shadow:0 8px 24px rgba(0,0,0,0.2);font-size:12px;direction:ltr;display:flex;flex-direction:column;gap:2px;', null, { 'data-suite-file-menu': '1' });

            const items = [
                { label: `Attach to Chat (@${info.cleanPath.split('/').pop()}${info.lineAnchor})`, fn: () => insertTextIntoComposer('@' + info.fullRef) },
                { label: 'Copy Path', fn: () => navigator.clipboard?.writeText(info.cleanPath) },
                info.lineAnchor ? { label: `Copy Path (${info.lineAnchor})`, fn: () => navigator.clipboard?.writeText(info.fullRef) } : null,
                dispatchAction ? { label: 'Reveal in Folder', fn: () => dispatchAction('reveal', info.cleanPath) } : null,
                dispatchAction ? { label: 'Open Externally', fn: () => dispatchAction('open', info.cleanPath) } : null,
            ].filter(Boolean);

            for (const it of items) {
                const btn = el('button', 'text-align:left;padding:5px 8px;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-size:11.5px;white-space:nowrap;', it.label, { type: 'button' });
                btn.addEventListener('mouseenter', () => { btn.style.background = 'var(--vscode-menu-selectionBackground,var(--secondary,var(--muted,var(--agy-dropdown-hover,rgba(128,128,128,0.12)))))'; });
                btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
                btn.addEventListener('click', () => { closeMenu(); try { it.fn(); } catch (_) {} });
                menuNode.appendChild(btn);
            }

            document.body.appendChild(menuNode);
            menuNode.style.left = Math.min(window.innerWidth - menuNode.offsetWidth - 8, e.clientX) + 'px';
            menuNode.style.top = Math.min(window.innerHeight - menuNode.offsetHeight - 8, e.clientY) + 'px';
        }, true);
    }

    // 3. Full-Text Conversation Search inside native picker
    function mountFullTextSearch(isEnabledFn) {
        if (window.__SUITE_FT_SEARCH_MOUNTED__) return;
        window.__SUITE_FT_SEARCH_MOUNTED__ = true;
        let lastQ = '';
        let timer = null;

        async function runQuery(q, listContainer) {
            if (!q || q.length < 2) {
                const old = listContainer.querySelector('#suite-ft-search-section');
                if (old) old.remove();
                return;
            }
            try {
                const res = await fetch(`${getRouterBase()}/api/usage/search?q=${encodeURIComponent(q)}&limit=15`);
                if (!res.ok) return;
                const data = await res.json();
                let sec = listContainer.querySelector('#suite-ft-search-section');
                if (!sec) {
                    sec = el('div', 'margin-top:8px;padding-top:8px;border-top:1px solid var(--border,rgba(255,255,255,0.12));display:flex;flex-direction:column;gap:4px;', null, { id: 'suite-ft-search-section' });
                    listContainer.appendChild(sec);
                }
                sec.replaceChildren();
                const matches = Array.isArray(data.results) ? data.results : [];
                sec.appendChild(el('div', 'font-size:10.5px;font-weight:600;text-transform:uppercase;opacity:0.65;padding:2px 8px;', `Full-Text Matches (${matches.length})`));
                if (!matches.length) {
                    sec.appendChild(el('div', 'font-size:11.5px;opacity:0.55;padding:4px 8px;', 'No message body matches found.'));
                    return;
                }
                for (const m of matches) {
                    const row = el('button', 'text-align:left;width:100%;padding:6px 8px;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:2px;', [
                        el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;font-weight:600;', [
                            el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', m.title || m.cascadeId.slice(0, 8)),
                            el('span', 'font-size:10px;opacity:0.65;flex-shrink:0;', [m.role, m.accountEmail ? m.accountEmail.split('@')[0] : ''].filter(Boolean).join(' · ')),
                        ]),
                        el('div', 'font-size:11px;opacity:0.75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', m.snippet || ''),
                    ], { type: 'button' });
                    row.addEventListener('mouseenter', () => { row.style.background = 'var(--muted,rgba(255,255,255,0.08))'; });
                    row.addEventListener('mouseleave', () => { row.style.background = 'transparent'; });
                    row.addEventListener('click', (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
                        document.dispatchEvent(esc);
                        navigateToConversation(m.cascadeId);
                    });
                    sec.appendChild(row);
                }
            } catch (_) {}
        }

        function attachPicker() {
            if (!isEnabledFn()) return;
            const input = document.querySelector('input[placeholder="Search for conversations..."], [data-testid="fast-pick-viewport"] input');
            if (!input || input.dataset.suiteFtBound) return;
            input.dataset.suiteFtBound = '1';
            const card = input.closest('[data-testid="fast-pick-viewport"]')?.querySelector('[role="listbox"], .overflow-y-auto') || input.parentElement?.parentElement;
            if (!card) return;
            input.addEventListener('input', () => {
                const q = input.value.trim();
                if (q === lastQ) return;
                lastQ = q;
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => void runQuery(q, card), 220);
            });
        }
        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'p' || e.key === 'K' || e.key === 'P')) {
                setTimeout(attachPicker, 120);
            }
        }, true);
        registerUiAttachCallback(attachPicker);
    }

    // 4. Multi-Account Usage Dashboard Modal (Adaptive Timeline, Models & Per-Account Analytics)
    function renderStackedDailySvg(dailySeries, mode) {
        const wrap = el('div', 'display:flex;flex-direction:column;gap:6px;');
        const rows = Array.isArray(dailySeries) ? dailySeries : [];
        if (!rows.length) {
            wrap.appendChild(el('div', 'font-size:11px;opacity:0.6;padding:12px;text-align:center;', 'No timeline usage data in selected range.'));
            return wrap;
        }
        const ns = 'http://www.w3.org/2000/svg';
        const W = 560, H = 114, padB = 18, padT = 8;
        const chartH = H - padB - padT;
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
        svg.setAttribute('width', '100%');
        svg.style.cssText = 'display:block;max-width:100%;height:auto;';

        const modelPalette = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7', '#ec4899', '#64748b'];
        let seriesKeys = [];
        let colorMap = {};
        if (mode === 'models') {
            const totalsByModel = {};
            for (const r of rows) {
                for (const [m, c] of Object.entries(r.models || {})) {
                    totalsByModel[m] = (totalsByModel[m] || 0) + Number(c || 0);
                }
            }
            const topModels = Object.entries(totalsByModel).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m]) => m);
            seriesKeys = [...topModels, 'Other'];
            seriesKeys.forEach((k, idx) => { colorMap[k] = modelPalette[idx % modelPalette.length]; });
        } else {
            seriesKeys = ['Cache Read', 'Uncached Input', 'Output'];
            colorMap = { 'Cache Read': '#22c55e', 'Uncached Input': '#3b82f6', Output: '#f59e0b' };
        }

        const dayTotals = rows.map((r) => {
            if (mode === 'models') return Math.max(0, Number(r.costUsd || 0));
            return Math.max(0, Number(r.cache || 0) + Number(r.inp || 0) + Number(r.out || 0));
        });
        const maxVal = Math.max(1e-9, ...dayTotals);
        const slotW = W / rows.length;
        const barW = Math.max(4, Math.min(26, slotW - 4));
        const detailBox = el('div', 'padding:8px 10px;border-radius:6px;background:rgba(128,128,128,0.08);border:1px solid var(--border,rgba(128,128,128,0.18));font-size:11px;line-height:1.45;', null, { id: 'suite-chart-detail-box' });
        let pinnedIdx = rows.length - 1;
        for (let i = dayTotals.length - 1; i >= 0; i--) {
            if (dayTotals[i] > 0) { pinnedIdx = i; break; }
        }
        const hiFrames = [];

        function renderBarDetail(idx, isPinned) {
            const r = rows[idx];
            if (!r) return;
            const totTok = Number(r.inp || 0) + Number(r.cache || 0) + Number(r.out || 0);
            if (totTok <= 0 && Number(r.turns || 0) <= 0) return;
            hiFrames.forEach((f, i) => {
                f.setAttribute('stroke', i === idx ? '#3b82f6' : 'transparent');
                f.setAttribute('fill', i === idx ? 'rgba(59,130,246,0.08)' : 'transparent');
            });
            const matrix = Array.isArray(r.modelAccountMatrix) ? r.modelAccountMatrix : [];
            const modEntries = Object.entries(r.modelsTokens || r.models || {}).sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
            const accEntries = Object.values(r.accounts || {}).sort((a, b) => Number(b.totalTokens || 0) - Number(a.totalTokens || 0));

            const head = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-weight:600;margin-bottom:4px;', [
                el('span', '', `${r.day}${isPinned ? ' (Pinned — hover/click any bar)' : ' (Hovering)'}`),
                el('span', 'font-variant-numeric:tabular-nums;color:#3b82f6;', `${fmtTok(totTok)} tok · ${r.turns || 0} turns · ${fmtUsd(r.costUsd || 0)}`),
            ]);
            const splitLine = el('div', 'font-size:10.5px;opacity:0.85;font-variant-numeric:tabular-nums;margin-bottom:4px;',
                `Input: ${fmtTok(r.inp || 0)} · Cache Read: ${fmtTok(r.cache || 0)} · Output: ${fmtTok(r.out || 0)}`
            );
            const parts = [head, splitLine];
            if (matrix.length) {
                const mList = el('div', 'display:flex;flex-direction:column;gap:2px;margin-top:3px;');
                mList.appendChild(el('div', 'font-size:10px;font-weight:600;opacity:0.7;', 'Model × Account Usage:'));
                for (const pair of matrix) {
                    mList.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;font-variant-numeric:tabular-nums;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', `${pair.model} · ${pair.account}`),
                        el('span', 'flex-shrink:0;opacity:0.9;', `${fmtTok(pair.totalTokens)} tok (In ${fmtTok(pair.inp)} · Out ${fmtTok(pair.out)} · Cache ${fmtTok(pair.cache)}) · ${fmtUsd(pair.costUsd)}`),
                    ]));
                }
                parts.push(mList);
            } else {
                if (accEntries.length) {
                    const accLine = el('div', 'font-size:10.5px;opacity:0.9;display:flex;flex-wrap:wrap;gap:8px;margin-bottom:2px;');
                    accLine.appendChild(el('span', 'font-weight:600;opacity:0.75;', 'Accounts:'));
                    for (const a of accEntries) {
                        accLine.appendChild(el('span', 'font-variant-numeric:tabular-nums;', `${a.email}: ${fmtTok(a.totalTokens)} (${fmtUsd(a.costUsd)})`));
                    }
                    parts.push(accLine);
                }
                if (modEntries.length) {
                    const modLine = el('div', 'font-size:10.5px;opacity:0.9;display:flex;flex-wrap:wrap;gap:8px;');
                    modLine.appendChild(el('span', 'font-weight:600;opacity:0.75;', 'Models:'));
                    for (const [m, v] of modEntries) {
                        const txt = r.modelsTokens ? `${m}: ${fmtTok(v)}` : `${m}: ${fmtUsd(v)}`;
                        modLine.appendChild(el('span', 'font-variant-numeric:tabular-nums;', txt));
                    }
                    parts.push(modLine);
                }
            }
            detailBox.replaceChildren(...parts);
        }

        rows.forEach((r, idx) => {
            const total = dayTotals[idx];
            const x = idx * slotW + (slotW - barW) / 2;
            let yCursor = padT + chartH;

            const slotHighlight = document.createElementNS(ns, 'rect');
            slotHighlight.setAttribute('x', (idx * slotW + 1).toFixed(1));
            slotHighlight.setAttribute('y', String(padT - 2));
            slotHighlight.setAttribute('width', Math.max(4, slotW - 2).toFixed(1));
            slotHighlight.setAttribute('height', String(chartH + 4));
            slotHighlight.setAttribute('rx', '3');
            slotHighlight.setAttribute('fill', 'transparent');
            slotHighlight.setAttribute('stroke', 'transparent');
            slotHighlight.setAttribute('stroke-width', '1');
            svg.appendChild(slotHighlight);
            hiFrames.push(slotHighlight);

            let segments;
            if (mode === 'models') {
                const segMap = {};
                let other = 0;
                for (const [m, c] of Object.entries(r.models || {})) {
                    if (seriesKeys.includes(m) && m !== 'Other') segMap[m] = Number(c || 0);
                    else other += Number(c || 0);
                }
                if (other > 0) segMap.Other = other;
                segments = seriesKeys.map((k) => [k, segMap[k] || 0]);
            } else {
                segments = [
                    ['Cache Read', Number(r.cache || 0)],
                    ['Uncached Input', Number(r.inp || 0)],
                    ['Output', Number(r.out || 0)],
                ];
            }

            for (const [label, val] of segments) {
                if (val <= 0) continue;
                const h = Math.max(1, (val / maxVal) * chartH);
                yCursor -= h;
                const rect = document.createElementNS(ns, 'rect');
                rect.setAttribute('x', x.toFixed(1));
                rect.setAttribute('y', yCursor.toFixed(1));
                rect.setAttribute('width', barW.toFixed(1));
                rect.setAttribute('height', h.toFixed(1));
                rect.setAttribute('rx', '1.5');
                rect.setAttribute('fill', colorMap[label]);
                const tip = document.createElementNS(ns, 'title');
                tip.textContent = mode === 'models'
                    ? `${r.day} · ${label}: ${fmtUsd(val)} (total ${fmtUsd(total)})`
                    : `${r.day} · ${label}: ${fmtTok(val)} (total ${fmtTok(total)})`;
                rect.appendChild(tip);
                svg.appendChild(rect);
            }

            const hasUsageInBar = total > 0 || Number(r.turns || 0) > 0;
            if (hasUsageInBar) {
                const hitRect = document.createElementNS(ns, 'rect');
                hitRect.setAttribute('x', (idx * slotW).toFixed(1));
                hitRect.setAttribute('y', String(padT - 2));
                hitRect.setAttribute('width', Math.max(4, slotW).toFixed(1));
                hitRect.setAttribute('height', String(chartH + padB));
                hitRect.setAttribute('fill', 'transparent');
                hitRect.style.cursor = 'pointer';
                hitRect.addEventListener('mouseenter', () => { renderBarDetail(idx, false); });
                hitRect.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    pinnedIdx = idx;
                    renderBarDetail(idx, true);
                });
                svg.appendChild(hitRect);
            }

            if (rows.length <= 12 || idx === 0 || idx === rows.length - 1 || idx % Math.ceil(rows.length / 7) === 0) {
                const tx = document.createElementNS(ns, 'text');
                tx.setAttribute('x', (x + barW / 2).toFixed(1));
                tx.setAttribute('y', String(H - 3));
                tx.setAttribute('text-anchor', 'middle');
                tx.setAttribute('fill', 'currentColor');
                tx.setAttribute('opacity', '0.55');
                tx.setAttribute('font-size', '8.5');
                tx.textContent = r.label || (r.day ? r.day.slice(5) : '');
                svg.appendChild(tx);
            }
        });
        svg.addEventListener('mouseleave', () => { renderBarDetail(pinnedIdx, true); });

        wrap.appendChild(svg);
        const legend = el('div', 'display:flex;flex-wrap:wrap;gap:10px;font-size:10px;opacity:0.8;');
        for (const k of seriesKeys) {
            if (k === 'Other' && !rows.some((r) => Object.keys(r.models || {}).some((m) => !seriesKeys.slice(0, -1).includes(m)))) continue;
            legend.appendChild(el('span', 'display:inline-flex;align-items:center;gap:4px;', [
                el('span', `width:8px;height:8px;border-radius:2px;background:${colorMap[k]};display:inline-block;`),
                k,
            ]));
        }
        wrap.appendChild(legend);
        if (rows.length > 0 && dayTotals.some((v) => v > 0)) {
            renderBarDetail(pinnedIdx, true);
            wrap.appendChild(detailBox);
        } else if (rows.length > 0) {
            detailBox.textContent = 'No token activity in this time range.';
            wrap.appendChild(detailBox);
        }
        return wrap;
    }

    function openUsageDashboardModal(initialAccount = 'all', initialTab = 'overview', initialCascadeId = '', initialRange = '7d') {
        const existing = document.getElementById('suite-usage-dashboard-overlay');
        if (existing) existing.remove();

        let curRange = initialRange || '7d';
        const nowDay = new Date();
        const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
        const fmtLocalDate = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
        let curFrom = fmtLocalDate(new Date(nowDay.getTime() - 2 * 86400000));
        let curTo = fmtLocalDate(nowDay);
        let curAccount = initialAccount || 'all';
        let curTab = initialTab || 'overview';
        let chartMode = 'tokens';
        let auditCascadeId = initialCascadeId || detectActiveCascadeId() || '';
        let cachedDash = null;
        let cachedAudit = null;
        let dashReqSeq = 0;
        let auditReqSeq = 0;
        let statusNode = null;

        const overlay = el('div', 'position:fixed;inset:0;z-index:2147483500;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;', null, { id: 'suite-usage-dashboard-overlay' });
        const modal = el('div', 'width:min(860px,96vw);min-height:min(500px,78vh);max-height:88vh;overflow-y:auto;border-radius:12px;background:var(--vscode-editorWidget-background,var(--card,#18181b));color:var(--vscode-editorWidget-foreground,var(--foreground,#f4f4f5));border:1px solid var(--card-border,var(--border,rgba(128,128,128,0.22)));box-shadow:0 20px 50px rgba(0,0,0,0.55);padding:16px;font-family:ui-sans-serif,system-ui,sans-serif;font-size:12px;box-sizing:border-box;');
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        const onEsc = (e) => { if (e.key === 'Escape') close(); };
        function close() {
            document.removeEventListener('keydown', onEsc, true);
            overlay.remove();
        }
        let downOnOverlay = false;
        overlay.addEventListener('mousedown', (e) => { downOnOverlay = (e.target === overlay); });
        overlay.addEventListener('click', (e) => {
            e.stopPropagation();
            if (downOnOverlay && e.target === overlay) close();
            downOnOverlay = false;
        });
        modal.addEventListener('click', (e) => { e.stopPropagation(); });
        document.addEventListener('keydown', onEsc, true);

        function setBusy(text) {
            if (statusNode) statusNode.textContent = text || '';
        }

        function chip(label, active, onClick) {
            const b = el('button', `padding:4px 9px;border-radius:999px;border:1px solid ${active ? '#3b82f6' : 'var(--border,rgba(128,128,128,0.28))'};background:${active ? 'rgba(59,130,246,0.2)' : 'transparent'};color:inherit;cursor:pointer;font-size:11px;font-weight:${active ? 600 : 400};`, label, { type: 'button' });
            b.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                onClick(e);
            });
            return b;
        }

        function renderHeader(d) {
            const closeBtn = el('button', 'border:none;background:transparent;color:inherit;cursor:pointer;font-size:16px;opacity:0.75;padding:2px 6px;', '×', { type: 'button' });
            closeBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); close(); });
            statusNode = el('span', 'font-size:10.5px;opacity:0.65;min-width:60px;text-align:right;', '');
            const tabRow = el('div', 'display:flex;gap:5px;');
            for (const [tid, tlbl] of [['overview', 'Overview'], ['insights', 'Insights'], ['audit', 'Session Audit']]) {
                tabRow.appendChild(chip(tlbl, curTab === tid, () => {
                    curTab = tid;
                    if (tid === 'audit') void loadAuditAndRender();
                    else if (cachedDash) renderDashboard(cachedDash);
                    else void loadAndRender();
                }));
            }
            modal.appendChild(el('div', 'display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;', [
                el('div', 'font-size:14px;font-weight:700;', 'Antigravity Usage, Speed & Audit'),
                el('div', 'display:flex;align-items:center;gap:8px;', [statusNode, tabRow, closeBtn]),
            ]));

            if (curTab !== 'audit' && d) {
                const rangeRow = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:8px;');
                for (const [rid, rlabel] of [
                    ['today', 'Today'],
                    ['yesterday', 'Yesterday'],
                    ['48h', 'Last 48h'],
                    ['7d', '7 Days'],
                    ['30d', '30 Days'],
                    ['all', 'All Time'],
                    ['custom', 'Custom'],
                ]) {
                    rangeRow.appendChild(chip(rlabel, curRange === rid, () => {
                        curRange = rid;
                        if (rid === 'custom' && cachedDash) renderDashboard(cachedDash);
                        else void loadAndRender();
                    }));
                }
                modal.appendChild(rangeRow);

                if (curRange === 'custom') {
                    const customBar = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:8px;padding:6px 8px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.22));background:rgba(128,128,128,0.06);');
                    const mkDateInput = (val, onChg) => {
                        const inp = document.createElement('input');
                        inp.type = 'date';
                        inp.value = val;
                        inp.style.cssText = 'padding:3px 7px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,0.32));background:var(--card,rgba(24,24,27,0.85));color:inherit;font-size:11px;color-scheme:dark light;';
                        inp.addEventListener('change', (ev) => { onChg(ev.target.value); });
                        return inp;
                    };
                    customBar.appendChild(el('span', 'font-size:10.5px;opacity:0.75;', 'From:'));
                    customBar.appendChild(mkDateInput(curFrom, (v) => { curFrom = v; }));
                    customBar.appendChild(el('span', 'font-size:10.5px;opacity:0.75;', 'To:'));
                    customBar.appendChild(mkDateInput(curTo, (v) => { curTo = v; }));
                    customBar.appendChild(chip('Apply Range', true, () => { void loadAndRender(); }));
                    modal.appendChild(customBar);
                }

                const accRow = el('div', 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;');
                accRow.appendChild(chip('All Accounts', curAccount === 'all', () => { curAccount = 'all'; void loadAndRender(); }));
                for (const em of d.availableAccounts || []) {
                    accRow.appendChild(chip(em, curAccount === em, () => { curAccount = em; void loadAndRender(); }));
                }
                modal.appendChild(accRow);
            }
        }

        function renderOverviewTab(d) {
            const kpis = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px;margin-bottom:14px;');
            const tot = d.totals || {};
            const split = d.orchestratorVsSwarm || {};
            const cards = [
                ['Est. Spend', fmtUsd(tot.costUsd), `Saved ${fmtUsd(tot.cacheSavingsUsd)}`],
                ['Cache Hit Rate', `${tot.cacheHitPct || 0}%`, `${tot.anomalies || 0} cache drops`],
                ['Total Tokens', fmtTok((tot.inputTokens || 0) + (tot.cacheReadTokens || 0) + (tot.outputTokens || 0)), `${tot.turns || 0} turns`],
                ['Speed (Dec / E2E)', tot.decodeTokPerSec ? `${tot.decodeTokPerSec} t/s` : '-', tot.e2eTokPerSec ? `E2E ${tot.e2eTokPerSec} t/s · TTFT ${fmtMs(tot.ttftMedianMs)}` : 'No timed turns'],
                ['Sessions', String(tot.sessions || 0), `${split.main?.sessions || 0} main · ${split.swarm?.sessions || 0} swarm`],
            ];
            for (const [lbl, val, sub] of cards) {
                kpis.appendChild(el('div', 'padding:10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.2));background:rgba(128,128,128,0.06);', [
                    el('div', 'font-size:10.5px;opacity:0.65;', lbl),
                    el('div', 'font-size:15px;font-weight:700;margin:2px 0;font-variant-numeric:tabular-nums;', val),
                    el('div', 'font-size:10px;opacity:0.65;', sub),
                ]));
            }
            modal.appendChild(kpis);

            // Adaptive Timeline Stacked Chart
            const timelineRows = Array.isArray(d.timelineSeries) ? d.timelineSeries : d.dailySeries;
            const chartHead = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;', [
                el('span', 'font-size:11px;font-weight:600;opacity:0.8;', d.timelineLabel || 'Usage Timeline'),
                el('div', 'display:flex;gap:4px;', [
                    chip('Tokens', chartMode === 'tokens', () => { chartMode = 'tokens'; renderDashboard(d); }),
                    chip('By Model ($)', chartMode === 'models', () => { chartMode = 'models'; renderDashboard(d); }),
                ]),
            ]);
            modal.appendChild(chartHead);
            modal.appendChild(el('div', 'margin-bottom:14px;padding:10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.18));', [
                renderStackedDailySvg(timelineRows, chartMode),
            ]));

            // Combined All Accounts + Combined By Model section for selected range
            const rangeNames = {
                today: 'Today',
                yesterday: 'Yesterday',
                '48h': 'Last 48h',
                '7d': '7 Days',
                '30d': '30 Days',
                all: 'All Time',
                custom: (curFrom || curTo) ? `${curFrom || '...'} → ${curTo || '...'}` : 'Custom Range',
            };
            const rLabel = rangeNames[curRange] || curRange;
            const allTot = d.allAccountsTotals || tot;
            const allTotTok = allTot.totalTokens || ((allTot.inputTokens || 0) + (allTot.cacheReadTokens || 0) + (allTot.outputTokens || 0));
            const allModList = Array.isArray(d.allModels) && d.allModels.length ? d.allModels : (d.models || []);

            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.85;', `Combined Totals Across All Accounts (${rLabel})`));
            const combinedCard = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.22));border-radius:8px;padding:10px;margin-bottom:14px;background:rgba(59,130,246,0.04);display:flex;flex-direction:column;gap:8px;');
            combinedCard.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:12px;', [
                el('span', 'font-weight:700;', `All Accounts Total: ${fmtTok(allTotTok)} tokens (${allTot.turns || 0} turns · ${allTot.sessions || 0} chats)`),
                el('span', 'font-variant-numeric:tabular-nums;opacity:0.85;', `In: ${fmtTok(allTot.inputTokens || 0)} · Cache: ${fmtTok(allTot.cacheReadTokens || 0)} · Out: ${fmtTok(allTot.outputTokens || 0)} · ${fmtUsd(allTot.costUsd || 0)}`),
            ]));
            if (allModList.length > 0) {
                const maxCombinedMod = Math.max(1, ...allModList.map((m) => Number(m.totalTokens || 0)));
                const combDetail = el('div', 'font-size:10.5px;opacity:0.8;padding:4px 8px;border-radius:5px;background:rgba(128,128,128,0.08);', 'Hover or click any model bar below for exact combined tokens');
                for (const m of allModList) {
                    const pct = Math.max(3, Math.round((Number(m.totalTokens || 0) / maxCombinedMod) * 100));
                    const barRow = el('div', 'display:flex;flex-direction:column;gap:2px;font-size:11px;cursor:pointer;padding:3px 4px;border-radius:4px;', [
                        el('div', 'display:flex;justify-content:space-between;gap:8px;', [
                            el('span', 'font-weight:500;', m.model),
                            el('span', 'opacity:0.85;font-variant-numeric:tabular-nums;', `${fmtTok(m.totalTokens)} tok (In ${fmtTok(m.inputTokens)} · Out ${fmtTok(m.outputTokens)} · Cache ${fmtTok(m.cacheReadTokens)}) · ${fmtUsd(m.costUsd)}`),
                        ]),
                        el('div', 'height:5px;border-radius:999px;background:rgba(128,128,128,0.16);overflow:hidden;', [
                            el('div', `height:100%;width:${pct}%;background:#3b82f6;`),
                        ]),
                    ]);
                    const showModInfo = () => {
                        combDetail.textContent = `${m.model} (All Accounts, ${rLabel}): ${fmtTok(m.totalTokens)} total · Input ${fmtTok(m.inputTokens)} · Output ${fmtTok(m.outputTokens)} · Cache Read ${fmtTok(m.cacheReadTokens)} · ${m.turns} turns · ${fmtUsd(m.costUsd)}`;
                    };
                    barRow.addEventListener('mouseenter', showModInfo);
                    barRow.addEventListener('click', (ev) => { ev.stopPropagation(); showModInfo(); });
                    combinedCard.appendChild(barRow);
                }
                combinedCard.appendChild(combDetail);
            }
            modal.appendChild(combinedCard);

            // Per-account breakdown WITH per-model sub-breakdown inside each active account (zero-usage filtered out)
            const activeAccounts = (d.accounts || []).filter((a) => {
                const tok = Number(a.totalTokens || ((a.inputTokens || 0) + (a.cacheReadTokens || 0) + (a.outputTokens || 0)));
                return tok > 0 || Number(a.turns || 0) > 0;
            });
            if (activeAccounts.length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.85;', `By Account & Account Models (${rLabel})`));
                const accBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;margin-bottom:14px;');
                const maxAccTok = Math.max(1, ...activeAccounts.map((x) => Number(x.totalTokens || 0)));
                for (const a of activeAccounts) {
                    const accPct = Math.max(3, Math.round((Number(a.totalTokens || 0) / maxAccTok) * 100));
                    const isSelAcc = curAccount !== 'all' && curAccount === a.email;
                    const rowWrap = el('div', `padding:8px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.12));background:${isSelAcc ? 'rgba(59,130,246,0.08)' : 'transparent'};`);
                    const hdr = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;cursor:pointer;', [
                        el('span', 'font-weight:600;', a.email),
                        el('span', 'opacity:0.85;font-variant-numeric:tabular-nums;', `${fmtTok(a.totalTokens)} tok (In ${fmtTok(a.inputTokens)} · Out ${fmtTok(a.outputTokens)} · Cache ${fmtTok(a.cacheReadTokens)}) · ${a.sessions} chats · ${fmtUsd(a.costUsd)}`),
                    ]);
                    hdr.addEventListener('click', (ev) => { ev.stopPropagation(); curAccount = isSelAcc ? 'all' : a.email; void loadAndRender(); });
                    rowWrap.appendChild(hdr);
                    rowWrap.appendChild(el('div', 'height:4px;border-radius:999px;background:rgba(128,128,128,0.15);overflow:hidden;margin:4px 0 6px;', [
                        el('div', `height:100%;width:${accPct}%;background:#22c55e;`),
                    ]));

                    if (Array.isArray(a.models) && a.models.length > 0) {
                        const subList = el('div', 'padding-left:10px;border-left:2px solid rgba(128,128,128,0.22);display:flex;flex-direction:column;gap:3px;margin-top:4px;');
                        for (const am of a.models) {
                            subList.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;font-size:10.5px;opacity:0.88;', [
                                el('span', 'font-weight:500;', am.model),
                                el('span', 'font-variant-numeric:tabular-nums;opacity:0.82;', `${fmtTok(am.totalTokens)} tok (In ${fmtTok(am.inputTokens)} · Out ${fmtTok(am.outputTokens)} · Cache ${fmtTok(am.cacheReadTokens)}) · ${am.turns}t · ${fmtUsd(am.costUsd)}`),
                            ]));
                        }
                        rowWrap.appendChild(subList);
                    }
                    accBox.appendChild(rowWrap);
                }
                modal.appendChild(accBox);
            }

            // Selected Filter Models breakdown (if filtering by a single account)
            if (curAccount !== 'all' && (d.models || []).length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', `Selected Account Models (${curAccount})`));
                const modBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;margin-bottom:14px;');
                for (const m of d.models.slice(0, 12)) {
                    modBox.appendChild(el('div', 'display:flex;justify-content:space-between;padding:6px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11.5px;', [
                        el('span', 'font-weight:500;', m.model),
                        el('span', 'opacity:0.75;font-variant-numeric:tabular-nums;', `${m.turns} turns · ${fmtTok(m.totalTokens)} tok (In ${fmtTok(m.inputTokens)} · Out ${fmtTok(m.outputTokens)} · Cache ${fmtTok(m.cacheReadTokens)}) · ${fmtUsd(m.costUsd)}`),
                    ]));
                }
                modal.appendChild(modBox);
            }

            // Recent sessions
            if ((d.recentSessions || []).length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Recent Sessions (click to open or Audit)'));
                const sesBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;');
                for (const s of d.recentSessions.slice(0, 12)) {
                    const auditBtn = el('button', 'padding:1px 6px;border-radius:4px;border:1px solid var(--border,rgba(128,128,128,0.35));background:transparent;color:inherit;cursor:pointer;font-size:10px;flex-shrink:0;', 'Audit', { type: 'button' });
                    auditBtn.addEventListener('click', (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        auditCascadeId = s.cascadeId;
                        curTab = 'audit';
                        void loadAuditAndRender();
                    });
                    const labelTxt = `${s.isSubagent ? '[Subagent] ' : ''}${s.title}${s.anomalies ? ` [⚠ ${s.anomalies} drop]` : ''}`;
                    const row = el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11.5px;cursor:pointer;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;', labelTxt),
                        el('span', 'flex-shrink:0;opacity:0.75;font-variant-numeric:tabular-nums;', `${s.model || ''} · ${fmtTok(s.totalTokens)} · ${fmtUsd(s.costUsd)}`),
                        auditBtn,
                    ]);
                    row.addEventListener('click', (ev) => { ev.stopPropagation(); close(); navigateToConversation(s.cascadeId); });
                    sesBox.appendChild(row);
                }
                modal.appendChild(sesBox);
            }
        }

        function renderRankedList(title, items, accentColor) {
            const box = el('div', 'padding:10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.18));');
            box.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:8px;opacity:0.85;', title));
            if (!items || !items.length) {
                box.appendChild(el('div', 'font-size:11px;opacity:0.55;', 'No data recorded yet.'));
                return box;
            }
            const maxC = Math.max(1, ...items.map((x) => x.count));
            for (const it of items.slice(0, 10)) {
                const pct = Math.max(4, Math.round((it.count / maxC) * 100));
                box.appendChild(el('div', 'margin-bottom:6px;font-size:11px;', [
                    el('div', 'display:flex;justify-content:space-between;gap:8px;margin-bottom:2px;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', it.name),
                        el('span', 'font-variant-numeric:tabular-nums;opacity:0.75;', String(it.count)),
                    ]),
                    el('div', 'height:4px;border-radius:999px;background:rgba(128,128,128,0.16);overflow:hidden;', [
                        el('div', `height:100%;width:${pct}%;background:${accentColor};`),
                    ]),
                ]));
            }
            return box;
        }

        function renderInsightsTab(d) {
            const split = d.orchestratorVsSwarm || { main: {}, swarm: {} };
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Orchestrator vs Subagent / Swarm Split'));
            const splitGrid = el('div', 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:14px;');
            for (const [label, sp, clr] of [
                ['Main / Orchestrator Chats', split.main || {}, '#3b82f6'],
                ['Subagents / Swarm', split.swarm || {}, '#a855f7'],
            ]) {
                splitGrid.appendChild(el('div', `padding:10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.18));border-left:3px solid ${clr};`, [
                    el('div', 'font-size:11.5px;font-weight:600;margin-bottom:4px;', label),
                    el('div', 'font-size:11px;opacity:0.8;font-variant-numeric:tabular-nums;', `${sp.sessions || 0} sessions · ${sp.turns || 0} turns`),
                    el('div', 'font-size:11px;opacity:0.8;font-variant-numeric:tabular-nums;', `${fmtTok(sp.totalTokens || 0)} tokens · ${sp.cacheHitPct || 0}% cache · ${fmtUsd(sp.costUsd || 0)}`),
                ]));
            }
            modal.appendChild(splitGrid);

            const cols = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;margin-bottom:14px;');
            cols.appendChild(renderRankedList('Top Tools Used', d.topTools, '#3b82f6'));
            cols.appendChild(renderRankedList('Top Projects', d.topProjects, '#22c55e'));
            cols.appendChild(renderRankedList('Activated Skills', d.topSkills, '#f59e0b'));
            modal.appendChild(cols);

            if (Array.isArray(d.anomalies) && d.anomalies.length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Recent Cache Drop Anomalies'));
                const anomBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;');
                for (const a of d.anomalies.slice(0, 10)) {
                    const auditBtn = el('button', 'padding:1px 6px;border-radius:4px;border:1px solid var(--border,rgba(128,128,128,0.35));background:transparent;color:inherit;cursor:pointer;font-size:10px;', 'Audit', { type: 'button' });
                    auditBtn.addEventListener('click', () => { auditCascadeId = a.cascadeId; curTab = 'audit'; void loadAuditAndRender(); });
                    anomBox.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11px;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;', `${a.title || a.cascadeId?.slice(0, 8)} (step ${a.stepIndex})`),
                        el('span', 'color:#f59e0b;font-variant-numeric:tabular-nums;', `${a.prevHitPct}% -> ${a.hitPct}%`),
                        auditBtn,
                    ]));
                }
                modal.appendChild(anomBox);
            }
        }

        function renderAuditView(audit) {
            modal.replaceChildren();
            renderHeader(cachedDash);

            const controls = el('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:12px;');
            const sel = el('select', 'flex:1;min-width:200px;padding:5px 8px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,0.28));background:var(--vscode-input-background,rgba(128,128,128,0.12));color:inherit;font-size:11.5px;');
            const sesList = (cachedDash && cachedDash.recentSessions) || [];
            if (auditCascadeId && !sesList.some((x) => x.cascadeId === auditCascadeId)) {
                sel.appendChild(el('option', '', `${audit?.title || auditCascadeId.slice(0, 8)} (selected)`, { value: auditCascadeId }));
            }
            for (const s of sesList) {
                sel.appendChild(el('option', '', `${s.isSubagent ? '[Sub] ' : ''}${s.title} (${fmtTok(s.totalTokens)})`, { value: s.cascadeId }));
            }
            if (auditCascadeId) sel.value = auditCascadeId;
            sel.addEventListener('click', (e) => { e.stopPropagation(); });
            sel.addEventListener('change', (e) => { e.stopPropagation(); auditCascadeId = sel.value; void loadAuditAndRender(); });
            controls.appendChild(sel);

            const activeCid = detectActiveCascadeId();
            if (activeCid) {
                controls.appendChild(chip('Current Chat', auditCascadeId === activeCid, () => { auditCascadeId = activeCid; void loadAuditAndRender(); }));
            }
            if (audit && audit.cascadeId && !audit.error) {
                const openBtn = el('button', 'padding:4px 9px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,0.3));background:rgba(59,130,246,0.16);color:inherit;cursor:pointer;font-size:11px;', 'Open Chat', { type: 'button' });
                openBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); close(); navigateToConversation(audit.cascadeId); });
                controls.appendChild(openBtn);
            }
            modal.appendChild(controls);
            if (audit && !audit.error && audit.title) {
                modal.appendChild(el('div', 'font-size:11.5px;font-weight:600;margin-bottom:8px;opacity:0.9;', `${audit.title} · ${audit.displayModel || audit.model || ''}`));
            }

            if (!audit || audit.error) {
                modal.appendChild(el('div', 'padding:20px;text-align:center;opacity:0.7;', audit?.error || 'Select a session to inspect its audit trace.'));
                return;
            }

            const sm = audit.summary || {};
            const kpis = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(125px,1fr));gap:8px;margin-bottom:14px;');
            for (const [lbl, val, sub] of [
                ['Context Peak', `${sm.peakContextPct || 0}%`, `${fmtTok(sm.peakContextTokens)} / ${fmtTok(sm.contextLimit)}`],
                ['Cache & Spend', `${sm.cacheHitPct || 0}%`, `${fmtUsd(sm.sessionCostUsd)} (${sm.turns || 0} turns)`],
                ['Speed (Dec / E2E)', sm.decodeTokPerSec ? `${sm.decodeTokPerSec} t/s` : '-', `E2E ${sm.e2eTokPerSec || 0} t/s · P50 ${fmtMs(sm.ttftMedianMs)}`],
                ['File Reads', `${sm.uniqueFilesRead || 0} unique`, `${sm.repeatedReadsCount || 0} redundant reads`],
                ['Edits & Cmds', `${sm.filesEditedCount || 0} edited`, `${sm.commandsCount || 0} cmds (${sm.failedCommandsCount || 0} failed)`],
            ]) {
                kpis.appendChild(el('div', 'padding:8px 10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.2));background:rgba(128,128,128,0.06);', [
                    el('div', 'font-size:10px;opacity:0.65;', lbl),
                    el('div', 'font-size:14px;font-weight:700;margin:2px 0;font-variant-numeric:tabular-nums;', val),
                    el('div', 'font-size:10px;opacity:0.65;', sub),
                ]));
            }
            modal.appendChild(kpis);

            if (Array.isArray(audit.repeatedFileReads) && audit.repeatedFileReads.length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;color:#f59e0b;', `Repeated File Reads (${audit.repeatedFileReads.length} files)`));
                const repBox = el('div', 'border:1px solid rgba(245,158,11,0.35);background:rgba(245,158,11,0.06);border-radius:8px;overflow:hidden;margin-bottom:12px;');
                for (const f of audit.repeatedFileReads.slice(0, 12)) {
                    repBox.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;padding:5px 9px;border-bottom:1px solid rgba(245,158,11,0.14);font-size:11px;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', f.filePath),
                        el('span', 'flex-shrink:0;font-weight:600;font-variant-numeric:tabular-nums;', `${f.count}x ${f.ranges?.length ? '(' + f.ranges.slice(0, 3).join(', ') + ')' : ''}`),
                    ]));
                }
                modal.appendChild(repBox);
            }

            const splitLists = el('div', 'display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;');
            splitLists.appendChild(renderRankedList('Tools Invoked', audit.tools, '#3b82f6'));
            splitLists.appendChild(renderRankedList('Modified Files', (audit.fileEdits || []).map((e) => ({ name: e.filePath.split('/').slice(-2).join('/'), count: e.count })), '#22c55e'));
            modal.appendChild(splitLists);

            if (Array.isArray(audit.commands) && audit.commands.length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.8;', `Commands (${audit.commands.length})`));
                const cmdBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;margin-bottom:12px;');
                for (const c of audit.commands.slice(0, 15)) {
                    const fail = typeof c.exitCode === 'number' && c.exitCode !== 0;
                    const badgeTxt = c.exitCode === null ? '?' : `exit ${c.exitCode}`;
                    const badgeCss = `padding:1px 5px;border-radius:4px;font-size:10px;font-variant-numeric:tabular-nums;background:${fail ? 'rgba(239,68,68,0.2)' : 'rgba(34,197,94,0.18)'};color:${fail ? '#f87171' : '#4ade80'};`;
                    cmdBox.appendChild(el('div', 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 9px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11px;', [
                        el('span', 'font-family:monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;', c.command || '(command)'),
                        c.durationMs > 0 ? el('span', 'opacity:0.65;font-size:10px;', fmtMs(c.durationMs)) : null,
                        el('span', badgeCss, badgeTxt),
                    ]));
                }
                modal.appendChild(cmdBox);
            }

            if (Array.isArray(audit.turns) && audit.turns.length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:5px;opacity:0.8;', `Turn Ledger (${audit.turns.length})`));
                const turnBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;');
                for (const t of audit.turns.slice(-20).reverse()) {
                    turnBox.appendChild(el('div', 'display:flex;justify-content:space-between;gap:8px;padding:5px 9px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11px;font-variant-numeric:tabular-nums;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', `#${t.userStepIndex ?? t.stepIndex} · ${t.model}${t.anomaly ? ' [⚠ Drop]' : ''}`),
                        el('span', 'flex-shrink:0;opacity:0.8;', `${fmtTok((t.inputTokens || 0) + (t.cacheReadTokens || 0))} in / ${fmtTok(t.outputTokens)} out · ${t.cacheHitPct}% · ${t.tokPerSec ? `${t.tokPerSec} t/s` : '-'}${t.e2eTokPerSec ? ` (${t.e2eTokPerSec} e2e)` : ''}`),
                    ]));
                }
                modal.appendChild(turnBox);
            }
        }

        function renderDashboard(d) {
            const prevScroll = modal.scrollTop;
            cachedDash = d;
            modal.replaceChildren();
            renderHeader(d);
            if (curTab === 'insights') renderInsightsTab(d);
            else renderOverviewTab(d);
            modal.scrollTop = prevScroll;
        }

        function buildDashboardUrl() {
            let u = `${getRouterBase()}/api/usage/dashboard?range=${encodeURIComponent(curRange)}&account=${encodeURIComponent(curAccount)}`;
            if (curRange === 'custom') {
                if (curFrom) u += `&from=${encodeURIComponent(curFrom)}`;
                if (curTo) u += `&to=${encodeURIComponent(curTo)}`;
            }
            return u;
        }

        async function loadAuditAndRender() {
            const seq = ++auditReqSeq;
            if (!cachedDash) {
                setBusy('Loading...');
                try {
                    const resD = await fetch(buildDashboardUrl());
                    if (resD.ok) cachedDash = await resD.json();
                } catch (_) {}
            }
            if (seq !== auditReqSeq) return;
            if (!auditCascadeId) {
                auditCascadeId = detectActiveCascadeId() || cachedDash?.recentSessions?.[0]?.cascadeId || '';
            }
            if (!auditCascadeId) {
                renderAuditView({ error: 'No session available to audit yet.' });
                return;
            }
            if (cachedAudit) {
                setBusy('Loading audit...');
            } else {
                modal.replaceChildren();
                renderHeader(cachedDash);
                setBusy('Loading audit...');
                modal.appendChild(el('div', 'padding:24px;text-align:center;opacity:0.7;', 'Running Session Audit...'));
            }
            try {
                const res = await fetch(`${getRouterBase()}/api/usage/audit?cascadeId=${encodeURIComponent(auditCascadeId)}`);
                if (seq !== auditReqSeq) return;
                if (!res.ok) throw new Error('Audit fetch failed');
                const audit = await res.json();
                if (seq !== auditReqSeq) return;
                const prevScroll = modal.scrollTop;
                cachedAudit = audit;
                renderAuditView(audit);
                modal.scrollTop = prevScroll;
            } catch (_) {
                if (seq === auditReqSeq) renderAuditView({ error: 'Failed to load session audit from router.' });
            } finally {
                if (seq === auditReqSeq) setBusy('');
            }
        }

        async function loadAndRender() {
            const seq = ++dashReqSeq;
            if (!cachedDash) {
                modal.replaceChildren(el('div', 'padding:24px;text-align:center;opacity:0.7;', 'Loading Multi-Account Usage Analytics...'));
            } else {
                setBusy('Updating...');
            }
            try {
                const res = await fetch(buildDashboardUrl());
                if (seq !== dashReqSeq) return;
                if (!res.ok) throw new Error('Router unavailable');
                const data = await res.json();
                if (seq !== dashReqSeq) return;
                if (curTab === 'audit') await loadAuditAndRender();
                else renderDashboard(data);
            } catch (err) {
                if (seq === dashReqSeq && !cachedDash) {
                    modal.replaceChildren(el('div', 'padding:20px;color:#f87171;', 'Failed to fetch dashboard from router (127.0.0.1:41999). Make sure multi-account router is running.'));
                } else if (seq === dashReqSeq) {
                    setBusy('Update failed');
                }
            }
        }
        void loadAndRender();
    }

    // 5. Speed & Per-Turn Telemetry Pill
    function mountSpeedTelemetry(isEnabledFn) {
        if (window.__SUITE_SPEED_MOUNTED__) return;
        window.__SUITE_SPEED_MOUNTED__ = true;
        let lastData = null;
        let popOpen = false;
        let popNode = null;

        const ns = 'http://www.w3.org/2000/svg';
        const icon = document.createElementNS(ns, 'svg');
        icon.setAttribute('width', '14');
        icon.setAttribute('height', '14');
        icon.setAttribute('viewBox', '0 0 24 24');
        icon.setAttribute('fill', 'none');
        icon.setAttribute('stroke', 'currentColor');
        icon.setAttribute('stroke-width', '2');
        icon.setAttribute('stroke-linecap', 'round');
        icon.setAttribute('stroke-linejoin', 'round');
        icon.style.cssText = 'flex-shrink:0;';
        const needle = document.createElementNS(ns, 'path');
        needle.setAttribute('d', 'm12 14 4-4');
        const arc = document.createElementNS(ns, 'path');
        arc.setAttribute('d', 'M3.34 19a10 10 0 1 1 17.32 0');
        icon.appendChild(arc);
        icon.appendChild(needle);

        if (!document.getElementById('suite-speed-telemetry-style')) {
            const st = document.createElement('style');
            st.id = 'suite-speed-telemetry-style';
            st.textContent = `
                #suite-speed-telemetry-pill .suite-telemetry-txt { display: none; }
                #suite-speed-telemetry-pill[data-has-metrics="1"] .suite-telemetry-txt { display: inline; }
                #suite-speed-telemetry-pill[data-compact-bar="1"] .suite-telemetry-txt { display: none !important; }
                html[data-suite-telemetry="1"] [data-testid="agent-response"] {
                    position: relative !important;
                    padding-bottom: 22px !important;
                }
                html[data-suite-telemetry="1"] [data-testid="agent-response"] > .suite-turn-telemetry-row {
                    position: absolute;
                    left: 0;
                    right: 0;
                    bottom: 2px;
                    height: 16px;
                    line-height: 16px;
                    padding-left: inherit;
                    padding-right: inherit;
                    box-sizing: border-box;
                    contain: layout style;
                    font-size: 10.5px;
                    opacity: 0.62;
                    font-variant-numeric: tabular-nums;
                    direction: ltr;
                    display: flex;
                    gap: 8px;
                    align-items: center;
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                }
                html[data-suite-telemetry="0"] .suite-turn-telemetry-row {
                    display: none !important;
                }
                @container input-footer (max-width: 560px) {
                    #suite-speed-telemetry-pill .suite-telemetry-txt { display: none !important; }
                }
                @media (max-width: 640px) {
                    #suite-speed-telemetry-pill .suite-telemetry-txt { display: none !important; }
                }
            `;
            (document.head || document.documentElement).appendChild(st);
        }

        const txt = el('span', 'font-variant-numeric:tabular-nums;font-size:11px;font-weight:500;white-space:nowrap;', '', { className: 'suite-telemetry-txt' });
        const pill = el('button', 'display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;min-width:28px;padding:0 6px;border-radius:999px;border:none;background:transparent;color:inherit;cursor:pointer;font-size:11px;opacity:0.82;', [icon, txt], {
            id: 'suite-speed-telemetry-pill',
            type: 'button',
            className: 'flex cursor-pointer items-center h-7 gap-1 rounded-full px-1.5 text-xs text-secondary-foreground select-none outline-none hover:bg-muted transition-colors',
            title: 'Generation Speed, TTFT & Per-Turn Telemetry',
        });

        function closePop() {
            popOpen = false;
            if (popNode) { popNode.remove(); popNode = null; }
        }

        function renderPop() {
            if (!popNode) return;
            popNode.replaceChildren();
            const d = lastData || {};
            const decSpeed = d.decodeTokPerSec || d.avgTokPerSec || 0;
            const liveBadge = d.isStreaming && !d.tokPerSec
                ? `${d.streamPhase === 'thinking' ? 'Thinking' : 'Waiting'} ${fmtMs(d.liveElapsedMs)}`
                : (d.tokPerSec ? `${d.tokPerSec} tok/s` : 'Idle');
            popNode.appendChild(el('div', 'display:flex;justify-content:space-between;font-weight:600;margin-bottom:6px;', [
                el('span', '', 'Speed & Telemetry'),
                el('span', 'opacity:0.75;', liveBadge),
            ]));
            const rows = [
                ['TTFT (latest / P50)', `${fmtMs(d.ttftMs)}${d.ttftMedianMs ? ` / P50 ${fmtMs(d.ttftMedianMs)}` : ''}`],
                ['Last Turn Dur.', d.lastTurnDurationMs ? `${(d.lastTurnDurationMs / 1000).toFixed(1)}s` : '-'],
                ['Decode / E2E Speed', decSpeed ? `${decSpeed} t/s${d.e2eTokPerSec ? ` · ${d.e2eTokPerSec} e2e` : ''}` : (d.e2eTokPerSec ? `${d.e2eTokPerSec} e2e (buffered)` : '-')],
                d.stallMs > 0 ? ['Thinking/Stall Gaps', `${fmtMs(d.stallMs)} excluded from decode`] : null,
                d.watchdogExtendedMs > 0 ? ['Watchdog Mode', `Adaptive ${Math.round(d.watchdogExtendedMs / 1000)}s (same-acct, cache kept)`] : null,
                d.quarantinedCount > 0 ? ['Filtered Samples', `${d.quarantinedCount} short/outlier excluded`] : null,
                ['Cache Hit', `${d.cacheHitPct || 0}% (saved ${fmtUsd(d.cacheSavingsUsd)})`],
                ['Session Spend', `${fmtUsd(d.sessionCostUsd)} (${d.turns || 0} turns)`],
                ['Account', d.accountEmail || 'Default'],
            ].filter(Boolean);
            for (const [k, v] of rows) {
                popNode.appendChild(el('div', 'display:flex;justify-content:space-between;gap:10px;padding:2px 0;font-size:11.5px;', [
                    el('span', 'opacity:0.7;', k),
                    el('span', 'font-variant-numeric:tabular-nums;font-weight:500;', v),
                ]));
            }
    const compactCtxCap = Number((d.contextTarget !== undefined ? d.contextTarget : globalThis.__SUITE_CONTEXT_TARGET) || 0) || d.contextLimit || 256000;
            const highContext = Number(d.lastTurnContext || 0) >= Math.min(160000, Math.round(compactCtxCap * 0.72));
            if (highContext) {
                const dark = isDarkSurface(popNode);
                const hintCss = dark
                    ? 'margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(16,185,129,0.16);border:1px solid rgba(16,185,129,0.42);color:#6ee7b7;font-size:10.5px;font-weight:500;'
                    : 'margin-top:6px;padding:5px 7px;border-radius:6px;background:#d1fae5;border:1px solid #059669;color:#065f46;font-size:10.5px;font-weight:600;';
                popNode.appendChild(el('div', hintCss, `High Context (${fmtTok(d.lastTurnContext)}) — Compact Chat cuts repeat token cost`));
            }
            if (Array.isArray(d.cacheAnomalies) && d.cacheAnomalies.length > 0) {
                const lastA = d.cacheAnomalies[d.cacheAnomalies.length - 1];
                const dark = isDarkSurface(popNode);
                const alertCss = dark
                    ? 'margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(245,158,11,0.22);border:1px solid rgba(245,158,11,0.48);color:#fde68a;font-size:10.5px;font-weight:500;'
                    : 'margin-top:6px;padding:5px 7px;border-radius:6px;background:#fef3c7;border:1px solid #d97706;color:#78350f;font-size:10.5px;font-weight:600;';
                const prefix = lastA.cause === 'compaction' ? 'Post-Compact Cache Reset' : 'Cold Cache Miss';
                popNode.appendChild(el('div', alertCss, `${prefix}: ${lastA.prevHitPct}% -> ${lastA.hitPct}% (-${lastA.dropPct}%)`));
            }
            if (Array.isArray(d.subagents) && d.subagents.length > 0) {
                popNode.appendChild(el('div', 'margin-top:7px;font-size:10.5px;font-weight:600;opacity:0.7;', `Subagents (${d.subagents.length})`));
                for (const s of d.subagents.slice(0, 4)) {
                    popNode.appendChild(el('div', 'display:flex;justify-content:space-between;font-size:10.5px;opacity:0.85;padding:1px 0;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px;', `${s.role} (${s.state})`),
                        el('span', 'font-variant-numeric:tabular-nums;', `${fmtTok(s.tokens)} · ${fmtUsd(s.costUsd)}`),
                    ]));
                }
            }

            // Context Target size switcher inside telemetry popover
            const activeTarget = Number((d.contextTarget !== undefined ? d.contextTarget : globalThis.__SUITE_CONTEXT_TARGET) || 0);
            const ctxRow = el('div', 'margin-top:8px;padding-top:7px;border-top:1px solid var(--border,rgba(128,128,128,0.2));display:flex;align-items:center;justify-content:space-between;gap:6px;');
            ctxRow.appendChild(el('span', 'font-size:10.5px;opacity:0.75;white-space:nowrap;', 'Context Size'));
            const segWrap = el('div', 'display:flex;gap:3px;flex-wrap:wrap;justify-content:flex-end;');
            for (const opt of [
                { v: 0, l: 'Auto' },
                { v: 128000, l: '128K' },
                { v: 160000, l: '160K' },
                { v: 192000, l: '192K' },
                { v: 256000, l: '256K' },
                { v: 500000, l: '500K' },
                { v: 1000000, l: '1M' },
            ]) {
                const active = activeTarget === opt.v;
                const b = el('button', `padding:2px 6px;border-radius:5px;border:1px solid ${active ? '#3b82f6' : 'var(--border,rgba(128,128,128,0.28))'};background:${active ? 'rgba(59,130,246,0.2)' : 'transparent'};color:inherit;cursor:pointer;font-size:10.5px;font-weight:${active ? 600 : 400};`, opt.l, { type: 'button' });
                b.addEventListener('click', async () => {
                    await applyContextTargetSetting(opt.v);
                    if (!lastData) lastData = {};
                    lastData.contextTarget = opt.v;
                    renderPop();
                    void refresh();
                });
                segWrap.appendChild(b);
            }
            ctxRow.appendChild(segWrap);
            popNode.appendChild(ctxRow);

            const actionStatus = el('div', 'margin-top:4px;font-size:10px;opacity:0.8;min-height:0;');
            if (d.lastAbortReason) {
                const dark = isDarkSurface(popNode);
                const abCss = dark
                    ? 'margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(239,68,68,0.18);border:1px solid rgba(239,68,68,0.45);color:#fca5a5;font-size:10.5px;font-weight:500;'
                    : 'margin-top:6px;padding:5px 7px;border-radius:6px;background:#fee2e2;border:1px solid #dc2626;color:#7f1d1d;font-size:10.5px;font-weight:600;';
                const suffix = d.stallLoopDetected ? ' — circuit breaker active (manual check advised)' : '';
                popNode.appendChild(el('div', abCss, `Last Stream Aborted: ${d.lastAbortReason}${suffix}`));
            }
            const actionsRow = el('div', 'margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;');
            if (d.isStreaming) {
                const abortBtn = el('button', 'padding:5px 9px;border-radius:6px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.2);color:#f87171;cursor:pointer;font-size:11px;font-weight:600;white-space:nowrap;', 'Abort Stream', { type: 'button', title: 'Immediately abort stalled upstream generation stream' });
                abortBtn.addEventListener('click', async () => {
                    abortBtn.disabled = true;
                    actionStatus.textContent = 'Aborting active stream...';
                    try {
                        const r = await fetch(`${getRouterBase()}/api/usage/abort-stream`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ cascadeId: d.cascadeId || detectActiveCascadeId() || '' }),
                        });
                        const j = await r.json().catch(() => ({}));
                        actionStatus.textContent = j.aborted ? 'Stream aborted cleanly.' : 'No active stream found.';
                        setTimeout(() => { void refresh(); }, 250);
                    } catch (_) {
                        actionStatus.textContent = 'Failed to reach router.';
                    } finally {
                        abortBtn.disabled = false;
                    }
                });
                actionsRow.appendChild(abortBtn);
            }
            const compactBtn = el('button', 'padding:5px 9px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,0.28));background:rgba(16,185,129,0.16);color:inherit;cursor:pointer;font-size:11px;font-weight:500;white-space:nowrap;', 'Compact Chat', { type: 'button', title: 'Run /compact on active conversation' });
            compactBtn.addEventListener('click', () => {
                triggerCompactChat(actionStatus, () => { setTimeout(closePop, 180); });
            });
            const auditBtn = el('button', 'padding:5px 9px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,0.28));background:rgba(168,85,247,0.16);color:inherit;cursor:pointer;font-size:11px;font-weight:500;white-space:nowrap;', 'Audit', { type: 'button', title: 'Open Session Audit for current chat' });
            auditBtn.addEventListener('click', () => { closePop(); openUsageDashboardModal(d.accountEmail || 'all', 'audit', d.cascadeId || detectActiveCascadeId()); });
            const dashBtn = el('button', 'flex:1;padding:5px 8px;border-radius:6px;border:1px solid var(--border,rgba(128,128,128,0.28));background:rgba(59,130,246,0.16);color:inherit;cursor:pointer;font-size:11px;font-weight:500;', 'Usage Dashboard', { type: 'button' });
            dashBtn.addEventListener('click', () => { closePop(); openUsageDashboardModal(d.accountEmail || 'all', 'overview'); });
            actionsRow.appendChild(compactBtn);
            actionsRow.appendChild(auditBtn);
            actionsRow.appendChild(dashBtn);
            popNode.appendChild(actionsRow);
            popNode.appendChild(actionStatus);
        }

        pill.addEventListener('click', (e) => {
            e.stopPropagation();
            if (popOpen) { closePop(); return; }
            popOpen = true;
            popNode = el('div', 'position:fixed;z-index:999999;width:300px;padding:10px 12px;border-radius:10px;background:var(--vscode-editorWidget-background,var(--card,#18181b));color:var(--vscode-editorWidget-foreground,var(--foreground,#f4f4f5));border:1px solid var(--card-border,var(--border,rgba(128,128,128,0.22)));box-shadow:0 12px 30px rgba(0,0,0,0.45);font-size:12px;direction:ltr;');
            document.body.appendChild(popNode);
            renderPop();
            const r = pill.getBoundingClientRect();
            popNode.style.left = Math.max(8, Math.min(window.innerWidth - 308, r.left)) + 'px';
            popNode.style.top = Math.max(8, r.top - popNode.offsetHeight - 8) + 'px';
        });
        document.addEventListener('click', (e) => { if (popOpen && popNode && !popNode.contains(e.target) && !pill.contains(e.target)) closePop(); });

        const cidCache = new Map();
        let reqSeq = 0;

        function applyPillData(d) {
            lastData = d;
            try { window.dispatchEvent(new CustomEvent('suite:usage-active', { detail: d })); } catch (_) {}
            const parts = [];
            if (d.tokPerSec > 0) parts.push(`${d.tokPerSec} t/s`);
            else if (d.isStreaming && d.liveElapsedMs >= 1000) parts.push(`${d.streamPhase === 'thinking' ? 'Think' : 'Wait'} ${fmtMs(d.liveElapsedMs)}`);
            if (d.ttftMs > 0) parts.push(d.ttftMs >= 1000 ? `${(d.ttftMs / 1000).toFixed(1)}s` : `${d.ttftMs}ms`);
            if (d.cacheHitPct > 0) parts.push(`${Math.round(d.cacheHitPct)}%`);
            pill.style.color = (d.isStreaming && !d.tokPerSec && d.liveElapsedMs >= 60000) ? '#f59e0b' : 'inherit';
            if (parts.length > 0) {
                const summary = parts.join(' · ');
                txt.textContent = summary;
                pill.dataset.hasMetrics = '1';
                pill.title = `${summary} — Generation Speed, TTFT & Per-Turn Telemetry`;
            } else {
                txt.textContent = '';
                pill.dataset.hasMetrics = '0';
                pill.title = 'Generation Speed, TTFT & Per-Turn Telemetry';
            }
            if (popOpen) renderPop();
        }

        async function refresh() {
            const enabled = isEnabledFn();
            document.documentElement.dataset.suiteTelemetry = enabled ? '1' : '0';
            pill.style.display = enabled ? 'inline-flex' : 'none';
            if (!enabled) return;
            const cid = detectActiveCascadeId(pill);
            const mySeq = ++reqSeq;
            try {
                const res = await fetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid || '')}`);
                if (!res.ok) return;
                const d = await res.json();
                if (mySeq !== reqSeq) return;
                if (cid) {
                    if (cidCache.size >= 16) cidCache.delete(cidCache.keys().next().value);
                    cidCache.set(cid, d);
                }
                applyPillData(d);
            } catch (_) {}
        }

        let observedFooter = null;
        let footerRo = null;
        function syncCompactBar() {
            const box = pill.closest('.agy-composer-footer') || pill.parentElement?.parentElement || pill.parentElement;
            const w = box ? box.clientWidth : window.innerWidth;
            pill.dataset.compactBar = (w > 0 && w < 540) ? '1' : '0';
        }

        function resolveTelemetryAnchor() {
            const activeView =
                document.querySelector('[data-testid="conversation-view"]:not([hidden])') ||
                document.querySelector('[data-testid="conversation-view"]');
            const scope = activeView || document;

            // 1. Canonical placement: right-side toolbar group inside .agy-composer-footer (consistent across empty & active chats)
            const footer = scope.querySelector('.agy-composer-footer') || document.querySelector('.agy-composer-footer');
            if (footer && footer.lastElementChild) {
                const rightRow = footer.lastElementChild;
                const nativeCtx = rightRow.querySelector('[data-suite-context-indicator="native"]');
                const idePill = rightRow.querySelector('#suite-ide-context-cost-pill');
                const anchorBtn = nativeCtx || idePill;
                if (anchorBtn) return { parent: rightRow, beforeNode: anchorBtn.nextSibling };
                // Place directly before the Send button (last element in rightRow)
                return { parent: rightRow, beforeNode: rightRow.lastElementChild };
            }

            // 2. Fallback (IDE webview or older UI)
            const idePill = scope.querySelector('#suite-ide-context-cost-pill') || document.getElementById('suite-ide-context-cost-pill');
            if (idePill && idePill.parentElement) return { parent: idePill.parentElement, beforeNode: idePill.nextSibling };
            const ctxNative = scope.querySelector('[data-suite-context-indicator="native"]') || document.querySelector('[data-suite-context-indicator="native"]');
            if (ctxNative && ctxNative.parentElement) return { parent: ctxNative.parentElement, beforeNode: ctxNative.nextSibling };
            return null;
        }

        function attach() {
            const enabled = isEnabledFn();
            document.documentElement.dataset.suiteTelemetry = enabled ? '1' : '0';
            if (!enabled) { pill.style.display = 'none'; return; }
            pill.style.display = 'inline-flex';
            const slot = resolveTelemetryAnchor();
            if (!slot || !slot.parent) return;
            const wrongOrder = Boolean(slot.beforeNode && slot.beforeNode !== pill && pill.nextSibling !== slot.beforeNode);
            if (pill.parentElement !== slot.parent || wrongOrder) {
                slot.parent.insertBefore(pill, (slot.beforeNode && slot.beforeNode !== pill) ? slot.beforeNode : null);
                void wrappedRefresh();
            }
            const box = pill.closest('.agy-composer-footer') || slot.parent?.parentElement || slot.parent;
            if (box && box !== observedFooter && typeof ResizeObserver === 'function') {
                if (footerRo) footerRo.disconnect();
                observedFooter = box;
                footerRo = new ResizeObserver(syncCompactBar);
                footerRo.observe(box);
            }
            syncCompactBar();
        }
        function findScrollableContainer(node) {
            let cur = node && node.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                if (cur.scrollHeight > cur.clientHeight + 2) {
                    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(cur) : null;
                    if (!cs || cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'overlay') {
                        return cur;
                    }
                }
                cur = cur.parentElement;
            }
            return null;
        }
        function updateTurnMeta(turnsList) {
            if (!isEnabledFn() || !Array.isArray(turnsList) || !turnsList.length) return;
            const nodes = Array.from(document.querySelectorAll('[data-testid="agent-response"]'));
            if (!nodes.length) return;

            const turnsByUserStep = new Map();
            for (const t of turnsList) {
                if (t && t.userStepIndex != null && Number.isFinite(Number(t.userStepIndex))) {
                    turnsByUserStep.set(Number(t.userStepIndex), t);
                }
            }

            const hasStepAttrs = turnsByUserStep.size > 0 && nodes.some((n) => n.parentElement?.querySelector?.('[data-testid="user-message"][data-step-index]'));
            const completedNodes = hasStepAttrs ? nodes : nodes.filter((n) => {
                const h6 = n.querySelector(':scope > h6');
                const working = h6 && h6.textContent === 'Agent working';
                const hasSteps = Boolean(n.querySelector('[data-step-rows] > *'));
                return !(working && !hasSteps);
            });
            const fallbackOffset = Math.max(0, turnsList.length - completedNodes.length);

            const scroller = findScrollableContainer(nodes[0]);
            const prevScrollTop = scroller ? scroller.scrollTop : 0;
            const prevScrollHeight = scroller ? scroller.scrollHeight : 0;
            const wasNearBottom = scroller ? ((prevScrollHeight - prevScrollTop - scroller.clientHeight) <= 24) : false;

            let didMutate = false;
            for (let i = 0; i < nodes.length; i++) {
                const n = nodes[i];
                let t = null;
                if (hasStepAttrs) {
                    const userEl = n.parentElement?.querySelector?.('[data-testid="user-message"][data-step-index]');
                    const rawIdx = userEl?.getAttribute?.('data-step-index');
                    const userStepIdx = rawIdx != null ? Number(rawIdx) : NaN;
                    if (Number.isFinite(userStepIdx)) {
                        t = turnsByUserStep.get(userStepIdx) || null;
                    }
                } else {
                    const cPos = completedNodes.indexOf(n);
                    if (cPos >= 0) t = turnsList[fallbackOffset + cPos] || null;
                }

                if (!t) {
                    const stale = n.querySelector(':scope > .suite-turn-telemetry-row');
                    if (stale) { stale.remove(); didMutate = true; }
                    delete n.dataset.suiteTurnMeta;
                    continue;
                }
                const sig = `${t.model}|${t.outputTokens}|${t.cacheHitPct}|${t.tokPerSec}|${t.genMs || 0}|${t.toolWaitMs || 0}|${t.anomaly ? 1 : 0}`;
                if (n.dataset.suiteTurnMeta === sig) continue;
                n.dataset.suiteTurnMeta = sig;
                let badge = n.querySelector(':scope > .suite-turn-telemetry-row');
                if (!badge) {
                    badge = el('div', 'opacity:0.62;', null, { className: 'suite-turn-telemetry-row' });
                    n.appendChild(badge);
                }
                didMutate = true;
                const parts = [
                    t.model || 'model',
                    t.tokPerSec > 0 ? `${t.tokPerSec} t/s` : null,
                    `${fmtTok(t.inputTokens + t.cacheReadTokens)} in / ${fmtTok(t.outputTokens)} out`,
                    `${t.cacheHitPct}% cache`,
                    t.anomaly ? 'cache drop' : null,
                ].filter(Boolean);
                badge.textContent = parts.join(' · ');
                const tipParts = [];
                if (t.genMs > 0) tipParts.push(`Decode: ${(t.genMs / 1000).toFixed(1)}s`);
                if (t.ttftMs > 0) tipParts.push(`TTFT: ${(t.ttftMs / 1000).toFixed(2)}s`);
                if (t.e2eTokPerSec > 0) tipParts.push(`E2E: ${t.e2eTokPerSec} t/s`);
                if (t.toolWaitMs > 0) tipParts.push(`Excluded tool wait: ${(t.toolWaitMs / 1000).toFixed(1)}s`);
                if (t.rateQuality && t.rateQuality !== 'ok') tipParts.push(`Sample: ${t.rateQuality}`);
                badge.title = tipParts.join(' | ');
            }
            if (didMutate && scroller) {
                const deltaH = scroller.scrollHeight - prevScrollHeight;
                if (Math.abs(deltaH) > 0.5) {
                    scroller.scrollTop = wasNearBottom
                        ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
                        : Math.max(0, prevScrollTop + deltaH);
                }
            }
        }
        const origRefresh = refresh;
        const wrappedRefresh = async () => {
            if (document.hidden) return;
            await origRefresh();
            if (lastData && Array.isArray(lastData.turnsList)) updateTurnMeta(lastData.turnsList);
        };
        let lastObservedCid = detectActiveCascadeId(pill) || '';
        let wasWorking = false;
        let lastImmediateAt = 0;
        let finishRetryTid = null;
        const triggerImmediateRefresh = (force) => {
            const now = Date.now();
            if (!force && (now - lastImmediateAt) < 450) return;
            lastImmediateAt = now;
            void wrappedRefresh();
        };
        const onDomActivity = () => {
            attach();
            if (!isEnabledFn() || document.hidden) return;
            const cid = detectActiveCascadeId(pill) || '';
            const nodes = document.querySelectorAll('[data-testid="agent-response"]');
            let workingNow = false;
            for (let i = nodes.length - 1; i >= 0 && i >= nodes.length - 2; i--) {
                const h6 = nodes[i].querySelector(':scope > h6');
                if (h6 && h6.textContent === 'Agent working') { workingNow = true; break; }
            }
            if (cid && cid !== lastObservedCid) {
                lastObservedCid = cid;
                const cached = cidCache.get(cid);
                if (cached) {
                    applyPillData(cached);
                    if (Array.isArray(cached.turnsList)) updateTurnMeta(cached.turnsList);
                } else {
                    lastData = null;
                }
                triggerImmediateRefresh(true);
            } else if (wasWorking && !workingNow) {
                triggerImmediateRefresh(true);
                if (finishRetryTid) clearTimeout(finishRetryTid);
                finishRetryTid = setTimeout(() => {
                    finishRetryTid = null;
                    const lastNode = document.querySelectorAll('[data-testid="agent-response"]');
                    const tail = lastNode.length ? lastNode[lastNode.length - 1] : null;
                    if (tail && !tail.querySelector(':scope > .suite-turn-telemetry-row')) {
                        triggerImmediateRefresh(true);
                    }
                }, 850);
            } else if (!workingNow && nodes.length > 0) {
                const tail = nodes[nodes.length - 1];
                if (tail && !tail.dataset.suiteTurnMeta) {
                    triggerImmediateRefresh(false);
                }
            }
            wasWorking = workingNow;
        };
        onDomActivity();
        registerUiAttachCallback(onDomActivity);
        setInterval(() => { if (!document.hidden && !pill.isConnected) attach(); }, 30000);
        let liveUsageTid = null;
        const scheduleUsagePoll = (delayMs) => {
            if (liveUsageTid) clearTimeout(liveUsageTid);
            liveUsageTid = setTimeout(async () => {
                await wrappedRefresh();
                scheduleUsagePoll(lastData?.isStreaming ? 3500 : 12000);
            }, delayMs);
        };
        scheduleUsagePoll(lastData ? 3500 : 400);
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden) triggerImmediateRefresh(true);
            });
        }
    }

    // 6. Clean Copy (strip tool summaries) & Save Response Button (MD + PDF in /tmp)
    const TOOL_SUMMARY_PATTERNS = [
        /^Ran\s+(?:command(?::|\s|$)|[A-Za-z0-9_'"`/.~-].*)$/i,
        /^Searched\s+(?:for\s+"[^"]*"|for\s+files:|files$|web(?::|\s|$)).*$/i,
        /^(?:Code|Internal)\s+search(?::|$).*$/i,
        /^Listed\s+directory\s+\S+.*$/i,
        /^(?:Browser\s+task|Opened\s+browser|Read\s+URL|Invoked\s+subagent|Generated\s+image)(?::|\s|$).*$/i,
        /^Git\s+commit$/i,
        /^Used\s+(?:MCP\s+)?tool(?::|\s|$).*$/i,
        /^Worked\s+for\s+\d+.*$/i,
        /^(?:Viewed|Edited|Created|Deleted)\s+(?:<unknown>|~\/|\/|\.{1,2}\/|[A-Za-z0-9_.-]+\/[A-Za-z0-9_./:-]+|[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::[L\d-]+)?)$/i,
    ];

    function isToolExecutionSummaryLine(line) {
        const s = String(line || '').trim();
        if (!s) return false;
        // Never treat Markdown structural lines or non-Latin prose as tool summaries
        if (/^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s?|```|~~~|\*\*|__|\|)/.test(s)) return false;
        if (/[\u0591-\u08FF]/.test(s)) return false;
        return TOOL_SUMMARY_PATTERNS.some((re) => re.test(s));
    }

    function stripToolExecutionText(rawText) {
        const text = String(rawText || '').replace(/\r\n?/g, '\n');
        if (!text.trim()) return '';
        const lines = text.split('\n');
        const keptSegments = [];
        let inFence = false;
        let fenceMarker = '';
        let plainBuf = [];

        const flushPlain = () => {
            if (!plainBuf.length) return;
            const chunk = plainBuf.join('\n');
            plainBuf = [];
            const paragraphs = chunk.split(/\n{2,}/);
            const cleanParas = [];
            for (const para of paragraphs) {
                const pLines = para.split('\n');
                const nonEmpty = pLines.filter((l) => l.trim() !== '');
                if (!nonEmpty.length) continue;
                // Q0n emits contiguous tool groups joined by \n and separated by \n\n
                if (nonEmpty.every(isToolExecutionSummaryLine)) continue;
                let start = 0;
                while (start < pLines.length && (pLines[start].trim() === '' || isToolExecutionSummaryLine(pLines[start]))) {
                    start++;
                }
                let end = pLines.length;
                while (end > start && (pLines[end - 1].trim() === '' || isToolExecutionSummaryLine(pLines[end - 1]))) {
                    end--;
                }
                const trimmed = pLines.slice(start, end).join('\n').trim();
                if (trimmed) cleanParas.push(trimmed);
            }
            if (cleanParas.length) keptSegments.push(cleanParas.join('\n\n'));
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const fm = line.match(/^\s*(```+|~~~+)/);
            if (fm) {
                if (!inFence) {
                    flushPlain();
                    inFence = true;
                    fenceMarker = fm[1][0];
                    plainBuf.push(line);
                } else if (fm[1][0] === fenceMarker) {
                    plainBuf.push(line);
                    keptSegments.push(plainBuf.join('\n'));
                    plainBuf = [];
                    inFence = false;
                    fenceMarker = '';
                } else {
                    plainBuf.push(line);
                }
            } else {
                plainBuf.push(line);
            }
        }
        if (inFence && plainBuf.length) keptSegments.push(plainBuf.join('\n'));
        else flushPlain();

        return keptSegments.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function extractCleanMarkdownFromSteps(steps) {
        if (!Array.isArray(steps) || !steps.length) return '';
        const parts = [];
        for (const item of steps) {
            if (!item || typeof item !== 'object') continue;
            const st = item.step;
            if (st && typeof st === 'object') {
                const c = st.case;
                const val = st.value;
                if (c === 'plannerResponse' && val) {
                    const txt = String(val.response || val.modifiedResponse || '').trim();
                    if (txt) parts.push(txt);
                } else if (c === 'notifyUser' && val) {
                    const txt = String(val.notificationContent || '').trim();
                    if (txt) parts.push(txt);
                }
                continue;
            }
            if (item.plannerResponse && typeof item.plannerResponse === 'object') {
                const txt = String(item.plannerResponse.response || item.plannerResponse.modifiedResponse || '').trim();
                if (txt) parts.push(txt);
            } else if (item.notifyUser && typeof item.notifyUser === 'object') {
                const txt = String(item.notifyUser.notificationContent || '').trim();
                if (txt) parts.push(txt);
            }
        }
        return parts.join('\n\n').trim();
    }

    function extractStepsFromToolbarFiber(toolbarEl) {
        try {
            let cur = toolbarEl;
            for (let depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
                const fk = Object.keys(cur).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
                let fiber = fk ? cur[fk] : null;
                for (let hop = 0; fiber && hop < 28; hop++, fiber = fiber.return) {
                    const mp = fiber.memoizedProps;
                    if (mp && Array.isArray(mp.steps) && mp.steps.length > 0) return mp.steps;
                    const pp = fiber.pendingProps;
                    if (pp && Array.isArray(pp.steps) && pp.steps.length > 0) return pp.steps;
                }
            }
        } catch (_) {}
        return null;
    }

    function serializeInlineNodeToMd(node) {
        if (!node) return '';
        if (node.nodeType === 3) return node.nodeValue || '';
        if (node.nodeType !== 1) return '';
        const tag = node.tagName;
        if (tag === 'BR') return '\n';
        if (tag === 'CODE') return '`' + (node.textContent || '') + '`';
        let inner = '';
        for (const ch of node.childNodes || []) inner += serializeInlineNodeToMd(ch);
        if (tag === 'STRONG' || tag === 'B') return inner ? `**${inner}**` : '';
        if (tag === 'EM' || tag === 'I') return inner ? `*${inner}*` : '';
        if (tag === 'A') {
            const href = node.getAttribute?.('href') || '';
            return href && !/^javascript:/i.test(href) ? `[${inner || href}](${href})` : inner;
        }
        return inner;
    }

    function serializeBlockNodeToMd(node) {
        if (!node || node.nodeType !== 1) return '';
        if (node.matches?.('[data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], [data-testid="turn-cards-container"], [data-testid="cascade-system-message-toolbar"], .suite-turn-telemetry-row, button, style, script, [data-testid="user-input-step"]')) {
            return '';
        }
        const tag = node.tagName;
        if (/^H[1-6]$/.test(tag)) {
            const lvl = Number(tag[1]);
            const txt = serializeInlineNodeToMd(node).trim();
            return txt ? `${'#'.repeat(lvl)} ${txt}` : '';
        }
        if (tag === 'PRE') {
            const codeEl = node.querySelector('code');
            const cls = (codeEl?.className || node.className || '');
            const lm = cls.match(/language-([A-Za-z0-9_+-]+)/);
            const lang = lm ? lm[1] : '';
            const rawCode = (codeEl ? codeEl.textContent : node.textContent) || '';
            return '```' + lang + '\n' + rawCode.replace(/\n$/, '') + '\n```';
        }
        if (tag === 'BLOCKQUOTE') {
            const inner = serializeInlineNodeToMd(node).trim();
            return inner ? inner.split('\n').map((l) => `> ${l}`).join('\n') : '';
        }
        if (tag === 'UL' || tag === 'OL') {
            const ordered = tag === 'OL';
            const lines = [];
            let idx = 1;
            for (const ch of node.children || []) {
                if (ch.tagName === 'LI') {
                    const txt = serializeInlineNodeToMd(ch).trim();
                    if (txt) lines.push(ordered ? `${idx++}. ${txt}` : `- ${txt}`);
                }
            }
            return lines.join('\n');
        }
        if (tag === 'TABLE') {
            const rows = Array.from(node.querySelectorAll('tr'));
            if (!rows.length) return '';
            const mdRows = rows.map((tr) => {
                const cells = Array.from(tr.children).map((c) => serializeInlineNodeToMd(c).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim());
                return `| ${cells.join(' | ')} |`;
            });
            if (mdRows.length >= 1) {
                const cols = rows[0].children.length || 1;
                mdRows.splice(1, 0, `| ${Array(cols).fill('---').join(' | ')} |`);
            }
            return mdRows.join('\n');
        }
        if (tag === 'HR') return '---';
        if (tag === 'P') return serializeInlineNodeToMd(node).trim();

        const sub = [];
        for (const ch of node.children || []) {
            const part = serializeBlockNodeToMd(ch);
            if (part) sub.push(part);
        }
        return sub.join('\n\n');
    }

    function extractCleanDomMarkdown(toolbarEl) {
        try {
            const turnRoot = toolbarEl?.closest?.('[data-turn-content]') || toolbarEl?.parentElement?.parentElement;
            if (!turnRoot) return '';
            const article = turnRoot.querySelector('[role="article"][aria-label="Agent response"], [data-testid="agent-response"]') || turnRoot;
            const blocks = [];
            const mdRoots = Array.from(article.querySelectorAll('.prose, .markdown-body, .rendered-markdown, .leading-relaxed'));
            const topRoots = mdRoots.filter((el) => !mdRoots.some((other) => other !== el && other.contains(el)));
            const scanTargets = topRoots.length ? topRoots : [article];
            for (const r of scanTargets) {
                if (r.closest('[data-testid="worked-for-collapsible"], [data-testid="tool-group-collapsible"], [data-testid="turn-cards-container"], [data-testid="cascade-system-message-toolbar"]')) continue;
                const txt = serializeBlockNodeToMd(r).trim();
                if (txt) blocks.push(txt);
            }
            return stripToolExecutionText(blocks.join('\n\n'));
        } catch (_) {
            return '';
        }
    }

    function extractCleanResponseMarkdown(toolbarEl) {
        const steps = extractStepsFromToolbarFiber(toolbarEl);
        if (steps) {
            const fromSteps = extractCleanMarkdownFromSteps(steps);
            if (fromSteps) return fromSteps;
        }
        return extractCleanDomMarkdown(toolbarEl);
    }

    function showActionToast(msg) {
        let t = document.getElementById('suite-export-toast');
        if (!t) {
            t = el('div', 'position:fixed;bottom:24px;right:24px;z-index:9999999;background:rgba(15,23,42,0.92);color:#f8fafc;border:1px solid rgba(255,255,255,0.16);border-radius:8px;padding:7px 13px;font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,0.35);pointer-events:none;transition:opacity 0.2s ease;opacity:0;', '', { id: 'suite-export-toast' });
            (document.body || document.documentElement).appendChild(t);
        }
        t.textContent = msg;
        t.style.opacity = '1';
        clearTimeout(t._hideTid);
        t._hideTid = setTimeout(() => { t.style.opacity = '0'; }, 2400);
    }

    function createSvgIcon(pathD, vb = '0 0 24 24', fillMode = false) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '15');
        svg.setAttribute('height', '15');
        svg.setAttribute('viewBox', vb);
        svg.setAttribute('aria-hidden', 'true');
        svg.style.cssText = 'display:block;pointer-events:none;';
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', pathD);
        if (fillMode) {
            p.setAttribute('fill', 'currentColor');
        } else {
            p.setAttribute('fill', 'none');
            p.setAttribute('stroke', 'currentColor');
            p.setAttribute('stroke-width', '2');
            p.setAttribute('stroke-linecap', 'round');
            p.setAttribute('stroke-linejoin', 'round');
        }
        svg.appendChild(p);
        return svg;
    }

    function mountResponseCopyAndSave(isEnabledFn, sendExportFn) {
        if (window.__SUITE_COPY_SAVE_MOUNTED__) return;
        window.__SUITE_COPY_SAVE_MOUNTED__ = true;

        const enabledCheck = typeof isEnabledFn === 'function' ? isEnabledFn : () => true;
        let pendingCleanCopy = null;

        // Intercept response Copy button click in capture phase before React onClick writes to clipboard
        document.addEventListener('click', (e) => {
            if (!enabledCheck()) return;
            const copyBtn = e.target?.closest?.('[data-testid="cascade-system-message-toolbar"] button[aria-label="Copy"], [data-testid="cascade-system-message-toolbar"] button[aria-label="Copied"]');
            if (!copyBtn) return;
            const toolbar = copyBtn.closest('[data-testid="cascade-system-message-toolbar"]');
            if (!toolbar) return;
            const cleanMd = extractCleanResponseMarkdown(toolbar);
            pendingCleanCopy = { markdown: cleanMd || '', ts: Date.now() };
        }, true);

        // Wrap navigator.clipboard.writeText (and Clipboard.prototype fallback) cleanly for active response Copy clicks
        try {
            const clip = navigator?.clipboard;
            const clipProto = typeof Clipboard !== 'undefined' ? Clipboard.prototype : (clip ? Object.getPrototypeOf(clip) : null);
            const origProtoWrite = clipProto && typeof clipProto.writeText === 'function' ? clipProto.writeText : null;
            const origInstWrite = clip && typeof clip.writeText === 'function' ? clip.writeText.bind(clip) : null;
            if ((origInstWrite || origProtoWrite) && !(clip?.writeText?.__suiteCleanCopyWrapped)) {
                const wrappedWriteText = function (rawText) {
                    let finalText = rawText;
                    if (enabledCheck() && pendingCleanCopy && (Date.now() - pendingCleanCopy.ts < 1200)) {
                        const snap = pendingCleanCopy;
                        pendingCleanCopy = null;
                        finalText = snap.markdown ? snap.markdown : stripToolExecutionText(rawText);
                    }
                    if (origProtoWrite && this && this === clip) return origProtoWrite.call(this, finalText);
                    if (origInstWrite) return origInstWrite(finalText);
                    return origProtoWrite.call(this, finalText);
                };
                wrappedWriteText.__suiteCleanCopyWrapped = true;
                let attached = false;
                if (clip) {
                    try { clip.writeText = wrappedWriteText; attached = clip.writeText === wrappedWriteText; } catch (_) {}
                    if (!attached) {
                        try { Object.defineProperty(clip, 'writeText', { value: wrappedWriteText, configurable: true, writable: true }); attached = true; } catch (_) {}
                    }
                }
                if (!attached && clipProto) {
                    try { Object.defineProperty(clipProto, 'writeText', { value: wrappedWriteText, configurable: true, writable: true }); } catch (_) {}
                }
            }
        } catch (_) {}

        // Fallback if Ha() falls back to textarea + document.execCommand('copy')
        try {
            if (typeof document.execCommand === 'function' && !document.execCommand.__suiteCleanCopyWrapped) {
                const origExec = document.execCommand.bind(document);
                const wrappedExec = function (cmd, showUI, val) {
                    if (cmd === 'copy' && enabledCheck() && pendingCleanCopy && (Date.now() - pendingCleanCopy.ts < 1200)) {
                        const snap = pendingCleanCopy;
                        pendingCleanCopy = null;
                        const active = document.activeElement;
                        if (active && active.tagName === 'TEXTAREA' && typeof active.value === 'string') {
                            active.value = snap.markdown ? snap.markdown : stripToolExecutionText(active.value);
                            active.select?.();
                        }
                    }
                    return origExec(cmd, showUI, val);
                };
                wrappedExec.__suiteCleanCopyWrapped = true;
                document.execCommand = wrappedExec;
            }
        } catch (_) {}

        const SAVE_ICON_D = 'M12 3v11m0 0l-4-4m4 4l4-4M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2';
        const CHECK_ICON_D = 'M5 13l4 4L19 7';

        function resolveExportTitle(toolbar, md) {
            const firstHeading = String(md || '').match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim();
            if (firstHeading) return firstHeading.slice(0, 80);
            const hdr = document.querySelector('[data-testid="section-header"] .truncate, title')?.textContent?.trim();
            if (hdr && hdr !== 'Antigravity') return hdr.slice(0, 80);
            return 'Antigravity Response';
        }

        function attachSaveButtons() {
            const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
            for (const toolbar of toolbars) {
                const existing = toolbar.querySelector('.suite-response-save-btn');
                if (!enabledCheck()) {
                    if (existing) existing.style.display = 'none';
                    continue;
                }
                if (existing) {
                    existing.style.display = '';
                    continue;
                }
                const copyBtn = toolbar.querySelector('button[aria-label="Copy"], button[aria-label="Copied"]');
                if (!copyBtn || !copyBtn.parentElement) continue;

                const saveBtn = document.createElement('button');
                saveBtn.type = 'button';
                saveBtn.className = 'suite-response-save-btn text-secondary-foreground hover:text-foreground transition-colors cursor-pointer inline-flex items-center justify-center rounded-md h-7 w-7 hover:bg-muted/60';
                saveBtn.setAttribute('aria-label', 'Save response (Markdown & PDF)');
                saveBtn.setAttribute('title', 'Save MD & PDF to /tmp');
                saveBtn.style.cssText = 'background:transparent;border:none;padding:0;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:6px;';
                saveBtn.appendChild(createSvgIcon(SAVE_ICON_D));

                saveBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (typeof sendExportFn !== 'function') {
                        showActionToast('Export bridge unavailable in this frame');
                        return;
                    }
                    let md = extractCleanResponseMarkdown(toolbar);
                    if (!md) {
                        showActionToast('No clean response text found');
                        return;
                    }
                    const title = resolveExportTitle(toolbar, md);
                    sendExportFn({ markdown: md, title });
                    saveBtn.replaceChildren(createSvgIcon(CHECK_ICON_D));
                    saveBtn.style.color = '#10b981';
                    showActionToast('Saving response.md & response.pdf to /tmp...');
                    clearTimeout(saveBtn._resetTid);
                    saveBtn._resetTid = setTimeout(() => {
                        saveBtn.replaceChildren(createSvgIcon(SAVE_ICON_D));
                        saveBtn.style.color = '';
                    }, 2000);
                });

                copyBtn.insertAdjacentElement('afterend', saveBtn);
            }
        }

        attachSaveButtons();
        registerUiAttachCallback(attachSaveButtons);
        setInterval(() => {
            if (!document.hidden) attachSaveButtons();
        }, 30000);
    }

    // -------------------------------------------------------------------------
    // 7. LAN Chat Share Modal moved cleanly to standalone bin/lib/patch/ui/share_ui.js
    // -------------------------------------------------------------------------
    function openShareChatModal(explicitCascadeId) {
        if (root.__antigravityShareController && typeof root.__antigravityShareController.openShare === 'function') {
            return root.__antigravityShareController.openShare(explicitCascadeId);
        }
        return null;
    }

    // -------------------------------------------------------------------------
    // 8. Auto-Recover Stuck Thinking (0-token) & Zombie Agent Working
    // -------------------------------------------------------------------------
    function evaluateStallRecoveryState(ctx) {
        const now = Number(ctx.now || Date.now());
        if (!ctx.enabled || !(ctx.timeoutMs > 0) || !ctx.isWorking || ctx.suppressed || ctx.hidden) {
            return { action: 'idle', reason: 'inactive', idleMs: 0 };
        }
        if (ctx.stallLoopDetected) {
            return { action: 'circuit_open', reason: 'stall_loop_circuit_breaker', idleMs: 0 };
        }
        if (ctx.hasPendingApproval) {
            return { action: 'blocked_approval', reason: 'pending_approval', idleMs: 0 };
        }
        if (ctx.hasAliveSubagent) {
            return { action: 'blocked_subagent', reason: 'alive_subagent', idleMs: 0 };
        }
        if (ctx.isStreaming && Number(ctx.liveOutputTokens || 0) > 0 && ctx.lastChunkAtMs > 0 && (now - ctx.lastChunkAtMs) < 25000) {
            return { action: 'wait', reason: 'streaming_output', idleMs: 0 };
        }
        const effectiveProgressAt = Math.max(
            Number(ctx.lastProgressAtMs || 0),
            Number(ctx.lastChunkAtMs || 0),
            Number(ctx.lastTranscriptMtimeMs || 0)
        );
        const idleMs = Math.max(0, now - effectiveProgressAt);
        // Never collide with active router thinking watchdog or its adaptive 1.5x escalation window
        let effectiveTimeoutMs = ctx.timeoutMs;
        if (ctx.isStreaming) {
            const thinkMs = Number(ctx.thinkingTimeoutMs || 0);
            const extMs = Number(ctx.watchdogExtendedMs || 0);
            if (thinkMs > 0) effectiveTimeoutMs = Math.max(effectiveTimeoutMs, thinkMs + 25000);
            if (extMs > 0) effectiveTimeoutMs = Math.max(effectiveTimeoutMs, extMs + 15000);
        }
        const routerAbortReason = String(ctx.routerAbortReason || '');
        const routerAbortAtMs = Number(ctx.routerAbortAtMs || 0);
        const postRouterStuck = Boolean(
            !ctx.isStreaming &&
            /^(thinking_stall_watchdog|stream_idle_timeout|repetitive_thought_loop)$/.test(routerAbortReason) &&
            routerAbortAtMs > 0 &&
            (now - routerAbortAtMs) >= 10000 &&
            effectiveProgressAt <= (routerAbortAtMs + 1000)
        );
        if (idleMs < effectiveTimeoutMs && !postRouterStuck) {
            return { action: 'wait', reason: 'progress_within_window', idleMs };
        }
        const maxAttempts = Number(ctx.maxAttempts || 2);
        if (Number(ctx.recoveryAttempts || 0) >= maxAttempts) {
            return { action: 'max_attempts', reason: 'max_attempts_reached', idleMs };
        }
        if (ctx.hasDraft) {
            return { action: 'blocked_draft', reason: 'user_draft_present', idleMs };
        }
        return { action: 'trigger', reason: postRouterStuck ? routerAbortReason : 'working_stall', idleMs };
    }

    function mountStallAutoRecover(isEnabledFn, getTimeoutSecFn) {
        if (window.__SUITE_STALL_RECOVER_MOUNTED__) return;
        window.__SUITE_STALL_RECOVER_MOUNTED__ = true;

        const enabledCheck = typeof isEnabledFn === 'function' ? isEnabledFn : () => globalThis.__SUITE_AUTO_RECOVER_STALL !== false;
        const timeoutSecCheck = typeof getTimeoutSecFn === 'function'
            ? getTimeoutSecFn
            : () => Number(globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC !== undefined ? globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC : 90);

        let latestUsage = null;
        let lastCid = '';
        let lastDomSig = '';
        let lastProgressAtMs = Date.now();
        let routerAbortAtMs = 0;
        let lastSeenAbortReason = '';
        let recoveryAttempts = 0;
        let suppressedForTurn = false;
        let busyRecovering = false;
        let bannerEl = null;
        let countdownTid = null;
        let countdownSec = 0;
        let lastCooldownAt = 0;

        let monitorTid = null;
        function stopIdleMonitor() {
            if (monitorTid) {
                clearInterval(monitorTid);
                monitorTid = null;
            }
        }
        function ensureActiveMonitor() {
            if (monitorTid || document.hidden) return;
            const snap = readDomWorkingSnapshot();
            if (!snap.isWorking && !latestUsage?.isStreaming) return;
            monitorTid = setInterval(() => {
                if (!document.hidden) void tickCheck();
            }, 2500);
        }

        window.addEventListener('suite:usage-active', (ev) => {
            if (ev && ev.detail) {
                latestUsage = ev.detail;
                if (ev.detail.isStreaming) ensureActiveMonitor();
                if (ev.detail.lastAbortReason && ev.detail.lastAbortReason !== lastSeenAbortReason && !ev.detail.isStreaming) {
                    lastSeenAbortReason = ev.detail.lastAbortReason;
                    routerAbortAtMs = Date.now();
                    ensureActiveMonitor();
                } else if (ev.detail.isStreaming && Number(ev.detail.liveOutputTokens || 0) > 0) {
                    routerAbortAtMs = 0;
                    lastSeenAbortReason = '';
                    recoveryAttempts = 0;
                }
            }
        });

        function removeBanner() {
            if (countdownTid) { clearInterval(countdownTid); countdownTid = null; }
            if (bannerEl) { bannerEl.remove(); bannerEl = null; }
        }

        function findActiveView() {
            return (
                document.querySelector('[data-testid="conversation-view"]:not([hidden])') ||
                document.querySelector('[data-testid="conversation-view"]') ||
                document
            );
        }

        function readDomWorkingSnapshot() {
            const view = findActiveView();
            const sendBtn =
                view.querySelector('[data-testid="chat-composer-send-wrapper"] button') ||
                document.querySelector('[data-testid="chat-composer-send-wrapper"] button');
            const btnLabel = (sendBtn?.getAttribute?.('aria-label') || sendBtn?.title || sendBtn?.textContent || '').toLowerCase();
            const hasStopBtn = Boolean(sendBtn && /(stop|cancel|abort)/.test(btnLabel) && !sendBtn.disabled);

            const responses = view.querySelectorAll ? view.querySelectorAll('[data-testid="agent-response"]') : [];
            const tail = responses.length ? responses[responses.length - 1] : null;
            const h6 = tail ? tail.querySelector(':scope > h6') : null;
            const hasWorkingH6 = Boolean(h6 && /agent working/i.test(h6.textContent || ''));

            let hasPendingApproval = Boolean(view.querySelector && view.querySelector('textarea[data-testid="ask-question-writein"]'));
            if (!hasPendingApproval && view.querySelectorAll) {
                const btns = view.querySelectorAll('[data-testid="turn-cards-container"] button, [data-testid="agent-response"] button');
                for (const b of btns) {
                    if (b.disabled) continue;
                    const txt = (b.getAttribute?.('aria-label') || b.textContent || '').trim();
                    if (/^(allow|accept|proceed|approve|run command|always allow|reject|deny|submit)$/i.test(txt)) {
                        hasPendingApproval = true;
                        break;
                    }
                }
            }

            const stepsCount = tail ? (tail.querySelectorAll('[data-step-rows] > *').length || 0) : 0;
            const tailTextLen = tail ? ((tail.textContent || '').length) : 0;
            const sig = `${responses.length}|${stepsCount}|${tailTextLen}|${hasWorkingH6 ? 1 : 0}`;
            return {
                isWorking: hasStopBtn || hasWorkingH6,
                stopBtn: hasStopBtn ? sendBtn : null,
                hasPendingApproval,
                sig,
                tailTextLen,
            };
        }

        async function executeStopAndContinue(triggerBtn) {
            if (busyRecovering) return;
            busyRecovering = true;
            removeBanner();
            recoveryAttempts += 1;
            lastCooldownAt = Date.now();
            const cid = detectActiveCascadeId(triggerBtn);
            try {
                if (cid) {
                    await fetch(`${getRouterBase()}/api/usage/abort-stream`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cascadeId: cid }),
                    }).catch(() => {});
                }
                const snap1 = readDomWorkingSnapshot();
                if (snap1.stopBtn && typeof snap1.stopBtn.click === 'function') {
                    snap1.stopBtn.click();
                }
                const waitDeadline = Date.now() + 4500;
                while (Date.now() < waitDeadline) {
                    await new Promise((r) => setTimeout(r, 180));
                    if (!readDomWorkingSnapshot().stopBtn) break;
                }
                if (getComposerDraft().length > 0) {
                    showActionToast('Recovery stopped stuck turn; draft preserved (not sent).');
                    return;
                }
                const sent = insertAndSendPrompt('Continue.', null, () => {
                    showActionToast(`Auto-resumed stuck chat (${recoveryAttempts}/2)`);
                }, { statusMessage: 'Resuming...' });
                if (!sent) {
                    showActionToast('Stopped stuck turn (click Send manually if needed).');
                }
                lastProgressAtMs = Date.now();
                routerAbortAtMs = 0;
            } finally {
                busyRecovering = false;
            }
        }

        function showCountdownToast(reasonLabel, idleMs) {
            if (bannerEl) return;
            const secStalled = Math.round((idleMs || 0) / 1000);
            countdownSec = 5;
            const dark = isDarkSurface(document.body);
            bannerEl = el(
                'div',
                `position:fixed;bottom:24px;right:24px;z-index:9999999;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:10px;background:${dark ? 'rgba(24,24,27,0.96)' : '#ffffff'};color:${dark ? '#f4f4f5' : '#18181b'};border:1px solid rgba(245,158,11,0.55);box-shadow:0 12px 30px rgba(0,0,0,0.42);font-size:12px;direction:ltr;`
            );
            const msgEl = el('span', 'font-weight:500;', `Stalled (${secStalled > 0 ? secStalled + 's' : reasonLabel}) — Auto-resuming in ${countdownSec}s`);
            const nowBtn = el('button', 'padding:3px 8px;border-radius:6px;border:none;background:#f59e0b;color:#18181b;font-weight:600;font-size:11px;cursor:pointer;', 'Now', { type: 'button' });
            const cancelBtn = el('button', 'padding:3px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:transparent;color:inherit;font-size:11px;cursor:pointer;', 'Cancel', { type: 'button' });
            nowBtn.addEventListener('click', () => { void executeStopAndContinue(nowBtn); });
            cancelBtn.addEventListener('click', () => {
                suppressedForTurn = true;
                removeBanner();
            });
            bannerEl.appendChild(msgEl);
            bannerEl.appendChild(nowBtn);
            bannerEl.appendChild(cancelBtn);
            (document.body || document.documentElement).appendChild(bannerEl);

            countdownTid = setInterval(() => {
                if (document.hidden || busyRecovering) return;
                const snap = readDomWorkingSnapshot();
                if (!snap.isWorking || snap.hasPendingApproval || getComposerDraft().length > 0) {
                    removeBanner();
                    return;
                }
                countdownSec -= 1;
                if (countdownSec <= 0) {
                    void executeStopAndContinue(nowBtn);
                } else {
                    msgEl.textContent = `Stalled (${secStalled > 0 ? secStalled + 's' : reasonLabel}) — Auto-resuming in ${countdownSec}s`;
                }
            }, 1000);
        }

        const buildEvalCtx = (domSnap, u, nowMs) => ({
            enabled: Boolean(enabledCheck()),
            timeoutMs: Math.max(0, Number(timeoutSecCheck() || 0)) * 1000,
            thinkingTimeoutMs: Math.max(0, Number(globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC !== undefined ? globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC : 100)) * 1000,
            watchdogExtendedMs: Number(u?.watchdogExtendedMs || 0),
            stallLoopDetected: Boolean(u?.stallLoopDetected),
            isWorking: domSnap.isWorking,
            hasPendingApproval: domSnap.hasPendingApproval,
            hasAliveSubagent: Boolean(u?.hasAliveSubagent),
            hasDraft: getComposerDraft().length > 0,
            hidden: Boolean(document.hidden),
            isStreaming: Boolean(u?.isStreaming),
            liveOutputTokens: Number(u?.liveOutputTokens || 0),
            lastChunkAtMs: Number(u?.lastChunkAtMs || 0),
            lastTranscriptMtimeMs: Number(u?.lastTranscriptMtimeMs || 0),
            lastProgressAtMs,
            routerAbortAtMs,
            routerAbortReason: u?.lastAbortReason || '',
            recoveryAttempts,
            maxAttempts: 2,
            suppressed: suppressedForTurn,
            now: nowMs,
        });

        async function tickCheck() {
            if (busyRecovering || document.hidden) return;
            const cid = detectActiveCascadeId() || '';
            if (cid && cid !== lastCid) {
                lastCid = cid;
                lastDomSig = '';
                lastProgressAtMs = Date.now();
                routerAbortAtMs = 0;
                lastSeenAbortReason = '';
                recoveryAttempts = 0;
                suppressedForTurn = false;
                removeBanner();
            }

            const snap = readDomWorkingSnapshot();
            if (!snap.isWorking) {
                if (snap.sig !== lastDomSig && snap.tailTextLen > 0) {
                    recoveryAttempts = 0;
                }
                lastDomSig = snap.sig;
                lastProgressAtMs = Date.now();
                suppressedForTurn = false;
                removeBanner();
                if (!latestUsage?.isStreaming) stopIdleMonitor();
                return;
            }

            if (snap.sig !== lastDomSig) {
                lastDomSig = snap.sig;
                lastProgressAtMs = Date.now();
            }

            const now = Date.now();
            if ((now - lastCooldownAt) < 30000) return;

            let u = latestUsage && (!latestUsage.cascadeId || !cid || latestUsage.cascadeId === cid) ? latestUsage : null;
            if (evaluateStallRecoveryState(buildEvalCtx(snap, u, now)).action !== 'trigger') return;

            if (cid) {
                try {
                    const r = await fetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid)}`);
                    if (r.ok) {
                        u = await r.json();
                        latestUsage = u;
                    }
                } catch (_) {}
            }
            const verified = buildEvalCtx(readDomWorkingSnapshot(), u, Date.now());
            const verdict = evaluateStallRecoveryState(verified);
            if (verdict.action === 'trigger') {
                showCountdownToast(verdict.reason, verdict.idleMs);
            }
        }

        registerUiAttachCallback(ensureActiveMonitor);
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                if (document.hidden) stopIdleMonitor();
                else ensureActiveMonitor();
            });
        }
        ensureActiveMonitor();
    }

    const COST_BAR_PATHS = ['M4 20h16', 'M7 16v-5', 'M12 16V6', 'M17 16v-8'];
    let _costIconGuardMounted = false;

    function isNativeCostDollarSvg(svg) {
        if (!svg || typeof svg.querySelectorAll !== 'function') return false;
        if (svg.getAttribute?.('data-suite-cost-icon') === 'bar-chart') return false;
        if (svg.querySelector?.('path[d="M4 20h16"]')) {
            try { svg.setAttribute('data-suite-cost-icon', 'bar-chart'); } catch (_) {}
            return false;
        }
        const cls = String(svg.getAttribute?.('class') || '');
        if (/\blucide-(?:circle-dollar-sign|dollar-sign)\b/.test(cls)) return true;
        const paths = svg.querySelectorAll('path');
        for (let i = 0; i < paths.length; i++) {
            const d = String(paths[i]?.getAttribute?.('d') || '');
            if (d.startsWith('M16 8h-6') || d.startsWith('M12 18V6') || d === 'M12 2v20' || d.includes('17 5H9.5')) {
                return true;
            }
        }
        return Boolean(svg.querySelector?.('circle') && paths.length > 0);
    }

    function swapCostDollarIconsInDom(doc) {
        const d = doc || (typeof document !== 'undefined' ? document : null);
        if (!d || typeof d.querySelectorAll !== 'function') return 0;
        const svgs = d.querySelectorAll('button[aria-label*="Cost summary"] svg, button[title*="Cost summary"] svg');
        let replaced = 0;
        for (let i = 0; i < svgs.length; i++) {
            const svg = svgs[i];
            if (!isNativeCostDollarSvg(svg)) continue;
            try {
                while (svg.firstChild) svg.removeChild(svg.firstChild);
                const ns = 'http://www.w3.org/2000/svg';
                for (const pathD of COST_BAR_PATHS) {
                    const p = d.createElementNS(ns, 'path');
                    p.setAttribute('d', pathD);
                    svg.appendChild(p);
                }
                if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 24 24');
                if (!svg.getAttribute('fill')) svg.setAttribute('fill', 'none');
                if (!svg.getAttribute('stroke')) svg.setAttribute('stroke', 'currentColor');
                if (!svg.getAttribute('stroke-width')) svg.setAttribute('stroke-width', '1.8');
                svg.setAttribute('data-suite-cost-icon', 'bar-chart');
                replaced += 1;
            } catch (_) {}
        }
        return replaced;
    }

    function mountCostIconGuard() {
        if (_costIconGuardMounted || typeof document === 'undefined') return;
        _costIconGuardMounted = true;
        swapCostDollarIconsInDom(document);
        registerUiAttachCallback(() => { void swapCostDollarIconsInDom(document); });
    }

    if (typeof document !== 'undefined') {
        mountCostIconGuard();
    }

    if (root) {
        root.__antigravitySuiteFeatures = {
            applyCompactLayout,
            mountFileContextMenu,
            mountFullTextSearch,
            mountSpeedTelemetry,
            mountResponseCopyAndSave,
            mountStallAutoRecover,
            mountCostIconGuard,
            swapCostDollarIconsInDom,
            evaluateStallRecoveryState,
            stripToolExecutionText,
            extractCleanMarkdownFromSteps,
            openUsageDashboardModal,
            openShareChatModal,
        };
    }
})(typeof window !== 'undefined' ? window : globalThis);
