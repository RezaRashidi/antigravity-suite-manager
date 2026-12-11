// Antigravity Multi-Account UI Injector: Main Controller
(function initUI() {
    if (window.__antigravityRenderSelector) { window.__antigravityRenderSelector(); return; }
    let state = { accounts: [], bindings: {} }, cascadeId = "default", rTimer = null, lastF = 0, lastActiveEmail = null, lastSavedModels = {}, isRestoring = false, restoreSeq = 0, lastUserModelClickTs = 0, lastUserModelClickCid = null, lastTypingTs = 0, lastDragEndTs = 0, inFlightRefresh = null, inFlightByEmail = {}, lastAccRefresh = {}, hasBootHydrated = false, bootLockedEmail = null, bootLockedCid = null;
    const HOVER_REFRESH_COOLDOWN_MS = 30 * 1000;
    const isDraftId = (id) => !id || id === "default" || id === "__default__" || id.startsWith("chat_") || id.startsWith("draft_");
    const isRealDraftId = (id) => Boolean(id && (id.startsWith("chat_") || id.startsWith("draft_")));
    const hasBoundEmailForCid = (cid) => {
        if (!cid || !state.bindings) return false;
        const entry = state.bindings[cid];
        const em = typeof entry === "object" ? entry?.email : entry;
        return Boolean(em && em !== "Account");
    };
    const isTypingEl = (el) => Boolean(el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable || el.closest?.('[contenteditable], .monaco-editor, [data-lexical-editor], [role="textbox"]')));
    function notifyAccountSwitch(em, cid, reason) {
        if (!em || em === "Account") return;
        window.dispatchEvent(new CustomEvent('antigravity:account-switched', { detail: { email: em, cascadeId: cid, reason } }));
    }
    async function handleChatModelRestoration(cid) {
        if (!cid || cid === "default" || isDraftId(cid)) return;
        const mySeq = ++restoreSeq;
        isRestoring = true;
        try {
            if (window.__antigravityActiveRefreshPromise) {
                try {
                    await Promise.race([window.__antigravityActiveRefreshPromise, new Promise(r => setTimeout(r, 2500))]);
                } catch (_) {}
            }
            await new Promise(r => setTimeout(r, 120));
            if (mySeq !== restoreSeq || cascadeId !== cid) return;
            const b = state.bindings?.[cid];
            const savedModel = (typeof b === "object" ? b?.model : null) || lastSavedModels[cid] || null;
            const configs = window.__antigravityAvailableConfigs || [];
            const restored = await window.__antigravitySelectModel?.(savedModel, configs);
            if (mySeq !== restoreSeq || cascadeId !== cid) return;
            if (restored) {
                const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                const sNorm = norm(savedModel);
                const rNorm = norm(restored);
                const matchesSaved = sNorm && rNorm && (sNorm.includes(rNorm) || rNorm.includes(sNorm));
                const shouldPersist = !savedModel || matchesSaved || (configs.length > 0 && !configs.some(c => norm(c.label).includes(sNorm) || sNorm.includes(norm(c.label))));
                if (shouldPersist) {
                    const boundEm = (typeof b === "object" ? b?.email : b);
                    const curEmail = (boundEm && boundEm !== "Account") ? boundEm : getActive()?.email;
                    if (!curEmail || curEmail === "Account" || !(state.accounts?.length > 0)) return;
                    if (!state.bindings) state.bindings = {};
                    if (typeof state.bindings[cid] === "object") {
                        state.bindings[cid].model = restored;
                    } else {
                        state.bindings[cid] = { email: state.bindings[cid] || curEmail, model: restored };
                    }
                    lastSavedModels[cid] = restored;
                    void fetch(apiH() + "/api/multi-account/bind", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ cascadeId: cid, email: curEmail, model: restored })
                    });
                }
            }
        } finally {
            setTimeout(() => { if (mySeq === restoreSeq) isRestoring = false; }, 200);
        }
    }
    const apiH = () => window.__AGY_ROUTER_HOST__ || localStorage.getItem("agy_router_host") || "http://127.0.0.1:41999";
    let _switchChipText = '';
    let _switchChipTimer = null;
    function findPromptComposerRect() {
        try {
            if (typeof document.querySelector !== 'function') return null;
            const scope =
                document.querySelector('[data-testid="conversation-view"]:not([hidden])') ||
                document.querySelector('[data-testid="conversation-view"]') ||
                document;
            const box = scope.querySelector('[aria-label="Message input"], [contenteditable="true"][role="textbox"], textarea[placeholder*="Ask"]') ||
                document.querySelector('[aria-label="Message input"], [contenteditable="true"][role="textbox"], textarea[placeholder*="Ask"]');
            const composer = (box && typeof box.closest === 'function' && (
                box.closest('[data-testid="composer"], .surface-composer, form') ||
                box.parentElement?.parentElement
            )) || scope.querySelector('[data-testid="composer"], .surface-composer') || box;
            const targetEl = composer || box;
            if (!targetEl || typeof targetEl.getBoundingClientRect !== 'function') return null;
            const r = targetEl.getBoundingClientRect();
            if (r && r.width > 40 && r.height > 20 && r.top > 20 && r.top < window.innerHeight) {
                return r;
            }
        } catch (_) {}
        return null;
    }
    function positionAbovePromptInput(el, extraBottomOffset = 10) {
        if (!el || !el.style) return;
        const r = findPromptComposerRect();
        const vw = Number(window.innerWidth) || 1200;
        const vh = Number(window.innerHeight) || 800;
        if (r) {
            const cx = Math.round(Math.max(120, Math.min(vw - 120, r.left + r.width / 2)));
            const bottom = Math.round(Math.max(24, Math.min(vh - 48, vh - r.top + extraBottomOffset)));
            el.style.left = cx + 'px';
            el.style.right = 'auto';
            el.style.bottom = bottom + 'px';
            el.style.transform = 'translateX(-50%)';
        } else {
            el.style.left = '50%';
            el.style.right = 'auto';
            el.style.bottom = (84 + extraBottomOffset) + 'px';
            el.style.transform = 'translateX(-50%)';
        }
    }
    function isPromptCurrentlyRunning() {
        try {
            if (typeof document.querySelector !== 'function') return false;
            const scope =
                document.querySelector('[data-testid="conversation-view"]:not([hidden])') ||
                document.querySelector('[data-testid="conversation-view"]') ||
                document;
            const btn = scope.querySelector('[data-testid="chat-composer-send-wrapper"] button, button[aria-label*="Stop"], button[title*="Stop"]');
            const lbl = ((btn?.getAttribute?.('aria-label') || btn?.getAttribute?.('title') || btn?.textContent || '')).toLowerCase();
            return Boolean(btn && /(stop|cancel|abort)/.test(lbl));
        } catch (_) {}
        return false;
    }
    function showPromptSwitchNotice(email, viaFailover = false) {
        const em = String(email || '').trim();
        if (!em) return;
        _switchChipText = viaFailover ? `Switched to ${em} (Smart)` : `Switched to ${em}`;
        if (_switchChipTimer) clearTimeout(_switchChipTimer);
        _switchChipTimer = setTimeout(() => {
            _switchChipText = '';
            const chip = document.getElementById('agy-switch-chip');
            if (chip) chip.remove();
        }, 6500);
        if (typeof document.body?.appendChild === 'function') {
            let chip = document.getElementById('agy-switch-chip');
            if (!chip) {
                chip = document.createElement('span');
                chip.id = 'agy-switch-chip';
                chip.className = 'agy-switch-chip';
                document.body.appendChild(chip);
            }
            chip.textContent = _switchChipText;
            chip.title = _switchChipText;
            positionAbovePromptInput(chip, 12);
        }
    }
    function toast(msg, durationMs = 2400) {
        let t = document.getElementById("antigravity-account-toast") || Object.assign(document.createElement("div"), { id: "antigravity-account-toast", className: "agy-toast" });
        if (!t.parentElement && typeof document.body?.appendChild === 'function') document.body.appendChild(t);
        t.textContent = msg;
        if (t.style) t.style.opacity = "1";
        const chipEl = document.getElementById('agy-switch-chip');
        positionAbovePromptInput(t, chipEl ? 48 : 12);
        if (t._agyTimer) clearTimeout(t._agyTimer);
        t._agyTimer = setTimeout(() => { if (t.style) t.style.opacity = "0"; }, Math.max(1500, Number(durationMs) || 2400));
    }
    async function fetchState(force = false, waitRefresh = false, targetEmail = null, forceLive = false) {
        const emKey = targetEmail ? String(targetEmail).toLowerCase() : null;
        if (force && emKey && inFlightByEmail[emKey]) return inFlightByEmail[emKey];
        if (force && !emKey && inFlightRefresh) return inFlightRefresh;
        const run = (async () => {
            lastF = Date.now(); let res = null;
            if (!state.accounts?.length && window.__AGY_INITIAL_STATE__?.accounts?.length) {
                state = window.__AGY_INITIAL_STATE__;
                render();
            }
            if (window.antigravityMultiAccount?.getState && !force) { try { res = await Promise.race([window.antigravityMultiAccount.getState(), new Promise((_, r) => setTimeout(() => r(0), 1000))]); } catch (_) {} }
            if (!res?.accounts?.length || force) {
                try {
                    const params = [];
                    if (force) params.push('refresh=1');
                    if (force && waitRefresh) params.push('wait=1');
                    if (force && forceLive) params.push('force=1');
                    if (emKey) params.push('email=' + encodeURIComponent(targetEmail));
                    const qs = params.length ? '?' + params.join('&') : '';
                    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
                    const tid = ac ? setTimeout(() => ac.abort(), waitRefresh ? 8500 : 6000) : null;
                    const r = await fetch(apiH() + "/api/multi-account/state" + qs, ac ? { signal: ac.signal } : undefined);
                    if (tid) clearTimeout(tid);
                    res = await r.json();
                    if (emKey) lastAccRefresh[emKey] = Date.now();
                } catch (_) {
                }
            }
            if (res?.accounts?.length) {
                const seen = new Set();
                res.accounts = res.accounts.filter(a => a?.email && !seen.has(a.email.toLowerCase()) && seen.add(a.email.toLowerCase()));
                state = res;
                const curAct = getActive();
                if (curAct?.email && curAct.email !== "Account") {
                    window.__antigravityActiveAccount = curAct;
                    window.__antigravitySyncQuotaToStore?.(curAct);
                }
                const ddOpen = document.getElementById("agy-acc-dd")?.classList.contains("open");
                if (ddOpen) {
                    updateOpenDropdownUI();
                } else if (Date.now() - lastTypingTs >= 800) {
                    render();
                }
            }
        })();
        if (force && emKey) {
            inFlightByEmail[emKey] = run;
            updateOpenDropdownUI();
            try { await run; } finally {
                if (inFlightByEmail[emKey] === run) delete inFlightByEmail[emKey];
                updateOpenDropdownUI();
            }
            return;
        }
        if (force) {
            inFlightRefresh = run;
            updateOpenDropdownUI();
            try { await run; } finally {
                if (inFlightRefresh === run) inFlightRefresh = null;
                updateOpenDropdownUI();
            }
            return;
        }
        await run;
    }
    function uiEl(tag, opts, children) {
        const node = document.createElement(tag);
        if (opts) {
            if (opts.id) node.id = opts.id;
            if (opts.className) node.className = opts.className;
            if (opts.style && node.style) node.style.cssText = opts.style;
            if (opts.text !== undefined) node.textContent = String(opts.text);
            if (opts.attrs && typeof node.setAttribute === 'function') {
                for (const [k, v] of Object.entries(opts.attrs)) {
                    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
                }
            }
        }
        if (Array.isArray(children) && typeof node.appendChild === 'function') {
            for (const c of children) {
                if (c === null || c === undefined || c === false) continue;
                node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            }
        }
        return node;
    }
    function buildTierBadgeEl(a) {
        if (!a) return null;
        const isBad = a.license_status === 'verify_required' || a.license_status === 'no_license' || a.license_status === 'auth_failed';
        if (isBad) return null;
        const tt = String(a.tier_type || a.tier || '');
        const plan = String(a.plan || '').toLowerCase();
        if (tt === 'Paid Pro') return uiEl('span', { className: 'agy-tier-badge-sm paid', text: 'Paid Pro' });
        if (tt === 'Free Pro' || tt.toLowerCase() === 'free' || plan.includes('free')) return null;
        if (tt === 'PRO' || tt === 'TEAMS_TIER_PRO') return uiEl('span', { className: 'agy-tier-badge-sm paid', text: 'Paid Pro' });
        return null;
    }
    function buildRefreshSvgEl(spinning, sm, title) {
        const cls = `${spinning ? 'agy-spin-icon' : 'agy-refresh-icon'}${sm ? ' sm' : ''}`;
        const children = [];
        if (typeof document.createElementNS === 'function') {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 -960 960 960');
            svg.setAttribute('width', sm ? '12' : '13');
            svg.setAttribute('height', sm ? '12' : '13');
            svg.setAttribute('fill', 'currentColor');
            svg.setAttribute('aria-hidden', 'true');
            const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            p.setAttribute('d', 'M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z');
            svg.appendChild(p);
            children.push(svg);
        }
        return uiEl('span', {
            className: cls,
            style: spinning ? 'margin-left:2px;' : '',
            attrs: title ? { title } : undefined,
        }, children);
    }
    function buildStatusBadgeEl(a) {
        if (!a) return null;
        const tip = String(a.license_message || a.refresh_error || '');
        if (a.license_status === 'verify_required') return uiEl('span', { className: 'agy-status-badge-sm tone-err', text: 'VERIFY', attrs: { title: tip || 'Verification Required' } });
        if (a.license_status === 'tos_violation') return uiEl('span', { className: 'agy-status-badge-sm tone-err', text: 'TOS DISABLED', attrs: { title: tip || 'TOS Violation — Submit Appeal' } });
        if (a.license_status === 'google_blocked') return uiEl('span', { className: 'agy-status-badge-sm tone-err', text: a.error_badge || 'BLOCKED', attrs: { title: tip || a.reason_code || 'Google Account Restricted' } });
        if (a.license_status === 'auth_failed') return uiEl('span', { className: 'agy-status-badge-sm tone-err', text: 'LOGGED OUT', attrs: { title: tip || 'Logged Out / Session Expired' } });
        if (a.license_status === 'no_license') return uiEl('span', { className: 'agy-status-badge-sm tone-warn', text: 'NO LIC', attrs: { title: tip || 'No License' } });
        if (a.license_status === 'exhausted') return uiEl('span', { className: 'agy-status-badge-sm tone-warn', text: 'LIMIT', attrs: { title: tip || 'Resource Exhausted' } });
        if (a.rate_limit_error) {
            const rlTip = `${a.rate_limit_error.model ? a.rate_limit_error.model + ': ' : ''}${a.rate_limit_error.message || 'HTTP 429 Rate Limited'}`;
            return uiEl('span', { className: 'agy-status-badge-sm tone-warn', text: '429', attrs: { title: rlTip } });
        }
        if (a.license_status === 'refresh_failed' || a.license_status === 'network_error' || a.license_status === 'forbidden_transient' || a.refresh_error) {
            return uiEl('span', { className: 'agy-status-badge-sm tone-warn', text: a.error_badge || 'ERR', attrs: { title: tip || 'Refresh Failed' } });
        }
        if (a.error_badge && a.license_status && a.license_status !== 'ok') {
            return uiEl('span', { className: 'agy-status-badge-sm tone-err', text: a.error_badge, attrs: { title: tip || a.reason_code || a.license_status } });
        }
        if (a.is_bypassed) {
            return uiEl('span', { className: 'agy-status-badge-sm tone-muted', text: 'Bypass', attrs: { title: 'Region Bypass Active' } });
        }
        return null;
    }
    function updateOpenDropdownUI() {
        try {
            const pill = document.getElementById("antigravity-account-pill");
            const dd = document.getElementById("agy-acc-dd");
            const fly = document.getElementById("agy-flyout");
            if (!pill || !dd || !dd.classList.contains("open")) return;
            const hdrRef = dd.querySelector?.("#agy-acc-refresh-all");
            if (hdrRef && typeof hdrRef.replaceChildren === 'function') {
                const isRef = Boolean(inFlightRefresh);
                hdrRef.classList?.toggle?.("is-spinning", isRef);
                hdrRef.setAttribute?.("title", isRef ? "Refreshing accounts..." : "Refresh all accounts quota & status");
                hdrRef.replaceChildren(buildRefreshSvgEl(isRef, true));
            }
            (dd || pill).querySelectorAll(".agy-acc-item").forEach(item => {
                const em = item.getAttribute("data-email");
                const a = state.accounts?.find(x => x.email?.toLowerCase() === em?.toLowerCase());
                if (!a) return;
                const isBad = a.license_status === 'verify_required' || a.license_status === 'tos_violation' || a.license_status === 'google_blocked' || a.license_status === 'no_license' || a.license_status === 'auth_failed';
                item.style.opacity = isBad ? '0.65' : '';
                const badgeSlot = item.querySelector(".agy-tier-slot");
                if (badgeSlot && typeof badgeSlot.replaceChildren === 'function') {
                    const bEl = buildTierBadgeEl(a);
                    const nextKey = bEl ? `${bEl.className}:${bEl.textContent}` : '';
                    if (badgeSlot.dataset.sig !== nextKey) {
                        badgeSlot.dataset.sig = nextKey;
                        badgeSlot.replaceChildren(...(bEl ? [bEl] : []));
                    }
                }
                const statusSlot = item.querySelector(".agy-status-slot");
                if (statusSlot && typeof statusSlot.replaceChildren === 'function') {
                    const sEl = buildStatusBadgeEl(a);
                    const nextSt = sEl ? `${sEl.className || ''}:${sEl.textContent}:${sEl.getAttribute('title') || ''}` : '';
                    if (statusSlot.dataset.sig !== nextSt) {
                        statusSlot.dataset.sig = nextSt;
                        statusSlot.replaceChildren(...(sEl ? [sEl] : []));
                    }
                }
            });
            if (fly && fly.classList.contains("visible") && fly.dataset.email) {
                const fa = state.accounts?.find(x => x.email?.toLowerCase() === fly.dataset.email.toLowerCase());
                if (fa) {
                    const fKey = fa.email.toLowerCase();
                    const isUpd = Boolean(inFlightByEmail[fKey] || inFlightRefresh);
                    window.__antigravityShowFlyout?.(fly, isUpd ? { ...fa, _isUpdating: true } : fa, dd, null);
                }
            }
        } catch (_) {}
    }
    function isAccBadForUi(a) {
        return Boolean(a && (a.license_status === 'verify_required' || a.license_status === 'tos_violation' || a.license_status === 'google_blocked' || a.license_status === 'no_license' || a.license_status === 'auth_failed' || a.license_status === 'exhausted'));
    }
    function getActive() {
        if (bootLockedEmail && bootLockedCid === cascadeId) {
            const locked = state.accounts?.find(a => a.email && a.email.toLowerCase() === bootLockedEmail.toLowerCase());
            if (locked && !isAccBadForUi(locked)) return locked;
        }
        const b = state.bindings?.[cascadeId], em = (typeof b === "object" ? b?.email : b), d = state.active_default || state.bindings?.__active_account;
        const boundAcc = em ? state.accounts?.find(a => a.email && a.email.toLowerCase() === em.toLowerCase()) : null;
        if (boundAcc && !isAccBadForUi(boundAcc)) return boundAcc;
        return state.accounts?.find(a => a.email && a.email.toLowerCase() === d?.toLowerCase()) || state.accounts?.[0] || { email: "Account" };
    }
    async function doLogout(em) {
        if (!em || !confirm(`Log out and remove ${em}?`)) return;
        try { if (window.antigravityMultiAccount?.removeAccount) await window.antigravityMultiAccount.removeAccount(em); } catch (_) {}
        try { await fetch(apiH() + "/api/multi-account/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: em }) }); } catch (_) {}
        state.accounts = (state.accounts || []).filter(x => x.email !== em);
        document.getElementById("agy-acc-dd")?.classList.remove("open"); document.getElementById("agy-flyout")?.classList.remove("visible");
        render(); toast(`✓ Logged out ${em.split("@")[0]}`);
    }
    function updateDdPos() {
        const btn = document.getElementById("agy-acc-btn"), dd = document.getElementById("agy-acc-dd"), fly = document.getElementById("agy-flyout");
        if (!btn || !dd || !dd.classList.contains("open")) return;
        const b = btn.getBoundingClientRect();
        if (!b.width || !b.height || b.top < 0 || b.bottom > window.innerHeight) { dd.classList.remove("open"); fly?.classList.remove("visible"); return; }
        const w = b.left + 296 > window.innerWidth;
        dd.style.bottom = b.top >= 260 ? (window.innerHeight - b.top + 6) + "px" : "auto";
        dd.style.top = b.top < 260 ? (b.bottom + 6) + "px" : "auto";
        dd.style.left = w ? "auto" : b.left + "px"; dd.style.right = w ? (window.innerWidth - b.right) + "px" : "auto";
    }
    function buildAccItemNodes(accounts, activeEmail) {
        const list = accounts || [];
        return list.map((a) => {
            const em = String(a?.email || '');
            const isSel = em.toLowerCase() === String(activeEmail || '').toLowerCase();
            const isPrim = !!a?.is_primary;
            const isBad = a?.license_status === 'verify_required' || a?.license_status === 'tos_violation' || a?.license_status === 'google_blocked' || a?.license_status === 'no_license' || a?.license_status === 'auth_failed';
            const tierEl = buildTierBadgeEl(a);
            const statusEl = buildStatusBadgeEl(a);
            return uiEl('div', {
                className: `agy-acc-item ${isSel ? 'selected' : ''}`,
                style: isBad ? 'opacity:0.65;' : '',
                attrs: { 'data-email': em, title: em },
            }, [
                uiEl('div', { className: 'agy-acc-item-left' }, [
                    uiEl('span', { className: 'agy-drag-handle', text: '⋮⋮', attrs: { title: 'Drag to reorder' } }),
                    uiEl('div', { className: 'agy-acc-avatar-sm', text: (em || 'G')[0].toUpperCase() }),
                    uiEl('div', { className: 'agy-acc-text-col' }, [
                        uiEl('span', { className: 'agy-acc-email-text', text: em.split('@')[0] }),
                        isPrim ? uiEl('span', { style: 'color:#eab308;font-size:11px;flex-shrink:0;', text: '★', attrs: { title: 'Primary Account' } }) : null,
                        uiEl('span', { className: 'agy-tier-slot' }, tierEl ? [tierEl] : []),
                        uiEl('span', { className: 'agy-status-slot' }, statusEl ? [statusEl] : []),
                    ]),
                ]),
                uiEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-shrink:0;' }, [
                    isSel ? uiEl('span', { style: 'color:#3b82f6;font-size:12px;font-weight:bold;', text: '✓' }) : null,
                    uiEl('span', { className: 'agy-view-usage-link', text: '›', attrs: { 'data-email': em, title: 'View details and usage' } }),
                ]),
            ]);
        });
    }
    function buildChevronSvg() {
        if (typeof document.createElementNS !== 'function') return null;
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('width', '14');
        svg.setAttribute('height', '14');
        svg.setAttribute('viewBox', '0 -960 960 960');
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('class', 'shrink-0');
        svg.setAttribute('aria-hidden', 'true');
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', 'M480-357.85L253.85-584L296-626.15l184,184l184-184L706.15-584L480-357.85Z');
        svg.appendChild(p);
        return svg;
    }
    async function persistAccountOrder(emails) {
        try {
            if (window.antigravityMultiAccount?.reorder) {
                await window.antigravityMultiAccount.reorder(emails);
                return;
            }
        } catch (_) {}
        try {
            await fetch(apiH() + "/api/multi-account/reorder", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ order: emails })
            });
        } catch (_) {}
    }
    function render() {
        try {
            const targetInfo = window.__antigravityFindTarget ? window.__antigravityFindTarget() : null; if (!targetInfo?.target) return;
            const newCid = window.__antigravityDetectCascadeId ? window.__antigravityDetectCascadeId(targetInfo.target) : "default";
            let switchedChatAccount = false;
            const hasAccountsLoaded = Array.isArray(state.accounts) && state.accounts.length > 0;
            const needsInitialBoot = Boolean(!hasBootHydrated && hasAccountsLoaded);
            if (cascadeId !== newCid || needsInitialBoot) {
                isRestoring = true;
                const prevCid = cascadeId;
                cascadeId = newCid;
                const isBootHydration = !hasBootHydrated && hasAccountsLoaded;
                if (hasAccountsLoaded) hasBootHydrated = true;
                if (isRealDraftId(prevCid) && newCid && !isDraftId(newCid) && state.bindings?.[prevCid] && !hasBoundEmailForCid(newCid)) {
                    const em = typeof state.bindings[prevCid] === "object" ? state.bindings[prevCid].email : state.bindings[prevCid];
                    const mod = (typeof state.bindings[prevCid] === "object" ? state.bindings[prevCid].model : null) || lastSavedModels[prevCid] || '';
                    delete state.bindings[prevCid];
                    const hasConcreteEmail = Boolean(em && em !== "Account" && em !== "Primary (Native)" && em.includes("@"));
                    if (hasConcreteEmail) {
                        state.bindings[newCid] = { email: em, model: mod };
                        lastActiveEmail = em;
                    } else if (mod) {
                        state.bindings[newCid] = { model: mod };
                    }
                    if (mod) lastSavedModels[newCid] = mod;
                    if (hasConcreteEmail || mod) {
                        void fetch(apiH() + "/api/multi-account/bind", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cascadeId: newCid, email: hasConcreteEmail ? em : '', model: mod }) });
                    }
                    void handleChatModelRestoration(newCid);
                } else {
                    const b = state.bindings?.[newCid];
                    const chatBoundEmail = (typeof b === "object" ? b?.email : b);
                    const activeDef = state.active_default || state.bindings?.__active_account || '';
                    const activeAccObj = activeDef ? state.accounts?.find(a => a.email && a.email.toLowerCase() === activeDef.toLowerCase()) : null;
                    const boundAccObj = chatBoundEmail ? state.accounts?.find(a => a.email && a.email.toLowerCase() === chatBoundEmail.toLowerCase()) : null;
                    const isBadAcc = (a) => Boolean(a && (a.license_status === 'verify_required' || a.license_status === 'tos_violation' || a.license_status === 'google_blocked' || a.license_status === 'no_license' || a.license_status === 'auth_failed' || a.license_status === 'exhausted'));
                    const hasHealthyBound = Boolean(!isDraftId(newCid) && chatBoundEmail && chatBoundEmail !== "Account" && boundAccObj && !isBadAcc(boundAccObj));
                    const em = hasHealthyBound
                        ? boundAccObj.email
                        : ((isBootHydration && activeAccObj && !isBadAcc(activeAccObj))
                            ? activeAccObj.email
                            : getActive()?.email);
                    if (isBootHydration && !hasHealthyBound && em && activeAccObj && em.toLowerCase() === activeAccObj.email.toLowerCase()) {
                        bootLockedEmail = em;
                        bootLockedCid = newCid;
                    } else {
                        bootLockedEmail = null;
                        bootLockedCid = null;
                    }
                    const mod = (typeof b === "object" ? b?.model : null) || lastSavedModels[newCid] || '';
                    if (em && em !== "Account") {
                        const accountChanged = Boolean(lastActiveEmail && em.toLowerCase() !== lastActiveEmail.toLowerCase());
                        lastActiveEmail = em;
                        switchedChatAccount = !isBootHydration;
                        if (isBootHydration) {
                            const cfgs = window.__antigravityAvailableConfigs || [];
                            if (!cfgs.length || cfgs.length < 15 || cfgs.some(c => c?.disabled)) {
                                try { window.__antigravityRefreshModels?.(); } catch (_) {}
                            }
                            void handleChatModelRestoration(newCid);
                        } else {
                            fetch(apiH() + "/api/multi-account/set-active", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cascadeId: newCid, email: em, model: mod }) })
                                .then(() => {
                                    if (accountChanged) notifyAccountSwitch(em, newCid, 'chat-switch');
                                    else {
                                        const cfgs = window.__antigravityAvailableConfigs || [];
                                        if (!cfgs.length || cfgs.length < 15 || cfgs.some(c => c?.disabled)) {
                                            try { window.__antigravityRefreshModels?.(); } catch (_) {}
                                        }
                                    }
                                    void handleChatModelRestoration(newCid);
                                })
                                .catch(() => {
                                    void handleChatModelRestoration(newCid);
                                });
                        }
                    } else {
                        void handleChatModelRestoration(newCid);
                    }
                }
            }
            const { target, insertAfter, floating } = targetInfo, active = getActive();
            if (active?.email && active.email !== "Account") {
                window.__antigravityActiveAccount = active;
                window.__antigravitySyncQuotaToStore?.(active);
            }
            const isWinFocused = typeof document.hasFocus !== "function" || document.hasFocus();
            if (!switchedChatAccount && isWinFocused && active?.email && active.email !== "Account") {
                if (!lastActiveEmail) {
                    lastActiveEmail = active.email;
                } else if (active.email.toLowerCase() !== lastActiveEmail.toLowerCase()) {
                    const em = active.email;
                    lastActiveEmail = em;
                    fetch(apiH() + "/api/multi-account/set-active", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cascadeId, email: em }) })
                        .then(() => notifyAccountSwitch(em, cascadeId, 'binding-sync'))
                        .catch(() => {});
                }
            }
            let pill = document.getElementById("antigravity-account-pill");
            if (!pill || pill.parentElement !== target) {
                if (pill) pill.remove(); pill = document.createElement("div"); pill.id = "antigravity-account-pill";
                (insertAfter?.nextSibling && insertAfter.parentElement === target) ? target.insertBefore(pill, insertAfter.nextSibling) : target.appendChild(pill);
            }
            pill.className = "agy-acc-pill-container" + (floating ? " floating" : "");
            const handle = (active.email && active.email !== "Account") ? active.email.split("@")[0] : (state.accounts?.length ? "Account" : "Add Account");
            const ddOld = (typeof document.getElementById === 'function' ? document.getElementById("agy-acc-dd") : null) || pill.querySelector("#agy-acc-dd");
            if (ddOld?.classList.contains("open") && pill.dataset.email === active.email && pill.dataset.cid === cascadeId) return;
            const accountsSig = (state.accounts || []).map(a => `${a.email || ''}:${a.is_primary ? 1 : 0}:${a.license_status || ''}:${a.error_badge || ''}:${a.tier_type || a.tier || ''}:${a.rate_limit_error?.at || ''}`).join('|');
            const renderSig = `${active.email || ''}|${cascadeId}|${floating ? 1 : 0}|${accountsSig}`;
            if (pill.dataset.renderSig === renderSig && (pill.childElementCount > 0 || pill.dataset.rendered === '1')) return;
            pill.dataset.email = active.email; pill.dataset.cid = cascadeId; pill.dataset.renderSig = renderSig; pill.dataset.rendered = '1';
            if (typeof pill.replaceChildren === 'function') {
                const btnEl = uiEl('button', {
                    id: 'agy-acc-btn',
                    className: 'agy-acc-pill-btn flex cursor-pointer items-center h-7 gap-1 rounded-full pl-2 pr-1 text-xs text-secondary-foreground select-none outline-none hover:bg-secondary transition-colors',
                    attrs: { type: 'button', title: active.email || 'Account' },
                }, [
                    uiEl('span', { className: 'truncate max-w-[130px] font-medium', text: handle }),
                    buildChevronSvg(),
                ]);
                const ddEl = uiEl('div', { id: 'agy-acc-dd', className: 'agy-acc-dropdown' }, [
                    uiEl('div', { className: 'agy-acc-header' }, [
                        uiEl('span', { text: 'Google Accounts' }),
                        uiEl('button', {
                            id: 'agy-acc-refresh-all',
                            className: `agy-acc-header-refresh-btn${inFlightRefresh ? ' is-spinning' : ''}`,
                            attrs: {
                                type: 'button',
                                title: inFlightRefresh ? 'Refreshing accounts...' : 'Refresh all accounts quota & status',
                                'aria-label': 'Refresh all accounts',
                            },
                        }, [buildRefreshSvgEl(Boolean(inFlightRefresh), true)]),
                    ]),
                    uiEl('div', { className: 'agy-acc-list' }, buildAccItemNodes(state.accounts, active.email)),
                    uiEl('div', { className: 'agy-acc-footer' }, [
                        uiEl('button', { id: 'agy-acc-add', className: 'agy-acc-btn-action', text: '+ Add Account', attrs: { type: 'button', title: 'Add another Google account' } }),
                        uiEl('span', { className: 'agy-acc-footer-sep' }),
                        uiEl('button', { id: 'agy-acc-proxy', className: 'agy-acc-btn-action', attrs: { type: 'button', title: 'Proxy / SOCKS5 Settings' } }, [
                            uiEl('span', { id: 'agy-proxy-pill-dot', style: 'display:inline-block;width:6px;height:6px;border-radius:50%;background:#10b981;vertical-align:middle;flex-shrink:0;' }),
                            'Proxy',
                        ]),
                    ]),
                    uiEl('div', { id: 'agy-flyout', className: 'agy-usage-flyout' }),
                ]);
                if (typeof document.body?.appendChild === 'function') {
                    pill.replaceChildren(...[btnEl].filter(Boolean));
                    const existingDd = typeof document.getElementById === 'function' ? document.getElementById('agy-acc-dd') : null;
                    if (existingDd && typeof existingDd.replaceWith === 'function') existingDd.replaceWith(ddEl);
                    else document.body.appendChild(ddEl);
                } else {
                    pill.replaceChildren(...[btnEl, ddEl].filter(Boolean));
                }
                if (_switchChipText && typeof document.body?.appendChild === 'function') {
                    let chip = document.getElementById('agy-switch-chip');
                    if (!chip) {
                        chip = document.createElement('span');
                        chip.id = 'agy-switch-chip';
                        chip.className = 'agy-switch-chip';
                        document.body.appendChild(chip);
                    }
                    chip.textContent = _switchChipText;
                    chip.title = _switchChipText;
                    positionAbovePromptInput(chip, 12);
                }
            }
            const btn = document.getElementById("agy-acc-btn"), dd = document.getElementById("agy-acc-dd"), fly = document.getElementById("agy-flyout");
            if (btn && dd) btn.onclick = (e) => { e.stopPropagation(); if (!dd.classList.toggle("open")) return fly?.classList.remove("visible"); updateDdPos(); };
            let hTimer = null, dragEmail = null;
            if (fly) fly.onclick = async (e) => {
                const rf = e.target.closest(".agy-flyout-refresh-btn");
                if (rf) {
                    e.stopPropagation();
                    e.preventDefault();
                    const rem = rf.getAttribute("data-email");
                    if (rem) {
                        delete lastAccRefresh[rem.toLowerCase()];
                        if (hTimer) clearTimeout(hTimer);
                        const curAcc = state.accounts?.find(x => x.email?.toLowerCase() === rem.toLowerCase());
                        if (curAcc) window.__antigravityShowFlyout?.(fly, { ...curAcc, _isUpdating: true }, dd, null);
                        await fetchState(true, true, rem, true);
                        const updatedAcc = state.accounts?.find(x => x.email?.toLowerCase() === rem.toLowerCase());
                        if (fly.classList.contains("visible") && updatedAcc) {
                            window.__antigravityShowFlyout?.(fly, updatedAcc, dd, null);
                        }
                        toast(`✓ Refreshed ${rem.split("@")[0]}`);
                    }
                    return;
                }
                const cpe = e.target.closest(".agy-flyout-copy-email");
                if (cpe) {
                    e.stopPropagation();
                    const emVal = cpe.getAttribute("data-email");
                    if (emVal) {
                        const ok = await copyTextToClipboard(emVal);
                        toast(ok ? `✓ Copied ${emVal}` : emVal);
                    }
                    return;
                }
                const cp = e.target.closest(".agy-flyout-copy-url");
                if (cp) {
                    e.stopPropagation();
                    const u = cp.getAttribute("data-url");
                    if (u) {
                        try { await navigator.clipboard?.writeText(u); toast("✓ Verification link copied"); } catch (_) { toast(u); }
                    }
                    return;
                }
                const vl = e.target.closest(".agy-flyout-verify-link");
                if (vl) {
                    e.stopPropagation();
                    const u = vl.getAttribute("data-url") || vl.getAttribute("href");
                    if (u && /^https:\/\//i.test(u)) { try { window.open(u, "_blank", "noopener,noreferrer"); } catch (_) {} }
                    return;
                }
                const lb = e.target.closest(".agy-flyout-logout-btn");
                if (lb) { e.stopPropagation(); doLogout(lb.getAttribute("data-email")); return; }
                const pb = e.target.closest(".agy-flyout-primary-btn");
                if (pb) {
                    e.stopPropagation();
                    const pem = pb.getAttribute("data-email");
                    if (pem) {
                        try {
                            if (window.antigravityMultiAccount?.setPrimary) await window.antigravityMultiAccount.setPrimary(pem);
                            else await fetch(apiH() + "/api/multi-account/set-primary", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: pem }) });
                        } catch (_) {}
                        window.dispatchEvent(new CustomEvent('antigravity:account-switched', {
                            detail: { email: pem, account: (state.accounts || []).find(a => a.email?.toLowerCase() === pem.toLowerCase()) || null }
                        }));
                        try { if (window.__antigravityRefreshModels && !window.__antigravityMountInit) void window.__antigravityRefreshModels(); } catch (_) {}
                        toast(`✓ Set ${pem.split("@")[0]} as Primary!`);
                        await fetchState(true, true, null, true);
                    }
                }
            };
            const applyOrderUpdate = (nextAccounts) => {
                state.accounts = nextAccounts;
                const nextSig = (state.accounts || []).map(a => `${a.email || ''}:${a.is_primary ? 1 : 0}:${a.license_status || ''}:${a.tier_type || a.tier || ''}:${a.rate_limit_error?.at || ''}`).join('|');
                pill.dataset.renderSig = `${active.email || ''}|${cascadeId}|${floating ? 1 : 0}|${nextSig}`;
                const listEl = dd?.querySelector(".agy-acc-list");
                if (listEl && typeof listEl.replaceChildren === 'function') {
                    listEl.replaceChildren(...buildAccItemNodes(state.accounts, getActive()?.email));
                    bindAccountItems();
                }
                void persistAccountOrder((state.accounts || []).map(a => a.email).filter(Boolean));
            };
            const bindAccountItems = () => {
                (dd || pill).querySelectorAll(".agy-acc-item").forEach(item => {
                    const em = item.getAttribute("data-email");
                    const showFly = (forceClick = false) => {
                        if (hTimer) clearTimeout(hTimer);
                        if (fly) fly.dataset.email = em || '';
                        const a = state.accounts?.find(x => x.email === em);
                        const emKey = (em || '').toLowerCase();
                        const shouldRefresh = Boolean(emKey && (forceClick || !lastAccRefresh[emKey] || Date.now() - lastAccRefresh[emKey] >= HOVER_REFRESH_COOLDOWN_MS));
                        const isUpd = Boolean(shouldRefresh || (emKey && inFlightByEmail[emKey]) || inFlightRefresh);
                        window.__antigravityShowFlyout?.(fly, (a && isUpd) ? { ...a, _isUpdating: true } : a, dd, item);
                        if (shouldRefresh) {
                            void fetchState(true, true, em, forceClick);
                        }
                    };
                    item.onmouseenter = () => { if (!dragEmail) showFly(false); };
                    item.onmouseleave = () => { hTimer = setTimeout(() => fly?.classList.remove("visible"), 350); };
                    item.querySelector(".agy-view-usage-link")?.addEventListener("click", (e) => { e.stopPropagation(); if (hTimer) clearTimeout(hTimer); if (em) delete lastAccRefresh[em.toLowerCase()]; showFly(true); });
                    item.addEventListener("dragstart", (e) => { e.preventDefault(); e.stopPropagation(); });
                    item.addEventListener("pointerdown", (e) => {
                        if (e.button !== 0 || e.target.closest(".agy-view-usage-link, .agy-usage-flyout")) return;
                        if ((state.accounts || []).length < 2) return;
                        const onHandle = Boolean(e.target.closest(".agy-drag-handle"));
                        const threshold = onHandle ? 2 : 5;
                        const startY = e.clientY;
                        let activeDrag = false;
                        let targetEm = null;
                        let insertAbove = true;
                        const listEl = dd?.querySelector(".agy-acc-list");
                        const clearDropMarks = () => {
                            (dd || pill).querySelectorAll(".agy-acc-item").forEach(el => el.classList.remove("agy-dragging", "agy-drop-above", "agy-drop-below"));
                            listEl?.classList.remove("agy-list-dragging");
                        };
                        const onMove = (mv) => {
                            const dy = Math.abs(mv.clientY - startY);
                            if (!activeDrag) {
                                if (dy < threshold) return;
                                activeDrag = true;
                                dragEmail = em;
                                fly?.classList.remove("visible");
                                item.classList.add("agy-dragging");
                                listEl?.classList.add("agy-list-dragging");
                            }
                            mv.preventDefault();
                            mv.stopPropagation();
                            const rows = Array.from((dd || pill).querySelectorAll(".agy-acc-item"));
                            targetEm = null;
                            rows.forEach(el => el.classList.remove("agy-drop-above", "agy-drop-below"));
                            for (const row of rows) {
                                const r = row.getBoundingClientRect();
                                if (mv.clientY >= r.top && mv.clientY <= r.bottom) {
                                    const rowEm = row.getAttribute("data-email");
                                    if (rowEm && rowEm.toLowerCase() !== em?.toLowerCase()) {
                                        targetEm = rowEm;
                                        insertAbove = (mv.clientY - r.top) < (r.height / 2);
                                        row.classList.toggle("agy-drop-above", insertAbove);
                                        row.classList.toggle("agy-drop-below", !insertAbove);
                                    }
                                    break;
                                }
                            }
                        };
                        const cleanup = () => {
                            window.removeEventListener("pointermove", onMove, true);
                            window.removeEventListener("pointerup", onUp, true);
                            window.removeEventListener("pointercancel", onCancel, true);
                        };
                        const onCancel = () => {
                            cleanup();
                            if (activeDrag) lastDragEndTs = Date.now();
                            dragEmail = null;
                            clearDropMarks();
                        };
                        const onUp = (up) => {
                            cleanup();
                            const wasDrag = activeDrag;
                            const dropTarget = targetEm;
                            const dropAbove = insertAbove;
                            const srcEm = dragEmail;
                            dragEmail = null;
                            clearDropMarks();
                            if (!wasDrag) return;
                            up.preventDefault();
                            up.stopPropagation();
                            lastDragEndTs = Date.now();
                            if (!srcEm || !dropTarget || srcEm.toLowerCase() === dropTarget.toLowerCase()) return;
                            const list = [...(state.accounts || [])];
                            const fromIdx = list.findIndex(x => x.email?.toLowerCase() === srcEm.toLowerCase());
                            if (fromIdx < 0) return;
                            const [moved] = list.splice(fromIdx, 1);
                            let toIdx = list.findIndex(x => x.email?.toLowerCase() === dropTarget.toLowerCase());
                            if (toIdx < 0) toIdx = list.length;
                            else if (!dropAbove) toIdx += 1;
                            list.splice(toIdx, 0, moved);
                            applyOrderUpdate(list);
                        };
                        window.addEventListener("pointermove", onMove, true);
                        window.addEventListener("pointerup", onUp, true);
                        window.addEventListener("pointercancel", onCancel, true);
                    });
                    item.onclick = async (e) => {
                        if (Date.now() - lastDragEndTs < 250) { e.stopPropagation(); e.preventDefault(); return; }
                        if (e.target.closest(".agy-view-usage-link, .agy-usage-flyout, .agy-drag-handle")) return; e.stopPropagation();
                        if (em) {
                            let bindRes = null;
                            const b = state.bindings?.[cascadeId];
                            const curMod = (typeof b === "object" ? b?.model : null) || lastSavedModels[cascadeId] || '';
                            const isDraftTarget = isDraftId(cascadeId);
                            const runningNow = isPromptCurrentlyRunning();
                            try {
                                const payload = { cascadeId, email: em, model: curMod, rememberDefault: true };
                                if (isDraftTarget) payload.active = true;
                                const r = await fetch(apiH() + "/api/multi-account/bind", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
                                bindRes = await r.json();
                            } catch (_) {}
                            if (bindRes && bindRes.skipped && bindRes.unhealthy) {
                                toast(`⚠ ${em.split("@")[0]}: ${bindRes.reason || 'unhealthy'} (auto-routing kept)`);
                                await fetchState();
                            } else {
                                try { if (window.antigravityMultiAccount) await Promise.race([window.antigravityMultiAccount.bindCascade?.(cascadeId, em), new Promise(r => setTimeout(r, 200))]); } catch (_) {}
                                if (!state.bindings) state.bindings = {};
                                state.bindings[cascadeId] = { email: em, model: curMod };
                                if (isDraftTarget || (bindRes?.active_default && !bindRes?.active_default_skipped)) {
                                    const nextDef = bindRes?.active_default || em;
                                    state.active_default = nextDef;
                                    state.bindings.__active_account = nextDef;
                                }
                                bootLockedEmail = null; bootLockedCid = null;
                                lastActiveEmail = em;
                                const cachedTarget = (state.accounts || []).find(a => a.email?.toLowerCase() === em.toLowerCase()) || null;
                                const bindAcc = bindRes?.account && bindRes.account.email?.toLowerCase() === em.toLowerCase() ? bindRes.account : null;
                                const targetAcc = (bindAcc && (bindAcc.quotas?.length || !cachedTarget?.quotas?.length)) ? bindAcc : (cachedTarget || bindAcc);
                                if (bindAcc && Array.isArray(state.accounts)) {
                                    const idx = state.accounts.findIndex(a => a.email?.toLowerCase() === em.toLowerCase());
                                    if (idx >= 0 && bindAcc.quotas?.length) state.accounts[idx] = { ...state.accounts[idx], ...bindAcc };
                                }
                                window.dispatchEvent(new CustomEvent('antigravity:account-switched', { detail: { email: em, cascadeId, account: targetAcc, force: true } }));
                                try { if (window.__antigravityRefreshModels && !window.__antigravityMountInit) void window.__antigravityRefreshModels({ email: em, cascadeId, account: targetAcc, force: true }); } catch (_) {}
                                _switchChipText = '';
                                if (_switchChipTimer) { clearTimeout(_switchChipTimer); _switchChipTimer = null; }
                                document.getElementById('agy-switch-chip')?.remove();
                                render();
                                toast(runningNow ? `Switched to ${em} (next request)` : `Switched to ${em}`, 3200);
                                if (!runningNow) {
                                    setTimeout(() => {
                                        void handleChatModelRestoration(cascadeId);
                                    }, 250);
                                }
                            }
                        }
                        dd.classList.remove("open"); fly?.classList.remove("visible");
                    };
                });
            };
            bindAccountItems();
            if (fly) { fly.onmouseenter = () => { if (hTimer) clearTimeout(hTimer); }; fly.onmouseleave = () => { hTimer = setTimeout(() => fly?.classList.remove("visible"), 350); }; }
            function openRemoteOAuthRelayModal(initRes, prevCount) {
                document.getElementById('agy-remote-oauth-backdrop')?.remove();
                const backdrop = document.createElement('div');
                backdrop.id = 'agy-remote-oauth-backdrop';
                backdrop.style.cssText = 'position:fixed;inset:0;z-index:2147483642;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;';
                const card = document.createElement('div');
                card.style.cssText = 'width:480px;max-width:95vw;background:#18181b;color:#f4f4f5;border:1px solid rgba(255,255,255,0.16);border-radius:12px;padding:16px;box-shadow:0 20px 50px rgba(0,0,0,0.55);font:12.5px/1.45 system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;gap:10px;';

                const hdr = document.createElement('div');
                hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;';
                const hTitle = document.createElement('span');
                hTitle.style.cssText = 'font-weight:700;font-size:14px;';
                hTitle.textContent = 'Add Google Account (Paste Redirect URL)';
                const xBtn = document.createElement('button');
                xBtn.type = 'button';
                xBtn.textContent = '✕';
                xBtn.style.cssText = 'border:none;background:transparent;color:#a1a1aa;font-size:15px;cursor:pointer;';
                hdr.appendChild(hTitle);
                hdr.appendChild(xBtn);
                card.appendChild(hdr);

                const desc = document.createElement('div');
                desc.style.cssText = 'font-size:11.5px;color:#cbd5e1;';
                desc.textContent = `1. Sign in with Google below. Google will redirect to http://127.0.0.1:${initRes.redirectPort}/callback?... (page will fail to load remotely). Copy that full URL from your browser address bar and paste it here:`;
                card.appendChild(desc);

                const btnRow = document.createElement('div');
                btnRow.style.cssText = 'display:flex;gap:8px;align-items:center;';
                const openLink = document.createElement('a');
                openLink.href = initRes.authUrl;
                openLink.target = '_blank';
                openLink.rel = 'noopener noreferrer';
                openLink.textContent = '1. Open Google Sign-In';
                openLink.style.cssText = 'flex:1;text-align:center;padding:7px 10px;border-radius:7px;background:#2563eb;color:#ffffff;font-weight:600;text-decoration:none;font-size:12px;';
                const copyAuthBtn = document.createElement('button');
                copyAuthBtn.type = 'button';
                copyAuthBtn.textContent = 'Copy Link';
                copyAuthBtn.style.cssText = 'padding:7px 10px;border-radius:7px;border:1px solid rgba(255,255,255,0.18);background:transparent;color:#f4f4f5;font-size:12px;cursor:pointer;';
                copyAuthBtn.addEventListener('click', async () => {
                    try { await navigator.clipboard.writeText(initRes.authUrl); copyAuthBtn.textContent = 'Copied!'; } catch (_) {}
                });
                btnRow.appendChild(openLink);
                btnRow.appendChild(copyAuthBtn);
                card.appendChild(btnRow);

                const inp = document.createElement('input');
                inp.type = 'text';
                inp.placeholder = `Paste http://127.0.0.1:${initRes.redirectPort}/callback?state=...&code=...`;
                inp.style.cssText = 'width:100%;box-sizing:border-box;padding:8px 10px;border-radius:7px;border:1px solid rgba(255,255,255,0.2);background:#27272a;color:#f4f4f5;font-size:11.5px;font-family:monospace;';
                card.appendChild(inp);

                const msg = document.createElement('div');
                msg.style.cssText = 'font-size:11.5px;min-height:16px;color:#fbbf24;';
                card.appendChild(msg);

                const subBtn = document.createElement('button');
                subBtn.type = 'button';
                subBtn.textContent = '2. Complete Sign-In';
                subBtn.style.cssText = 'padding:8px 12px;border-radius:7px;border:none;background:#16a34a;color:#ffffff;font-weight:600;font-size:12px;cursor:pointer;';
                card.appendChild(subBtn);

                backdrop.appendChild(card);
                document.body.appendChild(backdrop);

                let statusTimer = null;
                const closeModal = () => {
                    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
                    backdrop.remove();
                };
                xBtn.addEventListener('click', closeModal);
                backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) closeModal(); });

                subBtn.addEventListener('click', async () => {
                    const val = inp.value.trim();
                    if (!val || (!/^https?:\/\//i.test(val) && !val.startsWith('?'))) {
                        msg.style.color = '#f87171';
                        msg.textContent = 'Paste the redirected http://127.0.0.1:... callback URL first.';
                        return;
                    }
                    subBtn.disabled = true;
                    msg.style.color = '#94a3b8';
                    msg.textContent = 'Exchanging OAuth code...';
                    try {
                        const r = await fetch(apiH() + '/api/multi-account/login-complete', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ sessionId: initRes.sessionId, callbackInput: val }),
                        });
                        const j = await r.json();
                        if (j && j.ok) {
                            closeModal();
                            await fetchState(true, true);
                            toast(`✓ Account added: ${j.email}`);
                        } else {
                            msg.style.color = '#f87171';
                            msg.textContent = j?.error || 'OAuth verification failed.';
                        }
                    } catch (_) {
                        msg.style.color = '#f87171';
                        msg.textContent = 'Failed to reach server.';
                    } finally {
                        subBtn.disabled = false;
                    }
                });

                let ticks = 0;
                statusTimer = setInterval(async () => {
                    ticks += 1;
                    if (ticks > 90) { closeModal(); return; }
                    try {
                        const sr = await fetch(apiH() + `/api/multi-account/login-status?sessionId=${encodeURIComponent(initRes.sessionId)}`);
                        if (!sr.ok) return;
                        const sj = await sr.json();
                        if (sj.status === 'success') {
                            closeModal();
                            await fetchState(true, true);
                            toast(`✓ Account added: ${sj.email}`);
                        } else if (sj.status === 'expired') {
                            msg.style.color = '#f87171';
                            msg.textContent = 'Login session expired. Reopen "+ Add Account".';
                            if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
                        }
                    } catch (_) {}
                }, 2000);
            }

            async function copyTextToClipboard(text) {
                if (!text) return false;
                try {
                    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                        await navigator.clipboard.writeText(String(text));
                        return true;
                    }
                } catch (_) {}
                try {
                    const ta = document.createElement('textarea');
                    ta.value = String(text);
                    ta.setAttribute('readonly', '');
                    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
                    document.body.appendChild(ta);
                    ta.select();
                    const ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
                    ta.remove();
                    return ok;
                } catch (_) {
                    return false;
                }
            }

            let _loginClickLockUntil = 0;
            document.getElementById("agy-acc-add")?.addEventListener("click", async (e) => {
                e.stopPropagation();
                if (Date.now() < _loginClickLockUntil) return;
                _loginClickLockUntil = Date.now() + 2000;
                toast("Preparing sign-in link...");
                let launched = false;
                let loginRes = null;
                const gwCfg = typeof window !== 'undefined' ? window.__AGY_SHARE_GATEWAY_CONFIG__ : null;
                const isHttpProto = typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:');
                const hostName = (typeof location !== 'undefined' && location.hostname) ? String(location.hostname).toLowerCase() : '';
                const isLoopbackHost = !hostName || hostName === '127.0.0.1' || hostName === 'localhost' || hostName === '::1' || hostName === '[::1]';
                const isRemote = Boolean(gwCfg) && (Boolean(gwCfg.isRemoteClient) || (isHttpProto && !isLoopbackHost));
                try {
                    const res = await fetch(apiH() + "/api/multi-account/login", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ remote: isRemote, copyUrl: true }),
                    });
                    if (res.ok) {
                        launched = true;
                        try { loginRes = await res.json(); } catch (_) {}
                    }
                } catch (_) {}
                if ((!launched || !loginRes?.authUrl) && window.antigravityMultiAccount?.startLogin) {
                    try {
                        const ipcRes = await window.antigravityMultiAccount.startLogin({ remote: isRemote, copyUrl: true });
                        if (ipcRes) {
                            launched = true;
                            if (typeof ipcRes === 'object') loginRes = ipcRes;
                        }
                    } catch (_) {}
                }
                if (!launched) {
                    alert("Could not start login automatically. Please run:\nmanage-antigravity.sh multi-account login");
                    return;
                }
                const authUrl = loginRes && loginRes.authUrl ? String(loginRes.authUrl) : '';
                let copied = Boolean(loginRes && loginRes.clipboardCopied);
                if (authUrl) {
                    const browserCopied = await copyTextToClipboard(authUrl);
                    copied = browserCopied || copied;
                }
                if (isRemote && loginRes && loginRes.remote && authUrl && loginRes.sessionId) {
                    toast(copied ? "✓ Login link copied to clipboard — paste redirect URL after sign-in" : "Sign-in link ready — paste redirect URL after sign-in");
                    const prevCount = (state.accounts || []).length;
                    openRemoteOAuthRelayModal(loginRes, prevCount);
                    return;
                }
                toast(copied ? "✓ Login link copied to clipboard (opening browser...)" : "Opening browser sign-in...");
                const prevCount = (state.accounts || []).length;
                let attempts = 0;
                const pollId = setInterval(async () => {
                    attempts++;
                    if (loginRes && loginRes.sessionId && !isRemote) {
                        try {
                            const sr = await fetch(apiH() + `/api/multi-account/login-status?sessionId=${encodeURIComponent(loginRes.sessionId)}`);
                            if (sr.ok) {
                                const sj = await sr.json();
                                if (sj && sj.status === 'success') {
                                    clearInterval(pollId);
                                    await fetchState(true, true, null, true);
                                    toast(`✓ Account added: ${sj.email || ''}`.trim());
                                    return;
                                }
                            }
                        } catch (_) {}
                    }
                    await fetchState(true);
                    if ((state.accounts || []).length > prevCount || attempts >= 45) {
                        clearInterval(pollId);
                        if ((state.accounts || []).length > prevCount) toast("✓ Account added!");
                    }
                }, 2000);
            });
            document.getElementById("agy-acc-proxy")?.addEventListener("click", (e) => {
                e.stopPropagation();
                dd?.classList.remove("open");
                fly?.classList.remove("visible");
                try { window.__antigravityOpenProxySettings?.(); } catch (_) {}
            });
            document.getElementById("agy-acc-refresh-all")?.addEventListener("click", async (e) => {
                e.stopPropagation();
                e.preventDefault();
                if (inFlightRefresh) return;
                lastAccRefresh = {};
                await fetchState(true, true, null, true);
                toast("✓ Refreshed accounts");
            });
        } catch (_) {}
    }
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
        void fetch(apiH() + "/api/multi-account/bind", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cascadeId: cid, email: curEmail, model: curModel })
        });
    }
    document.addEventListener("pointerdown", (e) => {
        if (e.target?.closest?.('[data-testid="model-selector-trigger"], [role="menuitem"], [role="option"], [data-radix-collection-item], [data-radix-menu-content], [data-radix-popper-content-wrapper]')) {
            lastUserModelClickTs = Date.now();
            lastUserModelClickCid = cascadeId;
        }
    }, true);
    function scheduleRender() { if (!rTimer) rTimer = setTimeout(() => { rTimer = null; render(); }, 60); } window.__antigravityRenderSelector = scheduleRender;
    document.addEventListener("click", (e) => {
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
    ['popstate', 'hashchange'].forEach(ev => window.addEventListener(ev, () => { scheduleRender(); void fetchState(false); }));
    window.addEventListener('focus', async () => {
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
            const r = await fetch(apiH() + "/api/multi-account/events" + qs);
            const data = await r.json();
            if (!data?.ok) return;
            const nextSeq = Number(data.seq || 0);
            if (_lastUiEventSeq < 0) {
                _lastUiEventSeq = nextSeq;
                return;
            }
            if (Array.isArray(data.events) && data.events.length > 0) {
                let failoverTarget = '';
                for (const ev of data.events) {
                    if (ev.type === 'failover' && ev.fromAccount && ev.toAccount) {
                        const toLow = String(ev.toAccount).toLowerCase();
                        const nowMs = Date.now();
                        const sameRecent = toLow === _lastFailoverToastTo && (nowMs - _lastFailoverToastAt) < 6000;
                        failoverTarget = ev.toAccount;
                        if (!sameRecent) {
                            _lastFailoverToastAt = nowMs;
                            _lastFailoverToastTo = toLow;
                            const why = ev.reason ? `${ev.reason}` : `HTTP ${ev.statusCode || 403}`;
                            const errSuffix = ev.errorId ? ` (${ev.errorId})` : '';
                            showPromptSwitchNotice(ev.toAccount, true);
                            toast(`Switched to ${ev.toAccount} (${why})${errSuffix}`, 5200);
                        }
                        if (!state.bindings) state.bindings = {};
                        if (ev.cascadeId && ev.cascadeId !== 'general') {
                            const prevB = state.bindings[ev.cascadeId];
                            state.bindings[ev.cascadeId] = typeof prevB === 'object' ? { ...prevB, email: ev.toAccount } : { email: ev.toAccount, model: '' };
                        }
                        if (!state.active_default || state.active_default.toLowerCase() === String(ev.fromAccount).toLowerCase()) {
                            state.active_default = ev.toAccount;
                            state.bindings.__active_account = ev.toAccount;
                        }
                        if (bootLockedEmail && bootLockedEmail.toLowerCase() === String(ev.fromAccount).toLowerCase()) {
                            bootLockedEmail = ev.toAccount;
                        }
                        lastActiveEmail = ev.toAccount;
                    } else if (ev.type === 'model_error' && ev.statusCode === 429) {
                        const acc = ev.account || 'unknown';
                        const fromPart = (ev.requestedAccount && ev.requestedAccount !== acc) ? ` [failover from ${ev.requestedAccount}]` : '';
                        const idPart = ev.errorId ? ` • ${ev.errorId}` : '';
                        toast(`Quota 429 on ${acc}${fromPart}${idPart}`, 6000);
                    }
                }
                if (failoverTarget) render();
                await fetchState(false);
            }
            if (nextSeq > _lastUiEventSeq) _lastUiEventSeq = nextSeq;
        } catch (_) {
        } finally {
            _eventsPollInFlight = false;
        }
    }
    setInterval(pollRouterEvents, 2500);
    window.addEventListener("resize", () => {
        updateDdPos();
        const chipEl = document.getElementById('agy-switch-chip');
        if (chipEl) positionAbovePromptInput(chipEl, 12);
        const toastEl = document.getElementById('antigravity-account-toast');
        if (toastEl && toastEl.style?.opacity === '1') positionAbovePromptInput(toastEl, chipEl ? 48 : 12);
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "F5" && !e.ctrlKey && !e.metaKey && !e.shiftKey) { render(); void fetchState(true); return; }
        if (!e.ctrlKey && !e.metaKey && !e.altKey) lastTypingTs = Date.now();
    }, { passive: true, capture: true });
    document.addEventListener("input", () => { lastTypingTs = Date.now(); }, { passive: true, capture: true });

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
                if (el?.closest?.('textarea, input, [contenteditable], .monaco-editor, [data-lexical-editor], [data-testid*="input"], [role="textbox"], .agy-toast, .agy-usage-flyout, .agy-acc-dropdown, #antigravity-account-pill')) {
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
        if (document.body) mo.observe(document.body, { childList: true, subtree: true });
    } catch (_) {}

    setInterval(() => {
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

    render(); fetchState(false);
})();
