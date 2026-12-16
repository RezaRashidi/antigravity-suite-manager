let state = { accounts: [], bindings: {} }, cascadeId = "default", rTimer = null, lastF = 0, lastActiveEmail = null, lastSavedModels = {}, isRestoring = false, restoreSeq = 0, switchItemSeq = 0, lastUserModelClickTs = 0, lastUserModelClickCid = null, lastTypingTs = 0, lastDragEndTs = 0, inFlightRefresh = null, inFlightByEmail = {}, lastAccRefresh = {}, hasBootHydrated = false, hasBootCodexHydrated = false, bootLockedEmail = null, bootLockedCid = null;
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
function notifyAccountSwitch(em, cid, reason, extra = null) {
    if (!em || em === "Account") return;
    window.dispatchEvent(new CustomEvent('antigravity:account-switched', { detail: { email: em, cascadeId: cid, reason, ...(extra && typeof extra === 'object' ? extra : {}) } }));
}
async function handleChatModelRestoration(cid) {
    if (!cid || cid === "default" || isDraftId(cid)) return;
    const mySeq = ++restoreSeq;
    isRestoring = true;
    try {
        if (window.__antigravityActiveRefreshPromise) {
            try {
                await Promise.race([window.__antigravityActiveRefreshPromise, new Promise(r => setTimeout(r, 4500))]);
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
                void agyFetch(apiH() + "/api/multi-account/bind", {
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
function agyFetch(url, opts) {
    const hdr = Object.assign({}, (opts && opts.headers) || {});
    const tok = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
    if (tok && !hdr['X-Agy-Session-Token']) hdr['X-Agy-Session-Token'] = String(tok).trim();
    return fetch(url, Object.assign({}, opts || {}, { headers: hdr }));
}
const detectHostTarget = () => {
    if (typeof window !== 'undefined') {
        if (window.__AGY_UPDATER_TARGET__ === 'ide' || window.__AGY_UPDATER_TARGET__ === 'app') return window.__AGY_UPDATER_TARGET__;
        if (window.__ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_LOADED__ || window.__antigravityMountIdeExperiments) return 'ide';
    }
    const href = (typeof location !== 'undefined' && location?.href) ? String(location.href) : '';
    return (href.startsWith('vscode-file:') || href.includes('workbench-jetski-agent')) ? 'ide' : 'app';
};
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
    const vv = window.visualViewport;
    const vw = Number(vv?.width || window.innerWidth) || 1200;
    const vh = Number(vv?.height || window.innerHeight) || 800;
    const halfW = Math.min(Math.floor(vw / 2) - 12, Math.max(96, Math.ceil((el.offsetWidth || 240) / 2) + 8));
    if (r) {
        const cx = Math.round(Math.max(halfW, Math.min(vw - halfW, r.left + r.width / 2)));
        const bottom = Math.round(Math.max(16, Math.min(vh - 48, vh - r.top + extraBottomOffset)));
        el.style.left = cx + 'px';
        el.style.right = 'auto';
        el.style.bottom = `max(${bottom}px, env(safe-area-inset-bottom, 16px))`;
        el.style.transform = 'translateX(-50%)';
    } else {
        el.style.left = '50%';
        el.style.right = 'auto';
        el.style.bottom = `max(${84 + extraBottomOffset}px, env(safe-area-inset-bottom, 16px))`;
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
    const raw = String(email || '').trim();
    if (!raw) return;
    const em = getAccountLabelByEmail(raw);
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
function toast(msg, durationMs = 2400, copyErrId = '') {
    let t = document.getElementById("antigravity-account-toast") || Object.assign(document.createElement("div"), { id: "antigravity-account-toast", className: "agy-suite-toast" });
    if (!t.parentElement && typeof document.body?.appendChild === 'function') document.body.appendChild(t);
    t.textContent = msg;
    t._agyCopyErrId = String(copyErrId || '');
    if (t.style) {
        t.style.opacity = "1";
        t.style.cursor = t._agyCopyErrId ? "pointer" : "";
        t.style.pointerEvents = t._agyCopyErrId ? "auto" : "";
    }
    if (!t._agyCopyBound && typeof t.addEventListener === 'function') {
        t._agyCopyBound = true;
        t.addEventListener('click', () => {
            if (!t._agyCopyErrId) return;
            try { navigator.clipboard?.writeText(t._agyCopyErrId); t.textContent = `Copied ${t._agyCopyErrId}`; } catch (_) {}
        });
    }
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
        try {
            const params = [];
            if (force) params.push('refresh=1');
            if (force && waitRefresh) params.push('wait=1');
            if (force && forceLive) params.push('force=1');
            if (emKey) params.push('email=' + encodeURIComponent(targetEmail));
            const qs = params.length ? '?' + params.join('&') : '';
            const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const tid = ac ? setTimeout(() => ac.abort(), waitRefresh ? 8500 : 2500) : null;
            const r = await agyFetch(apiH() + "/api/multi-account/state" + qs, ac ? { signal: ac.signal } : undefined);
            if (tid) clearTimeout(tid);
            res = await r.json();
            if (emKey) lastAccRefresh[emKey] = Date.now();
        } catch (_) {
        }
        if (!res?.accounts?.length && !force && window.antigravityMultiAccount?.getState) {
            try { res = await Promise.race([window.antigravityMultiAccount.getState(), new Promise((_, r) => setTimeout(() => r(0), 1000))]); } catch (_) {}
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
            if (!force && !hasBootCodexHydrated) {
                const needsCodexQuota = res.accounts.some(a =>
                    String(a.provider || '') === 'codex_oauth'
                    && a.license_status !== 'auth_failed'
                    && (!Array.isArray(a.quotas) || a.quotas.length === 0)
                );
                if (needsCodexQuota) {
                    hasBootCodexHydrated = true;
                    setTimeout(() => {
                        try { if (!document.hidden) void fetchState(true, true, null, false); } catch (_) {}
                    }, 120);
                }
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
    const prov = String(a.provider || 'google_oauth');
    if (prov === 'codex_oauth') return uiEl('span', { className: 'agy-tier-badge-sm paid', style: 'background:rgba(128,128,128,0.10);color:var(--agy-dropdown-subtext,#9ca3af);border:none;opacity:0.85;', text: 'Codex' });
    if (prov === 'gemini_api_key') return uiEl('span', { className: 'agy-tier-badge-sm paid', style: 'background:rgba(128,128,128,0.10);color:var(--agy-dropdown-subtext,#9ca3af);border:none;opacity:0.85;', text: 'Gemini Key' });
    if (prov === 'openai_api_key') return uiEl('span', { className: 'agy-tier-badge-sm paid', style: 'background:rgba(128,128,128,0.10);color:var(--agy-dropdown-subtext,#9ca3af);border:none;opacity:0.85;', text: 'OpenAI Key' });
    if (prov === 'custom_endpoint') return uiEl('span', { className: 'agy-tier-badge-sm paid', style: 'background:rgba(128,128,128,0.10);color:var(--agy-dropdown-subtext,#9ca3af);border:none;opacity:0.85;', text: 'Custom' });
    const isBad = a.license_status === 'verify_required' || a.license_status === 'no_license' || a.license_status === 'auth_failed';
    if (isBad) return null;
    const tt = String(a.tier_type || a.tier || '');
    const plan = String(a.plan || '').toLowerCase();
    if (tt === 'Ultra' || tt === 'Ultra Lite' || tt === 'Paid Pro' || tt === 'Plus') return uiEl('span', { className: 'agy-tier-badge-sm paid', text: tt });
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
        const prov = String(a.provider || 'google_oauth');
        if (prov === 'custom_endpoint' || prov === 'gemini_api_key' || prov === 'openai_api_key') return null;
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
function getAccountDisplayEmail(a) {
    if (!a) return '';
    if (a.display_email) return String(a.display_email);
    const em = String(a.email || '');
    const prov = String(a.provider || 'google_oauth');
    if (prov === 'codex_oauth' || /^codex-/i.test(em)) {
        if (a.label && String(a.label).includes('@')) return String(a.label);
        if (/^codex-/i.test(em) && em.slice(6).includes('@')) return em.slice(6);
    }
    return em;
}
function getAccountShortName(a) {
    if (!a) return 'Account';
    const prov = String(a.provider || 'google_oauth');
    const disp = getAccountDisplayEmail(a);
    if (prov === 'codex_oauth' || /^codex-/i.test(String(a.email || ''))) {
        const lbl = String(a.label || '');
        const raw = disp.includes('@') ? disp : (lbl.includes('@') ? lbl : (lbl || disp));
        return raw.includes('@') ? raw.split('@')[0] : raw.replace(/^codex-/i, '');
    }
    if (prov !== 'google_oauth' && a.label) {
        const lbl = String(a.label);
        return lbl.includes('@') ? lbl.split('@')[0] : lbl;
    }
    return disp.includes('@') ? disp.split('@')[0] : disp;
}
function getAccountLabelByEmail(em) {
    const raw = String(em || '').trim();
    if (!raw) return '';
    const low = raw.toLowerCase();
    const acc = (state?.accounts || []).find(a => a?.email && String(a.email).toLowerCase() === low);
    if (acc) return getAccountShortName(acc);
    if (/^codex-/i.test(raw)) {
        const rest = raw.slice(6);
        return rest.includes('@') ? rest.split('@')[0] : rest;
    }
    return raw.includes('@') ? raw.split('@')[0] : raw;
}
function formatCompactResetShort(b) {
    if (!b) return '';
    const desc = String(b.description || '');
    const m = desc.match(/refresh in ([^.]+)/i);
    if (m) {
        const dMatch = m[1].match(/(\d+)\s*d/i);
        const hMatch = m[1].match(/(\d+)\s*h/i);
        const minMatch = m[1].match(/(\d+)\s*m/i);
        const parts = [];
        if (dMatch) parts.push(`${dMatch[1]}d`);
        if (hMatch) parts.push(`${hMatch[1]}h`);
        if (!dMatch && minMatch) parts.push(`${minMatch[1]}m`);
        if (parts.length) return parts.join('');
    }
    if (b.reset_time) {
        const ms = Date.parse(b.reset_time) - Date.now();
        if (Number.isFinite(ms) && ms > 0) {
            const totalMin = Math.floor(ms / 60000);
            if (totalMin < 1) return '<1m';
            const h = Math.floor(totalMin / 60);
            const min = totalMin % 60;
            if (h >= 24) {
                const d = Math.floor(h / 24);
                const rh = h % 24;
                return rh > 0 ? `${d}d${rh}h` : `${d}d`;
            }
            return h > 0 ? (min > 0 ? `${h}h${min}m` : `${h}h`) : `${min}m`;
        }
    }
    return '';
}
function pickRowQuotaDisplay(a) {
    if (!a) return null;
    const prov = String(a.provider || 'google_oauth');
    if (prov === 'gemini_api_key' || prov === 'openai_api_key' || prov === 'custom_endpoint') return null;
    if (a.license_status === 'verify_required' || a.license_status === 'tos_violation' || a.license_status === 'google_blocked' || a.license_status === 'no_license' || a.license_status === 'auth_failed') return null;
    const qs = Array.isArray(a.quotas) ? a.quotas.filter(Boolean) : [];
    if (!qs.length) return null;

    const pctOf = (b) => Math.max(0, Math.min(100, typeof b.percent === 'number' ? Math.round(b.percent) : Math.round((b.fraction ?? 1) * 100)));
    const pickMin = (arr) => {
        if (!arr.length) return null;
        return arr.reduce((best, cur) => (pctOf(cur) < pctOf(best) ? cur : best), arr[0]);
    };

    let rings = [];
    if (prov === 'codex_oauth') {
        const w5 = pickMin(qs.filter(q => q.family === 'codex_5h' || q.window === '5h'));
        const w7 = pickMin(qs.filter(q => q.family === 'codex_7d' || q.window === 'weekly'));
        if (w5) {
            const isDaily = /24-?hour|daily|24h/i.test(String(w5.label || '')) || Number(w5.window_seconds || 0) >= 72000;
            rings.push({ bucket: w5, label: isDaily ? 'Codex 24h' : 'Codex 5h', pct: pctOf(w5) });
        }
        if (w7) rings.push({ bucket: w7, label: 'Codex 7d', pct: pctOf(w7) });
    } else {
        // Google accounts: match v3.0.2 2-circle Gemini display (5-hour and 7d weekly for Paid Pro/Ultra; 1 circle for Free).
        // Fall back to Claude windows only when no Gemini bucket exists.
        const g5 = pickMin(qs.filter(q => q.family === 'gemini' && q.window === '5h'));
        const gWk = pickMin(qs.filter(q => q.family === 'gemini' && q.window === 'weekly'))
            || (!g5 ? pickMin(qs.filter(q => q.family === 'gemini')) : null);
        const tt = String(a.tier_type || a.tier || '').toLowerCase();
        const isFree = tt === 'free' || String(a.tier || '').toUpperCase() === 'FREE';
        if (g5 && !isFree) rings.push({ bucket: g5, label: 'Gemini 5h', pct: pctOf(g5) });
        if (gWk) rings.push({ bucket: gWk, label: 'Gemini 7d', pct: pctOf(gWk) });
        else if (g5 && isFree) rings.push({ bucket: g5, label: 'Gemini', pct: pctOf(g5) });
        if (!rings.length) {
            const c5 = pickMin(qs.filter(q => q.family === 'claude' && q.window === '5h'));
            const cWk = pickMin(qs.filter(q => q.family === 'claude' && q.window === 'weekly'))
                || (!c5 ? pickMin(qs.filter(q => q.family === 'claude')) : null);
            if (c5 && !isFree) rings.push({ bucket: c5, label: 'Claude 5h', pct: pctOf(c5) });
            if (cWk && cWk !== c5) rings.push({ bucket: cWk, label: isFree ? 'Claude' : 'Claude 7d', pct: pctOf(cWk) });
        }
        if (!rings.length) {
            const anyB = pickMin(qs);
            if (anyB) rings.push({ bucket: anyB, label: anyB.label || 'Quota', pct: pctOf(anyB) });
        }
    }
    if (!rings.length) return null;

    let resetBucket = rings.find(r => r.pct < 100 && formatCompactResetShort(r.bucket))?.bucket
        || rings.find(r => formatCompactResetShort(r.bucket))?.bucket
        || null;
    const resetTxt = resetBucket ? formatCompactResetShort(resetBucket) : '';
    return { rings, resetTxt };
}
function buildQuotaRingSvg(pct, title) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    const strokeClr = clamped >= 50 ? 'var(--agy-green, #047857)' : (clamped >= 20 ? 'var(--agy-amber, #b45309)' : 'var(--agy-red, #b91c1c)');
    if (typeof document.createElementNS !== 'function') {
        return uiEl('span', { text: `${clamped}%`, style: `font-size:10px;color:${strokeClr};`, attrs: { title } });
    }
    const r = 5.5;
    const circ = 2 * Math.PI * r;
    const offset = circ * (1 - clamped / 100);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-label', title);
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    bg.setAttribute('cx', '8');
    bg.setAttribute('cy', '8');
    bg.setAttribute('r', String(r));
    bg.setAttribute('fill', 'none');
    bg.setAttribute('stroke', 'currentColor');
    bg.setAttribute('stroke-opacity', '0.18');
    bg.setAttribute('stroke-width', '2.1');
    svg.appendChild(bg);
    const fg = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    fg.setAttribute('cx', '8');
    fg.setAttribute('cy', '8');
    fg.setAttribute('r', String(r));
    fg.setAttribute('fill', 'none');
    fg.setAttribute('stroke', strokeClr);
    fg.setAttribute('stroke-width', '2.1');
    fg.setAttribute('stroke-linecap', 'round');
    fg.setAttribute('stroke-dasharray', circ.toFixed(2));
    fg.setAttribute('stroke-dashoffset', offset.toFixed(2));
    fg.setAttribute('transform', 'rotate(-90 8 8)');
    svg.appendChild(fg);
    return uiEl('span', { className: 'agy-quota-ring-wrap', attrs: { title } }, [svg]);
}
function buildRowQuotaWidgetEl(a) {
    const qd = pickRowQuotaDisplay(a);
    if (!qd) return null;
    const children = [];
    if (qd.resetTxt) {
        children.push(uiEl('span', { className: 'agy-quota-reset-mini', text: qd.resetTxt, attrs: { title: `Next reset in ${qd.resetTxt}` } }));
    }
    for (const r of qd.rings) {
        const rst = formatCompactResetShort(r.bucket);
        const tip = `${r.label}: ${r.pct}%${rst ? ` (resets in ${rst})` : ''}`;
        children.push(buildQuotaRingSvg(r.pct, tip));
    }
    return uiEl('span', { className: 'agy-acc-quota-mini' }, children);
}
function rowQuotaSig(a) {
    const qd = pickRowQuotaDisplay(a);
    if (!qd) return '';
    return qd.rings.map(r => `${r.label}:${r.pct}`).join(',') + '|' + qd.resetTxt;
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
            const quotaSlot = item.querySelector(".agy-acc-quota-slot");
            if (quotaSlot && typeof quotaSlot.replaceChildren === 'function') {
                const qSig = rowQuotaSig(a);
                if (quotaSlot.dataset.sig !== qSig) {
                    quotaSlot.dataset.sig = qSig;
                    const qEl = buildRowQuotaWidgetEl(a);
                    quotaSlot.replaceChildren(...(qEl ? [qEl] : []));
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
        window.__antigravityRefreshInlineDetails?.();
    } catch (_) {}
}
function isAccBadForUi(a, allowExhaustedProvider = false) {
    if (!a) return false;
    if (a.license_status === 'verify_required' || a.license_status === 'tos_violation' || a.license_status === 'google_blocked' || a.license_status === 'no_license' || a.license_status === 'auth_failed') {
        return true;
    }
    if (a.license_status === 'exhausted') {
        const prov = a.provider || (String(a.email || '').startsWith('codex-') ? 'codex_oauth' : (String(a.email || '').startsWith('gemini-key-') ? 'gemini_api_key' : (String(a.email || '').startsWith('custom-') ? 'custom_endpoint' : 'google_oauth')));
        if (allowExhaustedProvider && prov !== 'google_oauth') return false;
        return true;
    }
    return false;
}
function getActive() {
    if (bootLockedEmail && bootLockedCid === cascadeId) {
        const locked = state.accounts?.find(a => a.email && a.email.toLowerCase() === bootLockedEmail.toLowerCase());
        if (locked && isAccountVisibleInSelector(locked) && !isAccBadForUi(locked, true)) return locked;
    }
    const isShared = (typeof state.shared_app_ide === 'boolean')
        ? state.shared_app_ide
        : (state.bindings?.__shared_app_ide !== false);
    const hostTarget = detectHostTarget();
    const hostDef = !isShared
        ? (hostTarget === 'ide'
            ? (state.active_ide || state.bindings?.__active_ide_account)
            : (state.active_app || state.bindings?.__active_app_account))
        : null;
    const b = state.bindings?.[cascadeId], em = (typeof b === "object" ? b?.email : b), d = hostDef || state.active_default || state.bindings?.__active_account;
    const boundAcc = em ? state.accounts?.find(a => a.email && a.email.toLowerCase() === em.toLowerCase()) : null;
    if (boundAcc && isAccountVisibleInSelector(boundAcc) && !isAccBadForUi(boundAcc, true)) return boundAcc;
    const defAcc = state.accounts?.find(a => a.email && a.email.toLowerCase() === d?.toLowerCase());
    if (defAcc && isAccountVisibleInSelector(defAcc)) return defAcc;
    const firstVisible = (state.accounts || []).find(isAccountVisibleInSelector);
    return firstVisible || state.accounts?.[0] || { email: "Account" };
}
const _pendingLogoutConfirm = {};
async function doLogout(em, triggerBtn = null) {
    if (!em) return;
    const emKey = String(em).toLowerCase();
    const accObj = (state.accounts || []).find(x => x.email?.toLowerCase() === emKey);
    const disp = accObj ? (getAccountDisplayEmail(accObj) || getAccountShortName(accObj) || em) : getAccountLabelByEmail(em);
    const now = Date.now();
    const armedViaBtn = Boolean(triggerBtn && triggerBtn.dataset && triggerBtn.dataset.confirmLogout === '1');
    const armedViaMap = Boolean(_pendingLogoutConfirm[emKey] && _pendingLogoutConfirm[emKey] > now);
    if (!armedViaBtn && !armedViaMap) {
        _pendingLogoutConfirm[emKey] = now + 4500;
        if (triggerBtn && triggerBtn.dataset) {
            if (!triggerBtn.dataset.origLabel) triggerBtn.dataset.origLabel = triggerBtn.textContent || 'Log Out';
            triggerBtn.dataset.confirmLogout = '1';
            triggerBtn.textContent = 'Confirm Remove?';
            if (triggerBtn.style) {
                triggerBtn.style.background = 'var(--agy-red, #b91c1c)';
                triggerBtn.style.color = '#ffffff';
                triggerBtn.style.borderColor = 'transparent';
            }
            if (triggerBtn._agyConfirmTimer) clearTimeout(triggerBtn._agyConfirmTimer);
            triggerBtn._agyConfirmTimer = setTimeout(() => {
                if (triggerBtn.dataset) {
                    delete triggerBtn.dataset.confirmLogout;
                    if (triggerBtn.dataset.origLabel) triggerBtn.textContent = triggerBtn.dataset.origLabel;
                }
                if (triggerBtn.style) {
                    triggerBtn.style.background = '';
                    triggerBtn.style.color = '';
                    triggerBtn.style.borderColor = '';
                }
                delete _pendingLogoutConfirm[emKey];
            }, 4500);
        } else {
            toast(`Click Log Out again to remove ${disp}`, 3800);
        }
        return;
    }
    delete _pendingLogoutConfirm[emKey];
    if (triggerBtn?._agyConfirmTimer) clearTimeout(triggerBtn._agyConfirmTimer);
    const wasActive = getActive()?.email?.toLowerCase() === emKey;
    try { if (window.antigravityMultiAccount?.removeAccount) await window.antigravityMultiAccount.removeAccount(em); } catch (_) {}
    try { await agyFetch(apiH() + "/api/multi-account/remove", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: em }) }); } catch (_) {}
    state.accounts = (state.accounts || []).filter(x => x.email?.toLowerCase() !== String(em).toLowerCase());
    document.getElementById("agy-acc-dd")?.classList.remove("open"); document.getElementById("agy-flyout")?.classList.remove("visible");
    render();
    await fetchState(true);
    if (wasActive) {
        const nextAct = getActive();
        window.dispatchEvent(new CustomEvent('antigravity:account-switched', { detail: { email: nextAct?.email || '', cascadeId, account: nextAct || null, force: true } }));
    }
    toast(`✓ Logged out ${disp}`);
}
function detectSelectorDarkTheme() {
    try {
        const pref = typeof localStorage !== 'undefined' ? localStorage.getItem('agy_turbo_theme') : '';
        if (pref === 'dark') return true;
        if (pref === 'light') return false;
        const wb = typeof document.querySelector === 'function' ? document.querySelector('.monaco-workbench') : null;
        if (wb) {
            if (wb.classList?.contains('vs') && !wb.classList?.contains('vs-dark') && !wb.classList?.contains('hc-black')) return false;
            if (wb.classList?.contains('vs-dark') || wb.classList?.contains('hc-black')) return true;
        }
        const rootEl = document.documentElement, bodyEl = document.body;
        if (rootEl?.classList?.contains('light') || bodyEl?.classList?.contains('light') || rootEl?.getAttribute?.('data-theme') === 'light' || bodyEl?.getAttribute?.('data-theme') === 'light') return false;
        if (rootEl?.classList?.contains('dark') || bodyEl?.classList?.contains('dark') || rootEl?.getAttribute?.('data-theme') === 'dark' || bodyEl?.getAttribute?.('data-theme') === 'dark') return true;
        const mainSample = typeof document.querySelector === 'function' ? document.querySelector('#root, #app, main') : null;
        for (const el of [bodyEl, rootEl, wb, mainSample].filter(Boolean)) {
            const bg = typeof getComputedStyle === 'function' ? getComputedStyle(el).backgroundColor : '';
            const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
            if (m && (m[4] === undefined || Number(m[4]) > 0.1)) {
                return (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255 < 0.5;
            }
        }
    } catch (_) {}
    return typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false;
}
function syncSelectorTheme(dd, fly) {
    const dark = detectSelectorDarkTheme();
    for (const el of [dd, fly]) {
        if (!el || !el.classList) continue;
        el.classList.toggle('agy-theme-dark', dark);
        el.classList.toggle('agy-theme-light', !dark);
    }
}
function setAccBackdropOpen(open) {
    if (typeof document === 'undefined' || !document.body) return;
    let bd = document.getElementById('agy-acc-backdrop');
    if (open && !bd) {
        bd = document.createElement('div');
        bd.id = 'agy-acc-backdrop';
        bd.className = 'agy-acc-backdrop';
        bd.onclick = (e) => { e.stopPropagation(); closeAccDropdown(); };
        document.body.appendChild(bd);
    }
    if (bd) {
        bd.style.opacity = '';
        bd.classList.toggle('open', Boolean(open));
    }
}
function closeAccDropdown() {
    const dd = document.getElementById("agy-acc-dd");
    const fly = document.getElementById("agy-flyout");
    if (dd) {
        dd.classList.remove("open");
        dd.style.transform = "";
        dd.style.transition = "";
    }
    fly?.classList.remove("visible");
    setAccBackdropOpen(false);
}
function updateDdPos() {
    const btn = document.getElementById("agy-acc-btn"), dd = document.getElementById("agy-acc-dd"), fly = document.getElementById("agy-flyout");
    if (!btn || !dd || !dd.classList.contains("open")) return;
    if (typeof syncSelectorTheme === 'function') syncSelectorTheme(dd, fly);
    const vv = window.visualViewport;
    const vw = Number(vv?.width || window.innerWidth) || 1024;
    const vh = Number(vv?.height || window.innerHeight) || 768;
    if (vw <= 640) {
        dd.classList.add("agy-mobile-sheet");
        dd.style.left = "0";
        dd.style.right = "0";
        dd.style.top = "auto";
        dd.style.bottom = "0";
        dd.style.width = "100%";
        dd.style.transform = "";
        dd.style.transition = "";
        dd.style.maxHeight = Math.max(240, Math.round(vh * 0.82)) + "px";
        fly?.classList.remove("visible");
        if (typeof setAccBackdropOpen === 'function') setAccBackdropOpen(true);
        return;
    }
    dd.classList.remove("agy-mobile-sheet");
    if (typeof setAccBackdropOpen === 'function') setAccBackdropOpen(false);
    dd.style.transform = "";
    dd.style.transition = "";
    dd.style.width = "";
    dd.style.maxHeight = Math.max(220, vh - 20) + "px";
    const b = btn.getBoundingClientRect();
    if (!b.width || !b.height) { dd.classList.remove("open"); fly?.classList.remove("visible"); return; }
    if (b.bottom < 0 || b.top > vh) return;
    const ddW = Math.min(332, Math.max(220, vw - 16));
    const preferRight = b.left + ddW > vw - 8;
    const rawLeft = preferRight ? (b.right - ddW) : b.left;
    const clampedLeft = Math.round(Math.max(8, Math.min(vw - ddW - 8, rawLeft)));
    const openUp = b.top >= Math.min(280, Math.round(vh * 0.55));
    dd.classList.toggle("upward", openUp);
    dd.classList.toggle("downward", !openUp);
    dd.style.bottom = openUp ? Math.max(8, Math.round(vh - b.top + 6)) + "px" : "auto";
    dd.style.top = openUp ? "auto" : Math.max(8, Math.round(Math.min(vh - 140, b.bottom + 6))) + "px";
    dd.style.left = clampedLeft + "px";
    dd.style.right = "auto";
}
function isAccountVisibleInSelector(a) {
    if (!a) return false;
    const pe = state?.patches_enabled;
    if (!pe || typeof pe !== 'object') return true;
    const prov = String(a.provider || 'google_oauth');
    if (prov === 'codex_oauth' && pe.codex === false) return false;
    if (prov === 'gemini_api_key' && pe.gemini_key === false) return false;
    if ((prov === 'custom_endpoint' || prov === 'openai_api_key') && pe.models === false) return false;
    return true;
}
function buildAccItemNodes(accounts, activeEmail) {
    const list = (accounts || []).filter(isAccountVisibleInSelector);
    return list.map((a) => {
        const em = String(a?.email || '');
        const dispEmail = getAccountDisplayEmail(a);
        const isSel = em.toLowerCase() === String(activeEmail || '').toLowerCase();
        const isPrim = !!a?.is_primary;
        const isBad = a?.license_status === 'verify_required' || a?.license_status === 'tos_violation' || a?.license_status === 'google_blocked' || a?.license_status === 'no_license' || a?.license_status === 'auth_failed';
        const tierEl = buildTierBadgeEl(a);
        const statusEl = buildStatusBadgeEl(a);
        const quotaEl = buildRowQuotaWidgetEl(a);
        const qSig = rowQuotaSig(a);
        return uiEl('div', {
            className: `agy-acc-item ${isSel ? 'selected' : ''}`,
            style: isBad ? 'opacity:0.65;' : '',
            attrs: { 'data-email': em, title: dispEmail || em },
        }, [
            uiEl('div', { className: 'agy-acc-item-left' }, [
                uiEl('span', { className: 'agy-drag-handle', text: '⋮⋮', attrs: { title: 'Drag to reorder' } }),
                uiEl('div', { className: 'agy-acc-text-col' }, [
                    uiEl('span', { className: 'agy-acc-email-text', text: getAccountShortName(a) }),
                    isPrim ? uiEl('span', { style: 'color:var(--agy-gold, #a16207);font-size:11px;flex-shrink:0;', text: '★', attrs: { title: 'Primary Account' } }) : null,
                    uiEl('span', { className: 'agy-tier-slot' }, tierEl ? [tierEl] : []),
                    uiEl('span', { className: 'agy-status-slot' }, statusEl ? [statusEl] : []),
                ]),
            ]),
            uiEl('div', { style: 'display:flex;align-items:center;gap:4px;flex-shrink:0;' }, [
                uiEl('span', { className: 'agy-acc-quota-slot', attrs: { 'data-sig': qSig } }, quotaEl ? [quotaEl] : []),
                isSel ? uiEl('span', { style: 'font-size:12px;font-weight:600;color:var(--agy-dropdown-text);padding:0 2px;', text: '✓', attrs: { 'aria-label': 'Active account' } }) : null,
                uiEl('button', {
                    className: 'agy-acc-info-btn',
                    text: 'ⓘ',
                    attrs: { type: 'button', title: 'Quota details & account actions', 'aria-label': `Account details for ${dispEmail || em}` },
                }),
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
        await agyFetch(apiH() + "/api/multi-account/reorder", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ order: emails })
        });
    } catch (_) {}
}
