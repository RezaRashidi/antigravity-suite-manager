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

    function triggerCompactChat(statusEl, onDone) {
        const box = getComposerInput();
        if (!box) {
            if (statusEl) statusEl.textContent = 'Chat input not found.';
            return false;
        }
        const rootScope = box.closest('.surface-composer, [data-testid="composer"]') || document;
        const activeBtn = rootScope.querySelector('[data-testid="chat-composer-send-wrapper"] button');
        const activeLabel = (activeBtn?.getAttribute?.('aria-label') || activeBtn?.title || '').toLowerCase();
        if (activeBtn && /(stop|cancel|abort)/.test(activeLabel)) {
            if (statusEl) statusEl.textContent = 'Wait for current response to finish first.';
            return false;
        }
        const existing = (box.isContentEditable ? (box.innerText || box.textContent || '') : (box.value || '')).trim();
        if (existing && existing !== '/compact') {
            if (statusEl) statusEl.textContent = 'Clear draft text in composer first.';
            return false;
        }
        if (!existing) {
            box.focus();
            try {
                if (box.isContentEditable) {
                    document.execCommand('insertText', false, '/compact');
                } else {
                    const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
                    if (proto && proto.set) proto.set.call(box, '/compact');
                    else box.value = '/compact';
                    box.dispatchEvent(new Event('input', { bubbles: true }));
                }
            } catch (_) {}
        }
        if (statusEl) statusEl.textContent = 'Triggering /compact...';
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
        setInterval(() => { if (!document.hidden) attachPicker(); }, 1200);
    }

    // 4. Multi-Account Usage Dashboard Modal
    function renderHeatmapSvg(heatmapData) {
        const ns = 'http://www.w3.org/2000/svg';
        const cols = 53, rows = 7, cell = 9, gap = 2;
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', `0 0 ${cols * (cell + gap)} ${rows * (cell + gap)}`);
        svg.setAttribute('width', '100%');
        svg.style.cssText = 'display:block;max-width:580px;height:auto;';

        const entries = Object.values(heatmapData || {});
        const maxTok = Math.max(1, ...entries.map((d) => Number(d.tokens || 0)));
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const totalDays = cols * 7;
        const start = new Date(today.getTime() - (totalDays - 1) * 86400000);
        const startShift = start.getDay();

        for (let w = 0; w < cols; w++) {
            for (let d = 0; d < 7; d++) {
                const offset = w * 7 + d - startShift;
                const dt = new Date(start.getTime() + offset * 86400000);
                if (dt > today) continue;
                const key = dt.toISOString().slice(0, 10);
                const item = heatmapData?.[key];
                const tok = Number(item?.tokens || 0);
                const ratio = tok > 0 ? Math.min(1, Math.sqrt(tok / maxTok)) : 0;
                const color = tok === 0
                    ? 'rgba(128,128,128,0.16)'
                    : ratio > 0.72 ? '#16a34a' : ratio > 0.45 ? '#22c55e' : ratio > 0.2 ? '#4ade80' : '#86efac';
                const rect = document.createElementNS(ns, 'rect');
                rect.setAttribute('x', String(w * (cell + gap)));
                rect.setAttribute('y', String(d * (cell + gap)));
                rect.setAttribute('width', String(cell));
                rect.setAttribute('height', String(cell));
                rect.setAttribute('rx', '2');
                rect.setAttribute('fill', color);
                const tip = document.createElementNS(ns, 'title');
                tip.textContent = `${key}: ${fmtTok(tok)} tok (${fmtUsd(item?.costUsd || 0)})`;
                rect.appendChild(tip);
                svg.appendChild(rect);
            }
        }
        return svg;
    }

    function renderStackedDailySvg(dailySeries, mode) {
        const wrap = el('div', 'display:flex;flex-direction:column;gap:6px;');
        const rows = Array.isArray(dailySeries) ? dailySeries : [];
        if (!rows.length) {
            wrap.appendChild(el('div', 'font-size:11px;opacity:0.6;padding:12px;text-align:center;', 'No daily usage data in selected range.'));
            return wrap;
        }
        const ns = 'http://www.w3.org/2000/svg';
        const W = 560, H = 112, padB = 18, padT = 8;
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

        rows.forEach((r, idx) => {
            const total = dayTotals[idx];
            const x = idx * slotW + (slotW - barW) / 2;
            let yCursor = padT + chartH;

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

            if (rows.length <= 14 || idx === 0 || idx === rows.length - 1 || idx % Math.ceil(rows.length / 6) === 0) {
                const tx = document.createElementNS(ns, 'text');
                tx.setAttribute('x', (x + barW / 2).toFixed(1));
                tx.setAttribute('y', String(H - 3));
                tx.setAttribute('text-anchor', 'middle');
                tx.setAttribute('fill', 'currentColor');
                tx.setAttribute('opacity', '0.55');
                tx.setAttribute('font-size', '8.5');
                tx.textContent = r.day.slice(5);
                svg.appendChild(tx);
            }
        });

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
        return wrap;
    }

    function openUsageDashboardModal(initialAccount = 'all', initialTab = 'overview', initialCascadeId = '') {
        const existing = document.getElementById('suite-usage-dashboard-overlay');
        if (existing) { existing.remove(); return; }

        let curRange = '7d';
        let curAccount = initialAccount || 'all';
        let curTab = initialTab || 'overview';
        let chartMode = 'tokens';
        let auditCascadeId = initialCascadeId || detectActiveCascadeId() || '';
        let cachedDash = null;
        let cachedAudit = null;
        let dashReqSeq = 0;
        let auditReqSeq = 0;
        let statusNode = null;

        const overlay = el('div', 'position:fixed;inset:0;z-index:9999990;background:rgba(0,0,0,0.55);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;', null, { id: 'suite-usage-dashboard-overlay' });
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
                const rangeRow = el('div', 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;');
                for (const [rid, rlabel] of [['today', 'Today'], ['7d', 'Weekly / 7d'], ['30d', '30 Days'], ['all', 'All Time']]) {
                    rangeRow.appendChild(chip(rlabel, curRange === rid, () => { curRange = rid; void loadAndRender(); }));
                }
                modal.appendChild(rangeRow);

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

            // Daily Stacked Chart
            const chartHead = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;', [
                el('span', 'font-size:11px;font-weight:600;opacity:0.8;', 'Daily Breakdown (Last 30 Active Days)'),
                el('div', 'display:flex;gap:4px;', [
                    chip('Tokens', chartMode === 'tokens', () => { chartMode = 'tokens'; renderDashboard(d); }),
                    chip('By Model ($)', chartMode === 'models', () => { chartMode = 'models'; renderDashboard(d); }),
                ]),
            ]);
            modal.appendChild(chartHead);
            modal.appendChild(el('div', 'margin-bottom:14px;padding:10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.18));', [
                renderStackedDailySvg(d.dailySeries, chartMode),
            ]));

            // Quota Pace Strip
            if (Array.isArray(d.quotaPace) && d.quotaPace.length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'Live Quota Pace'));
                const paceGrid = el('div', 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin-bottom:14px;');
                for (const acc of d.quotaPace) {
                    const card = el('div', 'padding:8px 10px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.18));display:flex;flex-direction:column;gap:5px;');
                    card.appendChild(el('div', 'display:flex;justify-content:space-between;font-size:11px;font-weight:600;', [
                        el('span', 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', acc.email),
                        el('span', 'opacity:0.65;font-size:10px;', acc.tier),
                    ]));
                    for (const b of acc.buckets.slice(0, 4)) {
                        const paceColor = b.paceStatus === 'exhausted' ? '#ef4444' : b.paceStatus === 'fast' ? '#f59e0b' : b.paceStatus === 'on-pace' ? '#3b82f6' : '#22c55e';
                        card.appendChild(el('div', 'display:flex;flex-direction:column;gap:2px;font-size:10px;', [
                            el('div', 'display:flex;justify-content:space-between;opacity:0.85;', [
                                el('span', '', `${b.family} (${b.window})`),
                                el('span', 'font-variant-numeric:tabular-nums;', `${b.percent}% left · ${fmtResetCountdown(b.resetInMs)}`),
                            ]),
                            el('div', 'height:4px;border-radius:999px;background:rgba(128,128,128,0.2);overflow:hidden;', [
                                el('div', `height:100%;width:${b.percent}%;background:${paceColor};`),
                            ]),
                        ]));
                    }
                    paceGrid.appendChild(card);
                }
                modal.appendChild(paceGrid);
            }

            // 53-week Heatmap
            modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', '53-Week Token & Spend Heatmap'));
            modal.appendChild(el('div', 'margin-bottom:14px;padding:8px;border-radius:8px;border:1px solid var(--border,rgba(128,128,128,0.18));', [renderHeatmapSvg(d.heatmap)]));

            // Per-account breakdown
            if ((d.accounts || []).length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'By Account'));
                const accBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;margin-bottom:14px;');
                for (const a of d.accounts) {
                    const row = el('div', 'display:flex;justify-content:space-between;align-items:center;padding:6px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11.5px;cursor:pointer;', [
                        el('span', 'font-weight:500;', a.email),
                        el('span', 'opacity:0.75;font-variant-numeric:tabular-nums;', `${a.sessions} chats · ${fmtTok(a.totalTokens)} tok · ${a.cacheHitPct}% cache · ${fmtUsd(a.costUsd)}`),
                    ]);
                    row.addEventListener('click', (ev) => { ev.stopPropagation(); curAccount = a.email; void loadAndRender(); });
                    accBox.appendChild(row);
                }
                modal.appendChild(accBox);
            }

            // Models breakdown
            if ((d.models || []).length > 0) {
                modal.appendChild(el('div', 'font-size:11px;font-weight:600;margin-bottom:6px;opacity:0.8;', 'By Model'));
                const modBox = el('div', 'border:1px solid var(--border,rgba(128,128,128,0.18));border-radius:8px;overflow:hidden;margin-bottom:14px;');
                for (const m of d.models.slice(0, 12)) {
                    modBox.appendChild(el('div', 'display:flex;justify-content:space-between;padding:6px 10px;border-bottom:1px solid var(--border,rgba(128,128,128,0.1));font-size:11.5px;', [
                        el('span', 'font-weight:500;', m.model),
                        el('span', 'opacity:0.75;font-variant-numeric:tabular-nums;', `${m.turns} turns · ${fmtTok(m.totalTokens)} tok · ${m.cacheHitPct}% cache · ${fmtUsd(m.costUsd)}`),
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

        async function loadAuditAndRender() {
            const seq = ++auditReqSeq;
            if (!cachedDash) {
                setBusy('Loading...');
                try {
                    const resD = await fetch(`${getRouterBase()}/api/usage/dashboard?range=${encodeURIComponent(curRange)}&account=${encodeURIComponent(curAccount)}`);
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
                const res = await fetch(`${getRouterBase()}/api/usage/dashboard?range=${encodeURIComponent(curRange)}&account=${encodeURIComponent(curAccount)}`);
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
            if (Array.isArray(d.cacheAnomalies) && d.cacheAnomalies.length > 0) {
                const lastA = d.cacheAnomalies[d.cacheAnomalies.length - 1];
                const dark = isDarkSurface(popNode);
                const alertCss = dark
                    ? 'margin-top:6px;padding:5px 7px;border-radius:6px;background:rgba(245,158,11,0.22);border:1px solid rgba(245,158,11,0.48);color:#fde68a;font-size:10.5px;font-weight:500;'
                    : 'margin-top:6px;padding:5px 7px;border-radius:6px;background:#fef3c7;border:1px solid #d97706;color:#78350f;font-size:10.5px;font-weight:600;';
                popNode.appendChild(el('div', alertCss, `Cache Drop Alert: ${lastA.prevHitPct}% -> ${lastA.hitPct}% (-${lastA.dropPct}%)`));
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
            const segWrap = el('div', 'display:flex;gap:3px;');
            for (const opt of [
                { v: 0, l: 'Auto' },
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
                popNode.appendChild(el('div', abCss, `Last Stream Aborted: ${d.lastAbortReason}`));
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

        async function refresh() {
            const enabled = isEnabledFn();
            pill.style.display = enabled ? 'inline-flex' : 'none';
            if (!enabled) return;
            const cid = detectActiveCascadeId(pill);
            try {
                const res = await fetch(`${getRouterBase()}/api/usage/active?cascadeId=${encodeURIComponent(cid || '')}`);
                if (!res.ok) return;
                const d = await res.json();
                lastData = d;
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
            if (!isEnabledFn()) { pill.style.display = 'none'; return; }
            pill.style.display = 'inline-flex';
            const slot = resolveTelemetryAnchor();
            if (!slot || !slot.parent) return;
            const wrongOrder = Boolean(slot.beforeNode && slot.beforeNode !== pill && pill.nextSibling !== slot.beforeNode);
            if (pill.parentElement !== slot.parent || wrongOrder) {
                slot.parent.insertBefore(pill, (slot.beforeNode && slot.beforeNode !== pill) ? slot.beforeNode : null);
                void refresh();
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
            let fallbackIdx = 0;
            const completedNodes = hasStepAttrs ? nodes : nodes.filter((n) => {
                const h6 = n.querySelector(':scope > h6');
                const working = h6 && h6.textContent === 'Agent working';
                const hasSteps = Boolean(n.querySelector('[data-step-rows] > *'));
                return !(working && !hasSteps);
            });
            const fallbackOffset = Math.max(0, turnsList.length - completedNodes.length);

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
                    if (stale) stale.remove();
                    delete n.dataset.suiteTurnMeta;
                    continue;
                }
                const sig = `${t.model}|${t.outputTokens}|${t.cacheHitPct}|${t.tokPerSec}|${t.genMs || 0}|${t.toolWaitMs || 0}|${t.anomaly ? 1 : 0}`;
                if (n.dataset.suiteTurnMeta === sig) continue;
                n.dataset.suiteTurnMeta = sig;
                let badge = n.querySelector(':scope > .suite-turn-telemetry-row');
                if (!badge) {
                    badge = el('div', 'font-size:10.5px;opacity:0.62;margin-top:4px;font-variant-numeric:tabular-nums;direction:ltr;display:flex;gap:8px;flex-wrap:wrap;', null, { className: 'suite-turn-telemetry-row' });
                    n.appendChild(badge);
                }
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
        }
        const origRefresh = refresh;
        const wrappedRefresh = async () => {
            if (document.hidden) return;
            await origRefresh();
            if (lastData && Array.isArray(lastData.turnsList)) updateTurnMeta(lastData.turnsList);
        };
        attach();
        setInterval(() => { if (!document.hidden) attach(); }, 1500);
        setInterval(wrappedRefresh, 3500);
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
        setInterval(() => {
            if (!document.hidden) attachSaveButtons();
        }, 1200);
    }

    // -------------------------------------------------------------------------
    // 7. Scoped LAN Chat Share Modal (Per-Guest Permissions & Account Routing)
    // -------------------------------------------------------------------------
    function openShareChatModal(explicitCascadeId) {
        const existing = document.getElementById('suite-share-chat-modal-backdrop');
        if (existing) existing.remove();

        const dark = isDarkSurface(document.body);
        const bg = dark ? '#18181b' : '#ffffff';
        const fg = dark ? '#f4f4f5' : '#18181b';
        const muted = dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)';
        const border = dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.16)';
        const inputBg = dark ? '#27272a' : '#f8fafc';

        const backdrop = el('div', 'position:fixed;inset:0;z-index:2147483640;background:rgba(0,0,0,0.58);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;', [], { id: 'suite-share-chat-modal-backdrop' });
        const modal = el('div', `width:520px;max-width:95vw;max-height:88vh;overflow-y:auto;background:${bg};color:${fg};border:1px solid ${border};border-radius:12px;padding:16px;box-shadow:0 20px 50px rgba(0,0,0,0.5);font:12.5px/1.45 system-ui,-apple-system,sans-serif;`);

        const closeBtn = el('button', `border:none;background:transparent;color:${fg};font-size:16px;cursor:pointer;padding:2px 6px;opacity:0.75;`, '✕', { type: 'button', 'aria-label': 'Close' });
        closeBtn.addEventListener('click', () => backdrop.remove());
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) backdrop.remove(); });

        modal.appendChild(el('div', `display:flex;align-items:center;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid ${border};margin-bottom:12px;`, [
            el('div', 'display:flex;flex-direction:column;', [
                el('span', 'font-weight:700;font-size:14px;', 'Share Chat on LAN (Browser Link)'),
                el('span', 'font-size:11px;opacity:0.7;', 'Guests open only this conversation with configurable file, command & account permissions.'),
            ]),
            closeBtn,
        ]));

        const body = el('div', 'display:flex;flex-direction:column;gap:10px;');
        const statusMsg = el('div', 'font-size:11.5px;min-height:16px;opacity:0.85;');
        modal.appendChild(body);
        modal.appendChild(statusMsg);
        backdrop.appendChild(modal);
        document.body.appendChild(backdrop);

        const activeCid = explicitCascadeId || detectActiveCascadeId() || '';
        const selectedRow = activeCid
            ? document.querySelector(`[data-cascade-id="${activeCid}"][data-selected="true"] .truncate, [data-testid*="conversation-row"][data-cascade-id="${activeCid}"] .truncate`)
            : null;
        const headerTitle = document.querySelector('[data-testid="conversation-view"] h1, [data-testid="coordinator-chat-header"], [data-testid="section-header"] .truncate');
        const rawDocTitle = (document.title || '')
            .replace(/\s+-\s+[^-]+-\s+(?:Antigravity(?:\s+IDE)?|Jetbox|Jetski Web)$/i, '')
            .replace(/\s+-\s+(?:Antigravity(?:\s+IDE)?|Jetbox|Jetski Web)$/i, '');
        const activeTitle = ((selectedRow?.textContent || headerTitle?.textContent || rawDocTitle || '')
            .replace(/[\u2600-\u27BF]|\uD83C[\uDF00-\uDFFF]|\uD83D[\uDC00-\uDEFF]|\uD83E[\uDD00-\uDDFF]|\uFE0E|\uFE0F/g, '')
            .replace(/\s{2,}/g, ' ')
            .trim());

        const formState = {
            scope: 'chat',
            cascadeId: activeCid,
            mode: 'interactive',
            allowFiles: true,
            allowFileWrite: false,
            allowCommands: false,
            accountEmail: '',
            lanIp: '',
            ttlMinutes: 60,
            maxViewers: 0,
            oneTime: false,
        };

        async function loadAndRender() {
            body.replaceChildren(el('div', 'opacity:0.7;padding:10px 0;', 'Loading LAN share gateway state...'));
            let data;
            try {
                const res = await fetch(`${getRouterBase()}/api/share/list`);
                data = await res.json();
            } catch (_) {
                body.replaceChildren(el('div', 'color:#f87171;padding:10px 0;', 'Could not reach local router. Make sure Antigravity multi-account router is running.'));
                return;
            }

            if (!formState.lanIp && Array.isArray(data.lanIps) && data.lanIps.length) {
                formState.lanIp = data.lanIps[0];
            }

            body.replaceChildren();

            if (!data.lsConnected) {
                body.appendChild(el('div', 'padding:7px 10px;border-radius:8px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.4);color:#fbbf24;font-size:11.5px;', 'Language Server bridge not detected yet — restart App after patching if share link returns 503.'));
            }

            // Form card
            const card = el('div', `padding:12px;border-radius:9px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;gap:9px;`);

            // Scope switcher: Single Chat (Guest) vs Full Access (Personal Browser)
            const isFullScope = formState.scope === 'full';
            const mkScopeBtn = (sc, lbl) => {
                const active = formState.scope === sc;
                const b = el('button', `flex:1;padding:6px 8px;border-radius:6px;border:1px solid ${active ? '#3b82f6' : border};background:${active ? 'rgba(59,130,246,0.22)' : 'transparent'};color:${fg};font-size:11.5px;font-weight:${active ? 600 : 500};cursor:pointer;`, lbl, { type: 'button' });
                b.addEventListener('click', () => { formState.scope = sc; void loadAndRender(); });
                return b;
            };
            card.appendChild(el('div', 'display:flex;gap:6px;', [
                mkScopeBtn('chat', 'Single Chat (Guest)'),
                mkScopeBtn('full', 'Full Access (Personal Browser)'),
            ]));

            if (isFullScope) {
                card.appendChild(el('div', 'padding:7px 9px;border-radius:7px;background:rgba(168,85,247,0.14);border:1px solid rgba(168,85,247,0.38);font-size:11px;line-height:1.45;', 'Opens the full Antigravity workspace (all chats, files, terminal & settings) in any browser on your LAN. Use only on your own devices.'));
            }

            // Chat ID row (only for Single Chat guest mode)
            if (!isFullScope) {
                const cidInput = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11.5px;font-family:monospace;`, [], {
                    type: 'text',
                    value: formState.cascadeId,
                    placeholder: 'Open a chat or paste conversation UUID',
                });
                cidInput.addEventListener('input', () => { formState.cascadeId = cidInput.value.trim(); });
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                    el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Chat UUID'),
                    cidInput,
                ]));
            }

            // Mode selector (only for Single Chat guest mode)
            const modeSelect = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
            for (const [val, lbl] of [['interactive', 'Interactive (Guest can continue chat)'], ['readonly', 'Read-Only (View live only)']]) {
                const o = el('option', '', lbl, { value: val });
                if (formState.mode === val) o.selected = true;
                modeSelect.appendChild(o);
            }
            if (!isFullScope) {
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                    el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Access Mode'),
                    modeSelect,
                ]));
            }

            // Account selector
            const accSelect = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
            accSelect.appendChild(el('option', '', 'Inherit Chat / Active Account', { value: '' }));
            for (const a of (data.accounts || [])) {
                if (!a || !a.email) continue;
                const o = el('option', '', `${a.email} (${a.tier || 'PRO'})`, { value: a.email });
                if (formState.accountEmail === a.email) o.selected = true;
                accSelect.appendChild(o);
            }
            accSelect.addEventListener('change', () => { formState.accountEmail = accSelect.value; });
            card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', isFullScope ? 'Default Account' : 'Guest Account'),
                accSelect,
            ]));

            // LAN Interface + TTL row (physical NICs shown first with interface labels)
            const ipSelect = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11.5px;`);
            const ifaceList = Array.isArray(data.lanInterfaces) && data.lanInterfaces.length
                ? data.lanInterfaces
                : (data.lanIps || ['127.0.0.1']).map((ip) => ({ ip, label: `${ip}:${data.port || 42999}` }));
            for (const item of ifaceList) {
                const o = el('option', '', item.label || item.ip, { value: item.ip });
                if (formState.lanIp === item.ip) o.selected = true;
                ipSelect.appendChild(o);
            }
            ipSelect.addEventListener('change', () => { formState.lanIp = ipSelect.value; });

            const ttlSelect = el('select', `width:120px;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
            for (const [val, lbl] of [['60', '1 Hour'], ['240', '4 Hours'], ['1440', '24 Hours'], ['0', 'No Expiry']]) {
                const o = el('option', '', lbl, { value: val });
                if (String(formState.ttlMinutes) === val) o.selected = true;
                ttlSelect.appendChild(o);
            }
            ttlSelect.addEventListener('change', () => { formState.ttlMinutes = Number(ttlSelect.value); });

            card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Network & Expiry'),
                ipSelect,
                ttlSelect,
            ]));

            const mkCheck = (label, checked, onChange) => {
                const cb = el('input', 'cursor:pointer;', [], { type: 'checkbox' });
                cb.checked = checked;
                cb.addEventListener('change', () => onChange(cb.checked));
                const wrap = el('label', 'display:flex;align-items:center;gap:6px;font-size:11.5px;cursor:pointer;user-select:none;', [cb, el('span', '', label)]);
                return { wrap, cb };
            };

            // Permission checkboxes (only for Single Chat guest mode)
            if (!isFullScope) {
                const cFiles = mkCheck('Allow Reading Files & Diffs', formState.allowFiles, (v) => {
                    formState.allowFiles = v;
                    if (!v) { formState.allowFileWrite = false; cWrite.cb.checked = false; }
                    syncCheckStates();
                });
                const cWrite = mkCheck('Allow Editing / Writing Files', formState.allowFileWrite, (v) => {
                    formState.allowFileWrite = v;
                });
                const cCmds = mkCheck('Allow Running Commands / Terminal', formState.allowCommands, (v) => {
                    formState.allowCommands = v;
                });
                function syncCheckStates() {
                    const ro = formState.mode === 'readonly';
                    cWrite.cb.disabled = ro || !formState.allowFiles;
                    cCmds.cb.disabled = ro;
                    if (ro) {
                        formState.allowFileWrite = false; cWrite.cb.checked = false;
                        formState.allowCommands = false; cCmds.cb.checked = false;
                    }
                    cWrite.wrap.style.opacity = cWrite.cb.disabled ? '0.45' : '1';
                    cCmds.wrap.style.opacity = cCmds.cb.disabled ? '0.45' : '1';
                }
                modeSelect.addEventListener('change', () => { formState.mode = modeSelect.value; syncCheckStates(); });
                syncCheckStates();

                card.appendChild(el('div', 'display:flex;flex-direction:column;gap:5px;padding-top:4px;', [
                    el('span', 'font-size:11px;font-weight:600;opacity:0.75;', 'Guest Permissions'),
                    cFiles.wrap,
                    cWrite.wrap,
                    cCmds.wrap,
                ]));
            }

            const cLockDevice = mkCheck('Lock to 1 Device (Bind first IP & browser)', formState.maxViewers === 1, (v) => {
                formState.maxViewers = v ? 1 : 0;
            });
            const cOneTime = mkCheck('One-Time Entry Link (Burn /s/ after first open)', formState.oneTime, (v) => {
                formState.oneTime = v;
            });
            card.appendChild(el('div', 'display:flex;flex-direction:column;gap:5px;padding-top:4px;', [
                el('span', 'font-size:11px;font-weight:600;opacity:0.75;', 'Access Security'),
                cLockDevice.wrap,
                cOneTime.wrap,
            ]));

            const createBtn = el('button', `margin-top:4px;padding:7px 12px;border-radius:7px;border:none;background:${isFullScope ? '#7c3aed' : '#2563eb'};color:#ffffff;font-weight:600;font-size:12px;cursor:pointer;`, isFullScope ? 'Create & Copy Full Access Browser Link' : 'Create & Copy LAN Share Link', { type: 'button' });
            createBtn.addEventListener('click', async () => {
                if (formState.scope !== 'full' && !formState.cascadeId) {
                    statusMsg.style.color = '#f87171';
                    statusMsg.textContent = 'Open a conversation first or enter a valid Chat UUID.';
                    return;
                }
                createBtn.disabled = true;
                try {
                    const payload = {
                        ...formState,
                        cascadeId: formState.scope === 'full' ? '' : formState.cascadeId,
                        title: formState.scope === 'full' ? 'Full Access (Personal Browser)' : activeTitle,
                    };
                    const r = await fetch(`${getRouterBase()}/api/share/create`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                    const j = await r.json();
                    if (!j.ok) {
                        statusMsg.style.color = '#f87171';
                        statusMsg.textContent = j.error || 'Failed to create share link.';
                    } else {
                        try { await navigator.clipboard.writeText(j.share.url); } catch (_) {}
                        statusMsg.style.color = '#34d399';
                        statusMsg.textContent = `Copied: ${j.share.url}`;
                        await loadAndRender();
                    }
                } catch (_) {
                    statusMsg.style.color = '#f87171';
                    statusMsg.textContent = 'Router request failed.';
                } finally {
                    createBtn.disabled = false;
                }
            });
            card.appendChild(createBtn);
            body.appendChild(card);

            // Active shares list
            const shares = Array.isArray(data.shares) ? data.shares : [];
            body.appendChild(el('div', 'font-weight:600;font-size:12px;margin-top:4px;', `Active LAN Share Links (${shares.length})`));
            if (!shares.length) {
                body.appendChild(el('div', 'font-size:11.5px;opacity:0.65;', 'No active share links — LAN gateway is stopped.'));
            } else {
                for (const sh of shares) {
                    const row = el('div', `padding:9px 10px;border-radius:8px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;gap:6px;`);
                    const urlInput = el('input', `flex:1;padding:4px 7px;border-radius:5px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11px;font-family:monospace;`, [], { type: 'text', value: sh.url, readonly: 'readonly' });
                    const copyBtn = el('button', `padding:4px 8px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Copy', { type: 'button' });
                    copyBtn.addEventListener('click', async () => {
                        try { await navigator.clipboard.writeText(sh.url); } catch (_) { urlInput.select(); document.execCommand('copy'); }
                        statusMsg.style.color = '#34d399';
                        statusMsg.textContent = 'Share URL copied to clipboard.';
                    });
                    const revBtn = el('button', 'padding:4px 8px;border-radius:5px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.16);color:#f87171;font-size:11px;font-weight:600;cursor:pointer;', 'Revoke', { type: 'button' });
                    revBtn.addEventListener('click', async () => {
                        await fetch(`${getRouterBase()}/api/share/revoke`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ token: sh.token }),
                        });
                        statusMsg.style.color = '#fbbf24';
                        statusMsg.textContent = 'Share link revoked immediately.';
                        await loadAndRender();
                    });

                    const mkLiveToggle = (lbl, active, patchObj) => {
                        const b = el('button', `padding:2px 7px;border-radius:999px;border:1px solid ${active ? '#3b82f6' : border};background:${active ? 'rgba(59,130,246,0.2)' : 'transparent'};color:${fg};font-size:10.5px;cursor:pointer;`, lbl, { type: 'button' });
                        b.addEventListener('click', async () => {
                            await fetch(`${getRouterBase()}/api/share/update`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ token: sh.token, ...patchObj }),
                            });
                            await loadAndRender();
                        });
                        return b;
                    };

                    const isFull = sh.scope === 'full';
                    row.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [
                        el('span', 'font-weight:600;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', isFull ? 'Full Access (Personal Browser)' : `${sh.title} (${(sh.cascadeId || '').slice(0, 8)})`),
                        el('span', 'font-size:10.5px;opacity:0.7;', sh.accountEmail ? `Acct: ${sh.accountEmail}` : 'Acct: Inherit'),
                    ]));
                    row.appendChild(el('div', 'display:flex;gap:6px;align-items:center;', [urlInput, copyBtn, revBtn]));
                    if (sh.allNetworks && Array.isArray(sh.urls) && sh.urls.length > 0) {
                        const netRow = el('div', 'display:flex;gap:4px;flex-wrap:wrap;align-items:center;', [
                            el('span', 'font-size:10px;opacity:0.75;font-weight:600;', '0.0.0.0 All Networks:'),
                        ]);
                        for (const u of sh.urls) {
                            const b = el('button', `padding:1px 6px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:10px;font-family:monospace;cursor:pointer;`, `${u.ip} (${u.iface})`, { type: 'button', title: `Copy ${u.url}` });
                            b.addEventListener('click', async () => {
                                try { await navigator.clipboard.writeText(u.url); } catch (_) {}
                                statusMsg.style.color = '#34d399';
                                statusMsg.textContent = `Copied: ${u.url}`;
                            });
                            netRow.appendChild(b);
                        }
                        row.appendChild(netRow);
                    }
                    const secBadges = [
                        mkLiveToggle(`1-Device Lock: ${sh.maxViewers === 1 ? 'ON' : 'OFF'}`, sh.maxViewers === 1, { maxViewers: sh.maxViewers === 1 ? 0 : 1 }),
                        mkLiveToggle(`One-Time: ${sh.oneTime ? (sh.entryConsumed ? 'Used' : 'Ready') : 'OFF'}`, Boolean(sh.oneTime), { oneTime: !sh.oneTime }),
                    ];
                    if (sh.boundIp) {
                        secBadges.push(el('span', `padding:2px 7px;border-radius:999px;border:1px solid ${border};font-size:10px;opacity:0.8;font-family:monospace;`, `Bound: ${sh.boundIp}`));
                    }
                    if (sh.activeSessions > 0 || sh.entryConsumed) {
                        const resetBtn = mkLiveToggle('Reset Lock', false, { resetLock: true });
                        resetBtn.style.borderColor = '#f59e0b';
                        resetBtn.style.color = '#fbbf24';
                        secBadges.push(resetBtn);
                    }
                    if (isFull) {
                        row.appendChild(el('div', 'display:flex;gap:5px;flex-wrap:wrap;', [
                            el('span', 'padding:2px 8px;border-radius:999px;border:1px solid rgba(168,85,247,0.55);background:rgba(168,85,247,0.2);font-size:10.5px;font-weight:600;', 'FULL ACCESS · All Chats, Files & Tools'),
                            ...secBadges,
                        ]));
                    } else {
                        row.appendChild(el('div', 'display:flex;gap:5px;flex-wrap:wrap;', [
                            mkLiveToggle(sh.mode === 'interactive' ? 'Interactive' : 'Read-Only', sh.mode === 'interactive', { mode: sh.mode === 'interactive' ? 'readonly' : 'interactive' }),
                            mkLiveToggle(`Files: ${sh.allowFiles ? 'ON' : 'OFF'}`, sh.allowFiles, { allowFiles: !sh.allowFiles }),
                            mkLiveToggle(`Write: ${sh.allowFileWrite ? 'ON' : 'OFF'}`, sh.allowFileWrite, { allowFileWrite: !sh.allowFileWrite }),
                            mkLiveToggle(`Cmds: ${sh.allowCommands ? 'ON' : 'OFF'}`, sh.allowCommands, { allowCommands: !sh.allowCommands }),
                            ...secBadges,
                        ]));
                    }
                    body.appendChild(row);
                }
            }
        }

        void loadAndRender();
    }

    if (root) {
        root.__antigravitySuiteFeatures = {
            applyCompactLayout,
            mountFileContextMenu,
            mountFullTextSearch,
            mountSpeedTelemetry,
            mountResponseCopyAndSave,
            stripToolExecutionText,
            extractCleanMarkdownFromSteps,
            openUsageDashboardModal,
            openShareChatModal,
        };
    }
})(typeof window !== 'undefined' ? window : globalThis);
