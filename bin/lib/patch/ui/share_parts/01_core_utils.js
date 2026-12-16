const gwCfg = window.__AGY_SHARE_GATEWAY_CONFIG__;
let __shareBootBlocked = Boolean(!root || typeof window === "undefined" || typeof document === "undefined" || root.__antigravityShareUiLoaded || (gwCfg && gwCfg.allowShare === false));

const getRouterBase = () => (typeof window !== "undefined" && window.__AGY_ROUTER_HOST__) || "http://127.0.0.1:41999";
function agyShareFetch(url, opts) {
    const hdr = Object.assign({}, (opts && opts.headers) || {});
    const tok = (typeof window !== "undefined" && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || "";
    if (tok && !hdr["X-Agy-Session-Token"]) hdr["X-Agy-Session-Token"] = String(tok).trim();
    return fetch(url, Object.assign({}, opts || {}, { headers: hdr }));
}
function formatShareAccountLabel(a) {
    if (!a) return "";
    if (a.display_email) return String(a.display_email);
    const em = String(a.email || "");
    const prov = String(a.provider || "google_oauth");
    if (prov === "codex_oauth" || /^codex-/i.test(em)) {
        if (a.label) return String(a.label);
        if (/^codex-/i.test(em) && em.slice(6).includes("@")) return em.slice(6);
        return em.replace(/^codex-/i, "");
    }
    return a.label ? String(a.label) : em;
}

function el(tag, css, children, attrs) {
    const node = document.createElement(tag);
    if (css) node.style.cssText = css;
    if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
            if (k === "className") node.className = v;
            else if (k === "text") node.textContent = v;
            else if (v !== undefined && v !== null) node.setAttribute(k, String(v));
        }
    }
    if (Array.isArray(children)) {
        for (const c of children) if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    } else if (typeof children === "string") {
        node.textContent = children;
    }
    return node;
}

async function copyShareTextSafe(text, selectEl) {
    const str = String(text ?? '');
    if (!str) return false;
    try {
        if (typeof window !== 'undefined' && window.__AntigravitySuiteUICommon?.copyTextSafe) {
            return await window.__AntigravitySuiteUICommon.copyTextSafe(str);
        }
    } catch (_) {}
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && (typeof window === 'undefined' || window.isSecureContext !== false)) {
            await navigator.clipboard.writeText(str);
            return true;
        }
    } catch (_) {}
    try {
        if (selectEl && typeof selectEl.focus === 'function' && typeof selectEl.select === 'function') {
            selectEl.focus({ preventScroll: true });
            selectEl.select();
            if (typeof document.execCommand === 'function' && document.execCommand('copy')) return true;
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
            if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, str.length);
            const ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
            ta.remove();
            return ok;
        }
    } catch (_) {}
    return false;
}

function isDarkSurface(surfaceEl) {
    const cl = (document.body?.className || "") + " " + (document.documentElement?.className || "") + " " + (document.body?.dataset?.agyTheme || "");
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

function detectActiveCascadeId(refEl) {
    try {
        if (typeof window.__antigravityDetectCascadeId === "function") {
            const cid = window.__antigravityDetectCascadeId(refEl);
            if (cid && cid !== "default") return cid;
        }
    } catch (_) {}
    const m = (window.location.pathname + window.location.hash + window.location.href).match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i);
    return m ? m[0] : "";
}

function isShareUiVisible() {
    const cfg = window.__AGY_SHARE_GATEWAY_CONFIG__;
    if (cfg && cfg.allowShare === false) return false;
    try {
        const expCtrl = root.__antigravityFlagsController;
        if (expCtrl && typeof expCtrl.getState === "function") {
            const fl = expCtrl.getState()?.flags;
            if (fl && fl["enable-lan-chat-share"] === false) return false;
        }
    } catch (_) {}
    return true;
}

function isIdeSurface() {
    const url = String(window.location?.href || "");
    if (url.startsWith("vscode-file:") || url.includes("workbench-jetski-agent")) return true;
    return Boolean(document.querySelector(".part.statusbar, [id=\"workbench.parts.statusbar\"]"));
}

root.__antigravitySuiteFeatures = Object.assign(root.__antigravitySuiteFeatures || {}, { openShareChatModal });
root.__antigravityShareController = {
    openShare: (cid) => openShareChatModal(cid),
    isShareVisible: () => isShareUiVisible(),
};

function mountShareButtons() {
    if (!document.body || !isShareUiVisible()) return;
    const isIde = isIdeSurface();
    const isServerSess = Boolean(window.__AGY_SHARE_GATEWAY_CONFIG__?.isServerSession);

    if (isIde) {
        let statusBtn = document.getElementById("suite-ide-share-statusbar-btn");
        if (!statusBtn) {
            const badge = el("span", "display:none;align-items:center;padding:0 5px;border-radius:999px;font-size:10px;font-weight:600;line-height:1.35;background:rgba(148,163,184,0.22);border:1px solid rgba(148,163,184,0.35);margin-left:4px;", "", { id: "suite-ide-share-count-badge" });
            statusBtn = el("a", "cursor:pointer;display:inline-flex;align-items:center;gap:4px;padding:0 8px;height:100%;line-height:22px;font-size:11px;white-space:nowrap;color:inherit;opacity:0.92;user-select:none;text-decoration:none;", [
                el("span", "", "Share"),
                badge,
            ], {
                id: "suite-ide-share-statusbar-btn",
                className: "statusbar-item right suite-turbo-ide-btn",
                title: "Share Active Chat or Configure Server Mode",
            });
            statusBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                openShareChatModal();
            });
        }
        if (!statusBtn.isConnected) {
            const statusRight = document.querySelector(".part.statusbar .right-items, .part.statusbar .items-container.right-items, [id=\"workbench.parts.statusbar\"] .right-items");
            if (statusRight) {
                const turboWrap = document.getElementById("suite-turbo-topbar-wrapper");
                if (turboWrap && turboWrap.parentElement === statusRight) statusRight.insertBefore(statusBtn, turboWrap);
                else if (statusRight.firstElementChild) statusRight.insertBefore(statusBtn, statusRight.firstElementChild);
                else statusRight.appendChild(statusBtn);
            }
        }
        statusBtn.style.display = isShareUiVisible() ? "inline-flex" : "none";
        return;
    }

    // Antigravity App / Server Mode topbar
    let wrap = document.getElementById("suite-share-topbar-wrapper");
    if (!wrap) {
        const shareCountBadge = el("span", "display:none;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:600;line-height:1.3;background:rgba(148,163,184,0.16);border:1px solid rgba(148,163,184,0.3);color:inherit;opacity:0.85;", "", { id: "suite-share-count-badge" });
        const shareBtn = el("button", "app-region:no-drag;-webkit-app-region:no-drag;height:26px;", [
            el("span", "opacity:0.88;", "Share"),
            shareCountBadge,
        ], {
            id: "suite-share-topbar-btn",
            type: "button",
            title: "Share Active Chat or Configure Server Mode",
            className: "focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60",
        });
        shareBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openShareChatModal();
        });
        const logoutBtn = isServerSess ? el("button", "app-region:no-drag;-webkit-app-region:no-drag;height:26px;opacity:0.85;", [el("span", "", "Logout")], {
            id: "suite-server-logout-btn",
            type: "button",
            title: "Sign Out of Server Mode Session",
            className: "focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60",
        }) : null;
        if (logoutBtn) {
            logoutBtn.addEventListener("click", async (e) => {
                e.stopPropagation();
                try { await fetch("/_auth/logout", { method: "POST" }); } catch (_) {}
                window.location.assign("/_auth/login");
            });
        }
        wrap = el("div", "app-region:no-drag;-webkit-app-region:no-drag;", [shareBtn, logoutBtn].filter(Boolean), {
            id: "suite-share-topbar-wrapper",
            className: "relative flex items-center gap-1",
        });
    }
    if (!wrap.isConnected) {
        const turboWrap = document.getElementById("suite-turbo-topbar-wrapper");
        if (turboWrap && turboWrap.parentElement) {
            turboWrap.parentElement.insertBefore(wrap, turboWrap);
        } else {
            const anchor =
                document.querySelector("[data-testid=\"titlebar-more-actions\"]") ||
                document.querySelector("[data-testid=\"install-editor\"]");
            if (anchor && anchor.parentElement) anchor.parentElement.appendChild(wrap);
        }
    }
}

function applyShareCounts(counts) {
    if (!counts || typeof counts !== "object") return;
    const limited = Math.max(0, Number(counts.limited || 0));
    const full = Math.max(0, Number(counts.full || 0));
    const srv = Number(counts.server || 0) > 0 || counts.serverEnabled ? 1 : 0;
    const total = Math.max(limited + full, Number(counts.total || 0));
    const badges = [document.getElementById("suite-share-count-badge"), document.getElementById("suite-ide-share-count-badge")].filter(Boolean);
    const btns = [document.getElementById("suite-share-topbar-btn"), document.getElementById("suite-ide-share-statusbar-btn")].filter(Boolean);
    if (total <= 0 && !srv) {
        for (const b of badges) { b.style.display = "none"; b.textContent = ""; }
        for (const btn of btns) btn.title = "Share Active Chat or Configure Server Mode";
        return;
    }
    const parts = [];
    if (srv) parts.push("Srv");
    if (limited > 0) parts.push(`${limited} Ltd`);
    if (full > 0) parts.push(`${full} Full`);
    const txt = parts.join(" · ") || String(total);
    const titleTxt = `Active LAN Shares: ${total} (${limited} Limited, ${full} Full Access)${srv ? " · Server Mode: ON" : ""}`;
    for (const b of badges) { b.textContent = txt; b.style.display = "inline-flex"; }
    for (const btn of btns) btn.title = titleTxt;
}

let shareHasActiveOrServer = false;
let lastBadgeFetchAt = 0;
async function refreshShareBadge(force) {
    if (!isShareUiVisible()) return;
    const now = Date.now();
    if (!force && now - lastBadgeFetchAt < 4000) return;
    lastBadgeFetchAt = now;
    try {
        const r = await agyShareFetch(`${getRouterBase()}/api/share/list`);
        if (!r.ok) return;
        const j = await r.json();
        if (j && j.counts) {
            const sActive = Boolean(j.server?.enabled);
            shareHasActiveOrServer = Number(j.counts.total || 0) > 0 || sActive;
            applyShareCounts({ ...j.counts, serverEnabled: sActive });
        } else if (Array.isArray(j?.shares)) {
            let limited = 0, full = 0;
            for (const s of j.shares) { if (s?.scope === "full") full += 1; else limited += 1; }
            shareHasActiveOrServer = (limited + full) > 0 || Boolean(j?.server?.enabled);
            applyShareCounts({ total: limited + full, limited, full, serverEnabled: Boolean(j?.server?.enabled) });
        }
    } catch (_) {}
}

function startShareLifecycle() {
    mountShareButtons();
    void refreshShareBadge(true);
    window.addEventListener("suite:share-counts", (ev) => {
        if (ev?.detail) shareHasActiveOrServer = Number(ev.detail.total || 0) > 0 || Boolean(ev.detail.serverEnabled);
        applyShareCounts(ev?.detail);
    });
    window.addEventListener("suite:flags-updated", () => mountShareButtons());
    window.addEventListener("focus", () => { if (!document.hidden) void refreshShareBadge(false); });
    let shareBadgeTid = null;
    const schedulePoll = () => {
        if (shareBadgeTid) clearTimeout(shareBadgeTid);
        shareBadgeTid = setTimeout(() => {
            if (!document.hidden && isShareUiVisible()) void refreshShareBadge(false);
            schedulePoll();
        }, shareHasActiveOrServer ? 15000 : 60000);
        if (shareBadgeTid && typeof shareBadgeTid.unref === "function") shareBadgeTid.unref();
    };
    schedulePoll();
    if (typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && isShareUiVisible()) {
                mountShareButtons();
                void refreshShareBadge(false);
            }
        });
    }
    if (typeof MutationObserver === "function" && (document.body || document.documentElement)) {
        let moTid = null;
        const obs = new MutationObserver(() => {
            if (document.hidden || moTid || !isShareUiVisible()) return;
            if (document.getElementById("suite-share-topbar-btn")?.isConnected || document.getElementById("suite-ide-share-statusbar-btn")?.isConnected) return;
            moTid = setTimeout(() => { moTid = null; mountShareButtons(); }, 300);
        });
        obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
}
