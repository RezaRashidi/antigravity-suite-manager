/**
 * Shared Suite Renderer Utilities, UI Attach Observer & Flag Snapshot Store.
 * Idempotent across multiple independent suite patches injected into the same frame.
 */
(function (root) {
    'use strict';
    if (!root) return;
    if (root.__AntigravitySuiteUICommon) return;

    const getRouterBase = () => (typeof window !== 'undefined' && window.__AGY_ROUTER_HOST__) || 'http://127.0.0.1:41999';

    function agyExpFetch(url, opts) {
        const hdr = Object.assign({}, (opts && opts.headers) || {});
        const tok = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
        if (tok && !hdr['X-Agy-Session-Token']) hdr['X-Agy-Session-Token'] = String(tok).trim();
        return fetch(url, Object.assign({}, opts || {}, { headers: hdr }));
    }

    function formatUsageAccountLabel(email, byAccount) {
        const raw = String(email || '').trim();
        if (!raw) return '';
        const low = raw.toLowerCase();
        if (Array.isArray(byAccount)) {
            const hit = byAccount.find((a) => String(a?.email || '').toLowerCase() === low);
            if (hit && (hit.displayEmail || hit.display_email || hit.label)) {
                return String(hit.displayEmail || hit.display_email || hit.label);
            }
        }
        if (/^codex-/i.test(raw)) return raw.slice(6);
        return raw;
    }

    const _scope = (typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
        ? new window.__AntigravityRuntimeTS.DisposableScope()
        : {
            _fns: [],
            _disposed: false,
            add(fn) {
                if (this._disposed) { try { fn(); } catch (_) {} return () => {}; }
                this._fns.push(fn);
                return fn;
            },
            on(t, ev, fn, opts) {
                if (!t || typeof t.addEventListener !== 'function') return () => {};
                t.addEventListener(ev, fn, opts);
                return this.add(() => { try { t.removeEventListener(ev, fn, opts); } catch (_) {} });
            },
            interval(fn, ms) {
                const id = setInterval(fn, ms);
                return this.add(() => clearInterval(id));
            },
            timeout(fn, ms) {
                const id = setTimeout(fn, ms);
                return this.add(() => clearTimeout(id));
            },
            dispose() {
                if (this._disposed) return;
                this._disposed = true;
                while (this._fns.length) { try { this._fns.pop()(); } catch (_) {} }
            },
        };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const _disposeSuiteCommon = () => _scope.dispose();
        window.addEventListener('pagehide', _disposeSuiteCommon, { once: true });
        window.addEventListener('beforeunload', _disposeSuiteCommon, { once: true });
    }

    const _uiAttachCallbacks = new Set();
    let _uiAttachObs = null;
    let _uiAttachTid = null;
    function registerUiAttachCallback(fn) {
        if (typeof fn !== 'function') return;
        _uiAttachCallbacks.add(fn);
        if (_uiAttachObs || typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
        if (!document.body) {
            if (document.addEventListener) {
                _scope.on(document, 'DOMContentLoaded', () => registerUiAttachCallback(fn), { once: true });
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
        const _UI_OBS_SKIP_SEL = '[contenteditable], .monaco-editor, [data-lexical-editor]';
        _uiAttachObs = new MutationObserver((mutations) => {
            if (document.hidden) return;
            for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                const t = m.target;
                const tEl = t && (t.nodeType === 1 ? t : t.parentElement);
                if (tEl && tEl.closest && tEl.closest(_UI_OBS_SKIP_SEL)) continue;
                const added = m.addedNodes;
                if (!added || !added.length) continue;
                for (let j = 0; j < added.length; j++) {
                    const nd = added[j];
                    if (nd.nodeType === 1 && !(nd.closest && nd.closest(_UI_OBS_SKIP_SEL))) {
                        scheduleAttachFlush();
                        return;
                    }
                }
            }
        });
        _uiAttachObs.observe(document.body, { childList: true, subtree: true });
        _scope.add(() => {
            if (_uiAttachObs) { _uiAttachObs.disconnect(); _uiAttachObs = null; }
            if (_uiAttachTid) { clearTimeout(_uiAttachTid); _uiAttachTid = null; }
            _uiAttachCallbacks.clear();
        });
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
        if (/\bvs-dark\b|\bhc-black\b|\bdark\b|vscode-dark|dark-theme/i.test(cl)) return true;
        if (/\bvs\b|\bhc-light\b|\blight\b|vscode-light|light-theme/i.test(cl)) return false;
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

    async function copyTextSafe(text) {
        const str = String(text ?? '');
        if (!str) return false;
        try {
            if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && (typeof window === 'undefined' || window.isSecureContext !== false)) {
                await navigator.clipboard.writeText(str);
                return true;
            }
        } catch (_) {}
        try {
            if (typeof document !== 'undefined' && document.body) {
                const ta = document.createElement('textarea');
                ta.value = str;
                ta.setAttribute('readonly', '');
                ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;font-size:16px;';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                ta.setSelectionRange(0, str.length);
                const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
                ta.remove();
                if (ok) return true;
            }
        } catch (_) {}
        return false;
    }

    function showActionToast(msg, durationMs = 2400) {
        if (typeof document === 'undefined') return;
        let t = document.getElementById('suite-export-toast');
        if (!t) {
            t = el('div', 'position:fixed;bottom:max(14px,env(safe-area-inset-bottom,14px));right:14px;max-width:calc(100vw - 28px);z-index:2147483645;background:rgba(15,23,42,0.94);color:#f8fafc;border:1px solid rgba(255,255,255,0.16);border-radius:8px;padding:8px 13px;font-size:12px;line-height:1.35;overflow-wrap:anywhere;box-shadow:0 8px 24px rgba(0,0,0,0.35);pointer-events:none;transition:opacity 0.2s ease;opacity:0;', '', { id: 'suite-export-toast' });
            (document.body || document.documentElement).appendChild(t);
        }
        t.textContent = msg;
        t.style.opacity = '1';
        clearTimeout(t._hideTid);
        t._hideTid = setTimeout(() => { t.style.opacity = '0'; }, durationMs);
    }
    _scope.add(() => {
        if (typeof document === 'undefined') return;
        const t = document.getElementById('suite-export-toast');
        if (t && t._hideTid) { clearTimeout(t._hideTid); t._hideTid = null; }
    });

    function getComposerInput() {
        return document.querySelector('[aria-label="Message input"], [contenteditable="true"][role="textbox"], textarea[placeholder*="Ask"]');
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

    async function applyContextTargetSetting(val) {
        const target = Number(val || 0);
        globalThis.__SUITE_CONTEXT_TARGET = target;
        try { window.dispatchEvent(new CustomEvent('suite:experiments-sync', { detail: { config: { contextTarget: target } } })); } catch (_) {}
        try {
            await agyExpFetch(`${getRouterBase()}/api/experiments`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ config: { contextTarget: target } }),
            });
        } catch (_) {}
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

    function setExpSnapshot(payload) {
        if (!payload || typeof payload !== 'object') return;
        if (payload.flags && typeof payload.flags === 'object') {
            globalThis.__SUITE_EXP_FLAGS__ = Object.assign({}, globalThis.__SUITE_EXP_FLAGS__ || {}, payload.flags);
        }
        if (payload.config && typeof payload.config === 'object') {
            const cfg = Object.assign({}, globalThis.__SUITE_EXP_CONFIG__ || {}, payload.config);
            globalThis.__SUITE_EXP_CONFIG__ = cfg;
            if (cfg.sidebarChatLimit !== undefined) globalThis.__SUITE_SIDEBAR_LIMIT = Number(cfg.sidebarChatLimit || 0);
            if (cfg.contextTarget !== undefined) globalThis.__SUITE_CONTEXT_TARGET = Number(cfg.contextTarget || 0);
            if (cfg.workingStallTimeoutSec !== undefined) globalThis.__SUITE_WORKING_STALL_TIMEOUT_SEC = Number(cfg.workingStallTimeoutSec);
            if (cfg.thinkingStallTimeoutSec !== undefined) globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC = Number(cfg.thinkingStallTimeoutSec);
        }
        if (globalThis.__SUITE_EXP_FLAGS__ && 'enable-auto-recover-stall' in globalThis.__SUITE_EXP_FLAGS__) {
            globalThis.__SUITE_AUTO_RECOVER_STALL = globalThis.__SUITE_EXP_FLAGS__['enable-auto-recover-stall'] !== false;
        }
        if (globalThis.__SUITE_EXP_FLAGS__ && globalThis.__SUITE_EXP_FLAGS__['enable-thinking-stall-watchdog'] === false) {
            globalThis.__SUITE_THINKING_STALL_TIMEOUT_SEC = 0;
        }
    }

    function isExpFlagEnabled(id, fallbackVal = true) {
        try {
            const st = globalThis.__antigravityFlagsController?.getState?.();
            if (st && st.flags && typeof st.flags[id] === 'boolean') return st.flags[id];
        } catch (_) {}
        const f = globalThis.__SUITE_EXP_FLAGS__;
        if (f && typeof f[id] === 'boolean') return f[id];
        return Boolean(fallbackVal);
    }

    function getExpConfigValue(key, fallbackVal) {
        try {
            const st = globalThis.__antigravityFlagsController?.getState?.();
            if (st && st.config && st.config[key] !== undefined) return st.config[key];
        } catch (_) {}
        const c = globalThis.__SUITE_EXP_CONFIG__;
        if (c && c[key] !== undefined) return c[key];
        return fallbackVal;
    }

    _scope.on(window, 'suite:flags-updated', (ev) => {
        if (ev?.detail) setExpSnapshot(ev.detail);
    });
    _scope.on(window, 'suite:experiments-sync', (ev) => {
        if (ev?.detail) setExpSnapshot(ev.detail);
    });

    root.__AntigravitySuiteUICommon = {
        getRouterBase,
        agyExpFetch,
        formatUsageAccountLabel,
        scope: _scope,
        registerUiAttachCallback,
        el,
        fmtTok,
        fmtUsd,
        fmtMs,
        fmtResetCountdown,
        isDarkSurface,
        copyTextSafe,
        showActionToast,
        getComposerInput,
        getComposerDraft,
        insertAndSendPrompt,
        triggerCompactChat,
        applyContextTargetSetting,
        detectActiveCascadeId,
        navigateToConversation,
        setExpSnapshot,
        isExpFlagEnabled,
        getExpConfigValue,
    };
    root.__antigravitySuiteFeatures = Object.assign(root.__antigravitySuiteFeatures || {}, {
        openShareChatModal: (explicitCascadeId) => {
            if (root.__antigravityShareController && typeof root.__antigravityShareController.openShare === 'function') {
                return root.__antigravityShareController.openShare(explicitCascadeId);
            }
            return null;
        },
    });
})(typeof window !== 'undefined' ? window : globalThis);
