function openShareChatModal(explicitCascadeId) {
    if (window.__agyShareLivePollTid) {
        clearInterval(window.__agyShareLivePollTid);
        window.__agyShareLivePollTid = null;
    }
    const existing = document.getElementById('suite-share-chat-modal-backdrop');
    if (existing) {
        if (typeof existing.__agyCleanup === 'function') existing.__agyCleanup();
        else existing.remove();
    }

    const dark = isDarkSurface(document.body);
    const bg = dark ? '#18181b' : '#ffffff';
    const fg = dark ? '#f4f4f5' : '#18181b';
    const muted = dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)';
    const border = dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.16)';
    const inputBg = dark ? '#27272a' : '#f8fafc';

    const backdrop = el('div', 'position:fixed;inset:0;z-index:2147483640;background:rgba(0,0,0,0.58);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;', [], { id: 'suite-share-chat-modal-backdrop' });
    const modal = el('div', `width:560px;max-width:95vw;max-height:88vh;overflow-y:auto;background:${bg};color:${fg};border:1px solid ${border};border-radius:12px;padding:16px;box-shadow:0 20px 50px rgba(0,0,0,0.5);font:12.5px/1.45 system-ui,-apple-system,sans-serif;`);

    let livePollTid = null;
    let statusTimer = null;
    const onEsc = (e) => { if (e.key === 'Escape') closeModal(); };
    const closeModal = () => {
        if (livePollTid) { clearInterval(livePollTid); livePollTid = null; }
        if (window.__agyShareLivePollTid) { clearInterval(window.__agyShareLivePollTid); window.__agyShareLivePollTid = null; }
        if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
        document.removeEventListener('keydown', onEsc, true);
        backdrop.remove();
    };
    backdrop.__agyCleanup = closeModal;

    document.addEventListener('keydown', onEsc, true);
    const closeBtn = el('button', `border:none;background:transparent;color:${fg};font-size:16px;cursor:pointer;padding:2px 6px;opacity:0.75;`, '✕', { type: 'button', 'aria-label': 'Close' });
    closeBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });

    modal.appendChild(el('div', `display:flex;align-items:center;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid ${border};margin-bottom:12px;`, [
        el('div', 'display:flex;flex-direction:column;', [
            el('span', 'font-weight:700;font-size:14px;', 'LAN Share & Server Mode'),
            el('span', 'font-size:11px;opacity:0.7;', 'Share chats, host behind Nginx + domain auth, monitor live connections & history.'),
        ]),
        closeBtn,
    ]));

    const body = el('div', 'display:flex;flex-direction:column;gap:10px;');
    const bannerSlot = el('div', 'display:flex;flex-direction:column;gap:6px;');
    const tabBarSlot = el('div', 'display:flex;gap:6px;flex-wrap:wrap;');
    const formSlot = el('div', 'display:flex;flex-direction:column;gap:9px;');
    const listSlot = el('div', 'display:flex;flex-direction:column;gap:8px;');
    const statusMsg = el('div', 'font-size:11.5px;opacity:0.9;margin-top:0;');
    const clrOk = dark ? '#34d399' : '#047857';
    const clrWarn = dark ? '#fbbf24' : '#b45309';
    const clrErr = dark ? '#f87171' : '#b91c1c';
    const clrErrSoft = dark ? '#fca5a5' : '#991b1b';
    const setStatus = (text, color = clrOk, autoClearMs = 0) => {
        if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
        statusMsg.textContent = text || '';
        statusMsg.style.color = color;
        statusMsg.style.marginTop = text ? '8px' : '0';
        if (text && autoClearMs > 0) {
            statusTimer = setTimeout(() => {
                if (statusMsg.textContent === text) {
                    statusMsg.textContent = '';
                    statusMsg.style.marginTop = '0';
                }
            }, autoClearMs);
        }
    };
    const flashBtnLabel = (btn, tmpText = 'Copied') => {
        const orig = btn.dataset.origLabel || btn.textContent;
        btn.dataset.origLabel = orig;
        btn.textContent = tmpText;
        setTimeout(() => {
            if (btn.isConnected && btn.textContent === tmpText) btn.textContent = orig;
        }, 1400);
    };
    body.appendChild(bannerSlot);
    body.appendChild(tabBarSlot);
    body.appendChild(formSlot);
    body.appendChild(statusMsg);
    body.appendChild(listSlot);
    modal.appendChild(body);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);

    const activeCid = explicitCascadeId || detectActiveCascadeId() || '';
    const cleanRawTitle = (raw) => String(raw || '')
        .replace(/\s+-\s+[^-]+-\s+(?:Antigravity(?:\s+IDE)?|Jetbox|Jetski Web)$/i, '')
        .replace(/\s+-\s+(?:Antigravity(?:\s+IDE)?|Jetbox|Jetski Web)$/i, '')
        .replace(/[\u2600-\u27BF]|\uD83C[\uDF00-\uDFFF]|\uD83D[\uDC00-\uDEFF]|\uD83E[\uDD00-\uDDFF]|\uFE0E|\uFE0F/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    const isGenericTitle = (t, cid) => {
        const s = String(t || '').trim().toLowerCase();
        if (!s || s === 'antigravity' || s === 'jetbox' || s === 'jetski web' || s === 'untitled conversation') return true;
        const short = cid ? `chat ${String(cid).slice(0, 8).toLowerCase()}` : '';
        return Boolean(short && s === short);
    };
    const detectDomTitle = (cid) => {
        const cands = [];
        if (cid) {
            let row = null;
            try {
                const safeCid = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
                    ? CSS.escape(String(cid))
                    : String(cid).replace(/["\\]/g, '\\$&');
                row = document.querySelector(
                    `[data-cascade-id="${safeCid}"][data-selected="true"], [data-testid*="conversation-row"][data-cascade-id="${safeCid}"], [data-cascade-id="${safeCid}"].bg-sidebar-secondary`
                );
            } catch (_) {}
            if (row) {
                const trunc = row.querySelector('.truncate, [class*="truncate"]');
                cands.push(trunc?.textContent || row.getAttribute('aria-label') || row.textContent);
            }
        }
        const headerTitle = document.querySelector('[data-testid="conversation-view"] h1, [data-testid="coordinator-chat-header"], [data-testid="section-header"] .truncate');
        if (headerTitle) cands.push(headerTitle.textContent);
        cands.push(document.title || '');
        for (const c of cands) {
            const cleaned = cleanRawTitle(c);
            if (cleaned && !isGenericTitle(cleaned, cid)) return cleaned;
        }
        return '';
    };

    const fmtRel = (ts) => {
        const n = Number(ts || 0);
        if (!n) return '';
        const diffSec = Math.max(0, Math.round((Date.now() - n) / 1000));
        if (diffSec < 10) return 'just now';
        if (diffSec < 60) return `${diffSec}s ago`;
        if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
        if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
        return `${Math.floor(diffSec / 86400)}d ago`;
    };
    const fmtTime = (ts) => {
        const n = Number(ts || 0);
        if (!n) return 'Never';
        try { return new Date(n).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (_) { return String(n); }
    };

    let activeTitle = detectDomTitle(activeCid);
    const formState = {
        tab: 'chat', // 'chat' | 'full' | 'server' | 'history'
        historyFilter: 'all', // 'all' | 'connected' | 'created' | 'ended'
        cascadeId: activeCid,
        mode: 'interactive',
        allowFiles: true,
        allowFileWrite: false,
        allowCommands: false,
        allowShare: true,
        accountEmail: '',
        lanIp: '',
        portsInitialized: false,
        ports: { chat: 42999, full: 43000, server: 43001 },
        ttlMinutes: 60,
        maxViewers: 0,
        oneTime: false,
    };
    const srvForm = {
        initialized: false,
        enabled: false,
        username: 'admin',
        password: '',
        currentPassword: '',
        domain: '',
        bindIp: '127.0.0.1',
        port: 43001,
        ttlMinutes: 720,
        trustProxy: true,
        strictDomainOnly: false,
        lockFirstDevice: false,
    };

    let latestData = null;

    const m = {
        fg, muted, border, inputBg, bg, dark, backdrop, modal, bannerSlot, tabBarSlot, formSlot, listSlot, statusMsg,
        setStatus, flashBtnLabel, activeCid, cleanRawTitle, isGenericTitle, detectDomTitle, fmtRel, fmtTime,
        activeTitle, formState, srvForm, latestData: null,
    };
    attachShareModalLists(m);
    attachShareModalForm(m);
    m.silentRefreshStatusOnly = async function silentRefreshStatusOnly() {
        if (!document.body.contains(backdrop)) return;
        try {
            const q = activeCid ? `?activeCascadeId=${encodeURIComponent(activeCid)}` : '';
            const r = await agyShareFetch(`${getRouterBase()}/api/share/list${q}`);
            if (!r.ok) return;
            const d = await r.json();
            if (!d || d.ok === false || !document.body.contains(backdrop)) return;
            m.latestData = d;
            m.emitShareCounts(d);
            const prevScroll = modal.scrollTop;
            m.renderTabBar(d);
            if (formState.tab === 'history') {
                m.renderFormSection(d);
            } else if (formState.tab === 'server') {
                if (!listSlot.contains(document.activeElement)) m.renderActiveListSection(d);
            } else {
                const rows = Array.from(listSlot.querySelectorAll('[data-share-row]'));
                const domTokens = rows.map((elRow) => elRow.getAttribute('data-share-row') || '');
                const srvTokens = Array.isArray(d.shares) ? d.shares.map((s) => s.token) : [];
                const sameOrder = domTokens.length === srvTokens.length && domTokens.every((t, idx) => t === srvTokens[idx]);
                if (sameOrder && rows.length > 0) {
                    for (let i = 0; i < rows.length; i++) {
                        const statusNode = rows[i].querySelector('[data-conn-status="1"]');
                        if (statusNode) statusNode.replaceWith(m.buildConnStatusRow(d.shares[i], false));
                    }
                } else if (!listSlot.contains(document.activeElement)) {
                    m.renderActiveListSection(d);
                }
            }
            modal.scrollTop = prevScroll;
        } catch (_) {}
    }

    m.fetchAndUpdateState = async function fetchAndUpdateState(opts = {}) {
        if (opts.showLoading) {
            formSlot.replaceChildren(el('div', 'opacity:0.7;padding:10px 0;', 'Loading LAN share gateway state...'));
            listSlot.replaceChildren();
        }
        let res, data;
        try {
            const q = activeCid ? `?activeCascadeId=${encodeURIComponent(activeCid)}` : '';
            res = await agyShareFetch(`${getRouterBase()}/api/share/list${q}`);
            data = await res.json();
        } catch (_) {
            bannerSlot.replaceChildren();
            tabBarSlot.replaceChildren();
            formSlot.replaceChildren(el('div', `color:${clrErr};padding:10px 0;`, 'Could not reach local router. Make sure Antigravity multi-account router is running.'));
            listSlot.replaceChildren();
            return;
        }
        if (!res.ok || !data || data.ok === false) {
            bannerSlot.replaceChildren();
            tabBarSlot.replaceChildren();
            formSlot.replaceChildren(el('div', `padding:8px 10px;border-radius:8px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.4);color:${clrErrSoft};font-size:11.5px;`, data?.error || `Share API returned HTTP ${res?.status || 403}.`));
            listSlot.replaceChildren();
            return;
        }

        if (!m.activeTitle && data.activeTitle && !isGenericTitle(data.activeTitle, activeCid)) {
            m.activeTitle = data.activeTitle;
        }
        if (!formState.lanIp) {
            if (data.serverDomain && typeof location !== 'undefined' && location.hostname === data.serverDomain.split(':')[0]) {
                formState.lanIp = 'domain';
            } else if (Array.isArray(data.lanIps) && data.lanIps.length) {
                formState.lanIp = data.lanIps[0];
            }
        }

        if (data.ports && !formState.portsInitialized) {
            formState.portsInitialized = true;
            formState.ports = {
                chat: Number(data.ports.chat || 42999),
                full: Number(data.ports.full || 43000),
                server: Number(data.ports.server || 43001),
            };
        } else if (data.ports && formState.tab !== 'server') {
            formState.ports.server = Number(data.ports.server || formState.ports.server);
        }
        const srvCfg = data.server || null;
        if (srvCfg && !srvForm.initialized) {
            srvForm.initialized = true;
            srvForm.enabled = Boolean(srvCfg.enabled);
            srvForm.username = srvCfg.username || 'admin';
            srvForm.domain = srvCfg.domain || '';
            srvForm.bindIp = srvCfg.bindIp || '127.0.0.1';
            srvForm.port = Number(srvCfg.port || data.ports?.server || 43001);
            srvForm.ttlMinutes = Number(srvCfg.ttlMinutes || 720);
            srvForm.trustProxy = srvCfg.trustProxy !== undefined ? Boolean(srvCfg.trustProxy) : true;
            srvForm.strictDomainOnly = Boolean(srvCfg.strictDomainOnly);
            srvForm.lockFirstDevice = Boolean(srvCfg.lockFirstDevice);
        }

        m.latestData = data;
        m.emitShareCounts(data);
        const prevScroll = modal.scrollTop;

        bannerSlot.replaceChildren();
        if (!data.lsConnected) {
            bannerSlot.appendChild(el('div', `padding:7px 10px;border-radius:8px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.4);color:${clrWarn};font-size:11.5px;`, 'Language Server bridge not detected yet — open a chat or restart App after patching if share link returns 503.'));
        }

        m.renderTabBar(data);
        if (!opts.preserveForm || formState.tab === 'history') {
            m.renderFormSection(data);
        }
        m.renderActiveListSection(data);
        modal.scrollTop = prevScroll;
    }

    void m.fetchAndUpdateState({ showLoading: true });
    livePollTid = setInterval(() => {
        if (!document.body.contains(backdrop)) { clearInterval(livePollTid); livePollTid = null; window.__agyShareLivePollTid = null; return; }
        if (!document.hidden) void m.silentRefreshStatusOnly();
    }, 4000);
    window.__agyShareLivePollTid = livePollTid;
}

if (!__shareBootBlocked) {
    root.__antigravityShareUiLoaded = true;
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", startShareLifecycle, { once: true });
    } else {
        startShareLifecycle();
    }
}
