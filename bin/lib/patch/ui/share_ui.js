// Antigravity LAN Chat Share & Server Mode Standalone UI (App, IDE & Authorized Browsers)
// Pure-DOM, zero innerHTML (Trusted Types compliant).
(function (root) {
    'use strict';
    if (!root || typeof window === "undefined" || typeof document === "undefined") return;
    if (root.__antigravityShareUiLoaded) return;
    root.__antigravityShareUiLoaded = true;

    const gwCfg = window.__AGY_SHARE_GATEWAY_CONFIG__;
    if (gwCfg && gwCfg.allowShare === false) return;

    const getRouterBase = () => (typeof window !== "undefined" && window.__AGY_ROUTER_HOST__) || "http://127.0.0.1:41999";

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

    function openShareChatModal(explicitCascadeId) {
        const existing = document.getElementById('suite-share-chat-modal-backdrop');
        if (existing) existing.remove();

        const dark = isDarkSurface(document.body);
        const bg = dark ? '#18181b' : '#ffffff';
        const fg = dark ? '#f4f4f5' : '#18181b';
        const muted = dark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)';
        const border = dark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.16)';
        const inputBg = dark ? '#27272a' : '#f8fafc';

        const backdrop = el('div', 'position:fixed;inset:0;z-index:2147483640;background:rgba(0,0,0,0.58);display:flex;align-items:center;justify-content:center;padding:16px;direction:ltr;', [], { id: 'suite-share-chat-modal-backdrop' });
        const modal = el('div', `width:560px;max-width:95vw;max-height:88vh;overflow-y:auto;background:${bg};color:${fg};border:1px solid ${border};border-radius:12px;padding:16px;box-shadow:0 20px 50px rgba(0,0,0,0.5);font:12.5px/1.45 system-ui,-apple-system,sans-serif;`);

        let livePollTid = null;
        const closeModal = () => {
            if (livePollTid) { clearInterval(livePollTid); livePollTid = null; }
            backdrop.remove();
        };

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
        let statusTimer = null;
        const setStatus = (text, color = '#34d399', autoClearMs = 0) => {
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
        body.appendChild(listSlot);
        modal.appendChild(body);
        modal.appendChild(statusMsg);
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
                const row = document.querySelector(
                    `[data-cascade-id="${cid}"][data-selected="true"], [data-testid*="conversation-row"][data-cascade-id="${cid}"], [data-cascade-id="${cid}"].bg-sidebar-secondary`
                );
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
            domain: '',
            bindIp: '0.0.0.0',
            port: 43001,
            ttlMinutes: 720,
            trustProxy: true,
            strictDomainOnly: false,
            lockFirstDevice: false,
        };

        let latestData = null;

        function emitShareCounts(data) {
            if (!data) return;
            const shares = Array.isArray(data.shares) ? data.shares : [];
            const limitedCount = shares.filter((s) => s?.scope !== 'full').length;
            const fullCount = shares.filter((s) => s?.scope === 'full').length;
            const srvOn = Boolean(data.server?.enabled);
            try {
                window.dispatchEvent(new CustomEvent('suite:share-counts', {
                    detail: data.counts || { total: shares.length, limited: limitedCount, full: fullCount, server: srvOn ? 1 : 0 },
                }));
            } catch (_) {}
        }

        function buildConnStatusRow(item, isServerSess) {
            const wrap = el('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10.5px;', [], { 'data-conn-status': '1' });
            const connected = Boolean(item.isConnected);
            const dotColor = connected ? '#34d399' : '#94a3b8';
            const badgeBg = connected ? 'rgba(16,185,129,0.16)' : (dark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.06)');
            const badgeBorder = connected ? 'rgba(16,185,129,0.45)' : border;
            const labelText = connected ? '● Connected' : '○ Offline';
            wrap.appendChild(el('span', `padding:1px 7px;border-radius:999px;background:${badgeBg};border:1px solid ${badgeBorder};color:${dotColor};font-weight:600;`, labelText));

            const connIps = Array.isArray(item.connectedIps) ? item.connectedIps.filter(Boolean) : [];
            const conns = Array.isArray(item.connections) ? item.connections : [];
            if (connected) {
                const activeConns = conns.filter((c) => c.isConnected);
                if (activeConns.length > 0) {
                    for (const c of activeConns) {
                        const txt = `${c.ip}${c.ua ? ` · ${c.ua}` : ''}${c.liveWsCount > 0 ? ' (WS)' : ''}`;
                        wrap.appendChild(el('span', `padding:1px 6px;border-radius:5px;border:1px solid ${badgeBorder};font-family:monospace;font-size:10px;`, txt));
                    }
                } else {
                    const ipText = connIps.length ? connIps.join(', ') : (item.lastIp || item.boundIp || item.ip || 'Connected');
                    wrap.appendChild(el('span', `padding:1px 6px;border-radius:5px;border:1px solid ${badgeBorder};font-family:monospace;font-size:10px;`, `${ipText}${item.liveWsCount > 0 ? ' (WS)' : ''}`));
                }
            } else {
                const lastIp = item.lastIp || item.boundIp || item.ip || '';
                if (lastIp) {
                    const seen = item.lastSeenAt ? ` · ${fmtRel(item.lastSeenAt)}` : '';
                    wrap.appendChild(el('span', 'opacity:0.78;font-family:monospace;font-size:10px;', `Last IP: ${lastIp}${seen}`));
                } else if (!isServerSess) {
                    wrap.appendChild(el('span', 'opacity:0.62;font-size:10px;', 'Never opened yet'));
                }
            }
            return wrap;
        }

        function formatShareDisplayTitle(sh) {
            if (sh.scope === 'full') return 'Full Access (Personal Browser)';
            const shortCid = (sh.cascadeId || '').slice(0, 8);
            const rawT = String(sh.title || '').trim();
            if (!rawT) return shortCid ? `Chat ${shortCid}` : 'Shared Chat';
            if (shortCid && rawT.toLowerCase() === `chat ${shortCid}`.toLowerCase()) return rawT;
            return rawT;
        }

        function renderActiveShareRow(sh) {
            const row = el('div', `padding:9px 10px;border-radius:8px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;gap:6px;`, [], { 'data-share-row': sh.token });
            const urlInput = el('input', `flex:1;padding:4px 7px;border-radius:5px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11px;font-family:monospace;`, [], { type: 'text', value: sh.url, readonly: 'readonly' });
            const copyBtn = el('button', `padding:4px 8px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Copy', { type: 'button' });
            copyBtn.addEventListener('click', async () => {
                try { await navigator.clipboard.writeText(sh.url); } catch (_) { urlInput.select(); document.execCommand('copy'); }
                flashBtnLabel(copyBtn, 'Copied');
            });
            const revBtn = el('button', 'padding:4px 8px;border-radius:5px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.16);color:#f87171;font-size:11px;font-weight:600;cursor:pointer;', 'Revoke', { type: 'button' });
            revBtn.addEventListener('click', async () => {
                revBtn.disabled = true;
                revBtn.textContent = 'Revoking...';
                try {
                    const rr = await fetch(`${getRouterBase()}/api/share/revoke`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token: sh.token }),
                    });
                    const rj = await rr.json().catch(() => ({}));
                    if (!rr.ok || rj.ok === false) {
                        revBtn.disabled = false;
                        revBtn.textContent = 'Revoke';
                        statusMsg.style.color = '#f87171';
                        statusMsg.textContent = rj.error || 'Failed to revoke share link.';
                        return;
                    }
                    // Smooth in-place removal without wiping or refreshing the whole modal
                    row.remove();
                    if (latestData && Array.isArray(latestData.shares)) {
                        latestData.shares = latestData.shares.filter((x) => x.token !== sh.token);
                        if (latestData.counts) {
                            const lim = latestData.shares.filter((x) => x?.scope !== 'full').length;
                            const ful = latestData.shares.filter((x) => x?.scope === 'full').length;
                            latestData.counts = { ...latestData.counts, total: lim + ful, limited: lim, full: ful };
                        }
                        emitShareCounts(latestData);
                        renderActiveListSection(latestData);
                    }
                    statusMsg.style.color = '#fbbf24';
                    statusMsg.textContent = 'Share link revoked immediately.';
                    void silentRefreshStatusOnly();
                } catch (_) {
                    revBtn.disabled = false;
                    revBtn.textContent = 'Revoke';
                    statusMsg.style.color = '#f87171';
                    statusMsg.textContent = 'Router request failed.';
                }
            });

            const mkLiveToggle = (lbl, active, patchObj) => {
                const b = el('button', `padding:2px 7px;border-radius:999px;border:1px solid ${active ? '#3b82f6' : border};background:${active ? 'rgba(59,130,246,0.2)' : 'transparent'};color:${fg};font-size:10.5px;cursor:pointer;`, lbl, { type: 'button' });
                b.addEventListener('click', async () => {
                    b.disabled = true;
                    try {
                        const ur = await fetch(`${getRouterBase()}/api/share/update`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ token: sh.token, ...patchObj }),
                        });
                        const uj = await ur.json().catch(() => ({}));
                        if (uj && uj.ok && uj.share) {
                            if (latestData && Array.isArray(latestData.shares)) {
                                latestData.shares = latestData.shares.map((x) => x.token === sh.token ? uj.share : x);
                            }
                            row.replaceWith(renderActiveShareRow(uj.share));
                        } else {
                            await fetchAndUpdateState({ preserveForm: true });
                        }
                    } finally {
                        b.disabled = false;
                    }
                });
                return b;
            };

            const isFull = sh.scope === 'full';
            const titleStr = formatShareDisplayTitle(sh);
            row.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [
                el('span', 'font-weight:600;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', titleStr, { title: isFull ? titleStr : `${titleStr} (${sh.cascadeId})` }),
                el('span', 'font-size:10.5px;opacity:0.7;flex-shrink:0;', sh.accountEmail ? `Acct: ${sh.accountEmail}` : 'Acct: Inherit'),
            ]));
            row.appendChild(buildConnStatusRow(sh, false));
            row.appendChild(el('div', 'display:flex;gap:6px;align-items:center;', [urlInput, copyBtn, revBtn]));

            const copyExtraUrls = [];
            if (sh.domainUrl && sh.domainUrl !== sh.url) {
                copyExtraUrls.push({ ip: sh.domainUrl.replace(/^https?:\/\//i, '').split('/')[0], iface: 'nginx', url: sh.domainUrl, isNginx: true });
            }
            if (sh.allNetworks && Array.isArray(sh.urls) && sh.urls.length > 0) {
                for (const u of sh.urls) {
                    if (u.iface === 'nginx') continue;
                    copyExtraUrls.push(u);
                }
            }
            if (copyExtraUrls.length > 0) {
                const netRow = el('div', 'display:flex;gap:4px;flex-wrap:wrap;align-items:center;', [
                    el('span', 'font-size:10px;opacity:0.75;font-weight:600;', sh.allNetworks ? '0.0.0.0 All Networks:' : 'Alt URL:'),
                ]);
                for (const u of copyExtraUrls) {
                    const lbl = u.isNginx ? `Nginx: https://${u.ip}` : `${u.ip} (${u.iface})`;
                    const b = el('button', `padding:1px 6px;border-radius:5px;border:1px solid ${u.isNginx ? 'rgba(16,185,129,0.5)' : border};background:transparent;color:${u.isNginx ? '#34d399' : fg};font-size:10px;font-family:monospace;cursor:pointer;`, lbl, { type: 'button', title: `Copy ${u.url}` });
                    b.addEventListener('click', async () => {
                        try { await navigator.clipboard.writeText(u.url); } catch (_) {}
                        flashBtnLabel(b, 'Copied');
                    });
                    netRow.appendChild(b);
                }
                row.appendChild(netRow);
            }

            const secBadges = [
                mkLiveToggle(`1-Device Lock: ${sh.maxViewers === 1 ? 'ON' : 'OFF'}`, sh.maxViewers === 1, { maxViewers: sh.maxViewers === 1 ? 0 : 1 }),
                mkLiveToggle(`One-Time: ${sh.oneTime ? (sh.entryConsumed ? 'Used' : 'Ready') : 'OFF'}`, Boolean(sh.oneTime), { oneTime: !sh.oneTime }),
            ];
            if (sh.boundIp) {
                secBadges.push(el('span', `padding:2px 7px;border-radius:999px;border:1px solid ${border};font-size:10px;opacity:0.8;font-family:monospace;`, `Bound: ${sh.boundIp}`));
            }
            if (sh.activeSessions > 0 || sh.entryConsumed) {
                const resetBtn = mkLiveToggle('Reset Lock', false, { resetLock: true });
                resetBtn.style.borderColor = '#f59e0b';
                resetBtn.style.color = '#fbbf24';
                secBadges.push(resetBtn);
            }
            if (isFull) {
                row.appendChild(el('div', 'display:flex;gap:5px;flex-wrap:wrap;', [
                    el('span', 'padding:2px 8px;border-radius:999px;border:1px solid rgba(168,85,247,0.55);background:rgba(168,85,247,0.2);font-size:10.5px;font-weight:600;', 'FULL ACCESS · All Chats, Files & Tools'),
                    mkLiveToggle(`Share: ${sh.allowShare ? 'ON' : 'OFF'}`, Boolean(sh.allowShare), { allowShare: !sh.allowShare }),
                    ...secBadges,
                ]));
            } else {
                row.appendChild(el('div', 'display:flex;gap:5px;flex-wrap:wrap;', [
                    mkLiveToggle(sh.mode === 'interactive' ? 'Interactive' : 'Read-Only', sh.mode === 'interactive', { mode: sh.mode === 'interactive' ? 'readonly' : 'interactive' }),
                    mkLiveToggle(`Files: ${sh.allowFiles ? 'ON' : 'OFF'}`, sh.allowFiles, { allowFiles: !sh.allowFiles }),
                    mkLiveToggle(`Write: ${sh.allowFileWrite ? 'ON' : 'OFF'}`, sh.allowFileWrite, { allowFileWrite: !sh.allowFileWrite }),
                    mkLiveToggle(`Cmds: ${sh.allowCommands ? 'ON' : 'OFF'}`, sh.allowCommands, { allowCommands: !sh.allowCommands }),
                    ...secBadges,
                ]));
            }
            return row;
        }

        function renderActiveListSection(data) {
            listSlot.replaceChildren();
            if (!data) return;
            const shares = Array.isArray(data.shares) ? data.shares : [];
            const srvCfg = data.server || null;

            if (formState.tab === 'history') return;

            if (formState.tab === 'server') {
                if (!srvCfg || !srvCfg.enabled) return;
                const sessList = Array.isArray(srvCfg.sessions) ? srvCfg.sessions : [];
                listSlot.appendChild(el('div', 'font-weight:600;font-size:12px;margin-top:4px;', `Active Server Sessions (${sessList.length})`));
                if (!sessList.length) {
                    listSlot.appendChild(el('div', 'font-size:11.5px;opacity:0.65;', 'No authenticated server sessions right now.'));
                    return;
                }
                for (const sess of sessList) {
                    const sRow = el('div', `padding:8px 10px;border-radius:8px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;gap:5px;`);
                    const revokeSessBtn = el('button', 'padding:3px 8px;border-radius:5px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.16);color:#f87171;font-size:10.5px;font-weight:600;cursor:pointer;', 'Revoke', { type: 'button' });
                    revokeSessBtn.addEventListener('click', async () => {
                        revokeSessBtn.disabled = true;
                        revokeSessBtn.textContent = 'Revoking...';
                        try {
                            const kr = await fetch(`${getRouterBase()}/api/share/server/revoke-sessions`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ sessionKey: sess.sessionKey }),
                            });
                            const kj = await kr.json().catch(() => ({}));
                            sRow.remove();
                            if (kj?.server && latestData) latestData.server = kj.server;
                            renderActiveListSection(latestData);
                            statusMsg.style.color = '#fbbf24';
                            statusMsg.textContent = `Revoked session for ${sess.ip}.`;
                        } catch (_) {
                            revokeSessBtn.disabled = false;
                            revokeSessBtn.textContent = 'Revoke';
                        }
                    });
                    sRow.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [
                        el('span', 'font-weight:600;font-size:11.5px;', `User: ${sess.username || srvCfg.username}`),
                        el('div', 'display:flex;align-items:center;gap:6px;', [
                            el('span', 'font-size:10.5px;opacity:0.7;', `Login: ${fmtTime(sess.createdAt)}`),
                            revokeSessBtn,
                        ]),
                    ]));
                    sRow.appendChild(buildConnStatusRow(sess, true));
                    listSlot.appendChild(sRow);
                }
                return;
            }

            const limitedCount = shares.filter((s) => s?.scope !== 'full').length;
            const fullCount = shares.filter((s) => s?.scope === 'full').length;
            const countSummary = shares.length > 0 ? ` (${shares.length}: ${limitedCount} Limited · ${fullCount} Full Access)` : ' (0)';
            listSlot.appendChild(el('div', 'font-weight:600;font-size:12px;margin-top:4px;', `Active LAN Share Links${countSummary}`));
            if (!shares.length) {
                listSlot.appendChild(el('div', 'font-size:11.5px;opacity:0.65;', srvCfg?.enabled ? 'No share links — Server Mode keeps gateway running.' : 'No active share links — LAN gateway is stopped.'));
            } else {
                for (const sh of shares) {
                    listSlot.appendChild(renderActiveShareRow(sh));
                }
            }
        }

        function renderHistoryTab(data) {
            const history = Array.isArray(data?.history) ? data.history : [];
            const card = el('div', `padding:12px;border-radius:9px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;gap:8px;`);

            const filterRow = el('div', 'display:flex;gap:5px;flex-wrap:wrap;align-items:center;');
            for (const [fk, fl] of [
                ['all', 'All Events'],
                ['connected', 'Connections'],
                ['created', 'Created'],
                ['ended', 'Expired / Revoked'],
            ]) {
                const act = formState.historyFilter === fk;
                const fb = el('button', `padding:3px 9px;border-radius:999px;border:1px solid ${act ? '#3b82f6' : border};background:${act ? 'rgba(59,130,246,0.2)' : 'transparent'};color:${fg};font-size:11px;cursor:pointer;`, fl, { type: 'button' });
                fb.addEventListener('click', () => {
                    formState.historyFilter = fk;
                    renderFormSection(latestData);
                });
                filterRow.appendChild(fb);
            }
            card.appendChild(filterRow);

            const filtered = history.filter((ev) => {
                if (formState.historyFilter === 'all') return true;
                if (formState.historyFilter === 'connected') return ev.type === 'connected';
                if (formState.historyFilter === 'created') return ev.type === 'created';
                if (formState.historyFilter === 'ended') return ev.type === 'expired' || ev.type === 'revoked';
                return true;
            });

            if (!filtered.length) {
                card.appendChild(el('div', 'font-size:11.5px;opacity:0.7;padding:8px 0;', 'No history events recorded yet for this filter.'));
                formSlot.replaceChildren(card);
                return;
            }

            const listWrap = el('div', 'display:flex;flex-direction:column;gap:6px;max-height:380px;overflow-y:auto;padding-right:2px;');
            const badgeStyles = {
                connected: { bg: 'rgba(16,185,129,0.16)', bd: 'rgba(16,185,129,0.45)', fg: '#34d399', lbl: 'Connected' },
                created: { bg: 'rgba(59,130,246,0.16)', bd: 'rgba(59,130,246,0.45)', fg: '#60a5fa', lbl: 'Created' },
                expired: { bg: 'rgba(245,158,11,0.16)', bd: 'rgba(245,158,11,0.45)', fg: '#fbbf24', lbl: 'Expired' },
                revoked: { bg: 'rgba(239,68,68,0.16)', bd: 'rgba(239,68,68,0.45)', fg: '#f87171', lbl: 'Revoked' },
            };

            for (const ev of filtered) {
                const st = badgeStyles[ev.type] || { bg: muted, bd: border, fg, lbl: ev.type || 'Event' };
                const row = el('div', `padding:7px 9px;border-radius:7px;background:${dark ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.03)'};border:1px solid ${border};display:flex;flex-direction:column;gap:4px;`);
                const titleTxt = ev.title || (ev.scope === 'server' ? 'Server Mode' : (ev.scope === 'full' ? 'Full Access' : 'Shared Chat'));
                const scopeTag = ev.scope === 'server' ? 'Server' : (ev.scope === 'full' ? 'Full Access' : 'Chat');
                row.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:8px;', [
                    el('div', 'display:flex;align-items:center;gap:6px;min-width:0;', [
                        el('span', `padding:1px 6px;border-radius:999px;background:${st.bg};border:1px solid ${st.bd};color:${st.fg};font-size:10px;font-weight:600;flex-shrink:0;`, st.lbl),
                        el('span', `padding:1px 5px;border-radius:4px;border:1px solid ${border};font-size:9.5px;opacity:0.75;flex-shrink:0;`, scopeTag),
                        el('span', 'font-weight:600;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', titleTxt),
                    ]),
                    el('span', 'font-size:10px;opacity:0.68;flex-shrink:0;', `${fmtTime(ev.ts)} (${fmtRel(ev.ts)})`),
                ]));
                const metaParts = [];
                if (ev.ip) metaParts.push(`IP: ${ev.ip}`);
                if (ev.ua) metaParts.push(ev.ua);
                if (ev.username) metaParts.push(`User: ${ev.username}`);
                if (ev.details) metaParts.push(ev.details);
                if (ev.type === 'created' && ev.expiresAt > 0) metaParts.push(`Expires: ${fmtTime(ev.expiresAt)}`);
                row.appendChild(el('div', 'font-size:10.5px;opacity:0.8;font-family:monospace;word-break:break-word;', metaParts.join(' · ') || '—'));
                listWrap.appendChild(row);
            }
            card.appendChild(listWrap);
            formSlot.replaceChildren(card);
        }

        function renderTabBar(data) {
            const srvCfg = data?.server || null;
            const ports = data?.ports || formState.ports;
            const pChat = Number(ports?.chat || 42999);
            const pFull = Number(ports?.full || 43000);
            const pServer = Number(srvCfg?.port || ports?.server || 43001);
            const canConfigServer = !window.__AGY_SHARE_GATEWAY_CONFIG__ || Boolean(window.__AGY_SHARE_GATEWAY_CONFIG__.isServerSession);
            const histCount = Array.isArray(data?.history) ? data.history.length : 0;
            const mkScopeBtn = (sc, lbl) => {
                const active = formState.tab === sc;
                const b = el('button', `flex:1;min-width:95px;padding:6px 8px;border-radius:6px;border:1px solid ${active ? '#3b82f6' : border};background:${active ? 'rgba(59,130,246,0.22)' : 'transparent'};color:${fg};font-size:11px;font-weight:${active ? 600 : 500};cursor:pointer;white-space:nowrap;`, lbl, { type: 'button' });
                b.addEventListener('click', () => {
                    formState.tab = sc;
                    setStatus('');
                    renderTabBar(latestData);
                    renderFormSection(latestData);
                    renderActiveListSection(latestData);
                });
                return b;
            };
            const btns = [
                mkScopeBtn('chat', `Single Chat :${pChat}`),
                mkScopeBtn('full', `Full Access :${pFull}`),
            ];
            if (canConfigServer) {
                btns.push(mkScopeBtn('server', `Server :${pServer}${srvCfg?.enabled ? ' (ON)' : ''}`));
            }
            btns.push(mkScopeBtn('history', `History${histCount ? ` (${histCount})` : ''}`));
            tabBarSlot.replaceChildren(...btns);
        }

        function renderFormSection(data) {
            if (!data) return;
            if (formState.tab === 'history') {
                renderHistoryTab(data);
                return;
            }
            const srvCfg = data.server || null;
            const canConfigServer = !window.__AGY_SHARE_GATEWAY_CONFIG__ || Boolean(window.__AGY_SHARE_GATEWAY_CONFIG__.isServerSession);
            const card = el('div', `padding:12px;border-radius:9px;background:${muted};border:1px solid ${border};display:flex;flex-direction:column;gap:9px;`);

            const mkCheck = (label, checked, onChange) => {
                const cb = el('input', 'cursor:pointer;', [], { type: 'checkbox' });
                cb.checked = checked;
                cb.addEventListener('change', () => onChange(cb.checked));
                const wrap = el('label', 'display:flex;align-items:center;gap:6px;font-size:11.5px;cursor:pointer;user-select:none;', [cb, el('span', '', label)]);
                return { wrap, cb };
            };

            const ifaceList = Array.isArray(data.lanInterfaces) && data.lanInterfaces.length
                ? data.lanInterfaces
                : (data.lanIps || ['127.0.0.1']).map((ip) => ({ ip, label: `${ip}:${data.port || 42999}` }));

            if (formState.tab === 'server' && canConfigServer) {
                const concreteLanIps = (data.lanIps || []).filter((ip) => ip && ip !== '0.0.0.0' && ip !== '127.0.0.1');
                const computeConnectUrls = () => {
                    const p = Number(srvForm.port || 43001);
                    const bIp = srvForm.bindIp || '0.0.0.0';
                    const rawDom = String(srvForm.domain || '').replace(/^https?:\/\//i, '').split('/')[0].trim();
                    const list = bIp === '0.0.0.0'
                        ? (concreteLanIps.length ? concreteLanIps : ['127.0.0.1']).map((ip) => ({ ip, url: `http://${ip}:${p}` }))
                        : [{ ip: bIp, url: `http://${bIp}:${p}` }];
                    const domProto = (rawDom.startsWith('localhost:') || rawDom.startsWith('127.0.0.1:')) ? 'http' : 'https';
                    const domUrl = rawDom ? `${domProto}://${rawDom}` : '';
                    const primaryUrl = domUrl || list[0]?.url || `http://127.0.0.1:${p}`;
                    return { primaryUrl, domUrl, list };
                };

                const connectPanel = el('div', `padding:9px 10px;border-radius:8px;background:${srvCfg?.enabled ? 'rgba(16,185,129,0.13)' : 'rgba(59,130,246,0.10)'};border:1px solid ${srvCfg?.enabled ? 'rgba(16,185,129,0.42)' : 'rgba(59,130,246,0.32)'};display:flex;flex-direction:column;gap:6px;`);
                const connectHdr = el('div', 'font-size:11px;font-weight:600;line-height:1.4;', srvCfg?.enabled
                    ? `● Server Mode ACTIVE on port ${srvForm.port} — open URL below from any browser & sign in:`
                    : `○ Server Mode OFF (port ${srvForm.port}): Set Username & Password below, then click "Enable & Start Server Mode":`);
                const liveInput = el('input', `flex:1;padding:4px 7px;border-radius:5px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11px;font-family:monospace;`, [], { type: 'text', value: '', readonly: 'readonly' });
                const cpSrvBtn = el('button', `padding:4px 8px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Copy URL', { type: 'button' });
                cpSrvBtn.addEventListener('click', async () => {
                    try { await navigator.clipboard.writeText(liveInput.value); } catch (_) { liveInput.select(); document.execCommand('copy'); }
                    flashBtnLabel(cpSrvBtn, 'Copied');
                });
                const ipChipsSlot = el('div', 'display:flex;gap:4px;flex-wrap:wrap;align-items:center;');
                const refreshConnectPreview = () => {
                    const { primaryUrl, list } = computeConnectUrls();
                    liveInput.value = primaryUrl;
                    connectHdr.textContent = srvCfg?.enabled
                        ? `● Server Mode ACTIVE on port ${srvForm.port} — open URL below from any browser & sign in:`
                        : `○ Server Mode OFF (port ${srvForm.port}): Set Username & Password below, then click "Enable & Start Server Mode":`;
                    ipChipsSlot.replaceChildren();
                    if (list.length > 0) {
                        ipChipsSlot.appendChild(el('span', 'font-size:10px;opacity:0.78;font-weight:600;', 'Device IPs:'));
                        for (const item of list) {
                            const ch = el('button', `padding:1px 6px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:10px;font-family:monospace;cursor:pointer;`, item.url.replace(/^http:\/\//, ''), { type: 'button', title: `Copy ${item.url}` });
                            ch.addEventListener('click', async () => {
                                try { await navigator.clipboard.writeText(item.url); } catch (_) {}
                                flashBtnLabel(ch, 'Copied');
                            });
                            ipChipsSlot.appendChild(ch);
                        }
                    }
                };
                refreshConnectPreview();
                connectPanel.appendChild(connectHdr);
                connectPanel.appendChild(el('div', 'display:flex;gap:6px;align-items:center;', [liveInput, cpSrvBtn]));
                connectPanel.appendChild(ipChipsSlot);
                if (srvCfg?.enabled) {
                    connectPanel.appendChild(buildConnStatusRow(srvCfg, true));
                }
                card.appendChild(connectPanel);

                const uInp = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`, [], { type: 'text', value: srvForm.username, placeholder: 'admin' });
                uInp.addEventListener('input', () => { srvForm.username = uInp.value; });
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [el('span', 'width:120px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Username'), uInp]));

                const pInp = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`, [], { type: 'password', value: srvForm.password, placeholder: srvCfg?.hasPassword ? '•••••••• (blank keeps current)' : 'Min 8 characters' });
                const pwToggleBtn = el('button', `padding:5px 9px;border-radius:6px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;flex-shrink:0;`, 'Show', { type: 'button', 'aria-label': 'Toggle password visibility' });
                pwToggleBtn.addEventListener('click', () => {
                    const reveal = pInp.type === 'password';
                    pInp.type = reveal ? 'text' : 'password';
                    pwToggleBtn.textContent = reveal ? 'Hide' : 'Show';
                });
                const kbWarn = el('div', 'display:none;margin-left:128px;font-size:10.5px;color:#fbbf24;', 'Non-ASCII characters detected (check keyboard layout with Show).');
                const syncPwWarn = () => { kbWarn.style.display = /[^\x00-\x7F]/.test(pInp.value || '') ? 'block' : 'none'; };
                pInp.addEventListener('input', () => { srvForm.password = pInp.value; syncPwWarn(); });
                syncPwWarn();
                card.appendChild(el('div', 'display:flex;flex-direction:column;gap:3px;', [
                    el('div', 'display:flex;align-items:center;gap:6px;', [el('span', 'width:122px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Password'), pInp, pwToggleBtn]),
                    kbWarn,
                ]));

                const dInp = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;font-family:monospace;`, [], { type: 'text', value: srvForm.domain, placeholder: 'agy.example.com (domain behind Nginx)' });
                const nginxBtn = el('button', `padding:7px 10px;border-radius:7px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Copy Nginx TLS', { type: 'button' });
                const syncNginxBtn = () => {
                    const hasDom = Boolean(srvForm.domain && srvForm.domain.trim());
                    nginxBtn.disabled = !hasDom;
                    nginxBtn.style.opacity = hasDom ? '1' : '0.45';
                };
                dInp.addEventListener('input', () => { srvForm.domain = dInp.value; syncNginxBtn(); refreshConnectPreview(); });
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [el('span', 'width:120px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Nginx Domain'), dInp]));

                const srvBindSel = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11.5px;`);
                for (const item of ifaceList) {
                    const o = el('option', '', item.label || item.ip, { value: item.ip });
                    if (srvForm.bindIp === item.ip) o.selected = true;
                    srvBindSel.appendChild(o);
                }
                srvBindSel.addEventListener('change', () => { srvForm.bindIp = srvBindSel.value; refreshConnectPreview(); });
                const portInp = el('input', `width:86px;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;font-family:monospace;`, [], { type: 'number', value: String(srvForm.port || 43001), min: '1024', max: '65535' });
                portInp.addEventListener('input', () => {
                    srvForm.port = Number(portInp.value || 43001);
                    formState.ports.server = srvForm.port;
                    refreshConnectPreview();
                });
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [el('span', 'width:120px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Bind NIC & Port'), srvBindSel, portInp]));

                const srvTtlSel = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
                for (const [val, lbl] of [['60', '1 Hour'], ['720', '12 Hours'], ['1440', '24 Hours'], ['10080', '7 Days'], ['43200', '30 Days']]) {
                    const o = el('option', '', lbl, { value: val });
                    if (String(srvForm.ttlMinutes) === val) o.selected = true;
                    srvTtlSel.appendChild(o);
                }
                srvTtlSel.addEventListener('change', () => { srvForm.ttlMinutes = Number(srvTtlSel.value); });
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [el('span', 'width:120px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Session Lifetime'), srvTtlSel]));

                const cTrust = mkCheck('Behind Nginx / Reverse Proxy (Trust Loopback X-Forwarded-Proto/For/Host)', srvForm.trustProxy, (v) => { srvForm.trustProxy = v; });
                const cStrictDom = mkCheck('Strict Nginx Domain Check (Reject direct IP Host headers)', srvForm.strictDomainOnly, (v) => { srvForm.strictDomainOnly = v; });
                const cSrvLock = mkCheck('Lock Server Access to 1 Device (Bind first IP & browser)', srvForm.lockFirstDevice, (v) => { srvForm.lockFirstDevice = v; });
                card.appendChild(el('div', 'display:flex;flex-direction:column;gap:5px;padding-top:2px;', [
                    el('span', 'font-size:11px;font-weight:600;opacity:0.75;', 'Nginx & Security Hardening'),
                    cTrust.wrap,
                    cStrictDom.wrap,
                    cSrvLock.wrap,
                ]));

                const isSrvActive = Boolean(srvCfg?.enabled);
                const actionButtons = [];
                const setBusy = (busy) => { for (const b of actionButtons) b.disabled = busy; };
                const submitServerConfig = async (nextEnabled) => {
                    setBusy(true);
                    try {
                        const r = await fetch(`${getRouterBase()}/api/share/server/update`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                enabled: Boolean(nextEnabled),
                                username: srvForm.username,
                                ...(srvForm.password ? { password: srvForm.password } : {}),
                                domain: srvForm.domain,
                                bindIp: srvForm.bindIp,
                                port: srvForm.port,
                                ttlMinutes: srvForm.ttlMinutes,
                                trustProxy: srvForm.trustProxy,
                                strictDomainOnly: srvForm.strictDomainOnly,
                                lockFirstDevice: srvForm.lockFirstDevice,
                            }),
                        });
                        const j = await r.json();
                        if (!j.ok) {
                            setStatus(j.error || 'Failed to update Server Mode.', '#f87171');
                            if (/password/i.test(String(j.error || ''))) pInp.focus();
                        } else {
                            srvForm.enabled = Boolean(j.server?.enabled);
                            srvForm.password = '';
                            srvForm.initialized = false;
                            if (j.ports) formState.ports = { ...formState.ports, ...j.ports };
                            setStatus(j.server.enabled ? 'Server Mode ACTIVE.' : 'Server Mode stopped. Settings saved.', '#34d399', 3000);
                            await fetchAndUpdateState({ preserveForm: false });
                        }
                    } catch (_) {
                        setStatus('Router request failed.', '#f87171');
                    } finally {
                        setBusy(false);
                    }
                };

                const primarySrvBtn = el(
                    'button',
                    `flex:1;padding:8px 14px;border-radius:7px;border:none;background:${isSrvActive ? '#059669' : '#16a34a'};color:#ffffff;font-weight:700;font-size:12px;cursor:pointer;`,
                    isSrvActive ? 'Save Server Changes' : 'Enable & Start Server Mode',
                    { type: 'button', id: 'suite-server-primary-btn' }
                );
                primarySrvBtn.addEventListener('click', () => { void submitServerConfig(true); });
                actionButtons.push(primarySrvBtn);

                const secondarySrvBtn = isSrvActive
                    ? el('button', 'padding:8px 12px;border-radius:7px;border:1px solid rgba(239,68,68,0.48);background:rgba(239,68,68,0.16);color:#f87171;font-weight:600;font-size:11.5px;cursor:pointer;', 'Stop Server Mode', { type: 'button', id: 'suite-server-stop-btn' })
                    : el('button', `padding:8px 11px;border-radius:7px;border:1px solid ${border};background:transparent;color:${fg};font-size:11.5px;cursor:pointer;`, 'Save Draft Settings', { type: 'button', id: 'suite-server-draft-btn' });
                secondarySrvBtn.addEventListener('click', () => { void submitServerConfig(false); });
                actionButtons.push(secondarySrvBtn);

                nginxBtn.addEventListener('click', async () => {
                    const dom = String(srvForm.domain || '').replace(/^https?:\/\//i, '').split('/')[0] || 'agy.example.com';
                    const p = Number(srvForm.port || 43001);
                    const snip = `server {\n    listen 443 ssl http2;\n    server_name ${dom};\n    location / {\n        proxy_pass http://127.0.0.1:${p};\n        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection "upgrade";\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_read_timeout 86400s;\n        proxy_buffering off;\n    }\n}`;
                    try { await navigator.clipboard.writeText(snip); } catch (_) {}
                    flashBtnLabel(nginxBtn, 'Copied TLS');
                });
                syncNginxBtn();

                const srvActRow = el('div', 'display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;', [primarySrvBtn, secondarySrvBtn, nginxBtn]);
                if (srvCfg?.enabled && srvCfg.activeSessions > 0) {
                    const killSrvBtn = el('button', 'padding:7px 10px;border-radius:7px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.16);color:#f87171;font-weight:600;font-size:11.5px;cursor:pointer;', 'Kill All Sessions', { type: 'button' });
                    killSrvBtn.addEventListener('click', async () => {
                        killSrvBtn.disabled = true;
                        await fetch(`${getRouterBase()}/api/share/server/revoke-sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                        killSrvBtn.remove();
                        statusMsg.style.color = '#fbbf24';
                        statusMsg.textContent = 'All active server login sessions terminated.';
                        await fetchAndUpdateState({ preserveForm: true });
                    });
                    srvActRow.appendChild(killSrvBtn);
                }
                card.appendChild(srvActRow);
                formSlot.replaceChildren(card);
                return;
            }

            const isFullScope = formState.tab === 'full';
            if (isFullScope) {
                card.appendChild(el('div', 'padding:7px 9px;border-radius:7px;background:rgba(168,85,247,0.14);border:1px solid rgba(168,85,247,0.38);font-size:11px;line-height:1.45;', 'Opens the full Antigravity workspace (all chats, files, terminal & settings) in any browser on your LAN or behind Nginx.'));
            }

            if (!isFullScope) {
                if (activeTitle) {
                    card.appendChild(el('div', 'font-size:11px;opacity:0.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', `Chat: ${activeTitle}`));
                }
                const cidInput = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11.5px;font-family:monospace;`, [], {
                    type: 'text',
                    value: formState.cascadeId,
                    placeholder: 'Open a chat or paste conversation UUID',
                });
                cidInput.addEventListener('input', () => { formState.cascadeId = cidInput.value.trim(); });
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                    el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Chat UUID'),
                    cidInput,
                ]));
            }

            const modeSelect = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
            for (const [val, lbl] of [['interactive', 'Interactive (Guest can continue chat)'], ['readonly', 'Read-Only (View live only)']]) {
                const o = el('option', '', lbl, { value: val });
                if (formState.mode === val) o.selected = true;
                modeSelect.appendChild(o);
            }
            if (!isFullScope) {
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                    el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Access Mode'),
                    modeSelect,
                ]));
            }

            const accSelect = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
            accSelect.appendChild(el('option', '', 'Inherit Chat / Active Account', { value: '' }));
            for (const a of (data.accounts || [])) {
                if (!a || !a.email) continue;
                const o = el('option', '', `${a.email} (${a.tier || 'PRO'})`, { value: a.email });
                if (formState.accountEmail === a.email) o.selected = true;
                accSelect.appendChild(o);
            }
            accSelect.addEventListener('change', () => { formState.accountEmail = accSelect.value; });
            card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', isFullScope ? 'Default Account' : 'Guest Account'),
                accSelect,
            ]));

            const ipSelect = el('select', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11.5px;`);
            const domHost = data.serverDomain || srvCfg?.domain || '';
            if (domHost) {
                const doOpt = el('option', '', `https://${domHost} (Behind Nginx)`, { value: 'domain' });
                if (formState.lanIp === 'domain') doOpt.selected = true;
                ipSelect.appendChild(doOpt);
            }
            for (const item of ifaceList) {
                const o = el('option', '', item.label || item.ip, { value: item.ip });
                if (formState.lanIp === item.ip) o.selected = true;
                ipSelect.appendChild(o);
            }
            ipSelect.addEventListener('change', () => { formState.lanIp = ipSelect.value; });

            const ttlSelect = el('select', `width:120px;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`);
            for (const [val, lbl] of [['60', '1 Hour'], ['240', '4 Hours'], ['1440', '24 Hours'], ['0', 'No Expiry']]) {
                const o = el('option', '', lbl, { value: val });
                if (String(formState.ttlMinutes) === val) o.selected = true;
                ttlSelect.appendChild(o);
            }
            ttlSelect.addEventListener('change', () => { formState.ttlMinutes = Number(ttlSelect.value); });

            card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Network & Expiry'),
                ipSelect,
                ttlSelect,
            ]));

            const activeModeKey = isFullScope ? 'full' : 'chat';
            const modePortVal = Number(formState.ports?.[activeModeKey] || (isFullScope ? 43000 : 42999));
            const modePortInp = el('input', `width:86px;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;font-family:monospace;`, [], { type: 'number', value: String(modePortVal), min: '1024', max: '65535' });
            modePortInp.addEventListener('input', () => {
                formState.ports[activeModeKey] = Number(modePortInp.value || (isFullScope ? 43000 : 42999));
            });
            const setPortBtn = el('button', `padding:5px 10px;border-radius:6px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Apply Port', { type: 'button' });
            setPortBtn.addEventListener('click', async () => {
                setPortBtn.disabled = true;
                try {
                    const pr = await fetch(`${getRouterBase()}/api/share/ports`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ [activeModeKey]: Number(modePortInp.value) }),
                    });
                    const pj = await pr.json();
                    if (!pj.ok) {
                        statusMsg.style.color = '#f87171';
                        statusMsg.textContent = pj.error || 'Failed to set mode port.';
                    } else {
                        if (pj.ports) formState.ports = { ...formState.ports, ...pj.ports };
                        statusMsg.style.color = '#34d399';
                        statusMsg.textContent = `${isFullScope ? 'Full Access' : 'Single Chat'} port set to ${pj.ports?.[activeModeKey] || modePortInp.value}.`;
                        await fetchAndUpdateState({ preserveForm: true });
                    }
                } catch (_) {
                    statusMsg.style.color = '#f87171';
                    statusMsg.textContent = 'Router request failed.';
                } finally {
                    setPortBtn.disabled = false;
                }
            });
            card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [
                el('span', 'width:115px;font-size:11.5px;opacity:0.8;flex-shrink:0;', isFullScope ? 'Full Access Port' : 'Chat Share Port'),
                modePortInp,
                setPortBtn,
                el('span', 'font-size:10.5px;opacity:0.65;', `Chat :${formState.ports.chat} · Full :${formState.ports.full} · Srv :${formState.ports.server}`),
            ]));

            if (!isFullScope) {
                const cFiles = mkCheck('Allow Reading Files & Diffs', formState.allowFiles, (v) => {
                    formState.allowFiles = v;
                    if (!v) { formState.allowFileWrite = false; cWrite.cb.checked = false; }
                    syncCheckStates();
                });
                const cWrite = mkCheck('Allow Editing / Writing Files', formState.allowFileWrite, (v) => {
                    formState.allowFileWrite = v;
                });
                const cCmds = mkCheck('Allow Running Commands / Terminal', formState.allowCommands, (v) => {
                    formState.allowCommands = v;
                });
                function syncCheckStates() {
                    const ro = formState.mode === 'readonly';
                    cWrite.cb.disabled = ro || !formState.allowFiles;
                    cCmds.cb.disabled = ro;
                    if (ro) {
                        formState.allowFileWrite = false; cWrite.cb.checked = false;
                        formState.allowCommands = false; cCmds.cb.checked = false;
                    }
                    cWrite.wrap.style.opacity = cWrite.cb.disabled ? '0.45' : '1';
                    cCmds.wrap.style.opacity = cCmds.cb.disabled ? '0.45' : '1';
                }
                modeSelect.addEventListener('change', () => { formState.mode = modeSelect.value; syncCheckStates(); });
                syncCheckStates();

                card.appendChild(el('div', 'display:flex;flex-direction:column;gap:5px;padding-top:4px;', [
                    el('span', 'font-size:11px;font-weight:600;opacity:0.75;', 'Guest Permissions'),
                    cFiles.wrap,
                    cWrite.wrap,
                    cCmds.wrap,
                ]));
            }

            const cLockDevice = mkCheck('Lock to 1 Device (Bind first IP & browser)', formState.maxViewers === 1, (v) => {
                formState.maxViewers = v ? 1 : 0;
            });
            const cOneTime = mkCheck('One-Time Entry Link (Burn /s/ after first open)', formState.oneTime, (v) => {
                formState.oneTime = v;
            });
            const secItems = [
                el('span', 'font-size:11px;font-weight:600;opacity:0.75;', 'Access Security'),
                cLockDevice.wrap,
                cOneTime.wrap,
            ];
            if (isFullScope) {
                const cAllowShare = mkCheck('Allow Managing Share Links (/api/share)', formState.allowShare, (v) => {
                    formState.allowShare = v;
                });
                secItems.push(cAllowShare.wrap);
            }
            card.appendChild(el('div', 'display:flex;flex-direction:column;gap:5px;padding-top:4px;', secItems));

            const createBtn = el('button', `margin-top:4px;padding:7px 12px;border-radius:7px;border:none;background:${isFullScope ? '#7c3aed' : '#2563eb'};color:#ffffff;font-weight:600;font-size:12px;cursor:pointer;`, isFullScope ? 'Create & Copy Full Access Browser Link' : 'Create & Copy LAN Share Link', { type: 'button' });
            createBtn.addEventListener('click', async () => {
                if (formState.tab !== 'full' && !formState.cascadeId) {
                    statusMsg.style.color = '#f87171';
                    statusMsg.textContent = 'Open a conversation first or enter a valid Chat UUID.';
                    return;
                }
                createBtn.disabled = true;
                try {
                    const domTitle = formState.tab === 'chat' ? (detectDomTitle(formState.cascadeId) || activeTitle) : '';
                    const payload = {
                        ...formState,
                        scope: formState.tab === 'full' ? 'full' : 'chat',
                        port: Number(formState.ports?.[formState.tab === 'full' ? 'full' : 'chat'] || 0) || undefined,
                        useDomain: formState.lanIp === 'domain',
                        cascadeId: formState.tab === 'full' ? '' : formState.cascadeId,
                        title: formState.tab === 'full' ? 'Full Access (Personal Browser)' : domTitle,
                    };
                    const r = await fetch(`${getRouterBase()}/api/share/create`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                    const j = await r.json();
                    if (!j.ok) {
                        statusMsg.style.color = '#f87171';
                        statusMsg.textContent = j.error || 'Failed to create share link.';
                    } else {
                        try { await navigator.clipboard.writeText(j.share.url); } catch (_) {}
                        setStatus('Share link created & copied.', '#34d399', 2600);
                        await fetchAndUpdateState({ preserveForm: true });
                    }
                } catch (_) {
                    statusMsg.style.color = '#f87171';
                    statusMsg.textContent = 'Router request failed.';
                } finally {
                    createBtn.disabled = false;
                }
            });
            card.appendChild(createBtn);
            formSlot.replaceChildren(card);
        }

        async function silentRefreshStatusOnly() {
            if (!document.body.contains(backdrop)) return;
            try {
                const q = activeCid ? `?activeCascadeId=${encodeURIComponent(activeCid)}` : '';
                const r = await fetch(`${getRouterBase()}/api/share/list${q}`);
                if (!r.ok) return;
                const d = await r.json();
                if (!d || d.ok === false || !document.body.contains(backdrop)) return;
                latestData = d;
                emitShareCounts(d);
                const prevScroll = modal.scrollTop;
                renderTabBar(d);
                if (formState.tab === 'history') {
                    renderFormSection(d);
                } else if (formState.tab === 'server') {
                    if (!listSlot.contains(document.activeElement)) renderActiveListSection(d);
                } else {
                    const rows = Array.from(listSlot.querySelectorAll('[data-share-row]'));
                    const domTokens = rows.map((elRow) => elRow.getAttribute('data-share-row') || '');
                    const srvTokens = Array.isArray(d.shares) ? d.shares.map((s) => s.token) : [];
                    const sameOrder = domTokens.length === srvTokens.length && domTokens.every((t, idx) => t === srvTokens[idx]);
                    if (sameOrder && rows.length > 0) {
                        for (let i = 0; i < rows.length; i++) {
                            const statusNode = rows[i].querySelector('[data-conn-status="1"]');
                            if (statusNode) statusNode.replaceWith(buildConnStatusRow(d.shares[i], false));
                        }
                    } else if (!listSlot.contains(document.activeElement)) {
                        renderActiveListSection(d);
                    }
                }
                modal.scrollTop = prevScroll;
            } catch (_) {}
        }

        async function fetchAndUpdateState(opts = {}) {
            if (opts.showLoading) {
                formSlot.replaceChildren(el('div', 'opacity:0.7;padding:10px 0;', 'Loading LAN share gateway state...'));
                listSlot.replaceChildren();
            }
            let res, data;
            try {
                const q = activeCid ? `?activeCascadeId=${encodeURIComponent(activeCid)}` : '';
                res = await fetch(`${getRouterBase()}/api/share/list${q}`);
                data = await res.json();
            } catch (_) {
                bannerSlot.replaceChildren();
                tabBarSlot.replaceChildren();
                formSlot.replaceChildren(el('div', 'color:#f87171;padding:10px 0;', 'Could not reach local router. Make sure Antigravity multi-account router is running.'));
                listSlot.replaceChildren();
                return;
            }
            if (!res.ok || !data || data.ok === false) {
                bannerSlot.replaceChildren();
                tabBarSlot.replaceChildren();
                formSlot.replaceChildren(el('div', 'padding:8px 10px;border-radius:8px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.4);color:#fca5a5;font-size:11.5px;', data?.error || `Share API returned HTTP ${res?.status || 403}.`));
                listSlot.replaceChildren();
                return;
            }

            if (!activeTitle && data.activeTitle && !isGenericTitle(data.activeTitle, activeCid)) {
                activeTitle = data.activeTitle;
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
                srvForm.bindIp = srvCfg.bindIp || '0.0.0.0';
                srvForm.port = Number(srvCfg.port || data.ports?.server || 43001);
                srvForm.ttlMinutes = Number(srvCfg.ttlMinutes || 720);
                srvForm.trustProxy = srvCfg.trustProxy !== undefined ? Boolean(srvCfg.trustProxy) : true;
                srvForm.strictDomainOnly = Boolean(srvCfg.strictDomainOnly);
                srvForm.lockFirstDevice = Boolean(srvCfg.lockFirstDevice);
            }

            latestData = data;
            emitShareCounts(data);
            const prevScroll = modal.scrollTop;

            bannerSlot.replaceChildren();
            if (!data.lsConnected) {
                bannerSlot.appendChild(el('div', 'padding:7px 10px;border-radius:8px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.4);color:#fbbf24;font-size:11.5px;', 'Language Server bridge not detected yet — open a chat or restart App after patching if share link returns 503.'));
            }

            renderTabBar(data);
            if (!opts.preserveForm || formState.tab === 'history') {
                renderFormSection(data);
            }
            renderActiveListSection(data);
            modal.scrollTop = prevScroll;
        }

        void fetchAndUpdateState({ showLoading: true });
        livePollTid = setInterval(() => {
            if (!document.body.contains(backdrop)) { clearInterval(livePollTid); livePollTid = null; return; }
            if (!document.hidden) void silentRefreshStatusOnly();
        }, 4000);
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
            const r = await fetch(`${getRouterBase()}/api/share/list`);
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
        if (typeof MutationObserver === "function" && (document.body || document.documentElement)) {
            let moTid = null;
            const obs = new MutationObserver(() => {
                if (document.hidden || moTid || !isShareUiVisible()) return;
                if (document.getElementById("suite-share-topbar-btn")?.isConnected || document.getElementById("suite-ide-share-statusbar-btn")?.isConnected) return;
                moTid = setTimeout(() => { moTid = null; mountShareButtons(); }, 300);
            });
            obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
        }
        setInterval(() => { if (!document.hidden && isShareUiVisible()) mountShareButtons(); }, 15000);
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", startShareLifecycle, { once: true });
    } else {
        startShareLifecycle();
    }
})(typeof window !== "undefined" ? window : globalThis);
