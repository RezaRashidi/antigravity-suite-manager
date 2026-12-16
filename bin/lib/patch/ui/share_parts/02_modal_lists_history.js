function attachShareModalLists(m) {
    const { formState, srvForm, fg, muted, wellBg, keyBg, border, inputBg, bg, dark, statusMsg, modal, tabBarSlot, formSlot, listSlot, setStatus, flashBtnLabel, fmtRel, fmtTime } = m;
    const clrOk = dark ? '#34d399' : '#047857';
    const clrWarn = dark ? '#fbbf24' : '#b45309';
    const clrErr = dark ? '#f87171' : '#b91c1c';
    const clrBlue = dark ? '#60a5fa' : '#1d4ed8';
    const shFetch = (url, opts) => {
        if (typeof agyShareFetch === 'function') return agyShareFetch(url, opts);
        const hdr = Object.assign({}, (opts && opts.headers) || {});
        const tok = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
        if (tok && !hdr['X-Agy-Session-Token']) hdr['X-Agy-Session-Token'] = String(tok).trim();
        return fetch(url, Object.assign({}, opts || {}, { headers: hdr }));
    };
        m.emitShareCounts = function emitShareCounts(data) {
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

        m.buildConnStatusRow = function buildConnStatusRow(item, isServerSess) {
            const wrap = el('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10.5px;', [], { 'data-conn-status': '1' });
            const connected = Boolean(item.isConnected);
            const dotColor = connected ? clrOk : '#64748b';
            const badgeBg = connected ? 'rgba(16,185,129,0.16)' : (dark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.06)');
            const badgeBorder = connected ? 'rgba(16,185,129,0.45)' : border;
            const labelText = connected ? '● Connected' : '○ Offline';
            wrap.appendChild(el('span', `padding:1px 7px;border-radius:999px;background:${badgeBg};border:1px solid ${badgeBorder};color:${dotColor};font-weight:600;`, labelText));

            const connIps = Array.from(new Set(Array.isArray(item.connectedIps) ? item.connectedIps.filter(Boolean) : []));
            const conns = Array.isArray(item.connections) ? item.connections : (Array.isArray(item.sessions) ? item.sessions : []);
            if (connected) {
                const activeConns = conns.filter((c) => c.isConnected);
                if (activeConns.length > 0) {
                    const seenConn = new Set();
                    for (const c of activeConns) {
                        const txt = `${c.ip || ''}${c.ua ? ` · ${c.ua}` : ''}${c.liveWsCount > 0 ? ' (WS)' : ''}`.trim();
                        if (!txt || seenConn.has(txt)) continue;
                        seenConn.add(txt);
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

        m.formatShareDisplayTitle = function formatShareDisplayTitle(sh) {
            if (sh.scope === 'full') return 'Full Access (Personal Browser)';
            const shortCid = (sh.cascadeId || '').slice(0, 8);
            const rawT = String(sh.title || '').trim();
            if (!rawT) return shortCid ? `Chat ${shortCid}` : 'Shared Chat';
            if (shortCid && rawT.toLowerCase() === `chat ${shortCid}`.toLowerCase()) return rawT;
            return rawT;
        }

        const safeCopy = async (txt, inp) => {
            if (typeof copyShareTextSafe === 'function') return copyShareTextSafe(txt, inp);
            try { await navigator.clipboard.writeText(txt); return true; } catch (_) {
                if (inp && typeof inp.select === 'function') {
                    inp.select();
                    return typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
                }
                return false;
            }
        };

        m.renderActiveShareRow = function renderActiveShareRow(sh) {
            const row = el('div', `padding:11px 13px;border-radius:12px;background:transparent;border:1px solid ${border};display:flex;flex-direction:column;gap:7px;`, [], { 'data-share-row': sh.token });
            const urlInput = el('input', `flex:1 1 160px;min-width:0;max-width:100%;padding:4px 7px;border-radius:5px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:11px;font-family:monospace;`, [], { type: 'text', value: sh.url, readonly: 'readonly', className: 'agy-sh-field' });
            const copyBtn = el('button', `padding:4px 8px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;`, 'Copy', { type: 'button', className: 'agy-sh-btn' });
            copyBtn.addEventListener('click', async () => {
                if (await safeCopy(sh.url, urlInput)) flashBtnLabel(copyBtn, 'Copied');
            });
            const revBtn = el('button', `padding:4px 10px;border-radius:9999px;border:1px solid rgba(220,38,38,0.35);background:transparent;color:${clrErr};font-size:11px;font-weight:500;cursor:pointer;`, 'Revoke', { type: 'button', className: 'agy-sh-btn' });
            revBtn.addEventListener('click', async () => {
                revBtn.disabled = true;
                revBtn.textContent = 'Revoking...';
                try {
                    const rr = await shFetch(`${getRouterBase()}/api/share/revoke`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token: sh.token }),
                    });
                    const rj = await rr.json().catch(() => ({}));
                    if (!rr.ok || rj.ok === false) {
                        revBtn.disabled = false;
                        revBtn.textContent = 'Revoke';
                        statusMsg.style.color = clrErr;
                        statusMsg.textContent = rj.error || 'Failed to revoke share link.';
                        return;
                    }
                    // Smooth in-place removal without wiping or refreshing the whole modal
                    row.remove();
                    if (m.latestData && Array.isArray(m.latestData.shares)) {
                        m.latestData.shares = m.latestData.shares.filter((x) => x.token !== sh.token);
                        if (m.latestData.counts) {
                            const lim = m.latestData.shares.filter((x) => x?.scope !== 'full').length;
                            const ful = m.latestData.shares.filter((x) => x?.scope === 'full').length;
                            m.latestData.counts = { ...m.latestData.counts, total: lim + ful, limited: lim, full: ful };
                        }
                        m.emitShareCounts(m.latestData);
                        m.renderActiveListSection(m.latestData);
                    }
                    statusMsg.style.color = clrWarn;
                    statusMsg.textContent = 'Share link revoked immediately.';
                    void m.silentRefreshStatusOnly();
                } catch (_) {
                    revBtn.disabled = false;
                    revBtn.textContent = 'Revoke';
                    statusMsg.style.color = clrErr;
                    statusMsg.textContent = 'Router request failed.';
                }
            });

            const mkLiveToggle = (lbl, active, patchObj) => {
                const b = el('button', `padding:2px 9px;border-radius:9999px;border:1px solid ${active ? border : border};background:${active ? (wellBg || muted) : 'transparent'};color:${fg};font-size:11px;font-weight:${active ? 600 : 400};cursor:pointer;`, lbl, { type: 'button' });
                b.addEventListener('click', async () => {
                    b.disabled = true;
                    try {
                        const ur = await shFetch(`${getRouterBase()}/api/share/update`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ token: sh.token, ...patchObj }),
                        });
                        const uj = await ur.json().catch(() => ({}));
                        if (uj && uj.ok && uj.share) {
                            if (m.latestData && Array.isArray(m.latestData.shares)) {
                                m.latestData.shares = m.latestData.shares.map((x) => x.token === sh.token ? uj.share : x);
                            }
                            row.replaceWith(m.renderActiveShareRow(uj.share));
                        } else {
                            await m.fetchAndUpdateState({ preserveForm: true });
                        }
                    } finally {
                        b.disabled = false;
                    }
                });
                return b;
            };

            const isFull = sh.scope === 'full';
            const titleStr = m.formatShareDisplayTitle(sh);
            row.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:6px 8px;flex-wrap:wrap;', [
                el('span', 'font-weight:600;font-size:11.5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', titleStr, { title: isFull ? titleStr : `${titleStr} (${sh.cascadeId})` }),
                el('span', 'font-size:10.5px;opacity:0.7;flex-shrink:0;', sh.accountEmail ? `Acct: ${sh.accountEmail}` : 'Acct: Inherit'),
            ]));
            row.appendChild(m.buildConnStatusRow(sh, false));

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
            const qrAltList = copyExtraUrls.map((u) => ({ label: u.isNginx ? `Nginx (${u.ip})` : `${u.ip} (${u.iface})`, url: u.url }));
            const qrSlot = el('div', 'display:none;flex-direction:column;');
            let qrWidget = null;
            const qrBtn = el('button', `padding:4px 8px;border-radius:5px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;font-weight:600;cursor:pointer;`, 'QR', { type: 'button', title: 'Show scan QR code for phone', className: 'agy-sh-btn' });
            qrBtn.addEventListener('click', () => {
                if (qrSlot.style.display === 'none') {
                    if (!qrWidget && typeof m.renderQrWidget === 'function') {
                        qrWidget = m.renderQrWidget(sh.url, qrAltList, { title: titleStr });
                        if (qrWidget) qrSlot.replaceChildren(qrWidget);
                    }
                    if (qrSlot.childElementCount > 0) {
                        qrSlot.style.display = 'flex';
                        qrBtn.textContent = 'Hide QR';
                    }
                } else {
                    qrSlot.style.display = 'none';
                    qrBtn.textContent = 'QR';
                }
            });

            row.appendChild(el('div', 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;', [urlInput, copyBtn, qrBtn, revBtn]));
            row.appendChild(qrSlot);

            if (copyExtraUrls.length > 0) {
                const netRow = el('div', 'display:flex;gap:4px;flex-wrap:wrap;align-items:center;', [
                    el('span', 'font-size:10px;opacity:0.75;font-weight:600;', sh.allNetworks ? '0.0.0.0 All Networks:' : 'Alt URL:'),
                ]);
                for (const u of copyExtraUrls) {
                    const lbl = u.isNginx ? `Nginx: https://${u.ip}` : `${u.ip} (${u.iface})`;
                    const b = el('button', `padding:1px 6px;border-radius:5px;border:1px solid ${u.isNginx ? 'rgba(16,185,129,0.5)' : border};background:transparent;color:${u.isNginx ? clrOk : fg};font-size:10px;font-family:monospace;cursor:pointer;`, lbl, { type: 'button', title: `Copy & preview QR: ${u.url}`, className: 'agy-sh-chip' });
                    b.addEventListener('click', async () => {
                        if (qrWidget && typeof qrWidget.__setQrUrl === 'function') qrWidget.__setQrUrl(u.url);
                        if (await safeCopy(u.url)) flashBtnLabel(b, 'Copied');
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
                resetBtn.style.color = clrWarn;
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

        m.renderActiveListSection = function renderActiveListSection(data) {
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
                    const sRow = el('div', `padding:10px 12px;border-radius:12px;background:transparent;border:1px solid ${border};display:flex;flex-direction:column;gap:6px;`);
                    const revokeSessBtn = el('button', `padding:3px 10px;border-radius:9999px;border:1px solid rgba(220,38,38,0.35);background:transparent;color:${clrErr};font-size:11px;font-weight:500;cursor:pointer;`, 'Revoke', { type: 'button' });
                    revokeSessBtn.addEventListener('click', async () => {
                        revokeSessBtn.disabled = true;
                        revokeSessBtn.textContent = 'Revoking...';
                        try {
                            const kr = await shFetch(`${getRouterBase()}/api/share/server/revoke-sessions`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ sessionKey: sess.sessionKey }),
                            });
                            const kj = await kr.json().catch(() => ({}));
                            sRow.remove();
                            if (kj?.server && m.latestData) m.latestData.server = kj.server;
                            m.renderActiveListSection(m.latestData);
                            statusMsg.style.color = clrWarn;
                            statusMsg.textContent = `Revoked session for ${sess.ip}.`;
                        } catch (_) {
                            revokeSessBtn.disabled = false;
                            revokeSessBtn.textContent = 'Revoke';
                        }
                    });
                    sRow.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:6px 8px;flex-wrap:wrap;', [
                        el('span', 'font-weight:600;font-size:11.5px;', `User: ${sess.username || srvCfg.username}`),
                        el('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;', [
                            el('span', 'font-size:10.5px;opacity:0.7;', `Login: ${fmtTime(sess.createdAt)}`),
                            revokeSessBtn,
                        ]),
                    ]));
                    sRow.appendChild(m.buildConnStatusRow(sess, true));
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
                    listSlot.appendChild(m.renderActiveShareRow(sh));
                }
            }
        }

        m.renderHistoryTab = function renderHistoryTab(data) {
            const history = Array.isArray(data?.history) ? data.history : [];
            const card = el('div', `padding:13px 14px;border-radius:12px;background:transparent;border:1px solid ${border};display:flex;flex-direction:column;gap:10px;`);

            const filterRow = el('div', 'display:flex;gap:5px;flex-wrap:wrap;align-items:center;');
            for (const [fk, fl] of [
                ['all', 'All Events'],
                ['connected', 'Connections'],
                ['created', 'Created'],
                ['ended', 'Expired / Revoked'],
            ]) {
                const act = formState.historyFilter === fk;
                const fb = el('button', `padding:4px 11px;border-radius:9999px;border:1px solid ${border};background:${act ? (wellBg || muted) : 'transparent'};color:${fg};font-size:11.5px;font-weight:${act ? 600 : 400};cursor:pointer;`, fl, { type: 'button' });
                fb.addEventListener('click', () => {
                    formState.historyFilter = fk;
                    m.renderFormSection(m.latestData);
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
                connected: { bg: 'rgba(16,185,129,0.16)', bd: 'rgba(16,185,129,0.45)', fg: clrOk, lbl: 'Connected' },
                created: { bg: 'rgba(59,130,246,0.16)', bd: 'rgba(59,130,246,0.45)', fg: clrBlue, lbl: 'Created' },
                expired: { bg: 'rgba(245,158,11,0.16)', bd: 'rgba(245,158,11,0.45)', fg: clrWarn, lbl: 'Expired' },
                revoked: { bg: 'rgba(239,68,68,0.16)', bd: 'rgba(239,68,68,0.45)', fg: clrErr, lbl: 'Revoked' },
            };

            for (const ev of filtered) {
                const st = badgeStyles[ev.type] || { bg: muted, bd: border, fg, lbl: ev.type || 'Event' };
                const row = el('div', `padding:7px 9px;border-radius:7px;background:${dark ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.03)'};border:1px solid ${border};display:flex;flex-direction:column;gap:4px;`);
                const titleTxt = ev.title || (ev.scope === 'server' ? 'Server Mode' : (ev.scope === 'full' ? 'Full Access' : 'Shared Chat'));
                const scopeTag = ev.scope === 'server' ? 'Server' : (ev.scope === 'full' ? 'Full Access' : 'Chat');
                row.appendChild(el('div', 'display:flex;align-items:center;justify-content:space-between;gap:6px 8px;flex-wrap:wrap;', [
                    el('div', 'display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap;', [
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

        m.renderTabBar = function renderTabBar(data) {
            const srvCfg = data?.server || null;
            const ports = data?.ports || formState.ports;
            const pChat = Number(ports?.chat || 42999);
            const pFull = Number(ports?.full || 43000);
            const pServer = Number(srvCfg?.port || ports?.server || 43001);
            const canConfigServer = !window.__AGY_SHARE_GATEWAY_CONFIG__ || Boolean(window.__AGY_SHARE_GATEWAY_CONFIG__.isServerSession);
            const histCount = Array.isArray(data?.history) ? data.history.length : 0;
            const mkScopeBtn = (sc, lbl) => {
                const active = formState.tab === sc;
                const actShadow = active ? 'box-shadow:0 1px 2px rgba(0,0,0,0.08),0 0 0 0.5px rgba(0,0,0,0.05);' : '';
                const b = el('button', `flex:1 1 84px;min-width:80px;padding:5px 10px;border-radius:9999px;border:none;background:${active ? (keyBg || '#fff') : 'transparent'};${actShadow}color:${fg};opacity:${active ? 1 : 0.72};font-size:12px;font-weight:${active ? 500 : 400};cursor:pointer;white-space:nowrap;`, lbl, { type: 'button', className: 'agy-sh-tab' });
                b.addEventListener('click', () => {
                    formState.tab = sc;
                    setStatus('');
                    m.renderTabBar(m.latestData);
                    m.renderFormSection(m.latestData);
                    m.renderActiveListSection(m.latestData);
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
}
