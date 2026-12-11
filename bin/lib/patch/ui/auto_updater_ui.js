// Antigravity Turbo Unified In-App & In-IDE Control Center (Pure-DOM, Zero innerHTML, Material Design 3 Light/Dark)
(function initTurboAndUpdaterUi() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__antigravityAutoUpdaterUiInit) return;
    window.__antigravityAutoUpdaterUiInit = true;

    const gwCfg = window.__AGY_SHARE_GATEWAY_CONFIG__;
    const hostName = (typeof location !== 'undefined' && location.hostname) ? String(location.hostname).toLowerCase() : '';
    const isLoopback = !hostName || hostName === '127.0.0.1' || hostName === 'localhost' || hostName === '::1' || hostName === '[::1]';
    const isGuestOrRemote = Boolean(gwCfg?.isGuest || gwCfg?.isRemoteClient || ((location.protocol === 'http:' || location.protocol === 'https:') && !isLoopback));
    if (isGuestOrRemote) return;

    const getRouterBase = () => window.__AGY_ROUTER_HOST__ || 'http://127.0.0.1:41999';
    const detectTarget = () => {
        if (window.__AGY_UPDATER_TARGET__ === 'ide' || window.__AGY_UPDATER_TARGET__ === 'app') return window.__AGY_UPDATER_TARGET__;
        if (window.__ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_LOADED__ || window.__antigravityMountIdeExperiments) return 'ide';
        const url = String(location.href || '');
        if (url.startsWith('vscode-file:') || url.includes('workbench-jetski-agent')) return 'ide';
        return 'app';
    };

    let viewTarget = null;
    let lastInfo = null;
    let lastTurboState = null;
    let lastAccState = null;
    let activeTab = 'control';
    let pollTimer = null;
    let fastStatusTimer = null;
    let errAutoTimer = null;
    let errAutoEnabled = false;
    let mountObs = null;
    let mountDebounce = null;
    let busyPatchMap = {};
    let confirmActionMap = {};
    let selectedBackupCat = 'all';
    let backupLabelVal = '';
    let cliOutputText = '';
    let benchOutputText = '';
    let cliBackups = [];
    let cliUsageData = null;
    let lastShareSummary = null;
    let errSearchQuery = '';
    let errResults = [];
    let errLogTail = '';
    let toastMsg = '';
    let toastKind = 'info';
    let toastTimer = null;
    let seenBadgeSig = '';
    try { seenBadgeSig = (typeof localStorage !== 'undefined' && localStorage.getItem('agy_turbo_seen_badge_sig')) || ''; } catch (_) {}

    function getViewTarget() {
        return viewTarget || detectTarget();
    }

    function detectIsDarkTheme() {
        try {
            const rootEl = document.documentElement;
            const bodyEl = document.body;
            const wb = document.querySelector('.monaco-workbench');
            if (wb) {
                if (wb.classList.contains('vs') && !wb.classList.contains('vs-dark')) return false;
                if (wb.classList.contains('vs-dark') || wb.classList.contains('hc-black')) return true;
            }
            if (rootEl?.classList?.contains('light') || bodyEl?.classList?.contains('light') || rootEl?.getAttribute('data-theme') === 'light') return false;
            if (rootEl?.classList?.contains('dark') || bodyEl?.classList?.contains('dark') || rootEl?.getAttribute('data-theme') === 'dark') return true;
            const bgSample = getComputedStyle(bodyEl || rootEl).backgroundColor;
            const m = bgSample && bgSample.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
            if (m && (m[4] === undefined || Number(m[4]) > 0.1)) {
                const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
                return lum < 0.5;
            }
        } catch (_) {}
        return window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true;
    }

    function domEl(tag, opts, children) {
        const n = document.createElement(tag);
        if (opts) {
            if (opts.id) n.id = opts.id;
            if (opts.className) n.className = opts.className;
            if (opts.style && n.style) n.style.cssText = opts.style;
            if (opts.text !== undefined) n.textContent = String(opts.text);
            if (opts.type) n.type = opts.type;
            if (opts.title) n.title = String(opts.title);
            if (opts.placeholder) n.placeholder = String(opts.placeholder);
            if (opts.value !== undefined) n.value = String(opts.value);
            if (opts.disabled !== undefined) n.disabled = Boolean(opts.disabled);
            if (opts.checked !== undefined) n.checked = Boolean(opts.checked);
            if (opts.attrs && typeof n.setAttribute === 'function') {
                for (const [k, v] of Object.entries(opts.attrs)) {
                    if (v !== undefined && v !== null) n.setAttribute(k, String(v));
                }
            }
        }
        if (Array.isArray(children) && typeof n.appendChild === 'function') {
            for (const c of children) {
                if (c === null || c === undefined || c === false) continue;
                n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            }
        }
        return n;
    }

    function buildBoltSvg(sz = 12) {
        if (typeof document.createElementNS !== 'function') return null;
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', String(sz));
        svg.setAttribute('height', String(sz));
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('aria-hidden', 'true');
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', 'M13.5 2L4 14h6.5l-1 8L20 10h-6.5l0-8z');
        svg.appendChild(p);
        return svg;
    }

    function ensureStyles() {
        if (document.getElementById('suite-auto-updater-style')) return;
        const st = document.createElement('style');
        st.id = 'suite-auto-updater-style';
        st.textContent = [
            '.suite-turbo-dot{position:absolute;top:4px;right:4px;width:5px;height:5px;border-radius:50%;background:#1A73E8;display:none;}',
            '#suite-turbo-topbar-btn.has-update .suite-turbo-dot{display:block;background:#4C8DF6;}',
            '#suite-turbo-topbar-btn.updating .suite-turbo-dot{display:block;background:#F59E0B;}',
            '.suite-turbo-ide-btn{position:relative;cursor:pointer!important;padding:0 8px!important;display:inline-flex!important;align-items:center!important;gap:4px!important;font-size:11px!important;height:100%!important;line-height:22px!important;user-select:none!important;text-decoration:none!important;white-space:nowrap!important;color:inherit!important;opacity:.92;}',
            '.suite-turbo-ide-btn:hover{opacity:1;background:rgba(128,128,128,0.14);}',
            '.suite-turbo-ide-btn .suite-turbo-dot{position:static;width:5px;height:5px;}',
            '#suite-turbo-modal-backdrop{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,0.42);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);font-family:system-ui,-apple-system,"Segoe UI","Inter","Noto Sans",sans-serif;}',
            '#suite-turbo-modal-sheet{--tb-bg:#F8F9FC;--tb-card:#FFFFFF;--tb-sub:#F0F2F7;--tb-alt:#E9EDF5;--tb-track:#E1E6F0;--tb-fg:#1F242D;--tb-muted:#545D6E;--tb-border:#DDE2EC;--tb-accent:#1A73E8;--tb-primary-btn:#1A73E8;--tb-sel-bg:#D3E3FD;--tb-sel-fg:#041E49;--tb-green:#1E8E3E;--tb-amber:#D97706;--tb-red:#D93025;width:920px;max-width:calc(100vw - 24px);height:680px;max-height:90vh;display:flex;flex-direction:column;border-radius:16px;background:var(--tb-bg);color:var(--tb-fg);border:1px solid var(--tb-border);box-shadow:0 24px 64px rgba(0,0,0,0.28);overflow:hidden;font-size:15px;direction:ltr;}',
            '#suite-turbo-modal-sheet.tb-dark{--tb-bg:#111318;--tb-card:#1C2029;--tb-sub:#161920;--tb-alt:#242936;--tb-track:#2C3242;--tb-fg:#E8EBF2;--tb-muted:#B4BDCE;--tb-border:#2A303D;--tb-accent:#4C8DF6;--tb-primary-btn:#1A73E8;--tb-sel-bg:#1B3258;--tb-sel-fg:#D3E3FD;--tb-green:#34C759;--tb-amber:#F59E0B;--tb-red:#F28B82;background:#111318;color:#E8EBF2;border-color:#2A303D;box-shadow:0 24px 64px rgba(0,0,0,0.68);}',
            '#suite-turbo-modal-sheet.tb-light{background:#F8F9FC;color:#1F242D;border-color:#DDE2EC;}',
            '.tb-hdr{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--tb-border);background:var(--tb-sub);flex-shrink:0;}',
            '.tb-split{display:flex;flex:1;min-height:0;overflow:hidden;}',
            '.tb-sidebar{width:222px;flex-shrink:0;border-right:1px solid var(--tb-border);padding:12px 10px;display:flex;flex-direction:column;gap:4px;background:var(--tb-sub);overflow-y:auto;}',
            '.tb-nav-btn{border:none;background:transparent;color:var(--tb-muted);padding:10px 14px;border-radius:999px;font-size:14.5px;font-weight:500;cursor:pointer;text-align:left;white-space:nowrap;transition:all .14s;}',
            '.tb-nav-btn:hover{color:var(--tb-fg);background:var(--tb-alt);}',
            '.tb-nav-btn.active{background:var(--tb-sel-bg);color:var(--tb-sel-fg);font-weight:600;}',
            '.tb-main{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden;position:relative;}',
            '#suite-turbo-toast-slot{position:absolute;right:18px;bottom:16px;z-index:20;max-width:480px;display:flex;flex-direction:column;gap:8px;pointer-events:none;}',
            '.tb-toast{display:flex;align-items:center;gap:10px;padding:10px 14px;border-radius:14px;background:var(--tb-card);border:1.5px solid var(--tb-border);box-shadow:0 12px 32px rgba(0,0,0,0.34);font-size:13.5px;font-weight:600;pointer-events:auto;color:var(--tb-fg);}',
            '.tb-toast.ok{border-color:var(--tb-green);}',
            '.tb-toast.err{border-color:var(--tb-red);}',
            '.tb-toast.warn{border-color:var(--tb-amber);}',
            '.tb-toast.info{border-color:var(--tb-accent);}',
            '.tb-toast-tag{font-size:11.5px;padding:3px 9px;border-radius:999px;font-weight:700;flex-shrink:0;}',
            '.tb-toast.ok .tb-toast-tag{background:rgba(52,199,89,0.16);color:var(--tb-green);}',
            '.tb-toast.err .tb-toast-tag{background:rgba(242,139,130,0.18);color:var(--tb-red);}',
            '.tb-toast.warn .tb-toast-tag{background:rgba(245,158,11,0.18);color:var(--tb-amber);}',
            '.tb-toast.info .tb-toast-tag{background:rgba(76,141,246,0.16);color:var(--tb-accent);}',
            '.tb-seg{display:inline-flex;padding:3px;border-radius:999px;background:var(--tb-track);border:1px solid var(--tb-border);gap:3px;}',
            '.tb-seg-btn{border:1px solid transparent;background:transparent;color:var(--tb-muted);padding:6px 15px;border-radius:999px;font-size:14px;font-weight:500;cursor:pointer;transition:all .14s;}',
            '.tb-seg-btn:hover{color:var(--tb-fg);}',
            '.tb-seg-btn.active{background:var(--tb-sel-bg);color:var(--tb-sel-fg);border-color:var(--tb-accent);font-weight:600;}',
            '.tb-body{padding:16px 18px;overflow-y:auto;display:flex;flex-direction:column;gap:13px;flex:1;}',
            '.tb-card{background:var(--tb-card);border:1px solid var(--tb-border);border-radius:14px;padding:15px;display:flex;flex-direction:column;gap:10px;}',
            '.tb-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:12px;background:var(--tb-alt);border:1px solid var(--tb-border);}',
            '.tb-div-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 2px;border-bottom:1px solid var(--tb-border);}',
            '.tb-div-row:last-child{border-bottom:none;padding-bottom:2px;}',
            '.tb-kpi-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;}',
            '.tb-radio-card{display:flex;flex-direction:column;gap:4px;padding:11px 13px;border-radius:12px;background:var(--tb-card);border:1px solid var(--tb-border);cursor:pointer;text-align:left;}',
            '.tb-radio-card.selected{border-color:var(--tb-accent);border-width:1.5px;background:var(--tb-sel-bg);color:var(--tb-sel-fg);}',
            '.tb-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px;}',
            '.tb-btn{border:none;background:var(--tb-primary-btn);color:#FFFFFF;border-radius:999px;padding:8px 16px;font-size:14px;font-weight:600;cursor:pointer;transition:filter .12s;white-space:nowrap;}',
            '.tb-btn:hover{filter:brightness(1.08);}',
            '.tb-btn:disabled{opacity:0.45;cursor:not-allowed;}',
            '.tb-btn.sec{background:var(--tb-alt);color:var(--tb-fg);border:1px solid var(--tb-border);font-weight:500;}',
            '.tb-btn.danger{background:rgba(242,139,130,0.16);color:var(--tb-red);border:1px solid rgba(242,139,130,0.34);}',
            '.tb-btn.warn{background:rgba(245,158,11,0.16);color:var(--tb-amber);border:1px solid rgba(245,158,11,0.4);}',
            '.tb-input{background:var(--tb-sub);color:var(--tb-fg);border:1px solid var(--tb-border);border-radius:10px;padding:8px 11px;font-size:13px;outline:none;}',
            '.tb-input:focus{border-color:var(--tb-accent);}',
            '.tb-switch{position:relative;width:40px;height:22px;border-radius:999px;border:none;background:var(--tb-track);cursor:pointer;padding:0;flex-shrink:0;transition:background .15s;}',
            '.tb-switch[aria-checked="true"]{background:var(--tb-green);}',
            '.tb-switch:disabled{opacity:0.45;cursor:wait;}',
            '.tb-switch-knob{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#FFFFFF;box-shadow:0 1px 2px rgba(0,0,0,0.28);transition:transform .15s;}',
            '.tb-switch[aria-checked="true"] .tb-switch-knob{transform:translateX(18px);}',
            '.tb-badge{font-size:12px;padding:3px 10px;border-radius:999px;font-weight:600;background:var(--tb-track);color:var(--tb-muted);white-space:nowrap;}',
            '.tb-badge.sel{background:var(--tb-primary-btn);color:#FFFFFF;}',
            '.tb-badge.warn{background:rgba(245,158,11,0.16);color:var(--tb-amber);}',
            '.tb-pre{margin:0;padding:11px;border-radius:10px;background:var(--tb-sub);border:1px solid var(--tb-border);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.5;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;}',
            '@media (max-width:740px){.tb-split{flex-direction:column;}.tb-sidebar{width:100%;flex-direction:row;flex-wrap:wrap;border-right:none;border-bottom:1px solid var(--tb-border);max-height:124px;padding:8px 10px;}.tb-nav-btn{padding:7px 12px;font-size:13.5px;}.tb-kpi-grid{grid-template-columns:repeat(auto-fit,minmax(170px,1fr));}.tb-grid2{grid-template-columns:1fr;}.tb-row,.tb-div-row,.tb-hdr{flex-wrap:wrap;}}',
            '@media (max-width:520px){.tb-kpi-grid{grid-template-columns:1fr;}.tb-body{padding:12px;}}',
        ].join('');
        (document.head || document.documentElement).appendChild(st);
    }

    function summarizeToastText(raw) {
        const s = String(raw || '').trim();
        if (!s) return '';
        const firstLine = s.split('\n').map((x) => x.trim()).find(Boolean) || s;
        return firstLine.length > 115 ? `${firstLine.slice(0, 112)}...` : firstLine;
    }

    function showToast(msg, kind = 'ok', autoMs = 5000) {
        toastMsg = summarizeToastText(msg);
        toastKind = kind;
        if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
        const dur = kind === 'err' ? 9000 : (autoMs > 0 ? autoMs : 4500);
        if (toastMsg) {
            toastTimer = setTimeout(() => {
                toastMsg = '';
                renderToastSlot();
            }, dur);
        }
        renderToastSlot();
    }

    function clearToast() {
        if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
        toastMsg = '';
        renderToastSlot();
    }

    function renderToastSlot() {
        const slot = document.getElementById('suite-turbo-toast-slot');
        if (!slot) return;
        if (!toastMsg) {
            slot.replaceChildren();
            return;
        }
        const tagLbl = toastKind === 'err' ? 'ERROR' : (toastKind === 'warn' ? 'NOTICE' : (toastKind === 'info' ? 'INFO' : 'OK'));
        const closeBtn = domEl('button', {
            type: 'button',
            className: 'tb-btn sec',
            text: 'Dismiss',
            style: 'padding:4px 10px;font-size:12px;',
            title: 'Dismiss notification',
        });
        closeBtn.addEventListener('click', clearToast);
        slot.replaceChildren(domEl('div', { className: `tb-toast ${toastKind}` }, [
            domEl('span', { className: 'tb-toast-tag', text: tagLbl }),
            domEl('span', { text: toastMsg, style: 'flex:1;min-width:0;word-break:break-word;line-height:1.35;' }),
            closeBtn,
        ]));
    }

    function findTurboMountPoint() {
        const rtlWrap = document.getElementById('rtl-topbar-wrapper');
        if (rtlWrap && rtlWrap.parentElement) return { host: rtlWrap.parentElement, before: rtlWrap.nextElementSibling, isIdeStatus: false };
        const expWrap = document.getElementById('suite-flags-topbar-wrapper');
        if (expWrap && expWrap.parentElement) return { host: expWrap.parentElement, before: expWrap, isIdeStatus: false };
        const moreBtn = document.querySelector('[data-testid="titlebar-more-actions"], [data-testid="install-editor"]');
        if (moreBtn && moreBtn.parentElement) return { host: moreBtn.parentElement, before: moreBtn, isIdeStatus: false };
        const statusRight = document.querySelector('.part.statusbar .right-items, .part.statusbar .items-container.right-items, [id="workbench.parts.statusbar"] .right-items');
        if (statusRight) return { host: statusRight, before: statusRight.firstElementChild, isIdeStatus: true };
        return null;
    }

    function getOrMountButton() {
        ensureStyles();
        let wrap = document.getElementById('suite-turbo-topbar-wrapper');
        let btn = document.getElementById('suite-turbo-topbar-btn');
        if (btn && btn.isConnected) return btn;
        const place = findTurboMountPoint();
        if (!place || !place.host) return null;

        if (!wrap) {
            wrap = domEl('div', {
                id: 'suite-turbo-topbar-wrapper',
                style: place.isIdeStatus ? 'display:inline-flex;align-items:center;height:100%;' : 'position:relative;display:inline-flex;align-items:center;app-region:no-drag;',
            });
            const bolt = buildBoltSvg(place.isIdeStatus ? 11 : 12);
            const label = domEl('span', { id: 'suite-turbo-label', text: 'Turbo' });
            const dot = domEl('span', { className: 'suite-turbo-dot', id: 'suite-turbo-dot' });
            btn = domEl(place.isIdeStatus ? 'a' : 'button', {
                id: 'suite-turbo-topbar-btn',
                type: place.isIdeStatus ? undefined : 'button',
                className: place.isIdeStatus
                    ? 'statusbar-item right suite-turbo-ide-btn'
                    : 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
                style: place.isIdeStatus ? '' : 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;',
                title: 'Antigravity Turbo Control Center',
            }, [bolt, label, dot]);
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                markBadgeSeen();
                updateButtonVisual();
                openUpdaterModal();
            });
            wrap.appendChild(btn);
        }

        if (place.before && place.before.parentElement === place.host) {
            place.host.insertBefore(wrap, place.before);
        } else {
            place.host.appendChild(wrap);
        }
        return btn;
    }

    function computeBadgeSignature() {
        const info = lastInfo;
        const upds = lastTurboState?.updaters;
        const pendingRestart = Boolean(window.__antigravityFlagsController?.getState?.()?.pendingRestart);
        const appUpd = Boolean(info?.updateAvailable || upds?.app?.updateAvailable);
        const ideUpd = Boolean(upds?.ide?.updateAvailable);
        const patchUpd = Boolean(info?.patchUpdateAvailable || upds?.app?.patchUpdateAvailable || upds?.ide?.patchUpdateAvailable);
        if (!appUpd && !ideUpd && !patchUpd && !pendingRestart) return '';
        const appV = appUpd ? String(upds?.app?.latestVersion || info?.latestVersion || '1') : '';
        const ideV = ideUpd ? String(upds?.ide?.latestVersion || '1') : '';
        return `a:${appV}|i:${ideV}|p:${patchUpd ? 1 : 0}|r:${pendingRestart ? 1 : 0}`;
    }

    function markBadgeSeen() {
        const sig = computeBadgeSignature();
        if (!sig) return;
        seenBadgeSig = sig;
        try {
            if (typeof localStorage !== 'undefined') localStorage.setItem('agy_turbo_seen_badge_sig', sig);
        } catch (_) {}
    }

    function updateButtonVisual() {
        const btn = getOrMountButton();
        if (!btn) return;
        const info = lastInfo;
        const st = info && info.status;
        const badgeSig = computeBadgeSignature();
        const isUnseenUpdate = Boolean(badgeSig && badgeSig !== seenBadgeSig);
        btn.classList.remove('has-update', 'updating');
        if (st && st.updating) {
            btn.classList.add('updating');
            btn.title = st.message || 'Turbo update in progress...';
            return;
        }
        if (isUnseenUpdate) {
            btn.classList.add('has-update');
            btn.title = 'Antigravity Turbo — Update or Restart pending';
            return;
        }
        btn.title = 'Antigravity Turbo Control Center';
    }

    async function fetchShareSummary() {
        try {
            const res = await fetch(getRouterBase() + '/api/share/list');
            if (!res.ok) return null;
            const j = await res.json();
            if (j && j.counts) {
                lastShareSummary = { ...j.counts, serverEnabled: Boolean(j.server?.enabled), url: j.server?.url || '' };
            } else if (Array.isArray(j?.shares)) {
                let limited = 0, full = 0;
                for (const s of j.shares) { if (s?.scope === 'full') full += 1; else limited += 1; }
                lastShareSummary = { total: limited + full, limited, full, serverEnabled: Boolean(j?.server?.enabled), url: j?.server?.url || '' };
            }
            return lastShareSummary;
        } catch (_) {
            return null;
        }
    }

    function resolveShareOpener() {
        const sc = window.__antigravityShareController;
        if (sc && typeof sc.isShareVisible === 'function' && !sc.isShareVisible()) return null;
        if (sc && typeof sc.openShare === 'function') return () => sc.openShare();
        const fc = window.__antigravityFlagsController;
        if (fc && typeof fc.isShareVisible === 'function' && !fc.isShareVisible()) return null;
        if (fc && typeof fc.openShare === 'function') return () => fc.openShare();
        const feat = window.__antigravitySuiteFeatures;
        if (feat && typeof feat.openShareChatModal === 'function') return () => feat.openShareChatModal();
        return null;
    }

    async function fetchCheck(force) {
        try {
            const target = getViewTarget();
            const q = `?target=${encodeURIComponent(target)}${force ? '&force=1' : ''}`;
            const [updRes, turboRes, accRes] = await Promise.all([
                fetch(getRouterBase() + '/api/updater/check' + q),
                fetch(getRouterBase() + '/api/turbo/state' + q).catch(() => null),
                fetch(getRouterBase() + '/api/multi-account/state').catch(() => null),
            ]);
            if (turboRes && turboRes.ok) {
                try { lastTurboState = await turboRes.json(); } catch (_) {}
            }
            if (accRes && accRes.ok) {
                try { lastAccState = await accRes.json(); } catch (_) {}
            }
            if (updRes && updRes.ok) {
                const data = await updRes.json();
                if (data && data.ok) lastInfo = data;
            }
            updateButtonVisual();
            syncFastPoll();
            renderModalBody();
            return lastInfo;
        } catch (_) {
            return null;
        }
    }

    async function fetchErrors(refreshNotice = false) {
        try {
            const q = String(errSearchQuery || '').trim();
            const isErrId = /^ERR-/i.test(q);
            const qs = isErrId ? `?id=${encodeURIComponent(q)}&limit=35` : `?search=${encodeURIComponent(q)}&limit=35`;
            const res = await fetch(getRouterBase() + '/api/turbo/errors' + qs);
            const data = await res.json();
            errResults = Array.isArray(data.errors) ? data.errors : [];
            if (!errLogTail || q) {
                const lr = await fetch(getRouterBase() + '/api/turbo/logs?q=' + encodeURIComponent(q));
                const ld = await lr.json().catch(() => null);
                errLogTail = data.logText || ld?.text || '';
            }
            if (refreshNotice) showToast(`Refreshed ${errResults.length} error log entry(ies)`, 'ok', 3500);
        } catch (err) {
            if (refreshNotice) showToast(`Error refresh failed: ${err?.message || 'network'}`, 'err');
        }
        renderModalBody();
    }

    async function fetchStatusOnly() {
        try {
            const target = getViewTarget();
            const res = await fetch(getRouterBase() + `/api/updater/status?target=${encodeURIComponent(target)}`);
            if (!res.ok) return;
            const st = await res.json();
            if (lastInfo) lastInfo.status = st;
            else lastInfo = { target, status: st };
            updateButtonVisual();
            renderModalBody();
            if (!st.updating) {
                stopFastPoll();
                void fetchCheck(true);
            }
        } catch (_) {}
    }

    function syncFastPoll() {
        if (lastInfo?.status?.updating) {
            if (!fastStatusTimer) fastStatusTimer = setInterval(() => { void fetchStatusOnly(); }, 1600);
        } else {
            stopFastPoll();
        }
    }

    function stopFastPoll() {
        if (fastStatusTimer) { clearInterval(fastStatusTimer); fastStatusTimer = null; }
    }

    async function postTurbo(pathSuffix, body) {
        try {
            const res = await fetch(getRouterBase() + '/api/turbo/' + pathSuffix, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body || {}),
            });
            return await res.json();
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : 'Request failed' };
        }
    }

    async function postMultiAccount(pathSuffix, body) {
        try {
            const res = await fetch(getRouterBase() + '/api/multi-account/' + pathSuffix, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body || {}),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                return { ok: false, status: res.status, error: data?.error || `HTTP ${res.status}`, ...data };
            }
            return data;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : 'Request failed' };
        }
    }

    async function triggerApply(mode, extra) {
        const target = extra?.target || getViewTarget();
        try {
            const endpoint = (extra && (extra.version || extra.url)) ? '/api/turbo/apply' : '/api/updater/apply';
            const res = await fetch(getRouterBase() + endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ target, mode, ...(extra || {}) }),
            });
            const out = await res.json();
            if (out && out.alreadyUpToDate) {
                showToast(out.message || `${target.toUpperCase()} patches are already up to date`, 'ok');
                void fetchStatusOnly();
                renderModalBody();
                return out;
            }
            if (out && out.status) {
                if (!lastInfo) lastInfo = { target };
                lastInfo.status = out.status;
                updateButtonVisual();
                syncFastPoll();
                showToast(out.status.message || `Started ${mode} for ${target.toUpperCase()}`, 'info');
                renderModalBody();
            } else if (out && out.ok) {
                showToast(`Started ${mode} update for ${target.toUpperCase()}`, 'ok');
                void fetchStatusOnly();
                syncFastPoll();
            } else if (out && out.error) {
                showToast(out.error, 'err');
            }
            return out;
        } catch (err) {
            showToast(err?.message || 'Update request failed', 'err');
            return { ok: false, error: err && err.message ? err.message : 'Request failed' };
        }
    }

    function confirmTwiceBtn(key, label, confirmLabel, className, onConfirmed) {
        const armed = Boolean(confirmActionMap[key] && Date.now() < confirmActionMap[key]);
        const btn = domEl('button', {
            className: armed ? 'tb-btn warn' : className,
            type: 'button',
            text: armed ? confirmLabel : label,
        });
        btn.addEventListener('click', async () => {
            if (!confirmActionMap[key] || Date.now() >= confirmActionMap[key]) {
                confirmActionMap[key] = Date.now() + 4500;
                showToast(`Click "${confirmLabel}" within 4s to confirm.`, 'info', 4000);
                renderModalBody();
                return;
            }
            delete confirmActionMap[key];
            await onConfirmed();
        });
        return btn;
    }

    function fmtTokCompact(n) {
        const v = Number(n || 0);
        if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
        if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
        if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
        return String(Math.round(v));
    }

    function closeTurboAndOpenUsage(range = 'today') {
        if (errAutoTimer) { clearInterval(errAutoTimer); errAutoTimer = null; errAutoEnabled = false; }
        document.getElementById('suite-turbo-modal-backdrop')?.remove();
        const fCtrl = window.__antigravityFlagsController;
        const feat = window.__antigravitySuiteFeatures;
        if (fCtrl?.openUsage) {
            fCtrl.openUsage('all', range || 'today');
        } else if (feat?.openUsageDashboardModal) {
            feat.openUsageDashboardModal('all', 'overview', '', range || 'today');
        } else {
            showToast('Usage Dashboard patch is not active yet — apply Experiments patch', 'warn');
        }
    }

    function renderControlCenterTab(info, turboState, nodes) {
        const appU = turboState?.updaters?.app || {};
        const ideU = turboState?.updaters?.ide || {};
        const appPatches = (turboState?.patches?.app || []).filter((p) => p.supportedOnCurrentOS !== false);
        const idePatches = (turboState?.patches?.ide || []).filter((p) => p.supportedOnCurrentOS !== false);
        const appTotalCnt = appPatches.length;
        const ideTotalCnt = idePatches.length;
        const appPatchedCnt = appPatches.filter((p) => p.installed).length;
        const idePatchedCnt = idePatches.filter((p) => p.installed).length;
        const appOutdatedCnt = appPatches.filter((p) => p.installed && p.outdated).length;
        const ideOutdatedCnt = idePatches.filter((p) => p.installed && p.outdated).length;
        const appMissingCnt = appPatches.filter((p) => !p.installed).length;
        const ideMissingCnt = idePatches.filter((p) => !p.installed).length;
        const totalOutdatedCnt = appOutdatedCnt + ideOutdatedCnt;
        const totalMissingCnt = appMissingCnt + ideMissingCnt;
        const anyUnpatchedCC = (turboState?.app?.installed && appPatchedCnt === 0) || (turboState?.ide?.installed && idePatchedCnt === 0);
        const isWin = String(turboState?.turbo?.os || '').toLowerCase() === 'windows';

        const updAllLabel = anyUnpatchedCC
            ? 'Apply All Patches'
            : (totalOutdatedCnt > 0 ? `Update Patches (${totalOutdatedCnt})` : (totalMissingCnt > 0 ? `Apply Missing (${totalMissingCnt})` : 'Check Patch Updates'));
        const updAllAccent = anyUnpatchedCC || totalOutdatedCnt > 0 || totalMissingCnt > 0;
        const updAllPatchesBtn = domEl('button', {
            className: updAllAccent ? 'tb-btn' : 'tb-btn sec',
            type: 'button',
            text: updAllLabel,
        });
        updAllPatchesBtn.addEventListener('click', async () => {
            updAllPatchesBtn.disabled = true;
            if (turboState?.app?.installed) await triggerApply('patches', { target: 'app', force: false });
            if (turboState?.ide?.installed) await triggerApply('patches', { target: 'ide', force: false });
            updAllPatchesBtn.disabled = false;
        });
        const checkAllBtn = domEl('button', { className: updAllAccent ? 'tb-btn sec' : 'tb-btn', type: 'button', text: '↻ Check All Updates' });
        checkAllBtn.addEventListener('click', async () => {
            checkAllBtn.disabled = true;
            await fetchCheck(true);
            checkAllBtn.disabled = false;
            showToast('Checked App, IDE, Patches & Quotas', 'ok');
        });
        const guiBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Open Turbo Manager' });
        guiBtn.addEventListener('click', async () => {
            const r = await postTurbo('open-gui', {});
            showToast(r.ok ? 'Launched Turbo Desktop Control Center' : (r.error || 'Could not launch GUI'), r.ok ? 'ok' : 'err');
        });
        const scBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Create Shortcuts' });
        scBtn.addEventListener('click', async () => {
            const r = await postTurbo('shortcut', {});
            showToast(r.ok ? 'Updated Desktop & Menu shortcuts with Turbo lightning icon' : (r.error || 'Shortcut failed'), r.ok ? 'ok' : 'err');
        });
        const shareTrigger = resolveShareOpener();
        const shareBtn = shareTrigger ? domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Share & Server Mode' }) : null;
        if (shareBtn) shareBtn.addEventListener('click', () => { shareTrigger(); });

        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('div', {}, [
                    domEl('div', { text: 'System & Updates Overview', style: 'font-weight:700;font-size:15.5px;' }),
                    domEl('div', { text: `Active Account: ${lastAccState?.active_default || '-'} • Proxy: ${String(turboState?.proxyConfig?.mode || 'auto').toUpperCase()}`, style: 'font-size:13px;color:var(--tb-muted);margin-top:2px;' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [updAllPatchesBtn, checkAllBtn, scBtn, guiBtn, shareBtn]),
            ]),
            domEl('div', { className: 'tb-kpi-grid' }, [
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:4px;' }, [
                    domEl('div', { text: 'Antigravity App', style: 'font-size:12.5px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: turboState?.app?.installed === false ? 'Not Installed' : `v${appU.currentVersion || turboState?.app?.version || '?'}`, style: 'font-weight:700;font-size:15px;' }),
                    domEl('span', {
                        className: 'tb-badge',
                        text: appU.updateAvailable ? `Update -> v${appU.latestVersion}` : `Patches ${appPatchedCnt}/${appPatches.length || 6} • ${appU.patchUpdateAvailable ? 'Outdated' : 'OK'}`,
                        style: (appU.updateAvailable || appU.patchUpdateAvailable) ? 'color:var(--tb-accent);' : 'color:var(--tb-green);',
                    }),
                ]),
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:4px;' }, [
                    domEl('div', { text: 'Antigravity IDE', style: 'font-size:12.5px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: turboState?.ide?.installed === false ? 'Not Installed' : `v${ideU.currentVersion || turboState?.ide?.version || '?'}`, style: 'font-weight:700;font-size:15px;' }),
                    domEl('span', {
                        className: 'tb-badge',
                        text: ideU.updateAvailable ? `Update -> v${ideU.latestVersion}` : `Patches ${idePatchedCnt}/${idePatches.length || 5} • ${ideU.patchUpdateAvailable ? 'Outdated' : 'OK'}`,
                        style: (ideU.updateAvailable || ideU.patchUpdateAvailable) ? 'color:var(--tb-accent);' : 'color:var(--tb-green);',
                    }),
                ]),
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:4px;' }, [
                    domEl('div', { text: 'Turbo Engine', style: 'font-size:12.5px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: `v${turboState?.turbo?.version || '?'}`, style: 'font-weight:700;font-size:15px;' }),
                    domEl('span', { className: 'tb-badge', text: `Router ${lastAccState?.router_online ? 'Online' : 'Standby'}`, style: 'color:var(--tb-accent);' }),
                ]),
            ]),
        ]));

        // 2nd Card: Today's Usage & Tokens (clean M3 3-KPI strip + Open Full Usage flow)
        const tdU = turboState?.todayUsage || null;
        const tdTot = tdU?.allAccountsTotals || tdU?.totals || {};
        const tdTok = Number(tdTot.totalTokens || ((tdTot.inputTokens || 0) + (tdTot.cacheReadTokens || 0) + (tdTot.outputTokens || 0)));
        const tdAccs = (Array.isArray(tdU?.accounts) ? tdU.accounts : []).filter((a) => Number(a.totalTokens || 0) > 0 || Number(a.turns || 0) > 0);
        const tdMods = Array.isArray(tdU?.allModels) && tdU.allModels.length ? tdU.allModels : (Array.isArray(tdU?.models) ? tdU.models : []);
        const openTodayBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Open Full Usage' });
        openTodayBtn.addEventListener('click', () => closeTurboAndOpenUsage('today'));
        const refTodayBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh' });
        refTodayBtn.addEventListener('click', async () => {
            refTodayBtn.disabled = true;
            await fetchCheck(true);
            refTodayBtn.disabled = false;
        });
        const tdPromptTot = Number(tdTot.inputTokens || 0) + Number(tdTot.cacheReadTokens || 0);
        const tdHitPct = tdPromptTot > 0 ? Math.round((Number(tdTot.cacheReadTokens || 0) / tdPromptTot) * 1000) / 10 : 0;
        const tdTopModel = tdMods[0]?.model || '-';
        const tdTopModelTok = tdMods[0] ? `${fmtTokCompact(tdMods[0].totalTokens)} tok` : 'No turns yet';
        const tdBadges = [
            ...tdAccs.slice(0, 4).map((a) => domEl('span', { className: 'tb-badge', text: `${a.email.split('@')[0]}: ${fmtTokCompact(a.totalTokens)}` })),
            ...tdMods.slice(0, 3).map((m) => domEl('span', { className: 'tb-badge', text: `${m.model}: ${fmtTokCompact(m.totalTokens)}` })),
        ];
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                    domEl('span', { text: "Today's Usage & Tokens", style: 'font-weight:700;font-size:15.5px;' }),
                    domEl('span', { className: 'tb-badge sel', text: `${tdTot.turns || 0} turns • ${tdTot.sessions || 0} chats` }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-shrink:0;' }, [refTodayBtn, openTodayBtn]),
            ]),
            domEl('div', { className: 'tb-kpi-grid', style: 'margin-top:10px;' }, [
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;justify-content:space-between;gap:5px;text-align:left;' }, [
                    domEl('div', { text: 'Total Tokens', style: 'font-size:12.5px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: tdTok > 0 ? fmtTokCompact(tdTok) : '0', style: 'font-weight:700;font-size:16.5px;color:var(--tb-accent);line-height:1.2;' }),
                    domEl('div', { text: `In ${fmtTokCompact(tdTot.inputTokens || 0)} • Out ${fmtTokCompact(tdTot.outputTokens || 0)}`, style: 'font-size:12px;font-weight:600;color:var(--tb-muted);line-height:1.3;' }),
                ]),
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;justify-content:space-between;gap:5px;text-align:left;' }, [
                    domEl('div', { text: 'Cache & Est. Cost', style: 'font-size:12.5px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: `$${Number(tdTot.costUsd || 0).toFixed(4)}`, style: 'font-weight:700;font-size:16.5px;color:var(--tb-green);line-height:1.2;' }),
                    domEl('div', { text: `Cache ${fmtTokCompact(tdTot.cacheReadTokens || 0)} (${tdHitPct}% hit)`, style: 'font-size:12px;font-weight:600;color:var(--tb-green);line-height:1.3;' }),
                ]),
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;justify-content:space-between;gap:5px;text-align:left;' }, [
                    domEl('div', { text: `Top Model (${tdAccs.length} acct${tdAccs.length === 1 ? '' : 's'})`, style: 'font-size:12.5px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: tdTopModel, style: 'font-weight:700;font-size:15px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.2;' }),
                    domEl('div', { text: tdTopModelTok, style: 'font-size:12px;font-weight:600;color:var(--tb-accent);line-height:1.3;' }),
                ]),
            ]),
            tdBadges.length ? domEl('div', { style: 'display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;' }, tdBadges) : null,
        ]));

        const shareTotal = Number(lastShareSummary?.total || 0);
        const srvOn = Boolean(lastShareSummary?.serverEnabled);
        const shareMeta = shareTrigger
            ? (srvOn || shareTotal > 0
                ? `Active Shares: ${shareTotal} (${lastShareSummary?.limited || 0} Limited, ${lastShareSummary?.full || 0} Full) • Server Mode: ${srvOn ? 'ON' : 'OFF'}`
                : 'Share active chat over LAN browser link or host behind Nginx Server Mode.')
            : 'Standalone LAN Chat Share patch is inactive or disabled.';
        let shareCardBtn = null;
        if (shareTrigger) {
            shareCardBtn = domEl('button', { className: (srvOn || shareTotal > 0) ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Share Active Chat' });
            shareCardBtn.addEventListener('click', () => { shareTrigger(); });
        } else {
            shareCardBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Install Share Patch' });
            shareCardBtn.addEventListener('click', async () => {
                shareCardBtn.disabled = true;
                const r = await postTurbo('patch-single', { target: getViewTarget(), patchId: 'share', action: 'patch' });
                shareCardBtn.disabled = false;
                if (r?.ok && r.patches && lastTurboState) lastTurboState.patches = r.patches;
                showToast(r?.ok ? 'Applied LAN Chat Share patch (restart to mount button)' : (r?.error || 'Install Share Patch failed'), r?.ok ? 'ok' : 'err');
                await fetchCheck(true);
            });
        }
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'min-width:0;flex:1;' }, [
                    domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                        domEl('span', { text: 'LAN Chat Share & Server Mode', style: 'font-weight:700;font-size:15px;' }),
                        srvOn ? domEl('span', { className: 'tb-badge sel', text: 'Server Mode ON' }) : null,
                        shareTotal > 0 ? domEl('span', { className: 'tb-badge sel', text: `${shareTotal} Active` }) : null,
                    ]),
                    domEl('div', { text: shareMeta, style: 'font-size:13px;color:var(--tb-muted);margin-top:3px;' }),
                ]),
                shareCardBtn,
            ]),
        ]));

        // Clear App & IDE Instance Cards matching Desktop GUI (show Install button when Not Installed, Update Patches when Installed!)
        const curTgt = getViewTarget();
        const renderInstCard = (title, kind, dirPath, verStr, installedFlag) => {
            const isInst = installedFlag !== false && Boolean(verStr || dirPath);
            const selected = curTgt === kind;
            const outCnt = kind === 'ide' ? ideOutdatedCnt : appOutdatedCnt;
            const patCnt = kind === 'ide' ? idePatchedCnt : appPatchedCnt;
            const totCnt = kind === 'ide' ? ideTotalCnt : appTotalCnt;
            const missCnt = kind === 'ide' ? ideMissingCnt : appMissingCnt;
            const needAction = patCnt === 0 || outCnt > 0 || missCnt > 0;
            const btnTxt = patCnt === 0
                ? 'Apply Patches'
                : (outCnt > 0 ? `Update Patches (${outCnt})` : (missCnt > 0 ? `Apply Missing (${missCnt})` : 'Check Updates'));
            const actionBtn = isInst
                ? domEl('button', { className: needAction ? 'tb-btn' : 'tb-btn sec', type: 'button', text: btnTxt })
                : domEl('button', { className: 'tb-btn', type: 'button', text: `Install ${kind.toUpperCase()}` });
            actionBtn.addEventListener('click', (e) => { e.stopPropagation(); triggerApply(isInst ? 'patches' : 'full', { target: kind, force: false }); });
            const pBtn = isInst
                ? domEl('button', { className: selected && !needAction ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Configure Patches' })
                : null;
            if (pBtn) pBtn.addEventListener('click', (e) => { e.stopPropagation(); viewTarget = kind; activeTab = 'patches'; renderModalBody(); });
            const instStatusPill = !isInst
                ? domEl('span', { className: 'tb-badge', text: 'Not Installed', style: 'color:var(--tb-red);' })
                : (patCnt === 0
                    ? domEl('span', { className: 'tb-badge', text: 'Unpatched', style: 'color:var(--tb-red);' })
                    : (outCnt > 0
                        ? domEl('span', { className: 'tb-badge', text: `${outCnt} Outdated`, style: 'color:var(--tb-amber);' })
                        : (missCnt > 0
                            ? domEl('span', { className: 'tb-badge', text: `Partial ${patCnt}/${totCnt}`, style: 'color:var(--tb-amber);' })
                            : domEl('span', { className: selected ? 'tb-badge sel' : 'tb-badge', text: selected ? `✓ Patched ${patCnt}/${totCnt}` : `Patched ${patCnt}/${totCnt}`, style: selected ? '' : 'color:var(--tb-green);' }))));
            const cardEl = domEl('div', { className: `tb-radio-card${selected ? ' selected' : ''}` }, [
                domEl('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;' }, [
                    domEl('div', { style: 'min-width:0;flex:1;' }, [
                        domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                            domEl('span', { className: 'tb-badge', text: kind.toUpperCase() }),
                            domEl('span', { text: `${title}  •  ${isInst ? `v${verStr || '?'}` : 'Not Installed'}`, style: 'font-weight:600;font-size:14.5px;' }),
                            instStatusPill,
                        ]),
                        domEl('div', { text: isInst ? dirPath : `Not installed on this machine — click Install ${kind.toUpperCase()} to set up`, style: 'font-size:13px;color:var(--tb-muted);word-break:break-all;margin-top:4px;' }),
                    ]),
                    domEl('div', { style: 'display:flex;gap:6px;flex-shrink:0;' }, [pBtn, actionBtn]),
                ]),
            ]);
            cardEl.addEventListener('click', () => { viewTarget = kind; renderModalBody(); void fetchCheck(false); });
            return cardEl;
        };
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'Installed Apps & Profiles', style: 'font-weight:700;font-size:15px;' }),
            domEl('div', { text: 'Click a card to select its scope for Patches, Updates & Troubleshooting.', style: 'font-size:12.5px;color:var(--tb-muted);' }),
            renderInstCard('Antigravity App (Primary)', 'app', turboState?.app?.dir, appU.currentVersion || turboState?.app?.version, turboState?.app?.installed),
            renderInstCard('Antigravity IDE (Primary)', 'ide', turboState?.ide?.dir, ideU.currentVersion || turboState?.ide?.version, turboState?.ide?.installed),
        ]));

        if (!isWin) {
            const nameIn = domEl('input', { className: 'tb-input', style: 'width:150px;', placeholder: 'Clone name (e.g. work)' });
            const typeSel = domEl('select', { className: 'tb-input' }, [
                domEl('option', { value: 'app', text: 'App Clone' }),
                domEl('option', { value: 'ide', text: 'IDE Clone' }),
            ]);
            const histSel = domEl('select', { className: 'tb-input' }, [
                domEl('option', { value: 'shared', text: 'Shared Chat History' }),
                domEl('option', { value: 'isolated', text: 'Isolated History & Session' }),
            ]);
            const addBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Create Clone' });
            addBtn.addEventListener('click', async () => {
                const nm = nameIn.value.trim();
                if (!nm) { showToast('Enter a clone name first.', 'err'); return; }
                const r = await postTurbo('cli-action', { action: 'create-instance', args: { name: nm, type: typeSel.value, history: histSel.value } });
                cliOutputText = r.ok ? (r.output || 'Created instance') : (r.error || 'Failed');
                showToast(r.ok ? `Created clone "${nm}"` : cliOutputText, r.ok ? 'ok' : 'err');
                renderModalBody();
            });
            const listBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'List Clones & Isolation' });
            listBtn.addEventListener('click', async () => {
                const r = await postTurbo('cli-action', { action: 'list-instances' });
                cliOutputText = r.ok ? (r.output || 'None') : (r.error || 'Failed');
                renderModalBody();
            });
            nodes.push(domEl('div', { className: 'tb-card' }, [
                domEl('div', { text: 'Linux Clones & Keyring Isolation (Linux only)', style: 'font-weight:700;' }),
                domEl('div', { text: 'Create separate launcher + profile folder (optionally sharing or isolating chat history).', style: 'font-size:13px;color:var(--tb-muted);' }),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [nameIn, typeSel, histSel, addBtn, listBtn]),
                cliOutputText ? domEl('pre', { className: 'tb-pre', text: cliOutputText }) : null,
            ]));
        }
    }

    function renderAccountsTab(turboState, nodes) {
        const policy = turboState?.failoverPolicy === 'manual' ? 'manual' : 'smart';
        const accList = lastAccState?.accounts || [];
        const activeEmail = lastAccState?.active_default || '';
        const isSharedScope = (typeof lastAccState?.shared_app_ide === 'boolean')
            ? lastAccState.shared_app_ide
            : (lastAccState?.bindings?.__shared_app_ide !== false);
        const activeAppEmail = lastAccState?.active_app || lastAccState?.bindings?.__active_app_account || activeEmail;
        const activeIdeEmail = lastAccState?.active_ide || lastAccState?.bindings?.__active_ide_account || activeEmail;

        const sharedBtn = domEl('button', {
            className: isSharedScope ? 'tb-btn' : 'tb-btn warn',
            type: 'button',
            text: isSharedScope ? 'Shared App & IDE: ON (Click to Separate)' : 'Shared App & IDE: OFF (Independent Mode)',
        });
        sharedBtn.addEventListener('click', async () => {
            const nextShared = !isSharedScope;
            sharedBtn.disabled = true;
            let r = await postMultiAccount('set-shared', { shared: nextShared });
            if (!r || !r.ok) {
                r = await postTurbo('cli-action', { action: 'set-shared', args: { shared: nextShared } });
            }
            sharedBtn.disabled = false;
            if (!r || !r.ok) {
                showToast(r?.error || 'Could not update Shared App & IDE mode (restart App/IDE once after patching)', 'err');
                return;
            }
            if (!lastAccState) lastAccState = { accounts: accList, bindings: {} };
            if (!lastAccState.bindings) lastAccState.bindings = {};
            const resolvedShared = typeof r.shared_app_ide === 'boolean' ? r.shared_app_ide : nextShared;
            lastAccState.shared_app_ide = resolvedShared;
            lastAccState.bindings.__shared_app_ide = resolvedShared;
            if (r.active_app) lastAccState.active_app = r.active_app;
            if (r.active_ide) lastAccState.active_ide = r.active_ide;
            renderModalBody();
            void fetchCheck(false);
            showToast(resolvedShared ? 'App & IDE now share the active account pool' : 'App & IDE now use separate active accounts', 'ok');
        });

        const smartBtn = domEl('button', { className: policy === 'smart' ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Smart Quota Failover' });
        smartBtn.addEventListener('click', async () => {
            const r = await postTurbo('failover-policy', { policy: 'smart' });
            if (r.ok && lastTurboState) lastTurboState.failoverPolicy = 'smart';
            showToast('Failover set to Smart Quota-Aware (switches to next healthy account with >0% quota)', 'ok');
            renderModalBody();
        });
        const manBtn = domEl('button', { className: policy === 'manual' ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Strict Manual' });
        manBtn.addEventListener('click', async () => {
            const r = await postTurbo('failover-policy', { policy: 'manual' });
            if (r.ok && lastTurboState) lastTurboState.failoverPolicy = 'manual';
            showToast('Failover set to Strict Manual (never auto-switches on 403/429)', 'ok');
            renderModalBody();
        });
        const refBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh & Sync Quotas' });
        refBtn.addEventListener('click', async () => {
            refBtn.disabled = true;
            const [res] = await Promise.all([
                fetch(getRouterBase() + '/api/multi-account/state?refresh=1&wait=1&force=1').then((x) => x.json()).catch(() => null),
                postTurbo('cli-action', { action: 'accounts' }).catch(() => null),
            ]);
            const freshState = await fetch(getRouterBase() + '/api/multi-account/state').then((x) => x.json()).catch(() => res);
            if (freshState && freshState.accounts) lastAccState = freshState;
            else if (res && res.accounts) lastAccState = res;
            await fetchCheck(false);
            refBtn.disabled = false;
            showToast(freshState ? `Synced ${freshState.accounts?.length || 0} account(s) & refreshed quotas` : 'Router offline — could not refresh live quotas', freshState ? 'ok' : 'err');
        });
        const smartSwitchBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Smart Switch Best' });
        smartSwitchBtn.addEventListener('click', async () => {
            smartSwitchBtn.disabled = true;
            const r = await postMultiAccount('smart-switch', {});
            smartSwitchBtn.disabled = false;
            if (!r || !r.ok) {
                showToast(r?.error || 'No healthy account with remaining quota found', 'err');
                return;
            }
            if (lastAccState) {
                lastAccState.active_default = r.active_default || r.email;
                lastAccState.active_app = r.active_app || r.email;
                lastAccState.active_ide = r.active_ide || r.email;
            }
            renderModalBody();
            void fetchCheck(false);
            showToast(`Smart switched to ${r.email}`, 'ok');
        });

        const primEmail = (accList.find((x) => x.is_primary)?.email) || '-';
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
                sharedBtn,
                domEl('div', {
                    text: isSharedScope ? 'Shared Vault (:41999) — switching updates both App & IDE' : 'Separate Mode — assign different accounts to App & IDE',
                    style: 'font-size:13.5px;color:var(--tb-muted);',
                }),
            ]),
            domEl('div', { className: 'tb-kpi-grid' }, [
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:5px;' }, [
                    domEl('div', { text: 'Antigravity App Active', style: 'font-size:13px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: activeAppEmail || 'None', style: 'font-weight:700;font-size:14.5px;word-break:break-all;' }),
                    domEl('span', { className: 'tb-badge sel', text: isSharedScope ? 'Shared w/ IDE (:41999)' : 'App Only' }),
                ]),
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:5px;' }, [
                    domEl('div', { text: 'Antigravity IDE Active', style: 'font-size:13px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: activeIdeEmail || 'None', style: 'font-weight:700;font-size:14.5px;word-break:break-all;' }),
                    domEl('span', { className: 'tb-badge sel', text: isSharedScope ? 'Shared w/ App (:41999)' : 'IDE Only' }),
                ]),
                domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:5px;' }, [
                    domEl('div', { text: '★ Startup Default (Fallback)', style: 'font-size:13px;color:var(--tb-muted);font-weight:500;' }),
                    domEl('div', { text: primEmail, style: 'font-weight:700;font-size:14.5px;word-break:break-all;' }),
                    domEl('span', { className: 'tb-badge', text: policy === 'smart' ? 'Smart Quota Failover' : 'Strict Manual' }),
                ]),
            ]),
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;' }, [
                domEl('div', { text: policy === 'smart' ? 'Failover skips 429 & 0% buckets using list order.' : 'Strict Manual: never auto-switches accounts.', style: 'font-size:13.5px;color:var(--tb-muted);' }),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [smartBtn, manBtn, smartSwitchBtn, refBtn]),
            ]),
        ]));

        accList.forEach((a, idx) => {
            const emLow = String(a.email || '').toLowerCase();
            const isAppAct = emLow === String(activeAppEmail || '').toLowerCase();
            const isIdeAct = emLow === String(activeIdeEmail || '').toLowerCase();
            const isAct = isAppAct || isIdeAct;
            const isBad = a.license_status === 'verify_required' || a.license_status === 'auth_failed' || a.license_status === 'no_license';
            const badgeClr = isBad || a.rate_limit_error ? 'var(--tb-red)' : (a.license_status === 'exhausted' ? 'var(--tb-amber)' : 'var(--tb-green)');
            const stText = a.rate_limit_error ? `HTTP 429 (${a.rate_limit_error.model || 'quota'})` : (a.license_status || 'healthy').toUpperCase();
            const qSummary = (a.quotas || []).slice(0, 3).map((q) => {
                const p = typeof q.percent === 'number' ? q.percent : Math.round((q.fraction ?? 1) * 100);
                return `${String(q.family || '').toUpperCase()}:${p}%`;
            }).join(' • ');

            const scopeBtns = [];
            if (isSharedScope) {
                const bothAct = isAppAct && isIdeAct;
                const setActBtn = domEl('button', { className: bothAct ? 'tb-btn sec' : 'tb-btn', type: 'button', text: bothAct ? '✓ Active in App & IDE' : 'Use in App & IDE' });
                setActBtn.addEventListener('click', async () => {
                    const r = await postMultiAccount('set-active', { email: a.email, target: 'both' });
                    if (r && r.ok && lastAccState) {
                        lastAccState.active_default = r.active_default || a.email;
                        lastAccState.active_app = r.active_app || a.email;
                        lastAccState.active_ide = r.active_ide || a.email;
                    }
                    renderModalBody();
                    void fetchCheck(false);
                    showToast(r.skipped ? `Skipped: ${r.reason}` : `Active account locked to ${a.email}`, r.skipped ? 'err' : 'ok');
                });
                scopeBtns.push(setActBtn);
            } else {
                const setAppBtn = domEl('button', { className: isAppAct ? 'tb-btn sec' : 'tb-btn', type: 'button', text: isAppAct ? '✓ App Active' : 'Use in App' });
                setAppBtn.addEventListener('click', async () => {
                    const r = await postMultiAccount('set-active', { email: a.email, target: 'app' });
                    if (r && r.ok && lastAccState) {
                        lastAccState.active_app = r.active_app || a.email;
                        if (lastAccState.bindings) lastAccState.bindings.__active_app_account = a.email;
                    }
                    renderModalBody();
                    void fetchCheck(false);
                    showToast(r.skipped ? `Skipped: ${r.reason}` : `Antigravity App account set to ${a.email}`, r.skipped ? 'err' : 'ok');
                });
                const setIdeBtn = domEl('button', { className: isIdeAct ? 'tb-btn sec' : 'tb-btn', type: 'button', text: isIdeAct ? '✓ IDE Active' : 'Use in IDE' });
                setIdeBtn.addEventListener('click', async () => {
                    const r = await postMultiAccount('set-active', { email: a.email, target: 'ide' });
                    if (r && r.ok && lastAccState) {
                        lastAccState.active_ide = r.active_ide || a.email;
                        if (lastAccState.bindings) lastAccState.bindings.__active_ide_account = a.email;
                    }
                    renderModalBody();
                    void fetchCheck(false);
                    showToast(r.skipped ? `Skipped: ${r.reason}` : `Antigravity IDE account set to ${a.email}`, r.skipped ? 'err' : 'ok');
                });
                scopeBtns.push(setAppBtn, setIdeBtn);
            }
            const refOneBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh' });
            refOneBtn.addEventListener('click', async () => {
                refOneBtn.disabled = true;
                refOneBtn.textContent = 'Refreshing...';
                const res = await fetch(getRouterBase() + `/api/multi-account/state?refresh=1&wait=1&force=1&email=${encodeURIComponent(a.email)}`).then((x) => x.json()).catch(() => null);
                refOneBtn.disabled = false;
                refOneBtn.textContent = '↻ Refresh';
                if (res && res.accounts) {
                    lastAccState = res;
                    renderModalBody();
                    showToast(`Refreshed ${a.email}`, 'ok');
                } else {
                    showToast(`Could not refresh ${a.email}`, 'err');
                }
            });
            const primBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: a.is_primary ? '★ Startup Default' : 'Set ★ Startup Default' });
            primBtn.addEventListener('click', async () => {
                await postMultiAccount('set-primary', { email: a.email });
                await fetchCheck(false);
                showToast(`Set ${a.email} as ★ Startup Default`, 'ok');
            });
            const upBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↑', disabled: idx === 0 });
            upBtn.addEventListener('click', async () => {
                const ord = accList.map((x) => x.email);
                [ord[idx - 1], ord[idx]] = [ord[idx], ord[idx - 1]];
                await postMultiAccount('reorder', { order: ord });
                await fetchCheck(false);
            });
            const dnBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↓', disabled: idx === accList.length - 1 });
            dnBtn.addEventListener('click', async () => {
                const ord = accList.map((x) => x.email);
                [ord[idx], ord[idx + 1]] = [ord[idx + 1], ord[idx]];
                await postMultiAccount('reorder', { order: ord });
                await fetchCheck(false);
            });

            nodes.push(domEl('div', { className: 'tb-card' }, [
                domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                    domEl('div', { style: 'display:flex;flex-direction:column;gap:4px;' }, [
                        domEl('div', { style: 'display:flex;align-items:center;gap:7px;flex-wrap:wrap;' }, [
                            domEl('span', { text: `#${idx + 1}  ${a.email}`, style: `font-weight:700;font-size:14.5px;${isAct ? 'color:var(--tb-accent);' : ''}` }),
                            (isSharedScope && isAppAct && isIdeAct) ? domEl('span', { className: 'tb-badge sel', text: '✓ Active in App & IDE (Shared)' }) : null,
                            (!isSharedScope && isAppAct) ? domEl('span', { className: 'tb-badge sel', text: '✓ App Active' }) : null,
                            (!isSharedScope && isIdeAct) ? domEl('span', { className: 'tb-badge sel', text: '✓ IDE Active' }) : null,
                            (!isAppAct && !isIdeAct) ? domEl('span', { className: 'tb-badge', text: 'App & IDE Pool' }) : null,
                            a.is_primary ? domEl('span', { className: 'tb-badge', text: '★ Startup Default' }) : null,
                        ]),
                        domEl('div', { text: `${a.tier_type || a.tier || a.plan || 'Pro'} • ${qSummary || 'No quota telemetry yet'}`, style: 'font-size:12.5px;color:var(--tb-muted);' }),
                    ]),
                    domEl('span', { className: 'tb-badge', text: stText, style: `color:${badgeClr};` }),
                ]),
                (a.license_message || a.rate_limit_error?.message) ? domEl('div', { text: a.rate_limit_error?.message || a.license_message, style: 'font-size:12.5px;color:var(--tb-red);' }) : null,
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [...scopeBtns, refOneBtn, primBtn, upBtn, dnBtn]),
            ]));
        });
    }

    function renderPatchesAndUpdatesTab(info, turboState, nodes) {
        const target = getViewTarget();
        const st = info?.status || {};
        const upds = turboState?.updaters || {};
        const curUpd = target === 'ide' ? (upds.ide || info) : (upds.app || info);

        const checkBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Check Updates Now' });
        checkBtn.addEventListener('click', async () => {
            checkBtn.disabled = true;
            await fetchCheck(true);
            checkBtn.disabled = false;
            showToast('Updated release & patch status for App & IDE', 'ok');
        });
        const updAppBtn = domEl('button', { className: 'tb-btn', type: 'button', text: curUpd?.updateAvailable ? `Update ${target.toUpperCase()} -> v${curUpd.latestVersion}` : `Reinstall ${target.toUpperCase()} Latest`, disabled: Boolean(st.updating) });
        updAppBtn.addEventListener('click', () => triggerApply('full'));
        const selfBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Self-Update Turbo' });
        selfBtn.addEventListener('click', async () => {
            selfBtn.disabled = true;
            const r = await postTurbo('self-update', {});
            selfBtn.disabled = false;
            showToast(r.ok ? `Turbo Engine: v${r.latestVersion || r.currentVersion || 'OK'}` : (r.error || 'Self-update failed'), r.ok ? 'ok' : 'err');
        });

        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('div', {}, [
                    domEl('div', { text: `App: v${upds.app?.currentVersion || '?'} (Latest v${upds.app?.latestVersion || '?'})  •  IDE: v${upds.ide?.currentVersion || '?'} (Latest v${upds.ide?.latestVersion || '?'})`, style: 'font-weight:700;' }),
                    domEl('div', { text: `Turbo Engine v${turboState?.turbo?.version || '?'} • Outdated patches: App ${upds.app?.outdatedPatches?.length || 0}, IDE ${upds.ide?.outdatedPatches?.length || 0}`, style: 'font-size:13px;color:var(--tb-muted);' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [checkBtn, updAppBtn, selfBtn]),
            ]),
        ]));

        if (st.updating) {
            const pct = Math.max(4, Math.min(100, Number(st.progress || 10)));
            nodes.push(domEl('div', { className: 'tb-card' }, [
                domEl('div', { style: 'display:flex;justify-content:space-between;font-weight:600;' }, [
                    domEl('span', { text: st.message || st.stage || 'Working...' }),
                    domEl('span', { text: `${pct}%` }),
                ]),
                domEl('div', { style: 'height:6px;border-radius:999px;background:var(--tb-sub);overflow:hidden;' }, [
                    domEl('div', { style: `height:100%;width:${pct}%;background:var(--tb-accent);` }),
                ]),
            ]));
        }

        // Connected Segmented Target Control clearly separated from Patch Actions
        const tgtSeg = domEl('div', { className: 'tb-seg' });
        for (const [k, lbl] of [['app', 'Antigravity App'], ['ide', 'Antigravity IDE']]) {
            const act = target === k;
            const sb = domEl('button', { className: `tb-seg-btn${act ? ' active' : ''}`, type: 'button', text: act ? `✓ ${lbl}` : lbl });
            sb.addEventListener('click', () => { viewTarget = k; renderModalBody(); void fetchCheck(false); });
            tgtSeg.appendChild(sb);
        }
        nodes.push(domEl('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;' }, [
            tgtSeg,
            domEl('div', { text: `Viewing ${target.toUpperCase()} patches & releases for current OS`, style: 'font-size:13px;color:var(--tb-muted);' }),
        ]));

        const patchList = (turboState?.patches && turboState.patches[target]) || [];
        const curOsName = (turboState?.turbo?.os || '').toLowerCase();
        const rawVisible = patchList.filter((p) => p.supportedOnCurrentOS !== false && (!curOsName || !Array.isArray(p.platforms) || p.platforms.includes(curOsName)));
        const outdatedVisible = rawVisible.filter((p) => p.installed && p.outdated);
        const visiblePatches = [...outdatedVisible, ...rawVisible.filter((p) => !(p.installed && p.outdated))];

        if (outdatedVisible.length > 0) {
            const updOutBtn = domEl('button', { className: 'tb-btn warn', type: 'button', text: `Update Outdated (${outdatedVisible.length})` });
            updOutBtn.addEventListener('click', () => triggerApply('patches'));
            nodes.push(domEl('div', { className: 'tb-card', style: 'border-color:rgba(245,158,11,0.45);background:rgba(245,158,11,0.08);' }, [
                domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
                    domEl('div', { style: 'min-width:0;flex:1;' }, [
                        domEl('div', { text: `${outdatedVisible.length} Outdated ${target.toUpperCase()} Patch(es) Available`, style: 'font-weight:700;color:var(--tb-amber);' }),
                        domEl('div', { text: outdatedVisible.map((p) => `${p.label || p.id} (v${p.installedVersion} -> v${p.latestVersion})`).join('  •  '), style: 'font-size:12.5px;color:var(--tb-fg);margin-top:2px;' }),
                    ]),
                    updOutBtn,
                ]),
            ]));
        }

        const missingVisible = rawVisible.filter((p) => !p.installed);
        const patchedVisible = rawVisible.filter((p) => p.installed);
        const mainPatchText = patchedVisible.length === 0
            ? 'Apply All Patches'
            : (outdatedVisible.length > 0
                ? `Update Outdated (${outdatedVisible.length})`
                : (missingVisible.length > 0 ? `Apply Missing (${missingVisible.length})` : 'Check Patch Updates'));
        const mainPatchAccent = patchedVisible.length === 0 || outdatedVisible.length > 0 || missingVisible.length > 0;
        const primaryPatchBtn = domEl('button', { className: mainPatchAccent ? 'tb-btn' : 'tb-btn sec', type: 'button', text: mainPatchText });
        const forceRepatchBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Force Re-Patch' });
        forceRepatchBtn.addEventListener('click', () => triggerApply('patches', { force: true }));
        const actionBarChildren = [primaryPatchBtn, forceRepatchBtn];
        let csBtn = null;
        if (target === 'ide') {
            csBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Sync IDE Checksums' });
            csBtn.addEventListener('click', async () => {
                const r = await postTurbo('checksums', {});
                showToast(r.summary || (r.ok ? 'Checksums synced' : (r.error || 'Failed')), r.ok ? 'ok' : 'err');
            });
            actionBarChildren.push(csBtn);
        }
        const card = domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('div', { text: `${target.toUpperCase()} Patches & Checksums`, style: 'font-weight:700;font-size:13.5px;' }),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, actionBarChildren),
            ]),
        ]);
        primaryPatchBtn.addEventListener('click', () => triggerApply('patches', { force: false }));

        const fmtOs = (plats) => !Array.isArray(plats) || !plats.length ? 'Linux • Windows' : (plats.length === 1 ? `${plats[0]} only` : plats.join(' • '));
        for (const p of visiblePatches) {
            const key = `${target}:${p.id}`;
            const busy = Boolean(busyPatchMap[key]);
            const osLabel = fmtOs(p.platforms);
            const tv = p.testedVersions && p.testedVersions[target] ? `Antigravity ${target.toUpperCase()} v${p.testedVersions[target]}` : '';
            const verBase = p.installed ? (p.outdated ? `OUTDATED v${p.installedVersion} -> v${p.latestVersion}` : `v${p.installedVersion}`) : `Latest v${p.latestVersion}`;
            const badgeTxt = [verBase, osLabel, tv].filter(Boolean).join(' • ');

            let updBtn = null;
            if (p.installed && p.outdated) {
                updBtn = domEl('button', {
                    className: 'tb-btn warn',
                    type: 'button',
                    disabled: busy,
                    style: 'padding:5px 11px;font-size:12.5px;',
                    text: busy ? 'Updating...' : `Update -> v${p.latestVersion}`,
                });
                updBtn.addEventListener('click', async () => {
                    busyPatchMap[key] = true;
                    renderModalBody();
                    const res = await postTurbo('patch-single', { target, patchId: p.id, action: 'update', remoteNewer: Boolean(p.remoteNewer) });
                    delete busyPatchMap[key];
                    if (res?.ok && res.patches && lastTurboState) lastTurboState.patches = res.patches;
                    showToast(res?.ok ? `✓ Updated ${p.label} to v${p.latestVersion}` : (res?.error || 'Update failed'), res?.ok ? 'ok' : 'err');
                    await fetchCheck(true);
                });
            }

            const sw = domEl('button', {
                className: 'tb-switch',
                type: 'button',
                disabled: busy,
                attrs: { role: 'switch', 'aria-checked': p.installed ? 'true' : 'false' },
            }, [domEl('span', { className: 'tb-switch-knob' })]);
            sw.addEventListener('click', async () => {
                busyPatchMap[key] = true;
                renderModalBody();
                const res = await postTurbo('patch-single', { target, patchId: p.id, action: p.installed ? 'unpatch' : 'patch' });
                delete busyPatchMap[key];
                if (res?.ok && res.patches && lastTurboState) lastTurboState.patches = res.patches;
                showToast(res?.ok ? `${p.installed ? 'Unpatched' : 'Patched'} ${p.label}` : (res?.error || 'Failed'), res?.ok ? 'ok' : 'err');
                await fetchCheck(true);
            });
            card.appendChild(domEl('div', { className: 'tb-div-row' }, [
                domEl('div', { style: 'min-width:0;flex:1;' }, [
                    domEl('div', { style: 'display:flex;gap:7px;align-items:center;flex-wrap:wrap;' }, [
                        domEl('span', { text: p.label || p.id, style: 'font-weight:600;' }),
                        domEl('span', { className: `tb-badge${(p.installed && p.outdated) ? ' warn' : ''}`, text: badgeTxt }),
                    ]),
                    p.description ? domEl('div', { text: p.description, style: 'font-size:13px;color:var(--tb-muted);margin-top:2px;' }) : null,
                ]),
                domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-shrink:0;' }, [updBtn, sw]),
            ]));
        }
        nodes.push(card);

        // Releases / Rollback + Custom URL
        const listBox = domEl('div', { style: 'display:flex;flex-direction:column;gap:5px;' });
        const loadRelBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Load Version History' });
        loadRelBtn.addEventListener('click', async () => {
            loadRelBtn.disabled = true;
            try {
                const res = await fetch(getRouterBase() + `/api/turbo/releases?target=${encodeURIComponent(target)}`);
                const data = await res.json();
                listBox.replaceChildren();
                for (const r of (data.releases || []).slice(0, 6)) {
                    const ib = domEl('button', { className: 'tb-btn sec', type: 'button', text: `Install v${r.version}` });
                    ib.addEventListener('click', () => triggerApply('full', { version: r.version, url: r.url }));
                    listBox.appendChild(domEl('div', { className: 'tb-row' }, [
                        domEl('span', { text: `v${r.version}${r.cached ? ' (cached)' : ''}` }),
                        ib,
                    ]));
                }
            } catch (_) {}
            loadRelBtn.disabled = false;
        });
        const urlIn = domEl('input', { className: 'tb-input', style: 'flex:1;', placeholder: 'Custom .tar.gz / .zip / .exe release URL...' });
        const urlGo = domEl('button', { className: 'tb-btn', type: 'button', text: 'Install URL' });
        urlGo.addEventListener('click', () => { if (urlIn.value.trim()) void triggerApply('full', { url: urlIn.value.trim() }); });
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;' }, [
                domEl('div', { text: 'Rollback Releases & Custom URL', style: 'font-weight:700;' }),
                loadRelBtn,
            ]),
            listBox,
            domEl('div', { style: 'display:flex;gap:8px;' }, [urlIn, urlGo]),
        ]));
    }

    function renderRtlTab(turboState, nodes) {
        const ctrl = window.__antigravityRtlController;
        const st = ctrl ? ctrl.getState() : (turboState?.rtlConfig || { isRTL: true, forceRTL: false, faFont: '', enFont: '', codeFont: '', lh: '1.6', fs: '16', fw: '' });
        const saveRtlPatch = async (patch) => {
            if (ctrl) {
                ctrl.update(patch, true);
            } else {
                const r = await postTurbo('rtl', patch);
                if (r.ok && lastTurboState) lastTurboState.rtlConfig = r.config;
            }
            renderModalBody();
        };

        const makeSwitch = (checked, onClick) => {
            const sw = domEl('button', { className: 'tb-switch', type: 'button', attrs: { role: 'switch', 'aria-checked': checked ? 'true' : 'false' } }, [domEl('span', { className: 'tb-switch-knob' })]);
            sw.addEventListener('click', onClick);
            return sw;
        };

        const card = domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'RTL Layout & Typography (Alt+R)', style: 'font-weight:700;' }),
            domEl('div', { text: 'Live Persian/Arabic BiDi formatting and readable font overrides for chat & artifacts.', style: 'font-size:13px;color:var(--tb-muted);' }),
            domEl('div', { className: 'tb-row' }, [
                domEl('div', {}, [
                    domEl('div', { text: 'Enable RTL Mode', style: 'font-weight:600;' }),
                    domEl('div', { text: 'Automatically apply RTL direction on Persian/Arabic text blocks', style: 'font-size:13px;color:var(--tb-muted);' }),
                ]),
                makeSwitch(st.isRTL !== false, () => saveRtlPatch({ isRTL: st.isRTL === false })),
            ]),
            domEl('div', { className: 'tb-row' }, [
                domEl('div', {}, [
                    domEl('div', { text: 'Force RTL Direction', style: 'font-weight:600;' }),
                    domEl('div', { text: 'Force whole messages RTL while keeping code & tables LTR', style: 'font-size:13px;color:var(--tb-muted);' }),
                ]),
                makeSwitch(Boolean(st.forceRTL), () => saveRtlPatch({ forceRTL: !st.forceRTL })),
            ]),
        ]);

        const addTextRow = (lbl, key, ph) => {
            const inp = domEl('input', { className: 'tb-input', style: 'width:220px;', value: st[key] || '', placeholder: ph });
            const apply = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Apply' });
            apply.addEventListener('click', () => { void saveRtlPatch({ [key]: inp.value.trim() }); showToast(`Updated ${lbl}`, 'ok'); });
            card.appendChild(domEl('div', { className: 'tb-row' }, [
                domEl('span', { text: lbl, style: 'font-weight:500;' }),
                domEl('div', { style: 'display:flex;gap:6px;' }, [inp, apply]),
            ]));
        };
        addTextRow('FA / AR Font', 'faFont', 'Vazirmatn');
        addTextRow('EN Font', 'enFont', 'System Default');
        addTextRow('Code Font', 'codeFont', 'System Monospace');

        const addSelectRow = (lbl, key, opts) => {
            const sel = domEl('select', { className: 'tb-input', style: 'width:180px;' }, opts.map((o) => {
                const op = domEl('option', { value: o.value, text: o.label });
                if (String(st[key] || '') === String(o.value)) op.selected = true;
                return op;
            }));
            sel.addEventListener('change', () => { void saveRtlPatch({ [key]: sel.value }); showToast(`Updated ${lbl}`, 'ok'); });
            card.appendChild(domEl('div', { className: 'tb-row' }, [domEl('span', { text: lbl, style: 'font-weight:500;' }), sel]));
        };
        const fwOpts = ctrl?.getWeightOptions ? ctrl.getWeightOptions() : [{ value: '', label: 'Auto' }, { value: '400', label: 'Regular (400)' }, { value: '500', label: 'Medium (500)' }];
        const lhOpts = ctrl?.getLineHeightOptions ? ctrl.getLineHeightOptions() : [{ value: '1.5', label: '1.5' }, { value: '1.6', label: '1.6 (Default)' }, { value: '1.8', label: '1.8' }];
        const fsOpts = ctrl?.getFontSizeOptions ? ctrl.getFontSizeOptions() : [{ value: '14', label: '14px' }, { value: '15', label: '15px' }, { value: '16', label: '16px (Default)' }, { value: '18', label: '18px' }];
        addSelectRow('Font Weight', 'fw', fwOpts);
        addSelectRow('Line Height', 'lh', lhOpts);
        addSelectRow('Font Size', 'fs', fsOpts);
        nodes.push(card);
    }

    function renderFlagsAndUsageTab(turboState, nodes) {
        const fCtrl = window.__antigravityFlagsController;
        const catalog = fCtrl?.getCatalog ? fCtrl.getCatalog() : [];
        const fState = fCtrl?.getState ? fCtrl.getState() : { flags: {}, config: {}, pendingRestart: false };
        const usage = cliUsageData || turboState?.usageSummary;

        const shareTrigger = resolveShareOpener();
        const shareQuickBtn = shareTrigger ? domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Share Active Chat' }) : null;
        if (shareQuickBtn) shareQuickBtn.addEventListener('click', () => { shareTrigger(); });
        const openHeatBtn = (fCtrl?.openUsage || window.__antigravitySuiteFeatures?.openUsageDashboardModal)
            ? domEl('button', { className: 'tb-btn', type: 'button', text: 'Open Full Usage' })
            : null;
        if (openHeatBtn) openHeatBtn.addEventListener('click', () => { closeTurboAndOpenUsage('all'); });
        const refUseBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh Usage' });
        refUseBtn.addEventListener('click', async () => {
            const r = await postTurbo('cli-action', { action: 'usage', args: { range: '7d' } });
            if (r.ok) { cliUsageData = r.data; renderModalBody(); }
        });

        const tot = usage?.totals || {};
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('div', {}, [
                    domEl('div', { text: 'Token Usage & Spend (7 Days)', style: 'font-weight:700;' }),
                    domEl('div', { text: `Total Tokens: ${tot.totalTokens || 0} • Estimated Cost: $${Number(tot.costUsd || 0).toFixed(4)} • Calls: ${tot.calls || 0}`, style: 'font-size:13px;color:var(--tb-accent);font-weight:600;margin-top:3px;' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [shareQuickBtn, refUseBtn, openHeatBtn]),
            ]),
        ]));

        const expCard = domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;' }, [
                domEl('div', {}, [
                    domEl('div', { text: 'Experiment Flags & Performance Caps', style: 'font-weight:700;' }),
                    domEl('div', { text: 'Consolidated live & boot settings saved to experiments.json.', style: 'font-size:13px;color:var(--tb-muted);' }),
                ]),
                fCtrl?.enableRecommended ? (() => {
                    const b = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Enable All Safe' });
                    b.addEventListener('click', () => { fCtrl.enableRecommended(); showToast('Enabled all recommended flags', 'ok'); renderModalBody(); });
                    return b;
                })() : null,
            ]),
        ]);

        if (fState.pendingRestart && fCtrl?.relaunch) {
            const rb = domEl('button', { className: 'tb-btn warn', type: 'button', text: 'Restart Now' });
            rb.addEventListener('click', () => fCtrl.relaunch());
            expCard.appendChild(domEl('div', { className: 'tb-row' }, [
                domEl('span', { text: 'Boot flag changed — restart required to take effect', style: 'color:var(--tb-amber);font-weight:600;' }),
                rb,
            ]));
        }

        for (const it of catalog) {
            const on = Boolean(fState.flags[it.id]);
            const sw = domEl('button', { className: 'tb-switch', type: 'button', attrs: { role: 'switch', 'aria-checked': on ? 'true' : 'false' } }, [domEl('span', { className: 'tb-switch-knob' })]);
            sw.addEventListener('click', () => {
                fCtrl.setFlag(it.id, !fState.flags[it.id]);
                updateButtonVisual();
                renderModalBody();
            });
            expCard.appendChild(domEl('div', { className: 'tb-row' }, [
                domEl('div', { style: 'min-width:0;flex:1;' }, [
                    domEl('div', { text: it.label + (it.requiresRestart ? ' (Restart)' : ''), style: 'font-weight:600;' }),
                    it.description ? domEl('div', { text: it.description, style: 'font-size:13px;color:var(--tb-muted);' }) : null,
                ]),
                sw,
            ]));
        }
        nodes.push(expCard);
    }

    function renderBackupsTab(turboState, nodes) {
        const manifest = Array.isArray(turboState?.backupManifest) && turboState.backupManifest.length
            ? turboState.backupManifest
            : [
                { id: 'all', label: 'All Data (Full Snapshot)', summary: 'Chats + Accounts + Proxy/Flags + IDE Settings + Gemini Config', paths: [] },
                { id: 'history', label: 'Chat History Only', summary: 'Conversations, Brain artifacts & Annotations', paths: [] },
                { id: 'suite', label: 'Suite Configs & Accounts', summary: 'Accounts JSON, proxy_config, experiments, rtl_config, paths.conf', paths: [] },
                { id: 'app', label: 'App Profile Data', summary: 'Antigravity Electron app settings folder', paths: [] },
                { id: 'ide', label: 'IDE Settings', summary: 'Antigravity IDE settings.json & keybindings.json', paths: [] },
            ];
        const chosen = manifest.find((m) => m.id === selectedBackupCat) || manifest[0];

        const lblIn = domEl('input', { className: 'tb-input', style: 'flex:1;', value: backupLabelVal, placeholder: 'Optional label (default: manual)' });
        lblIn.addEventListener('input', () => { backupLabelVal = lblIn.value; });
        const createBtn = domEl('button', { className: 'tb-btn', type: 'button', text: `Create ${chosen.id.toUpperCase()} Backup` });
        createBtn.addEventListener('click', async () => {
            createBtn.disabled = true;
            const r = await postTurbo('cli-action', { action: 'backups-create', args: { category: chosen.id, label: lblIn.value.trim() || 'manual' } });
            createBtn.disabled = false;
            showToast(r.ok ? (r.output || 'Backup archive created') : (r.error || 'Backup failed'), r.ok ? 'ok' : 'err');
            const lr = await postTurbo('cli-action', { action: 'backups-list' });
            if (lr.ok) cliBackups = lr.backups || [];
            renderModalBody();
        });
        const listBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh List' });
        listBtn.addEventListener('click', async () => {
            const lr = await postTurbo('cli-action', { action: 'backups-list' });
            if (lr.ok) cliBackups = lr.backups || [];
            showToast(`Found ${cliBackups.length} backup archive(s)`, 'ok');
            renderModalBody();
        });

        const radioGrid = domEl('div', { className: 'tb-grid2' });
        for (const cat of manifest) {
            const rc = domEl('button', {
                type: 'button',
                className: `tb-radio-card${chosen.id === cat.id ? ' selected' : ''}`,
            }, [
                domEl('div', { text: cat.label, style: 'font-weight:700;font-size:14px;' }),
                domEl('div', { text: cat.summary, style: 'font-size:13px;color:var(--tb-muted);line-height:1.35;' }),
            ]);
            rc.addEventListener('click', () => { selectedBackupCat = cat.id; renderModalBody(); });
            radioGrid.appendChild(rc);
        }

        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'Create Safety Backup Archive', style: 'font-weight:700;' }),
            radioGrid,
            chosen.paths?.length ? domEl('div', { text: 'Includes: ' + chosen.paths.join('  •  '), style: 'font-size:12.5px;color:var(--tb-muted);word-break:break-all;padding:7px 9px;border-radius:8px;background:var(--tb-sub);' }) : null,
            domEl('div', { style: 'display:flex;gap:8px;align-items:center;' }, [lblIn, createBtn, listBtn]),
        ]));

        const archCard = domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: `Saved Archives (${cliBackups.length})`, style: 'font-weight:700;' }),
        ]);
        if (!cliBackups.length) {
            archCard.appendChild(domEl('div', { text: 'Click "Refresh List" to scan ~/.config/antigravity/backups', style: 'color:var(--tb-muted);font-size:13px;' }));
        } else {
            for (const bk of cliBackups.slice(0, 10)) {
                const kb = Math.max(1, Math.round(Number(bk.size || 0) / 1024));
                const restBtn = confirmTwiceBtn('restore:' + bk.path, 'Restore', 'Confirm Restore?', 'tb-btn sec', async () => {
                    const r = await postTurbo('cli-action', { action: 'backups-restore', args: { file: bk.path } });
                    showToast(r.ok ? `Restored ${bk.name}` : (r.error || 'Restore failed'), r.ok ? 'ok' : 'err');
                });
                archCard.appendChild(domEl('div', { className: 'tb-row' }, [
                    domEl('div', {}, [
                        domEl('div', { text: `[${bk.category || 'all'}] ${bk.name}`, style: 'font-weight:600;' }),
                        domEl('div', { text: `${kb} KB • ${bk.modTime || bk.mtime || ''}`, style: 'font-size:13px;color:var(--tb-muted);' }),
                    ]),
                    restBtn,
                ]));
            }
        }
        nodes.push(archCard);

        const cleanDlBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Clean Download Cache (Safe)' });
        cleanDlBtn.addEventListener('click', async () => {
            const r = await postTurbo('cli-action', { action: 'clean-cache' });
            showToast(r.output || 'Cleaned cached archives', r.ok ? 'ok' : 'err');
        });
        const dangerApp = confirmTwiceBtn('clean:app', 'Clean App Cache', 'Confirm Clean App?', 'tb-btn danger', async () => {
            const r = await postTurbo('cli-action', { action: 'clean-data', args: { scope: 'app', confirm: true } });
            showToast(r.ok ? 'Cleaned App cache' : (r.error || 'Failed'), r.ok ? 'ok' : 'err');
        });
        const dangerHist = confirmTwiceBtn('clean:history', 'Clean History', 'Confirm Wipe History?', 'tb-btn danger', async () => {
            const r = await postTurbo('cli-action', { action: 'clean-data', args: { scope: 'history', confirm: true } });
            showToast(r.ok ? 'Cleaned chat history' : (r.error || 'Failed'), r.ok ? 'ok' : 'err');
        });
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'Cache & Data Maintenance', style: 'font-weight:700;' }),
            domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [cleanDlBtn, dangerApp, dangerHist]),
        ]));
    }

    function renderNetworkTab(turboState, nodes) {
        const net = turboState?.net || { tunActive: false, tunNames: [], candidates: [] };
        const cfg = turboState?.proxyConfig || { mode: 'auto', url: '' };
        const isWin = String(turboState?.turbo?.os || '').toLowerCase() === 'windows';
        const card = domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;' }, [
                domEl('span', { text: `Proxy Mode: ${String(cfg.mode || 'auto').toUpperCase()}`, style: 'font-weight:700;font-size:15px;' }),
                domEl('span', { className: 'tb-badge', text: net.tunActive ? `TUN Active (${(net.tunNames || []).join(', ')})` : 'No TUN', style: net.tunActive ? 'color:var(--tb-green);' : '' }),
            ]),
        ]);
        const modesRow = domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' });
        const urlIn = domEl('input', { className: 'tb-input', style: 'flex:1;', value: cfg.url || '', placeholder: 'http://127.0.0.1:2070 or socks5://127.0.0.1:1080' });
        for (const m of ['auto', 'tun', 'direct', 'http', 'socks5']) {
            const b = domEl('button', { className: cfg.mode === m ? 'tb-btn' : 'tb-btn sec', type: 'button', text: m.toUpperCase() });
            b.addEventListener('click', async () => {
                await postTurbo('proxy', { mode: m, url: urlIn.value.trim() });
                showToast(`Proxy mode set to ${m.toUpperCase()}`, 'ok');
                await fetchCheck(false);
            });
            modesRow.appendChild(b);
        }
        const saveBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Save URL' });
        saveBtn.addEventListener('click', async () => {
            await postTurbo('proxy', { mode: cfg.mode === 'direct' ? 'http' : cfg.mode, url: urlIn.value.trim() });
            showToast('Saved proxy URL', 'ok');
            await fetchCheck(false);
        });
        const scanBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Scan Ports' });
        scanBtn.addEventListener('click', async () => {
            scanBtn.disabled = true;
            await postTurbo('cli-action', { action: 'net-probe' });
            scanBtn.disabled = false;
            await fetchCheck(false);
            showToast('Scanned local VPN/proxy ports', 'ok');
        });
        card.appendChild(modesRow);
        card.appendChild(domEl('div', { style: 'display:flex;gap:8px;' }, [urlIn, saveBtn, scanBtn]));
        if (Array.isArray(net.candidates) && net.candidates.length > 0) {
            for (const c of net.candidates.slice(0, 6)) {
                const useBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Use' });
                useBtn.addEventListener('click', async () => {
                    await postTurbo('proxy', { mode: c.url.startsWith('socks') ? 'socks5' : 'http', url: c.url });
                    showToast(`Selected proxy ${c.url}`, 'ok');
                    await fetchCheck(false);
                });
                card.appendChild(domEl('div', { className: 'tb-div-row' }, [
                    domEl('span', { text: `${c.label || c.url} (${c.source || ''})`, style: 'font-size:13px;' }),
                    useBtn,
                ]));
            }
        }
        nodes.push(card);

        // Network & AI Speed Benchmark Card
        const latBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Latency Bench (Proxy vs Direct)' });
        latBtn.addEventListener('click', async () => {
            latBtn.disabled = true;
            benchOutputText = 'Running Google endpoint latency benchmark...';
            renderModalBody();
            const r = await postTurbo('cli-action', { action: 'latency-bench' });
            latBtn.disabled = false;
            benchOutputText = r.ok ? (r.output || 'Done') : (r.error || 'Benchmark failed');
            showToast(r.ok ? 'Latency benchmark complete' : benchOutputText, r.ok ? 'ok' : 'err');
            renderModalBody();
        });
        const fullBenchBtn = !isWin ? domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Full AI Speed Benchmark (Linux)' }) : null;
        if (fullBenchBtn) {
            fullBenchBtn.addEventListener('click', async () => {
                fullBenchBtn.disabled = true;
                benchOutputText = 'Running full AI speed benchmark (TTFT, Context, LS)...';
                renderModalBody();
                const r = await postTurbo('cli-action', { action: 'benchmark' });
                fullBenchBtn.disabled = false;
                benchOutputText = r.ok ? (r.output || 'Complete') : (r.error || 'Benchmark failed');
                showToast(r.ok ? 'Full AI benchmark complete' : benchOutputText, r.ok ? 'ok' : 'err');
                renderModalBody();
            });
        }
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'Network & AI Speed Benchmark', style: 'font-weight:700;font-size:15px;' }),
            domEl('div', { text: 'Test endpoint RTT through your active proxy/direct connection or measure full AI TTFT speed.', style: 'font-size:12.5px;color:var(--tb-muted);' }),
            domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [latBtn, fullBenchBtn]),
            benchOutputText ? domEl('pre', { className: 'tb-pre', text: benchOutputText }) : null,
        ]));
    }

    function renderErrorsTab(nodes) {
        const searchIn = domEl('input', { className: 'tb-input', style: 'flex:1;', value: errSearchQuery, placeholder: 'Filter by Error ID (ERR-YYYYMMDD-...) or account/model...' });
        searchIn.addEventListener('input', () => { errSearchQuery = searchIn.value; });
        const findBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Search' });
        findBtn.addEventListener('click', () => { errSearchQuery = searchIn.value.trim(); void fetchErrors(false); });
        const clrBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Clear' });
        clrBtn.addEventListener('click', () => { errSearchQuery = ''; void fetchErrors(false); });
        const refBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh' });
        refBtn.addEventListener('click', () => { void fetchErrors(true); });
        const autoBtn = domEl('button', { className: errAutoEnabled ? 'tb-btn' : 'tb-btn sec', type: 'button', text: errAutoEnabled ? 'Auto 5s: ON' : 'Auto 5s: OFF' });
        autoBtn.addEventListener('click', () => {
            errAutoEnabled = !errAutoEnabled;
            if (errAutoTimer) { clearInterval(errAutoTimer); errAutoTimer = null; }
            if (errAutoEnabled) errAutoTimer = setInterval(() => { if (!document.hidden && activeTab === 'errors') void fetchErrors(false); }, 5000);
            renderModalBody();
        });
        searchIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { errSearchQuery = searchIn.value.trim(); void fetchErrors(false); } });

        const listCard = domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [searchIn, findBtn, clrBtn, refBtn, autoBtn]),
        ]);
        if (!errResults.length) {
            listCard.appendChild(domEl('div', { text: 'No matching errors found. Click ↻ Refresh to reload latest logs.', style: 'color:var(--tb-muted);font-size:13px;' }));
        } else {
            for (const er of errResults.slice(0, 15)) {
                const chainTxt = (er.requestedAccount && er.actualAccount && er.requestedAccount !== er.actualAccount)
                    ? `${er.requestedAccount} -> ${er.actualAccount}`
                    : (er.account || 'N/A');
                const copyBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Copy' });
                copyBtn.addEventListener('click', () => {
                    try { navigator.clipboard?.writeText(JSON.stringify(er, null, 2)); showToast(`Copied ${er.errorId || 'error entry'}`, 'ok', 2500); } catch (_) {}
                });
                const catBadge = er.category === 'empty_model_output' ? 'EMPTY OUTPUT' : (er.statusCode === 403 ? '403 VERIFY' : `HTTP ${er.statusCode ?? '-'}`);
                listCard.appendChild(domEl('div', { className: 'tb-row', style: 'align-items:flex-start;background:rgba(242,139,130,0.12);border-color:rgba(242,139,130,0.55);' }, [
                    domEl('div', { style: 'display:flex;flex-direction:column;gap:3px;min-width:0;flex:1;' }, [
                        domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                            domEl('span', { text: er.errorId || 'ERR-LEGACY', style: 'font-weight:700;color:var(--tb-red);font-family:monospace;font-size:14px;' }),
                            domEl('span', { className: 'tb-badge', text: catBadge, style: 'color:var(--tb-red);' }),
                            domEl('span', { className: 'tb-badge', text: er.model || 'unknown' }),
                            domEl('span', { text: er.localTime || er.ts || '', style: 'font-size:13px;color:var(--tb-red);' }),
                        ]),
                        domEl('div', { text: `[${chainTxt}] ${er.error || ''}`, style: 'font-size:14px;color:var(--tb-red);word-break:break-word;' }),
                    ]),
                    copyBtn,
                ]));
            }
        }
        nodes.push(listCard);
        if (errLogTail) {
            nodes.push(domEl('div', { className: 'tb-card' }, [
                domEl('div', { text: 'Live Logs Tail', style: 'font-weight:700;' }),
                domEl('pre', { className: 'tb-pre', text: errLogTail }),
            ]));
        }
    }

    function renderModalBody() {
        const sheet = document.getElementById('suite-turbo-modal-sheet');
        const body = document.getElementById('suite-turbo-modal-body');
        if (!body || !sheet) return;
        const isDark = detectIsDarkTheme();
        sheet.classList.toggle('tb-dark', isDark);
        sheet.classList.toggle('tb-light', !isDark);

        const navRow = document.getElementById('suite-turbo-nav');
        if (navRow) {
            const appOutCnt = (lastTurboState?.patches?.app || []).filter((p) => p.installed && p.outdated).length;
            const ideOutCnt = (lastTurboState?.patches?.ide || []).filter((p) => p.installed && p.outdated).length;
            const totOutCnt = appOutCnt + ideOutCnt;
            navRow.querySelectorAll('.tb-nav-btn').forEach((b) => {
                const tid = b.getAttribute('data-tab');
                b.classList.toggle('active', tid === activeTab);
                if (tid === 'patches') b.textContent = totOutCnt > 0 ? `Patches & Updates (${totOutCnt})` : 'Patches & Updates';
            });
        }
        const segRow = document.getElementById('suite-turbo-target-seg');
        if (segRow) segRow.querySelectorAll('.tb-seg-btn').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tgt') === getViewTarget()));

        const info = lastInfo || { target: getViewTarget(), currentVersion: 'Unknown', latestVersion: 'Unknown' };
        const nodes = [];
        if (activeTab === 'control') renderControlCenterTab(info, lastTurboState, nodes);
        else if (activeTab === 'accounts') renderAccountsTab(lastTurboState, nodes);
        else if (activeTab === 'patches') renderPatchesAndUpdatesTab(info, lastTurboState, nodes);
        else if (activeTab === 'rtl') renderRtlTab(lastTurboState, nodes);
        else if (activeTab === 'flags') renderFlagsAndUsageTab(lastTurboState, nodes);
        else if (activeTab === 'backups') renderBackupsTab(lastTurboState, nodes);
        else if (activeTab === 'network') renderNetworkTab(lastTurboState, nodes);
        else renderErrorsTab(nodes);
        body.replaceChildren(...nodes);
        renderToastSlot();
    }

    function openUpdaterModal() {
        markBadgeSeen();
        updateButtonVisual();
        ensureStyles();
        if (document.getElementById('suite-turbo-modal-backdrop')) return;
        if (!viewTarget) viewTarget = detectTarget();

        const seg = domEl('div', { id: 'suite-turbo-target-seg', className: 'tb-seg' });
        for (const [k, lbl] of [['app', 'App'], ['ide', 'IDE']]) {
            const sb = domEl('button', { className: `tb-seg-btn${getViewTarget() === k ? ' active' : ''}`, type: 'button', text: lbl, attrs: { 'data-tgt': k } });
            sb.addEventListener('click', () => { viewTarget = k; renderModalBody(); void fetchCheck(false); });
            seg.appendChild(sb);
        }

        const closeBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Done' });
        const closeModal = () => {
            if (errAutoTimer) { clearInterval(errAutoTimer); errAutoTimer = null; errAutoEnabled = false; }
            document.getElementById('suite-turbo-modal-backdrop')?.remove();
        };
        closeBtn.addEventListener('click', closeModal);

        const tabs = [
            ['control', 'Control Center'],
            ['accounts', 'Accounts & Quotas'],
            ['patches', 'Patches & Updates'],
            ['rtl', 'RTL & Reading'],
            ['flags', 'Flags & Usage'],
            ['backups', 'Backups & Data'],
            ['network', 'Network & Proxy'],
            ['errors', 'Errors & Traffic'],
        ];
        const nav = domEl('div', { id: 'suite-turbo-nav', className: 'tb-sidebar' });
        for (const [id, lbl] of tabs) {
            const tb = domEl('button', { className: `tb-nav-btn${activeTab === id ? ' active' : ''}`, type: 'button', text: lbl, attrs: { 'data-tab': id } });
            tb.addEventListener('click', () => {
                activeTab = id;
                renderModalBody();
                if (id === 'errors') void fetchErrors(false);
                if (id === 'backups' && !cliBackups.length) {
                    void postTurbo('cli-action', { action: 'backups-list' }).then((lr) => { if (lr.ok) { cliBackups = lr.backups || []; renderModalBody(); } });
                }
            });
            nav.appendChild(tb);
        }

        const isDark = detectIsDarkTheme();
        const sheet = domEl('div', {
            id: 'suite-turbo-modal-sheet',
            className: isDark ? 'tb-dark' : 'tb-light',
        }, [
            domEl('div', { className: 'tb-hdr' }, [
                domEl('div', { style: 'display:flex;align-items:center;gap:10px;' }, [
                    buildBoltSvg(16),
                    domEl('span', { text: 'Antigravity Turbo', style: 'font-size:15px;font-weight:700;letter-spacing:-0.01em;' }),
                    seg,
                ]),
                closeBtn,
            ]),
            domEl('div', { className: 'tb-split' }, [
                nav,
                domEl('div', { className: 'tb-main' }, [
                    domEl('div', { id: 'suite-turbo-toast-slot' }),
                    domEl('div', { id: 'suite-turbo-modal-body', className: 'tb-body' }),
                ]),
            ]),
        ]);

        const backdrop = domEl('div', { id: 'suite-turbo-modal-backdrop' }, [sheet]);
        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeModal(); });
        document.body.appendChild(backdrop);
        renderModalBody();
        void fetchCheck(false);
        void fetchShareSummary().then((s) => { if (s && activeTab === 'control') renderModalBody(); });
    }

    function startLifecycle() {
        getOrMountButton();
        void fetchCheck(false);
        if (!pollTimer) {
            pollTimer = setInterval(() => { if (!document.hidden) void fetchCheck(false); }, 6 * 3600 * 1000);
        }
        window.addEventListener('suite:flags-updated', () => updateButtonVisual());
        window.addEventListener('suite:rtl-updated', () => { if (activeTab === 'rtl') renderModalBody(); });
        if (typeof MutationObserver === 'function' && (document.body || document.documentElement) && !mountObs) {
            mountObs = new MutationObserver(() => {
                if (document.hidden || mountDebounce) return;
                if (document.getElementById('suite-turbo-topbar-btn')?.isConnected) return;
                mountDebounce = setTimeout(() => { mountDebounce = null; getOrMountButton(); }, 300);
            });
            mountObs.observe(document.body || document.documentElement, { childList: true, subtree: true });
        }
    }

    const openTurboModal = openUpdaterModal;
    window.__antigravityOpenUpdaterModal = openTurboModal;
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startLifecycle, { once: true });
    } else {
        startLifecycle();
    }
})();
