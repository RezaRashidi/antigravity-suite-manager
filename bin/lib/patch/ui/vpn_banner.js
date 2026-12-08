// Antigravity Multi-Account UI: VPN / Proxy Status Top Banner & SOCKS5 Settings Modal (Pure-DOM, Zero innerHTML)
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

    function renderBanner(st) {
        if (!document.body) return;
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
            bar = domEl('div', { id: 'agy-vpn-banner', className: 'agy-vpn-banner', attrs: { dir: 'rtl', role: 'alert' } });
            document.body.appendChild(bar);
        }

        const detailParts = [];
        if (st.activeProxy && st.activeProxy !== 'direct') detailParts.push(`پراکسی فعلی: ${st.activeProxy}`);
        else detailParts.push('مسیر فعلی: مستقیم (Direct)');
        if (st.lastStatusCode === 403) detailParts.push('پاسخ سرور: 403');
        else if (st.lastError) detailParts.push(String(st.lastError).slice(0, 70));

        const scanBtn = domEl('button', {
            type: 'button',
            className: 'agy-vpn-btn primary',
            text: (scanningNow || st.scanning) ? 'در حال اسکن...' : 'اسکن پورت‌ها و تست',
        });
        scanBtn.disabled = Boolean(scanningNow || st.scanning);
        scanBtn.addEventListener('click', () => { void triggerProxyScan(); });

        const cfgBtn = domEl('button', {
            type: 'button',
            className: 'agy-vpn-btn',
            text: 'تنظیمات پراکسی / SOCKS5',
        });
        cfgBtn.addEventListener('click', () => { openProxySettingsModal(); });

        const closeBtn = domEl('button', {
            type: 'button',
            className: 'agy-vpn-close',
            text: '×',
            attrs: { title: 'بستن موقت هشدار', 'aria-label': 'Close VPN warning' },
        });
        closeBtn.addEventListener('click', () => {
            dismissedAtDisconnect = true;
            removeBanner();
        });

        bar.replaceChildren(
            domEl('div', { className: 'agy-vpn-msg-col' }, [
                domEl('div', { className: 'agy-vpn-title' }, [
                    domEl('span', { className: 'agy-vpn-dot' }),
                    domEl('span', { text: 'وی‌پی‌ان یا پراکسی متصل نیست — سرور آنتی‌گرویتی خطای 403 می‌دهد (چت‌های محلی باز هستند)' }),
                ]),
                domEl('div', { className: 'agy-vpn-sub', text: detailParts.join(' • ') }),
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
            attrs: { dir: 'rtl' },
        });
        const card = domEl('div', { className: 'agy-proxy-card', attrs: { role: 'dialog', 'aria-label': 'Proxy & SOCKS5 Settings' } });

        const close = () => {
            modalOpen = false;
            backdrop.remove();
        };

        const hdrTitle = domEl('div', { style: 'display:flex;align-items:center;gap:8px;font-weight:700;font-size:14px;' }, [
            domEl('span', { text: 'تنظیمات پراکسی و تست آنتی‌گرویتی' }),
        ]);
        const hdrClose = domEl('button', { type: 'button', className: 'agy-vpn-close', text: '×', attrs: { title: 'بستن' } });
        hdrClose.addEventListener('click', close);
        const hdr = domEl('div', { className: 'agy-proxy-hdr' }, [hdrTitle, hdrClose]);

        const statusBadge = domEl('div', { className: 'agy-proxy-status-box' });
        const updateStatusBox = (st) => {
            const ok = st?.vpnStatus === 'ok';
            const bad = st?.vpnStatus === 'vpn_disconnected';
            const badgeText = ok
                ? `متصل ✓ (${st.activeProxy || 'direct'}, HTTP ${st.lastStatusCode || 200})`
                : bad
                    ? `قطع / مسدود ✗ (${st.lastError || 'HTTP 403'})`
                    : `وضعیت نامشخص (${st?.activeProxy || 'auto'})`;
            statusBadge.className = `agy-proxy-status-box ${ok ? 'is-ok' : bad ? 'is-err' : ''}`;
            statusBadge.textContent = badgeText;
        };
        updateStatusBox(lastStatus);

        const modeSel = domEl('select', { className: 'agy-proxy-input' }, [
            domEl('option', { value: 'auto', text: 'Auto-Detect (اسکن خودکار پورت‌های سیستم و gsettings)' }),
            domEl('option', { value: 'socks5', text: 'SOCKS5 Proxy (socks5:// با پشتیبانی از DNS ریموت)' }),
            domEl('option', { value: 'http', text: 'HTTP / HTTPS Proxy (http://)' }),
            domEl('option', { value: 'direct', text: 'Direct (اتصال مستقیم بدون پراکسی)' }),
        ]);
        modeSel.value = cfg.mode || 'auto';

        const hostIn = domEl('input', { type: 'text', className: 'agy-proxy-input', value: cfg.host || '127.0.0.1', placeholder: '127.0.0.1', attrs: { dir: 'ltr' } });
        const portIn = domEl('input', { type: 'number', className: 'agy-proxy-input', value: String(cfg.port || 1080), placeholder: '1080', attrs: { dir: 'ltr', min: '1', max: '65535' } });
        const userIn = domEl('input', { type: 'text', className: 'agy-proxy-input', value: cfg.username || '', placeholder: 'Username (اختیاری)', attrs: { dir: 'ltr' } });
        const passIn = domEl('input', {
            type: 'password',
            className: 'agy-proxy-input',
            value: '',
            placeholder: cfg.hasPassword ? '•••••••• (خالی بگذارید تا حفظ شود)' : 'Password (اختیاری)',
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
                const line = r.ok
                    ? `✓ ${r.url} (${r.source}) → HTTP ${r.statusCode} (${r.latencyMs}ms)`
                    : `✗ ${r.url} (${r.source}) → ${r.blocked403 ? 'HTTP 403' : (r.error || 'failed')}`;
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

        const testBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn', text: 'تست Antigravity' });
        const scanBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn', text: 'اسکن پورت‌های سیستم' });
        const saveBtn = domEl('button', { type: 'button', className: 'agy-vpn-btn primary', text: 'ذخیره و اعمال' });

        const setBusy = (busy) => {
            testBtn.disabled = busy;
            scanBtn.disabled = busy;
            saveBtn.disabled = busy;
        };

        testBtn.addEventListener('click', async () => {
            setBusy(true);
            logBox.textContent = 'در حال تست اتصال به Antigravity...';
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
                logBox.textContent = `خطا در تست: ${err?.message || 'network error'}`;
            } finally {
                setBusy(false);
            }
        });

        scanBtn.addEventListener('click', async () => {
            setBusy(true);
            logBox.textContent = 'در حال اسکن پورت‌های فعال سیستم و تست روی آنتی‌گرویتی...';
            try {
                const out = await triggerProxyScan();
                if (out?.status) {
                    lastStatus = out.status;
                    updateStatusBox(lastStatus);
                }
                renderScanResults(out?.results || []);
                if (out?.ok) modeSel.value = 'auto';
                syncVisibility();
            } finally {
                setBusy(false);
            }
        });

        saveBtn.addEventListener('click', async () => {
            setBusy(true);
            logBox.textContent = 'در حال ذخیره و بررسی اتصال...';
            try {
                const res = await fetch(apiH() + '/api/multi-account/proxy-config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(buildPayload()),
                });
                const out = await res.json();
                if (!out.ok) {
                    logBox.textContent = out.error || 'خطا در ذخیره تنظیمات';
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
                logBox.textContent = `خطا: ${err?.message || 'save failed'}`;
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
            domEl('label', { className: 'agy-proxy-label' }, [domEl('span', { text: 'حالت پراکسی' }), modeSel]),
            manualFields,
            logBox,
            domEl('div', { className: 'agy-proxy-actions' }, [testBtn, scanBtn, saveBtn])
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
        const dot = document.getElementById('agy-proxy-pill-dot');
        if (dot) {
            dot.style.background = st.vpnStatus === 'vpn_disconnected' ? '#ef4444' : (st.vpnStatus === 'ok' ? '#10b981' : '#f59e0b');
        }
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
