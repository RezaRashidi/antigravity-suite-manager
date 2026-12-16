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
    const bg = dark ? '#141416' : '#ffffff';
    const fg = dark ? '#f4f4f5' : '#0a0a0c';
    const muted = 'transparent';
    const wellBg = dark ? 'rgba(255,255,255,0.08)' : 'rgba(10,10,12,0.055)';
    const primaryBlue = dark ? '#3b82f6' : '#1a73e8';
    const keyBg = dark ? '#27272a' : '#ffffff';
    const border = dark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
    const inputBg = dark ? 'rgba(255,255,255,0.05)' : 'rgba(10,10,12,0.03)';

    const prevBodyOverflow = document.body?.style?.overflow || '';
    if (document.body?.style) document.body.style.overflow = 'hidden';

    let shareStyleEl = document.getElementById('agy-share-modal-style');
    if (!shareStyleEl && document.head) {
        shareStyleEl = document.createElement('style');
        shareStyleEl.id = 'agy-share-modal-style';
        shareStyleEl.textContent = [
            '@keyframes agy-sh-scrim{from{opacity:0;}to{opacity:1;}}',
            '@keyframes agy-sh-pop{from{opacity:0;transform:scale(0.98);}to{opacity:1;transform:scale(1);}}',
            '#suite-share-chat-modal-backdrop{position:fixed;inset:0;z-index:2147483500;background:var(--scrim,rgba(0,0,0,0.34));backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:max(12px,env(safe-area-inset-top,12px)) 12px max(12px,env(safe-area-inset-bottom,12px));box-sizing:border-box;direction:ltr;animation:agy-sh-scrim 150ms cubic-bezier(0.16,1,0.3,1);transition:opacity 130ms cubic-bezier(0.16,1,0.3,1);}',
            '#suite-share-chat-modal-backdrop.agy-closing{opacity:0;pointer-events:none;}',
            '#suite-share-chat-modal{width:600px;max-width:100%;max-height:86dvh;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;scrollbar-width:none;-ms-overflow-style:none;box-sizing:border-box;border-radius:16px;padding:20px 24px;box-shadow:0 20px 50px -12px rgba(0,0,0,0.28);font:13px/1.45 "Google Sans","Google Sans Text",Inter,var(--vscode-font-family,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;animation:agy-sh-pop 160ms cubic-bezier(0.16,1,0.3,1);transition:opacity 130ms cubic-bezier(0.16,1,0.3,1),transform 130ms cubic-bezier(0.16,1,0.3,1);}',
            '#suite-share-chat-modal::-webkit-scrollbar{display:none;}',
            '#suite-share-chat-modal-backdrop.agy-closing #suite-share-chat-modal{opacity:0;transform:scale(0.98);}',
            '.agy-sh-hdr{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding-bottom:12px;margin-bottom:12px;}',
            '.agy-sh-row{display:flex;align-items:center;gap:8px;min-width:0;}',
            '.agy-sh-lbl{width:124px;font-size:12.5px;opacity:0.86;flex-shrink:0;}',
            '.agy-sh-field{min-width:0;max-width:100%;box-sizing:border-box;border-radius:8px !important;transition:border-color 120ms ease,box-shadow 120ms ease;}',
            '.agy-sh-field:focus{outline:none;border-color:#1a73e8 !important;box-shadow:0 0 0 2px rgba(26,115,232,0.18);}',
            '.agy-sh-kb-warn{margin-left:132px;}',
            '.agy-sh-btn{touch-action:manipulation;border-radius:8px !important;transition:background 120ms ease,opacity 120ms ease;}',
            '.agy-sh-tab,.agy-sh-chip{touch-action:manipulation;border-radius:9999px !important;transition:background 120ms ease,opacity 120ms ease;}',
            '#suite-share-chat-modal input[type="checkbox"]{-webkit-appearance:none;appearance:none;width:16px;height:16px;border-radius:4px;border:1.5px solid rgba(128,128,136,0.45);background:transparent;display:inline-grid;place-content:center;cursor:pointer;flex-shrink:0;margin:0;transition:background 120ms ease,border-color 120ms ease;}',
            '#suite-share-chat-modal input[type="checkbox"]:checked{background:#1a73e8;border-color:#1a73e8;}',
            '#suite-share-chat-modal input[type="checkbox"]:checked::after{content:"";width:4px;height:8px;border:solid #ffffff;border-width:0 2px 2px 0;transform:rotate(45deg);margin-top:-2px;}',
            '@media (max-width:600px){#suite-share-chat-modal-backdrop{padding:0;}#suite-share-chat-modal{width:100vw;max-width:100vw;height:100dvh;max-height:100dvh;border-radius:0;border:none !important;padding:0 14px max(16px,env(safe-area-inset-bottom,16px));}#suite-share-chat-modal .agy-sh-hdr{position:sticky;top:0;z-index:5;padding-top:max(14px,env(safe-area-inset-top,14px));margin-left:-14px;margin-right:-14px;padding-left:14px;padding-right:14px;background:inherit;}#suite-share-chat-modal .agy-sh-row{flex-direction:column;align-items:stretch;gap:4px;}#suite-share-chat-modal .agy-sh-lbl{width:auto;}#suite-share-chat-modal .agy-sh-kb-warn{margin-left:0;}#suite-share-chat-modal input.agy-sh-field,#suite-share-chat-modal select.agy-sh-field{width:100% !important;font-size:16px !important;min-height:40px !important;padding:8px 12px !important;}#suite-share-chat-modal .agy-sh-btn,#suite-share-chat-modal .agy-sh-tab{min-height:36px;font-size:12.5px !important;}#suite-share-chat-modal .agy-sh-chip{min-height:32px;padding:4px 10px !important;font-size:11.5px !important;}}',
            '@media (max-width:440px){#suite-share-count-badge{display:none !important;}}',
            '@media (prefers-reduced-motion:reduce){#suite-share-chat-modal-backdrop,#suite-share-chat-modal{animation:none !important;transition:none !important;}}',
        ].join('');
        document.head.appendChild(shareStyleEl);
    }

    const backdrop = el('div', '', [], { id: 'suite-share-chat-modal-backdrop' });
    const modal = el('div', `background:${bg};color:${fg};border:1px solid ${border};`, [], { id: 'suite-share-chat-modal', role: 'dialog', 'aria-modal': 'true' });

    let livePollTid = null;
    let statusTimer = null;
    let activeQrLightbox = null;
    const closeQrLightbox = () => {
        if (activeQrLightbox) {
            activeQrLightbox.remove();
            activeQrLightbox = null;
        }
    };
    const onEsc = (e) => {
        if (e.key === 'Escape') {
            if (activeQrLightbox && activeQrLightbox.isConnected) {
                closeQrLightbox();
                return;
            }
            closeModal();
        }
    };
    const closeModal = () => {
        if (backdrop.classList.contains('agy-closing')) return;
        closeQrLightbox();
        if (document.body?.style) document.body.style.overflow = prevBodyOverflow;
        if (livePollTid) { clearInterval(livePollTid); livePollTid = null; }
        if (window.__agyShareLivePollTid) { clearInterval(window.__agyShareLivePollTid); window.__agyShareLivePollTid = null; }
        if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
        document.removeEventListener('keydown', onEsc, true);
        if (backdrop.classList?.add) {
            backdrop.classList.add('agy-closing');
            setTimeout(() => { if (backdrop.isConnected) backdrop.remove(); }, 135);
        } else {
            backdrop.remove();
        }
    };
    backdrop.__agyCleanup = closeModal;

    document.addEventListener('keydown', onEsc, true);
    const closeBtn = el('button', `width:28px;height:28px;border:none;border-radius:8px;background:transparent;color:${fg};font-size:16px;cursor:pointer;padding:0;opacity:0.82;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;`, '✕', { type: 'button', 'aria-label': 'Close', className: 'agy-sh-btn' });
    closeBtn.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });

    modal.appendChild(el('div', `border-bottom:1px solid ${border};`, [
        el('div', 'display:flex;flex-direction:column;min-width:0;gap:2px;', [
            el('span', 'font-weight:500;font-size:20px;letter-spacing:-0.02em;', 'LAN Share & Server Mode'),
            el('span', `font-size:12.5px;color:${dark ? '#b4b4bd' : '#4b5563'};`, 'Share chats, host behind Nginx + domain auth, monitor live connections & history.'),
        ]),
        closeBtn,
    ], { className: 'agy-sh-hdr' }));

    const body = el('div', 'display:flex;flex-direction:column;gap:12px;');
    const bannerSlot = el('div', 'display:flex;flex-direction:column;gap:6px;');
    const tabBarSlot = el('div', `display:inline-flex;padding:3px;border-radius:9999px;background:${wellBg};border:none;gap:2px;flex-wrap:wrap;width:100%;box-sizing:border-box;`);
    const formSlot = el('div', 'display:flex;flex-direction:column;gap:9px;');
    const createdBannerSlot = el('div', 'display:flex;flex-direction:column;gap:6px;');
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
    body.appendChild(createdBannerSlot);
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

    const getQrBuilder = () => {
        if (typeof buildQrSvgElement === 'function') return buildQrSvgElement;
        return root.__AntigravityQrSvg?.buildQrSvgElement || null;
    };

    const openQrLightbox = (initialUrl, title, altUrls = []) => {
        const qrFn = getQrBuilder();
        if (!qrFn) return;
        closeQrLightbox();
        let curUrl = String(initialUrl || '');
        const lbBackdrop = el('div', 'position:fixed;inset:0;z-index:2147483642;background:rgba(2,6,23,0.78);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:max(14px,env(safe-area-inset-top,14px)) 14px max(14px,env(safe-area-inset-bottom,14px));box-sizing:border-box;direction:ltr;', [], { id: 'suite-share-qr-lightbox' });
        const lbCard = el('div', `width:min(380px,100%);max-height:92dvh;overflow-y:auto;box-sizing:border-box;background:${bg};color:${fg};border:1px solid ${border};border-radius:14px;padding:16px;box-shadow:0 24px 60px rgba(0,0,0,0.6);display:flex;flex-direction:column;align-items:center;gap:10px;`);
        const lbClose = el('button', `min-width:44px;min-height:44px;border:none;background:transparent;color:${fg};font-size:18px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;`, '✕', { type: 'button', 'aria-label': 'Close QR preview' });
        lbClose.addEventListener('click', closeQrLightbox);
        lbBackdrop.addEventListener('click', (ev) => { if (ev.target === lbBackdrop) closeQrLightbox(); });
        lbCard.appendChild(el('div', 'width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;', [
            el('span', 'font-weight:700;font-size:14px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', title || 'Scan QR on Phone'),
            lbClose,
        ]));
        const svgSlot = el('div', 'padding:12px;background:#ffffff;border-radius:12px;border:1px solid rgba(15,23,42,0.16);display:flex;align-items:center;justify-content:center;max-width:100%;');
        const urlTxt = el('div', 'width:100%;font-family:monospace;font-size:11.5px;opacity:0.85;text-align:center;overflow-wrap:anywhere;', curUrl);
        const renderTarget = (u) => {
            curUrl = String(u || '');
            urlTxt.textContent = curUrl;
            const svgEl = qrFn(curUrl, 240, 3);
            if (svgEl) {
                svgEl.style.width = 'min(68vw, 250px)';
                svgEl.style.height = 'auto';
                svgSlot.replaceChildren(svgEl);
            }
        };
        renderTarget(curUrl);
        lbCard.appendChild(svgSlot);
        lbCard.appendChild(urlTxt);
        const allOpts = Array.isArray(altUrls) ? altUrls.filter((x) => x && x.url) : [];
        if (allOpts.length > 0) {
            const pills = el('div', 'width:100%;display:flex;flex-wrap:wrap;justify-content:center;gap:6px;');
            for (const opt of allOpts) {
                const pBtn = el('button', `min-height:34px;padding:4px 10px;border-radius:999px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;font-family:monospace;cursor:pointer;`, opt.label || opt.url.replace(/^https?:\/\//, ''), { type: 'button', className: 'agy-sh-chip' });
                pBtn.addEventListener('click', () => renderTarget(opt.url));
                pills.appendChild(pBtn);
            }
            lbCard.appendChild(pills);
        }
        const cpLb = el('button', `width:100%;min-height:38px;padding:8px 14px;border-radius:8px;border:none;background:${primaryBlue};color:#ffffff;font-size:13px;font-weight:500;cursor:pointer;`, 'Copy URL', { type: 'button', className: 'agy-sh-btn' });
        cpLb.addEventListener('click', async () => {
            if (await copyShareTextSafe(curUrl)) flashBtnLabel(cpLb, 'Copied!');
        });
        lbCard.appendChild(cpLb);
        lbBackdrop.appendChild(lbCard);
        document.body.appendChild(lbBackdrop);
        activeQrLightbox = lbBackdrop;
    };

    const renderQrWidget = (initialUrl, altUrls = [], opts = {}) => {
        const qrFn = getQrBuilder();
        if (!qrFn || !initialUrl) return null;
        let curUrl = String(initialUrl);
        const wrap = el('div', `margin-top:4px;padding:10px;border-radius:9px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;align-items:center;gap:8px;`);
        const frame = el('div', 'padding:8px;border-radius:10px;background:#ffffff;border:1px solid rgba(15,23,42,0.14);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;', [], { title: 'Tap to enlarge QR' });
        const urlCap = el('div', 'width:100%;text-align:center;font-family:monospace;font-size:10.5px;opacity:0.82;overflow-wrap:anywhere;', curUrl);
        const setUrl = (nextUrl) => {
            curUrl = String(nextUrl || initialUrl);
            urlCap.textContent = curUrl;
            const svg = qrFn(curUrl, opts.size || 136, 3);
            if (svg) frame.replaceChildren(svg);
        };
        setUrl(curUrl);
        const openFull = () => openQrLightbox(curUrl, opts.title || 'Scan QR on Phone', [{ label: 'Default', url: initialUrl }, ...(altUrls || [])]);
        frame.addEventListener('click', openFull);
        wrap.appendChild(frame);
        wrap.appendChild(urlCap);
        const btns = el('div', 'display:flex;gap:6px;flex-wrap:wrap;justify-content:center;');
        const enlargeBtn = el('button', `min-height:32px;padding:4px 10px;border-radius:6px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;font-weight:600;cursor:pointer;`, 'Enlarge QR', { type: 'button', className: 'agy-sh-btn' });
        enlargeBtn.addEventListener('click', openFull);
        const copyQrUrlBtn = el('button', `min-height:32px;padding:4px 10px;border-radius:6px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Copy URL', { type: 'button', className: 'agy-sh-btn' });
        copyQrUrlBtn.addEventListener('click', async () => {
            if (await copyShareTextSafe(curUrl)) flashBtnLabel(copyQrUrlBtn, 'Copied');
        });
        btns.appendChild(enlargeBtn);
        btns.appendChild(copyQrUrlBtn);
        wrap.appendChild(btns);
        wrap.__setQrUrl = setUrl;
        return wrap;
    };

    const m = {
        fg, muted, wellBg, primaryBlue, keyBg, border, inputBg, bg, dark, backdrop, modal, bannerSlot, tabBarSlot, formSlot, createdBannerSlot, listSlot, statusMsg,
        setStatus, flashBtnLabel, activeCid, cleanRawTitle, isGenericTitle, detectDomTitle, fmtRel, fmtTime,
        activeTitle, formState, srvForm, latestData: null, renderQrWidget, openQrLightbox,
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
