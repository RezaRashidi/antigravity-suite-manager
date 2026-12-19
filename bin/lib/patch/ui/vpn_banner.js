// Antigravity Multi-Account UI: VPN / Proxy Status Pill & SOCKS5 Settings Modal (Pure-DOM, Zero innerHTML)
(function initVpnBannerModule() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__antigravityVpnBannerInit) return;
    window.__antigravityVpnBannerInit = true;

    const apiH = () => window.__AGY_ROUTER_HOST__ || (typeof localStorage !== 'undefined' ? localStorage.getItem('agy_router_host') : '') || 'http://127.0.0.1:41999';

    function agyVpnFetch(url, opts) {
        const hdr = Object.assign({}, (opts && opts.headers) || {});
        const tok = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
        if (tok && !hdr['X-Agy-Session-Token']) hdr['X-Agy-Session-Token'] = String(tok).trim();
        return fetch(url, Object.assign({}, opts || {}, { headers: hdr }));
    }

    let lastStatus = null;
    let dismissedAtDisconnect = false;
    let pollTimer = null;
    let modalOpen = false;
    let scanningNow = false;
    let lastBannerSig = '';
    const vpnScope = (typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
        ? new window.__AntigravityRuntimeTS.DisposableScope()
        : null;

    function detectProxyDarkTheme() {
        try {
            const pref = typeof localStorage !== 'undefined' ? localStorage.getItem('agy_turbo_theme') : '';
            if (pref === 'dark') return true;
            if (pref === 'light') return false;
            const wb = typeof document.querySelector === 'function' ? document.querySelector('.monaco-workbench') : null;
            if (wb) {
                if (wb.classList?.contains('vs') && !wb.classList?.contains('vs-dark') && !wb.classList?.contains('hc-black')) return false;
                if (wb.classList?.contains('vs-dark') || wb.classList?.contains('hc-black')) return true;
            }
            const rootEl = document.documentElement;
            const bodyEl = document.body;
            if (rootEl?.classList?.contains('light') || bodyEl?.classList?.contains('light') || rootEl?.getAttribute?.('data-theme') === 'light' || bodyEl?.getAttribute?.('data-theme') === 'light') return false;
            if (rootEl?.classList?.contains('dark') || bodyEl?.classList?.contains('dark') || rootEl?.getAttribute?.('data-theme') === 'dark' || bodyEl?.getAttribute?.('data-theme') === 'dark') return true;
            const mainSample = typeof document.querySelector === 'function' ? document.querySelector('#root, #app, main') : null;
            const samples = [bodyEl, rootEl, wb, mainSample].filter(Boolean);
            for (const el of samples) {
                const bg = typeof getComputedStyle === 'function' ? getComputedStyle(el).backgroundColor : '';
                const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
                if (m && (m[4] === undefined || Number(m[4]) > 0.1)) {
                    const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
                    return lum < 0.5;
                }
            }
        } catch (_) {}
        return typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)').matches : true;
    }

    function applyProxyThemeClass(el) {
        if (!el) return;
        const dark = detectProxyDarkTheme();
        const themeCls = dark ? 'agy-theme-dark' : 'agy-theme-light';
        const oppositeCls = dark ? 'agy-theme-light' : 'agy-theme-dark';
        if (el.classList && typeof el.classList.toggle === 'function') {
            el.classList.toggle('agy-theme-dark', dark);
            el.classList.toggle('agy-theme-light', !dark);
        } else {
            const parts = String(el.className || '').split(/\s+/).filter((c) => c && c !== oppositeCls && c !== themeCls);
            parts.push(themeCls);
            el.className = parts.join(' ');
        }
        if (el.style) el.style.colorScheme = dark ? 'dark' : 'light';
    }

    function domEl(tag, opts, children) {
        const node = document.createElement(tag);
        if (opts) {
            if (opts.id) node.id = opts.id;
            if (opts.className) node.className = opts.className;
            if (opts.style && node.style) node.style.cssText = opts.style;
            if (opts.text !== undefined) node.textContent = String(opts.text);
            if (opts.type) node.type = opts.type;
            if (opts.value !== undefined) node.value = String(opts.value);
            if (opts.placeholder !== undefined) node.placeholder = String(opts.placeholder);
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

    async function fetchProxyStatus() {
        try {
            const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const tid = ac ? setTimeout(() => ac.abort(), 4000) : null;
            const res = await agyVpnFetch(apiH() + '/api/multi-account/proxy-status', ac ? { signal: ac.signal } : undefined);
            if (tid) clearTimeout(tid);
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    }

    async function triggerProxyScan(opts) {
        if (scanningNow) return null;
        scanningNow = true;
        renderBanner(lastStatus);
        try {
            const switchToAuto = !(opts && opts.switchToAuto === false);
            const res = await agyVpnFetch(apiH() + '/api/multi-account/proxy-scan', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ allowDirect: true, switchToAuto }),
            });
            const out = await res.json();
            if (out?.status) {
                lastStatus = out.status;
                if (out.ok) {
                    dismissedAtDisconnect = false;
                    try { window.__antigravityRefreshModels?.(); } catch (_) {}
                }
            }
            return out;
        } catch (_) {
            return null;
        } finally {
            scanningNow = false;
            renderBanner(lastStatus);
        }
    }

    function removeBanner() {
        document.getElementById('agy-vpn-banner')?.remove();
    }

    function formatProxySummary(st) {
        const hasProxy = st?.activeProxy && st.activeProxy !== 'direct';
        const tunName = st?.tun?.primaryInterface || 'TUN';
        const via = hasProxy
            ? st.activeProxy
            : (st?.viaTun || st?.tun?.active ? `TUN (${tunName})` : 'Direct (no proxy)');
        const reason = st?.lastStatusCode === 403
            ? 'HTTP 403'
            : (st?.lastError ? String(st.lastError).slice(0, 48) : 'Unreachable');
        return { via, reason };
    }

    function updateProxyPillIndicator(st) {
        const dot = document.getElementById('agy-proxy-pill-dot');
        const proxyBtn = document.getElementById('agy-acc-proxy');
        if (dot && dot.style) {
            dot.style.background = st?.vpnStatus === 'vpn_disconnected'
                ? 'var(--agy-red, #b91c1c)'
                : (st?.vpnStatus === 'ok' ? 'var(--agy-green, #047857)' : 'var(--agy-amber, #b45309)');
        }
        if (proxyBtn && typeof proxyBtn.setAttribute === 'function') {
            const hasProxy = st?.activeProxy && st.activeProxy !== 'direct';
            const tunName = st?.tun?.primaryInterface;
            const via = hasProxy ? st.activeProxy : (tunName ? `TUN (${tunName})` : (st?.activeProxy || 'auto'));
            const stateLabel = st?.vpnStatus === 'vpn_disconnected'
                ? `Proxy offline (${st?.lastError || 'HTTP 403'})`
                : (st?.vpnStatus === 'ok' ? `Proxy connected (${via})` : `Proxy (${via})`);
            proxyBtn.setAttribute('title', stateLabel);
            for (const node of proxyBtn.childNodes || []) {
                if (node && node.nodeType === 3) {
                    node.textContent = (!hasProxy && st?.tun?.active) ? 'Proxy (TUN)' : 'Proxy';
                    break;
                }
            }
        }
    }

    function renderBanner(st) {
        if (!document.body) return;
        updateProxyPillIndicator(st);
        const isDisconnected = Boolean(st && st.vpnStatus === 'vpn_disconnected');
        if (!isDisconnected) {
            dismissedAtDisconnect = false;
            lastBannerSig = '';
            removeBanner();
            return;
        }
        if (dismissedAtDisconnect) {
            lastBannerSig = '';
            removeBanner();
            return;
        }
        const sig = `${st.vpnStatus || ''}|${st.activeProxy || ''}|${st.viaTun ? 1 : 0}|${st.tun?.active ? 1 : 0}|${st.tun?.primaryInterface || ''}|${st.lastStatusCode || ''}|${st.lastError || ''}|${st.scanning ? 1 : 0}|${scanningNow ? 1 : 0}|${dismissedAtDisconnect ? 1 : 0}`;
        const existingBar = document.getElementById('agy-vpn-banner');
        if (existingBar && sig === lastBannerSig) {
            applyProxyThemeClass(existingBar);
            return;
        }
        lastBannerSig = sig;

        let bar = document.getElementById('agy-vpn-banner');
        if (!bar) {
            bar = domEl('div', { id: 'agy-vpn-banner', className: 'agy-vpn-banner', attrs: { dir: 'ltr', role: 'alert' } });
            document.body.appendChild(bar);
        }
        applyProxyThemeClass(bar);

        const { via, reason } = formatProxySummary(st);

        const scanBtn = domEl('button', {
            type: 'button',
            className: 'agy-vpn-btn primary',
            text: (scanningNow || st.scanning) ? 'Scanning...' : 'Scan & Fix',
        });
        scanBtn.disabled = Boolean(scanningNow || st.scanning);
        scanBtn.addEventListener('click', () => { void triggerProxyScan(); });

        const cfgBtn = domEl('button', {
            type: 'button',
            className: 'agy-vpn-btn',
            text: 'Proxy Settings',
        });
        cfgBtn.addEventListener('click', () => { openProxySettingsModal(); });

        const closeBtn = domEl('button', {
            type: 'button',
            className: 'agy-vpn-close',
            text: '×',
            attrs: { title: 'Dismiss until connection changes', 'aria-label': 'Dismiss proxy alert' },
        });
        closeBtn.addEventListener('click', () => {
            dismissedAtDisconnect = true;
            removeBanner();
        });

        bar.replaceChildren(
            domEl('div', { className: 'agy-vpn-msg-col' }, [
                domEl('div', { className: 'agy-vpn-title' }, [
                    domEl('span', { className: 'agy-vpn-dot' }),
                    domEl('span', { text: `Proxy disconnected (${reason})` }),
                ]),
                domEl('div', { className: 'agy-vpn-sub', text: `${via} · Local chats still accessible` }),
            ]),
            domEl('div', { className: 'agy-vpn-actions' }, [scanBtn, cfgBtn, closeBtn])
        );
    }

    function openProxySettingsModal() {
        const prevModal = document.getElementById('agy-proxy-modal-backdrop');
        if (prevModal) {
            if (typeof prevModal.__agyClose === 'function') prevModal.__agyClose();
            else prevModal.remove();
        }
        modalOpen = true;

        const cfg = lastStatus?.config || { mode: 'auto', protocol: 'socks5', host: '127.0.0.1', port: 1080, username: '', hasPassword: false };

        const backdrop = domEl('div', {
            id: 'agy-proxy-modal-backdrop',
            className: 'agy-proxy-backdrop',
            attrs: { dir: 'ltr' },
        });
        applyProxyThemeClass(backdrop);
        const card = domEl('div', { className: 'agy-proxy-card', attrs: { role: 'dialog', 'aria-label': 'Proxy & SOCKS5 Settings' } });

        const modalScope = (typeof window !== 'undefined' && window.__AntigravityRuntimeTS?.DisposableScope)
            ? new window.__AntigravityRuntimeTS.DisposableScope()
            : null;
        const close = () => {
            modalOpen = false;
            if (modalScope) modalScope.dispose();
            else if (typeof window.removeEventListener === 'function') window.removeEventListener('keydown', onEsc);
            backdrop.remove();
        };
        const onEsc = (ev) => {
            if (ev.key === 'Escape') close();
        };
        if (modalScope) modalScope.on(window, 'keydown', onEsc);
        else if (typeof window.addEventListener === 'function') window.addEventListener('keydown', onEsc);
        backdrop.__agyClose = close;

        const hdrTitle = domEl('div', { className: 'agy-proxy-title-wrap' }, [
            domEl('div', { className: 'agy-proxy-title', text: 'Proxy & Connection Settings' }),
            domEl('div', { className: 'agy-proxy-subtitle', text: 'Route Google upstream traffic via TUN VPN, SOCKS5, or HTTP proxy' }),
        ]);
        const hdrClose = domEl('button', { type: 'button', className: 'agy-vpn-close', text: '×', attrs: { title: 'Close' } });
        hdrClose.addEventListener('click', close);
        const hdr = domEl('div', { className: 'agy-proxy-hdr' }, [hdrTitle, hdrClose]);

        const statusBadge = domEl('div', { className: 'agy-proxy-status-box' });
        const tunNote = domEl('div', { className: 'agy-proxy-subtitle', attrs: { dir: 'ltr' } });
        const updateStatusBox = (st) => {
            const ok = st?.vpnStatus === 'ok';
            const bad = st?.vpnStatus === 'vpn_disconnected';
            const hasProxy = st?.activeProxy && st.activeProxy !== 'direct';
            const viaLabel = hasProxy
                ? st.activeProxy
                : (st?.viaTun || st?.tun?.active ? `TUN (${st.tun.primaryInterface || 'tun'})` : (st?.activeProxy || 'auto'));
            const badgeText = ok
                ? `Connected (${viaLabel}, HTTP ${st.lastStatusCode || 200})`
                : bad
                    ? `Disconnected (${viaLabel}: ${st.lastError || 'HTTP 403'})`
                    : `Unknown status (${viaLabel})`;
            statusBadge.className = `agy-proxy-status-box ${ok ? 'is-ok' : bad ? 'is-err' : ''}`;
            statusBadge.textContent = badgeText;
            if (st?.tun?.active) {
                const ifaces = (st.tun.interfaces || [st.tun.primaryInterface]).filter(Boolean).join(', ');
                tunNote.textContent = `Active TUN detected: ${ifaces}${st.tun.defaultRoute ? ' (default route)' : ''}`;
                tunNote.style.display = 'block';
            } else {
                tunNote.textContent = '';
                tunNote.style.display = 'none';
            }
        };
        updateStatusBox(lastStatus);

        const modeSel = domEl('select', { className: 'agy-proxy-input' }, [
            domEl('option', { value: 'auto', text: 'Auto-Detect (Scan TUN, local ports & system env)' }),
            domEl('option', { value: 'direct', text: 'Direct / TUN Mode (Includes OS VPN TUN route, no proxy)' }),
            domEl('option', { value: 'socks5', text: 'SOCKS5 Proxy (socks5:// with remote DNS)' }),
            domEl('option', { value: 'http', text: 'HTTP / HTTPS Proxy (http://)' }),
        ]);
        modeSel.value = (cfg.mode === 'tun' ? 'direct' : cfg.mode) || 'auto';

        const hostIn = domEl('input', { type: 'text', className: 'agy-proxy-input', value: cfg.host || '127.0.0.1', placeholder: '127.0.0.1', attrs: { dir: 'ltr' } });
        const portIn = domEl('input', { type: 'number', className: 'agy-proxy-input', value: String(cfg.port || 1080), placeholder: '1080', attrs: { dir: 'ltr', min: '1', max: '65535' } });
        const userIn = domEl('input', { type: 'text', className: 'agy-proxy-input', value: cfg.username || '', placeholder: 'Optional', attrs: { dir: 'ltr' } });
        const passIn = domEl('input', {
            type: 'password',
            className: 'agy-proxy-input',
            value: '',
            placeholder: cfg.hasPassword ? '•••••••• (leave blank to keep)' : 'Optional',
            attrs: { dir: 'ltr', autocomplete: 'new-password' },
        });

        const manualFields = domEl('div', { className: 'agy-proxy-grid' }, [
            domEl('label', { className: 'agy-proxy-label' }, [domEl('span', { text: 'Host' }), hostIn]),
            domEl('label', { className: 'agy-proxy-label' }, [domEl('span', { text: 'Port' }), portIn]),
            domEl('label', { className: 'agy-proxy-label' }, [domEl('span', { text: 'Username' }), userIn]),
            domEl('label', { className: 'agy-proxy-label' }, [domEl('span', { text: 'Password' }), passIn]),
        ]);
        const syncVisibility = () => {
            const m = modeSel.value;
            manualFields.style.display = (m === 'http' || m === 'socks5') ? 'grid' : 'none';
        };
        modeSel.addEventListener('change', syncVisibility);
        syncVisibility();

        const parseSelectableProxyUrl = (raw) => {
            const s = String(raw || '').trim();
            const m = s.match(/^(socks5h?|socks5|https?):\/\/(?:\S+@)?(\[[^\]]+\]|[^:/\s]+):(\d{1,5})/i);
            if (!m) return null;
            const sc = m[1].toLowerCase().startsWith('socks') ? 'socks5' : 'http';
            return { mode: sc, protocol: sc, host: m[2].replace(/^\[|\]$/g, ''), port: Number(m[3]) };
        };

        const logBox = domEl('div', { className: 'agy-proxy-results', text: '' });
        const applySavePayload = async (payload) => {
            setBusy(true);
            logBox.textContent = 'Saving and verifying connection...';
            try {
                const res = await agyVpnFetch(apiH() + '/api/multi-account/proxy-config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                });
                const out = await res.json();
                if (!out.ok) {
                    logBox.textContent = out.error || 'Failed to save proxy settings';
                    return;
                }
                if (out.status) {
                    lastStatus = out.status;
                    updateStatusBox(lastStatus);
                    renderBanner(lastStatus);
                }
                if (out.probeResult?.ok) {
                    dismissedAtDisconnect = false;
                    renderBanner(lastStatus);
                    try { window.__antigravityRefreshModels?.(); } catch (_) {}
                }
                if (out.status?.checkedCandidates?.length) {
                    renderScanResults(out.status.checkedCandidates);
                } else if (out.probeResult) {
                    renderScanResults([{ ...out.probeResult, url: out.probeResult.redactedProxy || modeSel.value, source: 'saved' }]);
                }
            } catch (err) {
                logBox.textContent = `Error: ${err?.message || 'save failed'}`;
            } finally {
                setBusy(false);
            }
        };

        const renderScanResults = (list) => {
            if (!Array.isArray(list) || !list.length) {
                logBox.textContent = '';
                return;
            }
            logBox.replaceChildren(...list.slice(0, 16).map((r) => {
                const targetLabel = (r.source && String(r.source).startsWith('tun:') && (!r.url || r.url === 'direct'))
                    ? `TUN (${String(r.source).slice(4)})`
                    : `${r.label ? r.label + ' · ' : ''}${r.url} (${r.source})`;
                const line = r.ok
                    ? `✓ ${targetLabel} -> HTTP ${r.statusCode} (${r.latencyMs}ms)`
                    : `✗ ${targetLabel} -> ${r.blocked403 ? 'HTTP 403' : (r.error || 'failed')}`;
                const rowText = domEl('span', { className: `agy-res-row-text ${r.ok ? 'agy-res-ok' : 'agy-res-err'}`, text: line, attrs: { dir: 'ltr' } });
                const canPick = r.source !== 'test' && r.source !== 'saved' && (r.url === 'direct' || Boolean(parseSelectableProxyUrl(r.url)));
                if (!canPick) return domEl('div', { className: 'agy-res-row' }, [rowText]);
                const useBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn agy-res-use-btn', text: 'Use' });
                useBtn.addEventListener('click', () => {
                    if (r.url === 'direct') {
                        modeSel.value = 'direct';
                        syncVisibility();
                        void applySavePayload({ mode: 'direct', protocol: 'http', host: '', port: 0, url: '' });
                        return;
                    }
                    const parsed = parseSelectableProxyUrl(r.url);
                    if (!parsed) return;
                    modeSel.value = parsed.mode;
                    hostIn.value = parsed.host;
                    portIn.value = String(parsed.port);
                    userIn.value = '';
                    passIn.value = '';
                    syncVisibility();
                    void applySavePayload({ ...parsed, username: '' });
                });
                return domEl('div', { className: 'agy-res-row' }, [rowText, useBtn]);
            }));
        };
        if (lastStatus?.checkedCandidates?.length) renderScanResults(lastStatus.checkedCandidates);

        const buildPayload = () => {
            const p = {
                mode: modeSel.value,
                protocol: modeSel.value === 'socks5' ? 'socks5' : 'http',
                host: hostIn.value.trim() || '127.0.0.1',
                port: Number(portIn.value) || 1080,
                username: userIn.value.trim(),
            };
            if (passIn.value) p.password = passIn.value;
            return p;
        };

        const testBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn', text: 'Test' });
        const scanBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn', text: 'Scan Ports' });
        const cancelBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn', text: 'Close' });
        cancelBtn.addEventListener('click', close);
        const saveBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn primary', text: 'Save & Apply' });

        const setBusy = (busy) => {
            testBtn.disabled = busy;
            scanBtn.disabled = busy;
            saveBtn.disabled = busy;
        };

        testBtn.addEventListener('click', async () => {
            setBusy(true);
            logBox.textContent = 'Testing connection to upstream...';
            try {
                const res = await agyVpnFetch(apiH() + '/api/multi-account/proxy-test', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(buildPayload()),
                });
                const out = await res.json();
                renderScanResults([{
                    url: out.redactedProxy || modeSel.value,
                    source: 'test',
                    ok: Boolean(out.ok),
                    blocked403: Boolean(out.blocked403),
                    statusCode: out.statusCode || 0,
                    latencyMs: out.latencyMs || 0,
                    error: out.error || '',
                }]);
            } catch (err) {
                logBox.textContent = `Test failed: ${err?.message || 'network error'}`;
            } finally {
                setBusy(false);
            }
        });

        scanBtn.addEventListener('click', async () => {
            setBusy(true);
            logBox.textContent = 'Scanning active system ports...';
            try {
                const out = await triggerProxyScan({ switchToAuto: false });
                if (out?.status) {
                    lastStatus = out.status;
                    updateStatusBox(lastStatus);
                }
                renderScanResults(out?.results || []);
                if (out?.ok) {
                    const scannedMode = out?.status?.config?.mode;
                    if (scannedMode === 'tun' || scannedMode === 'direct' || (!scannedMode && out.viaTun)) {
                        modeSel.value = 'direct';
                    } else if (scannedMode) {
                        modeSel.value = scannedMode;
                    }
                }
                syncVisibility();
            } finally {
                setBusy(false);
            }
        });

        saveBtn.addEventListener('click', async () => {
            await applySavePayload(buildPayload());
        });

        backdrop.addEventListener('click', (ev) => {
            if (ev.target === backdrop) close();
        });

        card.replaceChildren(
            hdr,
            statusBadge,
            tunNote,
            domEl('label', { className: 'agy-proxy-label' }, [domEl('span', { text: 'Proxy Mode' }), modeSel]),
            manualFields,
            logBox,
            domEl('div', { className: 'agy-proxy-actions' }, [
                domEl('div', { className: 'agy-proxy-actions-group' }, [testBtn, scanBtn]),
                domEl('div', { className: 'agy-proxy-actions-group' }, [cancelBtn, saveBtn]),
            ])
        );
        backdrop.appendChild(card);
        document.body.appendChild(backdrop);
    }

    let scanRetryTid = null;
    async function pollOnce() {
        if (typeof document !== 'undefined' && document.hidden) return;
        const st = await fetchProxyStatus();
        if (!st) return;
        const prevState = lastStatus?.vpnStatus;
        lastStatus = st;
        if (prevState === 'vpn_disconnected' && st.vpnStatus === 'ok') {
            dismissedAtDisconnect = false;
            try { window.__antigravityRefreshModels?.(); } catch (_) {}
            try { window.dispatchEvent(new CustomEvent('antigravity:proxy-recovered')); } catch (_) {}
        }
        renderBanner(st);
        if (st.scanning && !scanRetryTid && !modalOpen) {
            scanRetryTid = setTimeout(() => {
                scanRetryTid = null;
                if (!modalOpen) void pollOnce();
            }, 2200);
            if (scanRetryTid && typeof scanRetryTid.unref === 'function') scanRetryTid.unref();
        }
    }

    window.__antigravityOpenProxySettings = openProxySettingsModal;
    window.__antigravityScanProxy = triggerProxyScan;
    window.__antigravityPollProxyStatus = pollOnce;

    const bootTid = setTimeout(() => { void pollOnce(); }, 600);
    pollTimer = setInterval(() => {
        if (modalOpen) return;
        void pollOnce();
    }, 10000);
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
    if (vpnScope) {
        vpnScope.add(() => clearTimeout(bootTid));
        vpnScope.add(() => { if (scanRetryTid) { clearTimeout(scanRetryTid); scanRetryTid = null; } });
        vpnScope.add(() => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } });
        if (typeof document.addEventListener === 'function') {
            vpnScope.on(document, 'visibilitychange', () => {
                if (!document.hidden && !modalOpen) void pollOnce();
            });
        }
        if (typeof window.addEventListener === 'function') {
            vpnScope.on(window, 'online', () => { if (!modalOpen) void pollOnce(); });
            vpnScope.on(window, 'focus', () => { if (!modalOpen) void pollOnce(); });
            window.addEventListener('pagehide', () => vpnScope.dispose(), { once: true });
        }
    }
})();
