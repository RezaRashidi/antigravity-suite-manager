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

function extractUriFromReactFiber(node) {
    if (!node || typeof node !== 'object') return '';
    try {
        const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
        const directProps = propsKey ? node[propsKey] : null;
        const pickFromProps = (p) => {
            if (!p || typeof p !== 'object') return '';
            const cands = [
                p.uri, p.fileUri, p.bookmarkUri, p.path, p.filePath,
                p.artifact?.uri, p.artifact?.fileUri,
                p.item?.scopeItem?.value?.absolutePathUri,
                p.item?.scopeItem?.value?.absoluteUri,
                p.item?.file?.absoluteUri,
            ];
            for (const c of cands) {
                if (typeof c === 'string' && (c.startsWith('file://') || c.startsWith('/'))) return c;
            }
            return '';
        };
        const direct = pickFromProps(directProps);
        if (direct) return direct;
        const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        let cur = fiberKey ? node[fiberKey] : null;
        for (let hop = 0; cur && hop < 14; hop++, cur = cur.return) {
            const hit = pickFromProps(cur.memoizedProps);
            if (hit) return hit;
        }
    } catch (_) {}
    return '';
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
        const target = e.target?.closest?.(
            'a[href^="file://"], [data-uri^="file://"], [data-uri^="/"], [data-path^="/"], [data-file-path^="/"], [data-testid="artifact-card"], .artifact-card, .context-scope-mention'
        );
        if (!target) return;
        if (e.target?.closest?.('button') && !target.matches?.('button')) return;
        let rawUri = target.getAttribute('data-uri') || target.getAttribute('href') || target.getAttribute('data-path') || target.getAttribute('data-file-path') || '';
        if (!rawUri) {
            const nested = target.querySelector?.('a[href^="file://"], [data-uri^="file://"], [data-uri^="/"], [data-path^="/"]');
            if (nested) rawUri = nested.getAttribute('data-uri') || nested.getAttribute('href') || nested.getAttribute('data-path') || '';
        }
        if (!rawUri) rawUri = extractUriFromReactFiber(target);
        if (!rawUri && e.target !== target) rawUri = extractUriFromReactFiber(e.target);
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
