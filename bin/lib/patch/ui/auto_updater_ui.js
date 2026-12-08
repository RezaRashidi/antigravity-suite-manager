// Antigravity Suite Auto-Updater Topbar Button & Modal (Pure-DOM, Zero innerHTML, English UI)
(function initAutoUpdaterUi(root) {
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

    let lastInfo = null;
    let pollTimer = null;
    let fastStatusTimer = null;
    let mountObs = null;
    let mountDebounce = null;

    function domEl(tag, opts, children) {
        const n = document.createElement(tag);
        if (opts) {
            if (opts.id) n.id = opts.id;
            if (opts.className) n.className = opts.className;
            if (opts.style && n.style) n.style.cssText = opts.style;
            if (opts.text !== undefined) n.textContent = String(opts.text);
            if (opts.type) n.type = opts.type;
            if (opts.title) n.title = String(opts.title);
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

    function findTopbarHost() {
        const expWrap = document.getElementById('suite-flags-topbar-wrapper');
        if (expWrap) return { host: expWrap, insideExpWrapper: true };
        const rtlWrap = document.getElementById('rtl-topbar-wrapper');
        if (rtlWrap && rtlWrap.parentElement) return { host: rtlWrap.parentElement, before: rtlWrap, insideExpWrapper: false };
        const ideTitleRight = document.querySelector('.monaco-workbench .part.titlebar .titlebar-right, .part.titlebar .titlebar-right');
        if (ideTitleRight) return { host: ideTitleRight, before: ideTitleRight.firstElementChild, insideExpWrapper: false };
        const moreBtn = document.querySelector('[data-testid="titlebar-more-actions"], [data-testid="install-editor"]');
        if (moreBtn && moreBtn.parentElement) return { host: moreBtn.parentElement, before: moreBtn, insideExpWrapper: false };
        return null;
    }

    function ensureStyles() {
        if (document.getElementById('suite-auto-updater-style')) return;
        const st = document.createElement('style');
        st.id = 'suite-auto-updater-style';
        st.textContent = [
            '.suite-updater-pill{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:6px;font-size:11.5px;font-weight:600;cursor:pointer;border:1px solid rgba(59,130,246,0.45);background:rgba(37,99,235,0.16);color:#93c5fd;white-space:nowrap;app-region:no-drag;-webkit-app-region:no-drag;transition:background .15s,border-color .15s;}',
            '.suite-updater-pill:hover{background:rgba(37,99,235,0.28);border-color:rgba(96,165,250,0.75);color:#dbeafe;}',
            '.suite-updater-pill.updating{border-color:rgba(245,158,11,0.5);background:rgba(217,119,6,0.18);color:#fcd34d;}',
            '.suite-updater-pill.hidden{display:none!important;}',
        ].join('');
        (document.head || document.documentElement).appendChild(st);
    }

    function getOrMountButton() {
        ensureStyles();
        let btn = document.getElementById('suite-auto-updater-btn');
        if (btn && btn.isConnected) return btn;
        const place = findTopbarHost();
        if (!place || !place.host) return null;
        if (!btn) {
            btn = domEl('button', {
                id: 'suite-auto-updater-btn',
                type: 'button',
                className: 'suite-updater-pill hidden',
                text: 'Update Available',
                title: 'Antigravity Suite Auto-Updater',
            });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                openUpdaterModal();
            });
        }
        if (place.before && place.before.parentElement === place.host) {
            place.host.insertBefore(btn, place.before);
        } else {
            place.host.insertBefore(btn, place.host.firstElementChild || null);
        }
        return btn;
    }

    function updateButtonVisual() {
        const btn = getOrMountButton();
        if (!btn) return;
        const info = lastInfo;
        const st = info && info.status;
        if (st && st.updating) {
            btn.className = 'suite-updater-pill updating';
            btn.textContent = `⟳ Updating (${st.stage || 'working'})`;
            btn.title = st.message || 'Updating Antigravity and re-applying patches...';
            return;
        }
        if (info && info.updateAvailable) {
            btn.className = 'suite-updater-pill';
            btn.textContent = `⬆ Update v${info.latestVersion}`;
            btn.title = `New release v${info.latestVersion} available (current v${info.currentVersion})`;
            return;
        }
        if (info && info.patchUpdateAvailable) {
            btn.className = 'suite-updater-pill';
            btn.textContent = '⬆ Update Patches';
            btn.title = `${info.outdatedPatches.length} patch update(s) available`;
            return;
        }
        btn.className = 'suite-updater-pill hidden';
    }

    async function fetchCheck(force) {
        try {
            const target = detectTarget();
            const q = `?target=${encodeURIComponent(target)}${force ? '&force=1' : ''}`;
            const res = await fetch(getRouterBase() + '/api/updater/check' + q);
            if (!res.ok) return null;
            const data = await res.json();
            if (data && data.ok) {
                lastInfo = data;
                updateButtonVisual();
                syncFastPoll();
                renderModalBody();
            }
            return data;
        } catch (_) {
            return null;
        }
    }

    async function fetchStatusOnly() {
        try {
            const target = detectTarget();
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
            if (!fastStatusTimer) {
                fastStatusTimer = setInterval(() => { void fetchStatusOnly(); }, 1800);
            }
        } else {
            stopFastPoll();
        }
    }

    function stopFastPoll() {
        if (fastStatusTimer) {
            clearInterval(fastStatusTimer);
            fastStatusTimer = null;
        }
    }

    async function triggerApply(mode) {
        const target = detectTarget();
        try {
            const res = await fetch(getRouterBase() + '/api/updater/apply', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ target, mode }),
            });
            const out = await res.json();
            if (out && out.status) {
                if (!lastInfo) lastInfo = { target };
                lastInfo.status = out.status;
                updateButtonVisual();
                syncFastPoll();
                renderModalBody();
            }
            return out;
        } catch (err) {
            return { ok: false, error: err && err.message ? err.message : 'Request failed' };
        }
    }

    function renderModalBody() {
        const body = document.getElementById('suite-updater-modal-body');
        if (!body) return;
        const info = lastInfo || { target: detectTarget(), currentVersion: 'Unknown', latestVersion: 'Unknown', outdatedPatches: [] };
        const st = info.status || {};
        const nodes = [];
        const label = info.target === 'ide' ? 'Antigravity IDE' : 'Antigravity App';

        nodes.push(domEl('div', {
            style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:10px;border-radius:8px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);',
        }, [
            domEl('div', {}, [
                domEl('div', { text: 'Target', style: 'font-size:10.5px;color:#94a3b8;' }),
                domEl('div', { text: label, style: 'font-weight:600;color:#f8fafc;' }),
            ]),
            domEl('div', {}, [
                domEl('div', { text: 'Version', style: 'font-size:10.5px;color:#94a3b8;' }),
                domEl('div', {
                    text: info.updateAvailable ? `v${info.currentVersion} → v${info.latestVersion}` : `v${info.currentVersion} (Up-to-date)`,
                    style: `font-weight:600;color:${info.updateAvailable ? '#60a5fa' : '#4ade80'};`,
                }),
            ]),
        ]));

        if (Array.isArray(info.outdatedPatches) && info.outdatedPatches.length > 0) {
            const pBox = domEl('div', {
                style: 'padding:9px 10px;border-radius:8px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.3);display:flex;flex-direction:column;gap:4px;',
            }, [
                domEl('div', { text: `Patch updates available (${info.outdatedPatches.length}):`, style: 'font-size:11px;font-weight:600;color:#fcd34d;' }),
                ...info.outdatedPatches.map((p) => domEl('div', {
                    text: `• ${p.label}: v${p.installedVersion} → v${p.latestVersion}`,
                    style: 'font-size:11px;color:#fde68a;',
                })),
            ]);
            nodes.push(pBox);
        }

        if (st.updating || st.stage === 'completed' || st.error) {
            const color = st.error ? '#f87171' : (st.updating ? '#fbbf24' : '#4ade80');
            nodes.push(domEl('div', {
                text: st.error ? `Error: ${st.error}` : (st.message || `Stage: ${st.stage}`),
                style: `padding:8px 10px;border-radius:7px;font-size:11.5px;background:rgba(0,0,0,0.28);border:1px solid ${color};color:${color};`,
            }));
        }

        const btnRow = domEl('div', { style: 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:4px;' });
        if (info.updateAvailable) {
            const fullBtn = domEl('button', {
                type: 'button',
                text: st.updating ? 'Updating...' : 'Update & Auto-Patch',
                style: 'padding:7px 12px;border-radius:7px;border:none;background:#2563eb;color:#ffffff;font-weight:600;font-size:12px;cursor:pointer;',
            });
            fullBtn.disabled = Boolean(st.updating);
            fullBtn.addEventListener('click', () => { void triggerApply('full'); });
            btnRow.appendChild(fullBtn);
        }
        if (info.patchUpdateAvailable) {
            const pBtn = domEl('button', {
                type: 'button',
                text: st.updating ? 'Working...' : 'Update Patches Only',
                style: 'padding:7px 12px;border-radius:7px;border:1px solid rgba(251,191,36,0.45);background:rgba(245,158,11,0.18);color:#fde68a;font-weight:600;font-size:12px;cursor:pointer;',
            });
            pBtn.disabled = Boolean(st.updating);
            pBtn.addEventListener('click', () => { void triggerApply('patches'); });
            btnRow.appendChild(pBtn);
        }
        const chkBtn = domEl('button', {
            type: 'button',
            text: 'Check Again',
            style: 'padding:7px 11px;border-radius:7px;border:1px solid rgba(255,255,255,0.18);background:transparent;color:#e2e8f0;font-size:12px;cursor:pointer;',
        });
        chkBtn.addEventListener('click', () => { void fetchCheck(true); });
        btnRow.appendChild(chkBtn);
        nodes.push(btnRow);

        body.replaceChildren(...nodes);
    }

    function openUpdaterModal() {
        document.getElementById('suite-updater-modal-backdrop')?.remove();
        const backdrop = domEl('div', {
            id: 'suite-updater-modal-backdrop',
            style: 'position:fixed;inset:0;z-index:2147483644;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;',
        });
        const card = domEl('div', {
            style: 'width:430px;max-width:95vw;background:#18181b;color:#f4f4f5;border:1px solid rgba(255,255,255,0.16);border-radius:12px;padding:16px;box-shadow:0 20px 50px rgba(0,0,0,0.55);font:12.5px/1.45 system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;gap:12px;',
        });
        const closeBtn = domEl('button', {
            type: 'button',
            text: '✕',
            style: 'border:none;background:transparent;color:#a1a1aa;font-size:15px;cursor:pointer;',
        });
        closeBtn.addEventListener('click', () => backdrop.remove());
        backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) backdrop.remove(); });
        card.appendChild(domEl('div', { style: 'display:flex;align-items:center;justify-content:space-between;' }, [
            domEl('span', { text: 'Antigravity Suite Auto-Updater', style: 'font-weight:700;font-size:14px;' }),
            closeBtn,
        ]));
        card.appendChild(domEl('div', {
            text: 'Downloads and verifies updates first, cleanly closes and replaces binaries, re-applies all active patches, and relaunches automatically.',
            style: 'font-size:11.5px;color:#94a3b8;',
        }));
        card.appendChild(domEl('div', { id: 'suite-updater-modal-body', style: 'display:flex;flex-direction:column;gap:10px;' }));
        backdrop.appendChild(card);
        document.body.appendChild(backdrop);
        renderModalBody();
    }

    function startObserver() {
        if (mountObs || typeof MutationObserver !== 'function' || !document.body) return;
        mountObs = new MutationObserver(() => {
            if (document.hidden || mountDebounce) return;
            mountDebounce = setTimeout(() => {
                mountDebounce = null;
                if (!document.getElementById('suite-auto-updater-btn') && lastInfo && (lastInfo.updateAvailable || lastInfo.patchUpdateAvailable || lastInfo.status?.updating)) {
                    updateButtonVisual();
                }
            }, 350);
        });
        mountObs.observe(document.body, { childList: true, subtree: true });
    }

    setTimeout(() => {
        startObserver();
        void fetchCheck(false);
    }, 2000);
    pollTimer = setInterval(() => { void fetchCheck(false); }, 30 * 60 * 1000);

    const api = { fetchCheck, triggerApply, openUpdaterModal, updateButtonVisual, detectTarget };
    window.__antigravityAutoUpdaterUi = api;
    if (typeof module !== 'undefined' && module.exports) { module.exports = api; }
})(typeof window !== 'undefined' ? window : globalThis);
