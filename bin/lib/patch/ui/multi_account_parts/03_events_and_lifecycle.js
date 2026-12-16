function persistChatModel(cid, curModel) {
    if (!cid || isDraftId(cid) || !curModel) return;
    const b = state.bindings?.[cid];
    const saved = typeof b === "object" ? b?.model : null;
    if (curModel === saved) return;
    lastSavedModels[cid] = curModel;
    const boundEmail = typeof b === "object" ? b?.email : b;
    const curEmail = (boundEmail && boundEmail !== "Account") ? boundEmail : getActive()?.email;
    if (!state.bindings) state.bindings = {};
    if (typeof state.bindings[cid] === "object") {
        state.bindings[cid].model = curModel;
    } else {
        state.bindings[cid] = { email: state.bindings[cid] || curEmail, model: curModel };
    }
    void agyFetch(apiH() + "/api/multi-account/bind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cascadeId: cid, email: curEmail, model: curModel })
    });
}
const _selectorScope = (typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
    ? new window.__AntigravityRuntimeTS.DisposableScope()
    : null;
function _bindScopeListener(target, type, fn, opts) {
    if (!target || typeof target.addEventListener !== 'function') return;
    if (_selectorScope && typeof target.removeEventListener === 'function') {
        _selectorScope.on(target, type, fn, opts);
    } else {
        target.addEventListener(type, fn, opts);
    }
}
_bindScopeListener(document, "pointerdown", (e) => {
    if (e.target?.closest?.('[data-testid="model-selector-trigger"], [role="menuitem"], [role="option"], [data-radix-collection-item], [data-radix-menu-content], [data-radix-popper-content-wrapper]')) {
        lastUserModelClickTs = Date.now();
        lastUserModelClickCid = cascadeId;
    }
}, true);
function scheduleRender() { if (!rTimer) rTimer = setTimeout(() => { rTimer = null; render(); }, 60); } window.__antigravityRenderSelector = scheduleRender;
_bindScopeListener(document, "click", (e) => {
    if (Date.now() - lastDragEndTs < 250) return;
    const dd = document.getElementById("agy-acc-dd"), pill = document.getElementById("antigravity-account-pill");
    if (dd && pill && !pill.contains(e.target) && !dd.contains?.(e.target)) { dd.classList.remove("open"); document.getElementById("agy-flyout")?.classList.remove("visible"); }
    const isNavClick = Boolean(e.target?.closest?.('[data-testid*="conversation"], [class*="sidebar"], [data-testid="new-conversation-button"], [aria-label*="New Chat" i], [title*="New Chat" i]'));
    if (isNavClick) {
        if (e.target.closest('[data-testid="new-conversation-button"], [aria-label*="New Chat" i], [title*="New Chat" i]')) {
            const cv = document.querySelector('[data-testid="conversation-view"]');
            if (cv?.dataset?.agyDraftId) delete cv.dataset.agyDraftId;
            if (cv?.dataset?.agySessionId) delete cv.dataset.agySessionId;
        }
        scheduleRender(); setTimeout(() => { scheduleRender(); void fetchState(false); }, 150);
        return;
    }
    if (pill?.contains?.(e.target) || dd?.contains?.(e.target) || isTypingEl(e.target)) return;
    const cidAtClick = cascadeId;
    setTimeout(() => {
        if (isRestoring || cascadeId !== cidAtClick) return;
        const curModel = window.__antigravityGetSelectedModel?.();
        persistChatModel(cidAtClick, curModel);
    }, 350);
});
const hookState = (fn) => function() { const r = fn.apply(this, arguments); scheduleRender(); void fetchState(false); return r; };
if (history.pushState) history.pushState = hookState(history.pushState); if (history.replaceState) history.replaceState = hookState(history.replaceState);
['popstate', 'hashchange'].forEach(ev => _bindScopeListener(window, ev, () => { scheduleRender(); void fetchState(false); }));
_bindScopeListener(window, 'focus', async () => {
    if (document.hidden) return;
    scheduleRender();
    await fetchState(false);
});
let _lastUiEventSeq = -1;
let _eventsPollInFlight = false;
let _lastFailoverToastAt = 0;
let _lastFailoverToastTo = '';
async function pollRouterEvents() {
    if (document.hidden || _eventsPollInFlight) return;
    _eventsPollInFlight = true;
    try {
        const qs = _lastUiEventSeq >= 0 ? `?since=${_lastUiEventSeq}` : '';
        const r = await agyFetch(apiH() + "/api/multi-account/events" + qs);
        const data = await r.json();
        if (!data?.ok) return;
        const nextSeq = Number(data.seq ?? data.latestSeq ?? 0);
        if (_lastUiEventSeq < 0) {
            _lastUiEventSeq = nextSeq;
            return;
        }
        if (Array.isArray(data.events) && data.events.length > 0) {
            let failoverTarget = '';
            let failoverCascadeId = '';
            for (const ev of data.events) {
                const evSeq = Number(ev?.seq || 0);
                if (evSeq > 0 && evSeq <= _lastUiEventSeq) continue;
                if (ev.type === 'failover' && ev.fromAccount && ev.toAccount) {
                    const evCid = ev.cascadeId || '';
                    if (evCid && evCid !== 'general') {
                        if (!state.bindings) state.bindings = {};
                        const prevB = state.bindings[evCid];
                        state.bindings[evCid] = typeof prevB === 'object' ? { ...prevB, email: ev.toAccount } : { email: ev.toAccount, model: '' };
                    }
                    const matchesActiveChat = !evCid || evCid === 'general' || evCid === cascadeId;
                    if (!matchesActiveChat) continue;
                    const toLow = String(ev.toAccount).toLowerCase();
                    const nowMs = Date.now();
                    const sameRecent = toLow === _lastFailoverToastTo && (nowMs - _lastFailoverToastAt) < 10000;
                    failoverTarget = ev.toAccount;
                    failoverCascadeId = evCid;
                    if (!sameRecent) {
                        _lastFailoverToastAt = nowMs;
                        _lastFailoverToastTo = toLow;
                        const why = ev.reason ? `${ev.reason}` : `HTTP ${ev.statusCode || 403}`;
                        const errSuffix = ev.errorId ? ` (${ev.errorId})` : '';
                        const toDisp = getAccountLabelByEmail(ev.toAccount) || ev.toAccount;
                        showPromptSwitchNotice(ev.toAccount, true);
                        toast(`Switched to ${toDisp} (${why})${errSuffix}${ev.errorId ? ' • click to copy' : ''}`, 5200, ev.errorId || '');
                    }
                    if (!state.active_default || state.active_default.toLowerCase() === String(ev.fromAccount).toLowerCase()) {
                        state.active_default = ev.toAccount;
                        state.bindings.__active_account = ev.toAccount;
                    }
                    if (bootLockedEmail && bootLockedEmail.toLowerCase() === String(ev.fromAccount).toLowerCase()) {
                        bootLockedEmail = ev.toAccount;
                    }
                } else if (ev.type === 'model_error' && ev.statusCode === 429) {
                    const acc = getAccountLabelByEmail(ev.account) || ev.account || 'unknown';
                    const fromDisp = ev.requestedAccount ? (getAccountLabelByEmail(ev.requestedAccount) || ev.requestedAccount) : '';
                    const fromPart = (fromDisp && ev.requestedAccount !== ev.account) ? ` [failover from ${fromDisp}]` : '';
                    const idPart = ev.errorId ? ` • ${ev.errorId}` : '';
                    toast(`Quota 429 on ${acc}${fromPart}${idPart}${ev.errorId ? ' • click to copy' : ''}`, 6000, ev.errorId || '');
                }
            }
            if (failoverTarget) {
                lastActiveEmail = failoverTarget;
                render();
            }
            await fetchState(false);
            if (failoverTarget) {
                const effAct = getActive();
                if (effAct?.email && effAct.email !== "Account") lastActiveEmail = effAct.email;
                const matchedAcc = (state.accounts || []).find(a => a?.email?.toLowerCase() === failoverTarget.toLowerCase()) || null;
                const effCid = failoverCascadeId || cascadeId;
                if (matchedAcc && typeof window !== 'undefined') window.__antigravityActiveAccount = matchedAcc;
                const switchDetail = {
                    email: failoverTarget,
                    cascadeId: effCid,
                    account: matchedAcc,
                    reason: 'failover',
                    force: true,
                };
                window.dispatchEvent(new CustomEvent('antigravity:account-switched', { detail: switchDetail }));
                try {
                    if (window.__antigravityRefreshModels && !window.__antigravityMountInit) {
                        void window.__antigravityRefreshModels(switchDetail);
                    }
                } catch (_) {}
                if (effCid && effCid !== 'general' && effCid === cascadeId
                    && typeof isRestoring !== 'undefined' && !isRestoring
                    && typeof handleChatModelRestoration === 'function') {
                    setTimeout(() => { void handleChatModelRestoration(effCid); }, 120);
                }
            }
        }
        if (nextSeq > _lastUiEventSeq) _lastUiEventSeq = nextSeq;
    } catch (_) {
    } finally {
        _eventsPollInFlight = false;
    }
}
const _eventsPollTimer = setInterval(pollRouterEvents, 2500);
if (_selectorScope) _selectorScope.add(() => clearInterval(_eventsPollTimer));
const _onSelectorViewportChange = () => {
    updateDdPos();
    const chipEl = document.getElementById('agy-switch-chip');
    if (chipEl) positionAbovePromptInput(chipEl, 12);
    const toastEl = document.getElementById('antigravity-account-toast');
    if (toastEl && toastEl.style?.opacity === '1') positionAbovePromptInput(toastEl, chipEl ? 48 : 12);
};
_bindScopeListener(window, "resize", _onSelectorViewportChange);
if (window.visualViewport) {
    _bindScopeListener(window.visualViewport, "resize", _onSelectorViewportChange);
    _bindScopeListener(window.visualViewport, "scroll", _onSelectorViewportChange);
}
_bindScopeListener(document, "keydown", (e) => {
    if (e.key === "F5" && !e.ctrlKey && !e.metaKey && !e.shiftKey) { render(); void fetchState(true, true, null, true); return; }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) lastTypingTs = Date.now();
}, { passive: true, capture: true });
_bindScopeListener(document, "input", () => { lastTypingTs = Date.now(); }, { passive: true, capture: true });

let moTimer = null;
function checkPillAndCascade() {
    const p = document.getElementById("antigravity-account-pill");
    if (Date.now() - lastTypingTs < 600 && p && p.isConnected !== false) return;
    const t = window.__antigravityFindTarget?.();
    const c = window.__antigravityDetectCascadeId?.(t?.target) || "default";
    if (!p || !document.body?.contains(p) || (t?.target && p.parentElement !== t.target) || c !== cascadeId) {
        scheduleRender();
        if (c !== cascadeId) void fetchState();
    } else if (!isRestoring && c && !isDraftId(c)) {
        const curModel = window.__antigravityGetSelectedModel?.();
        const b = state.bindings?.[c];
        const saved = typeof b === "object" ? b?.model : null;
        const userSelectedModelRecently = (lastUserModelClickCid === c) && (Date.now() - lastUserModelClickTs < 3000);
        if (curModel && curModel !== saved && userSelectedModelRecently) {
            persistChatModel(c, curModel);
        }
    }
}

try {
    const mo = new MutationObserver((mutations) => {
        if (Date.now() - lastTypingTs < 700) {
            const p = document.getElementById("antigravity-account-pill");
            if (p && p.isConnected !== false) return;
        }
        let isRelevant = false;
        for (let i = 0; i < mutations.length; i++) {
            const target = mutations[i].target;
            if (!target) continue;
            const el = target.nodeType === 1 ? target : target.parentElement;
            if (el?.closest?.('textarea, input, [contenteditable], .monaco-editor, [data-lexical-editor], [data-testid*="input"], [role="textbox"], .agy-suite-toast, #antigravity-account-toast, .agy-usage-flyout, .agy-acc-dropdown, #antigravity-account-pill')) {
                continue;
            }
            isRelevant = true;
            break;
        }
        if (!isRelevant) return;

        if (moTimer) clearTimeout(moTimer);
        moTimer = setTimeout(() => {
            moTimer = null;
            checkPillAndCascade();
        }, 300);
    });
    if (document.body) {
        mo.observe(document.body, { childList: true, subtree: true });
        if (_selectorScope) _selectorScope.add(() => mo.disconnect());
    }
} catch (_) {}

const _healthTimer = setInterval(() => {
    if (document.hidden || Date.now() - lastTypingTs < 1000 || isTypingEl(document.activeElement)) {
        return;
    }
    const p = document.getElementById("antigravity-account-pill");
    const curC = window.__antigravityDetectCascadeId?.(p) || "default";
    if (p && p.isConnected !== false && curC === cascadeId) {
        return;
    }
    checkPillAndCascade();
}, 20000);
if (_selectorScope) _selectorScope.add(() => clearInterval(_healthTimer));

_bindScopeListener(window, 'keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const ddById = typeof document.getElementById === 'function' ? document.getElementById('agy-acc-dd') : null;
    const flyById = typeof document.getElementById === 'function' ? document.getElementById('agy-flyout') : null;
    const ddEl = (ddById && ddById.classList?.contains('open')) ? ddById : document.querySelector('#antigravity-account-pill .agy-acc-dropdown.open, .agy-acc-dropdown.open');
    const flyEl = (flyById && flyById.classList?.contains('visible')) ? flyById : document.querySelector('#antigravity-account-pill .agy-usage-flyout.visible, .agy-usage-flyout.visible');
    if (ddEl) ddEl.classList.remove('open');
    if (flyEl) flyEl.classList.remove('visible');
});
_bindScopeListener(window, 'antigravity:account-switched', (ev) => {
    if (ev?.detail?.reason === 'turbo-modal') {
        void fetchState(false, false);
    }
});
if (_selectorScope) {
    window.__antigravitySelectorDispose = () => _selectorScope.dispose();
    if (typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', () => _selectorScope.dispose(), { once: true });
    }
}

render(); fetchState(false);
