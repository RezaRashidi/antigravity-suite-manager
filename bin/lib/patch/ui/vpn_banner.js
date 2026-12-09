// Antigravity Multi-Account UI: VPN / Proxy Status Pill & SOCKS5 Settings Modal (Pure-DOM, Zero innerHTML)
(function initVpnBannerModule() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (window.__antigravityVpnBannerInit) return;
    window.__antigravityVpnBannerInit = true;

    const apiH = () => window.__AGY_ROUTER_HOST__ || (typeof localStorage !== 'undefined' ? localStorage.getItem('agy_router_host') : '') || 'http://127.0.0.1:41999';

    let lastStatus = null;
    let dismissedAtDisconnect = false;
    let pollTimer = null;
    let modalOpen = false;
    let scanningNow = false;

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
            const res = await fetch(apiH() + '/api/multi-account/proxy-status', ac ? { signal: ac.signal } : undefined);
            if (tid) clearTimeout(tid);
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    }

    async function triggerProxyScan() {
        if (scanningNow) return null;
        scanningNow = true;
        renderBanner(lastStatus);
        try {
            const res = await fetch(apiH() + '/api/multi-account/proxy-scan', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ allowDirect: true, switchToAuto: true }),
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
                ? '#ef4444'
                : (st?.vpnStatus === 'ok' ? '#10b981' : '#f59e0b');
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
            removeBanner();
            return;
        }
        if (dismissedAtDisconnect) {
            removeBanner();
            return;
        }

        let bar = document.getElementById('agy-vpn-banner');
        if (!bar) {
            bar = domEl('div', { id: 'agy-vpn-banner', className: 'agy-vpn-banner', attrs: { dir: 'ltr', role: 'alert' } });
            document.body.appendChild(bar);
        }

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
        document.getElementById('agy-proxy-modal-backdrop')?.remove();
        modalOpen = true;

        const cfg = lastStatus?.config || { mode: 'auto', protocol: 'socks5', host: '127.0.0.1', port: 1080, username: '', hasPassword: false };

        const backdrop = domEl('div', {
            id: 'agy-proxy-modal-backdrop',
            className: 'agy-proxy-backdrop',
            attrs: { dir: 'ltr' },
        });
        const card = domEl('div', { className: 'agy-proxy-card', attrs: { role: 'dialog', 'aria-label': 'Proxy & SOCKS5 Settings' } });

        const close = () => {
            modalOpen = false;
            backdrop.remove();
        };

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
            domEl('option', { value: 'tun', text: 'TUN Mode (System VPN interface, no proxy port)' }),
            domEl('option', { value: 'socks5', text: 'SOCKS5 Proxy (socks5:// with remote DNS)' }),
            domEl('option', { value: 'http', text: 'HTTP / HTTPS Proxy (http://)' }),
            domEl('option', { value: 'direct', text: 'Direct (No proxy)' }),
        ]);
        modeSel.value = cfg.mode || 'auto';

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

        const logBox = domEl('div', { className: 'agy-proxy-results', text: '' });
        const renderScanResults = (list) => {
            if (!Array.isArray(list) || !list.length) {
                logBox.textContent = '';
                return;
            }
            logBox.replaceChildren(...list.slice(0, 8).map((r) => {
                const targetLabel = (r.source && String(r.source).startsWith('tun:') && (!r.url || r.url === 'direct'))
                    ? `TUN (${String(r.source).slice(4)})`
                    : `${r.url} (${r.source})`;
                const line = r.ok
                    ? `✓ ${targetLabel} -> HTTP ${r.statusCode} (${r.latencyMs}ms)`
                    : `✗ ${targetLabel} -> ${r.blocked403 ? 'HTTP 403' : (r.error || 'failed')}`;
                return domEl('div', { className: r.ok ? 'agy-res-ok' : 'agy-res-err', text: line, attrs: { dir: 'ltr' } });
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
                const res = await fetch(apiH() + '/api/multi-account/proxy-test', {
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
                const out = await triggerProxyScan();
                if (out?.status) {
                    lastStatus = out.status;
                    updateStatusBox(lastStatus);
                }
                renderScanResults(out?.results || []);
                if (out?.ok) modeSel.value = out?.status?.config?.mode || (out.viaTun ? 'tun' : 'auto');
                syncVisibility();
            } finally {
                setBusy(false);
            }
        });

        saveBtn.addEventListener('click', async () => {
            setBusy(true);
            logBox.textContent = 'Saving and verifying connection...';
            try {
                const res = await fetch(apiH() + '/api/multi-account/proxy-config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(buildPayload()),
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

    async function pollOnce() {
        if (typeof document !== 'undefined' && document.hidden) return;
        const st = await fetchProxyStatus();
        if (!st) return;
        const prevState = lastStatus?.vpnStatus;
        lastStatus = st;
        if (prevState === 'vpn_disconnected' && st.vpnStatus === 'ok') {
            dismissedAtDisconnect = false;
            try { window.__antigravityRefreshModels?.(); } catch (_) {}
        }
        renderBanner(st);
    }

    window.__antigravityOpenProxySettings = openProxySettingsModal;
    window.__antigravityScanProxy = triggerProxyScan;
    window.__antigravityPollProxyStatus = pollOnce;

    setTimeout(() => { void pollOnce(); }, 600);
    pollTimer = setInterval(() => {
        if (modalOpen) return;
        void pollOnce();
    }, 10000);
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
})();
