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

    const ROUTER_BASE = 'http://127.0.0.1:41999';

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
            await fetch(`${ROUTER_BASE}/api/experiments`, {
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
                const res = await fetch(`${ROUTER_BASE}/api/usage/search?q=${encodeURIComponent(q)}&limit=15`);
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
                    const resD = await fetch(`${ROUTER_BASE}/api/usage/dashboard?range=${encodeURIComponent(curRange)}&account=${encodeURIComponent(curAccount)}`);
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
                const res = await fetch(`${ROUTER_BASE}/api/usage/audit?cascadeId=${encodeURIComponent(auditCascadeId)}`);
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
                const res = await fetch(`${ROUTER_BASE}/api/usage/dashboard?range=${encodeURIComponent(curRange)}&account=${encodeURIComponent(curAccount)}`);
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
            popNode.appendChild(el('div', 'display:flex;justify-content:space-between;font-weight:600;margin-bottom:6px;', [
                el('span', '', 'Speed & Telemetry'),
                el('span', 'opacity:0.75;', d.tokPerSec ? `${d.tokPerSec} tok/s` : 'Idle'),
            ]));
            const decSpeed = d.decodeTokPerSec || d.avgTokPerSec || 0;
            const rows = [
                ['TTFT (latest / P50)', `${fmtMs(d.ttftMs)}${d.ttftMedianMs ? ` / P50 ${fmtMs(d.ttftMedianMs)}` : ''}`],
                ['Last Turn Dur.', d.lastTurnDurationMs ? `${(d.lastTurnDurationMs / 1000).toFixed(1)}s` : '-'],
                ['Decode / E2E Speed', decSpeed ? `${decSpeed} t/s${d.e2eTokPerSec ? ` · ${d.e2eTokPerSec} e2e` : ''}` : '-'],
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
            const actionsRow = el('div', 'margin-top:8px;display:flex;gap:6px;');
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
                const res = await fetch(`${ROUTER_BASE}/api/usage/active?cascadeId=${encodeURIComponent(cid || '')}`);
                if (!res.ok) return;
                const d = await res.json();
                lastData = d;
                const parts = [];
                if (d.tokPerSec > 0) parts.push(`${d.tokPerSec} t/s`);
                if (d.ttftMs > 0) parts.push(d.ttftMs >= 1000 ? `${(d.ttftMs / 1000).toFixed(1)}s` : `${d.ttftMs}ms`);
                if (d.cacheHitPct > 0) parts.push(`${Math.round(d.cacheHitPct)}%`);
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

    if (root) {
        root.__antigravitySuiteFeatures = {
            applyCompactLayout,
            mountFileContextMenu,
            mountFullTextSearch,
            mountSpeedTelemetry,
            openUsageDashboardModal,
        };
    }
})(typeof window !== 'undefined' ? window : globalThis);
