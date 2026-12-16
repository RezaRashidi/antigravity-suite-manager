/**
 * Chat & Editor Tools: Full-Text Chat Search, File Context Menu (#L:C), and Compact Layout.
 * Pure DOM builders (Trusted Types safe, DOM-only).
 */
(function (root) {
    'use strict';

    const _C = root.__AntigravitySuiteUICommon || {};
    const {
        getRouterBase,
        agyExpFetch,
        formatUsageAccountLabel,
        scope: _suiteFeaturesScope,
        registerUiAttachCallback,
        el,
        navigateToConversation,
        setExpSnapshot,
        isExpFlagEnabled,
    } = _C;

    function applyCompactLayout(enabled) {
        if (typeof document === 'undefined') return;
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
            html[data-suite-compact="1"] [data-testid="conversation-row-sidebar"],
            html[data-suite-compact="1"] [data-testid="conversation-row-chat-icon"],
            html[data-suite-compact="1"] [data-testid="conversation-row-draft"] {
                padding-top: 3px !important;
                padding-bottom: 3px !important;
                min-height: 26px !important;
            }
        `;
    }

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
        _suiteFeaturesScope.add(() => {
            closeMenu();
            window.__SUITE_FILE_MENU_MOUNTED__ = false;
        });
        _suiteFeaturesScope.on(document, 'click', (e) => {
            if (menuNode && !menuNode.contains(e.target)) closeMenu();
        }, true);
        _suiteFeaturesScope.on(document, 'keydown', (e) => { if (e.key === 'Escape') closeMenu(); }, true);

        _suiteFeaturesScope.on(window, 'contextmenu', (e) => {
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

            menuNode = el('div', 'position:fixed;z-index:2147483580;min-width:195px;max-width:calc(100vw - 16px);box-sizing:border-box;padding:5px;border-radius:9px;background:var(--vscode-menu-background,var(--vscode-editorWidget-background,var(--popover,var(--card,var(--agy-dropdown-bg,#ffffff)))));color:var(--vscode-menu-foreground,var(--popover-foreground,var(--foreground,var(--agy-dropdown-text,#1f2937))));border:1px solid var(--vscode-menu-border,var(--card-border,var(--border,var(--agy-dropdown-border,rgba(128,128,128,0.22)))));box-shadow:0 8px 24px rgba(0,0,0,0.2);font-size:12px;direction:ltr;display:flex;flex-direction:column;gap:2px;', null, { 'data-suite-file-menu': '1' });
            const copyPathSafe = (val) => {
                const fn = window.__AntigravitySuiteUICommon?.copyTextSafe;
                if (typeof fn === 'function') return void fn(val);
                try { void navigator.clipboard?.writeText(val); } catch (_) {}
            };

            const items = [
                { label: `Attach to Chat (@${info.cleanPath.split('/').pop()}${info.lineAnchor})`, fn: () => insertTextIntoComposer('@' + info.fullRef) },
                { label: 'Copy Path', fn: () => copyPathSafe(info.cleanPath) },
                info.lineAnchor ? { label: `Copy Path (${info.lineAnchor})`, fn: () => copyPathSafe(info.fullRef) } : null,
                dispatchAction ? { label: 'Reveal in Folder', fn: () => dispatchAction('reveal', info.cleanPath) } : null,
                dispatchAction ? { label: 'Open Externally', fn: () => dispatchAction('open', info.cleanPath) } : null,
            ].filter(Boolean);

            for (const it of items) {
                const btn = el('button', 'text-align:left;padding:7px 10px;min-height:34px;max-width:100%;overflow:hidden;text-overflow:ellipsis;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-size:12px;white-space:nowrap;', it.label, { type: 'button' });
                btn.addEventListener('mouseenter', () => { btn.style.background = 'var(--vscode-menu-selectionBackground,var(--secondary,var(--muted,var(--agy-dropdown-hover,rgba(128,128,128,0.12)))))'; });
                btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
                btn.addEventListener('click', () => { closeMenu(); try { it.fn(); } catch (_) {} });
                menuNode.appendChild(btn);
            }

            document.body.appendChild(menuNode);
            const vw = window.visualViewport?.width || window.innerWidth || 1024;
            const vh = window.visualViewport?.height || window.innerHeight || 768;
            menuNode.style.left = Math.max(8, Math.min(vw - menuNode.offsetWidth - 8, e.clientX)) + 'px';
            menuNode.style.top = Math.max(8, Math.min(vh - menuNode.offsetHeight - 8, e.clientY)) + 'px';
        }, true);
    }

    function mountFullTextSearch(isEnabledFn) {
        if (window.__SUITE_FT_SEARCH_MOUNTED__) return;
        window.__SUITE_FT_SEARCH_MOUNTED__ = true;
        let lastQ = '';
        let timer = null;
        let keydownTid = null;
        _suiteFeaturesScope.add(() => {
            if (timer) { clearTimeout(timer); timer = null; }
            if (keydownTid) { clearTimeout(keydownTid); keydownTid = null; }
            window.__SUITE_FT_SEARCH_MOUNTED__ = false;
        });

        async function runQuery(q, listContainer) {
            if (!q || q.length < 2) {
                const old = listContainer.querySelector('#suite-ft-search-section');
                if (old) old.remove();
                return;
            }
            try {
                const res = await agyExpFetch(`${getRouterBase()}/api/usage/search?q=${encodeURIComponent(q)}&limit=15`);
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
                            el('span', 'font-size:10px;opacity:0.65;flex-shrink:0;', [m.role, m.accountEmail ? formatUsageAccountLabel(m.accountEmail).split('@')[0] : ''].filter(Boolean).join(' · ')),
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
        _suiteFeaturesScope.on(document, 'keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'p' || e.key === 'K' || e.key === 'P')) {
                if (keydownTid) clearTimeout(keydownTid);
                keydownTid = setTimeout(() => { keydownTid = null; attachPicker(); }, 120);
            }
        }, true);
        registerUiAttachCallback(attachPicker);
    }

    const exportsObj = {
        applyCompactLayout,
        mountFileContextMenu,
        mountFullTextSearch,
    };
    root.__antigravitySuiteFeatures = Object.assign(root.__antigravitySuiteFeatures || {}, exportsObj);
    root.__antigravityChatTools = exportsObj;
    root.__antigravityMountChatTools = function mountChatToolsModule(payload, sendFileActionFn) {
        if (payload && typeof setExpSnapshot === 'function') setExpSnapshot(payload);
        const isCompact = () => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-compact-layout', false) : false);
        applyCompactLayout(isCompact());
        if (root.__AGY_CHAT_TOOLS_LOADED__) return;
        root.__AGY_CHAT_TOOLS_LOADED__ = true;
        _suiteFeaturesScope.on(window, 'suite:flags-updated', () => { applyCompactLayout(isCompact()); });
        mountFileContextMenu(
            () => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-file-context-menu', true) : true),
            sendFileActionFn
        );
        mountFullTextSearch(() => (typeof isExpFlagEnabled === 'function' ? isExpFlagEnabled('enable-fulltext-search', true) : true));
    };
})(typeof window !== 'undefined' ? window : globalThis);
