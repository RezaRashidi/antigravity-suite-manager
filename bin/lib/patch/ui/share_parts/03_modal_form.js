function attachShareModalForm(m) {
    const { formState, srvForm, activeCid, fg, muted, border, inputBg, dark, statusMsg, formSlot, setStatus, flashBtnLabel, detectDomTitle } = m;
        m.renderFormSection = function renderFormSection(data) {
            if (!data) return;
            if (formState.tab === 'history') {
                m.renderHistoryTab(data);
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
                    const bIp = srvForm.bindIp || '127.0.0.1';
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
                    connectPanel.appendChild(m.buildConnStatusRow(srvCfg, true));
                }
                card.appendChild(connectPanel);

                const uInp = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`, [], { type: 'text', value: srvForm.username, placeholder: 'admin' });
                const syncUser = () => { srvForm.username = uInp.value; };
                uInp.addEventListener('input', syncUser);
                uInp.addEventListener('change', syncUser);
                card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [el('span', 'width:120px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Username'), uInp]));

                const isRemoteSrvSession = Boolean(window.__AGY_SHARE_GATEWAY_CONFIG__?.isServerSession);
                let curPInp = null;
                if (isRemoteSrvSession && srvCfg?.hasPassword) {
                    curPInp = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`, [], { type: 'password', value: srvForm.currentPassword || '', placeholder: 'Required for security/credential changes' });
                    const syncCurPw = () => { srvForm.currentPassword = curPInp.value; };
                    curPInp.addEventListener('input', syncCurPw);
                    curPInp.addEventListener('change', syncCurPw);
                    card.appendChild(el('div', 'display:flex;align-items:center;gap:8px;', [el('span', 'width:120px;font-size:11.5px;opacity:0.8;flex-shrink:0;', 'Current Password'), curPInp]));
                }
                const pInp = el('input', `flex:1;padding:5px 8px;border-radius:6px;border:1px solid ${border};background:${inputBg};color:${fg};font-size:12px;`, [], { type: 'password', value: srvForm.password, placeholder: srvCfg?.hasPassword ? '•••••••• (blank keeps current)' : 'Min 10 characters' });
                const pwToggleBtn = el('button', `padding:5px 9px;border-radius:6px;border:1px solid ${border};background:transparent;color:${fg};font-size:11px;cursor:pointer;flex-shrink:0;`, 'Show', { type: 'button', 'aria-label': 'Toggle password visibility' });
                pwToggleBtn.addEventListener('click', () => {
                    const reveal = pInp.type === 'password';
                    pInp.type = reveal ? 'text' : 'password';
                    pwToggleBtn.textContent = reveal ? 'Hide' : 'Show';
                });
                const kbWarn = el('div', `display:none;margin-left:128px;font-size:10.5px;color:${dark ? '#fbbf24' : '#b45309'};`, 'Non-ASCII characters detected (check keyboard layout with Show).');
                const syncPwWarn = () => { kbWarn.style.display = /[^\x00-\x7F]/.test(pInp.value || '') ? 'block' : 'none'; };
                const syncPw = () => { srvForm.password = pInp.value; syncPwWarn(); };
                pInp.addEventListener('input', syncPw);
                pInp.addEventListener('change', syncPw);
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
                    const clrOk = dark ? '#34d399' : '#047857';
                    const clrErr = dark ? '#f87171' : '#b91c1c';
                    setBusy(true);
                    try {
                        const rawUser = uInp.value || srvForm.username || '';
                        const rawPass = pInp.value || srvForm.password || '';
                        const rawCurPass = curPInp ? (curPInp.value || srvForm.currentPassword || '') : (srvForm.currentPassword || '');
                        const r = await agyShareFetch(`${getRouterBase()}/api/share/server/update`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                enabled: Boolean(nextEnabled),
                                username: rawUser,
                                ...(rawPass ? { password: rawPass } : {}),
                                ...(rawCurPass ? { currentPassword: rawCurPass } : {}),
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
                            setStatus(j.error || 'Failed to update Server Mode.', clrErr);
                            if (/password/i.test(String(j.error || ''))) pInp.focus();
                        } else {
                            srvForm.enabled = Boolean(j.server?.enabled);
                            srvForm.password = '';
                            srvForm.currentPassword = '';
                            srvForm.initialized = false;
                            if (j.ports) formState.ports = { ...formState.ports, ...j.ports };
                            setStatus(j.server.enabled ? 'Server Mode ACTIVE.' : 'Server Mode stopped. Settings saved.', clrOk, 3000);
                            await m.fetchAndUpdateState({ preserveForm: false });
                        }
                    } catch (_) {
                        setStatus('Router request failed.', clrErr);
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
                    ? el('button', `padding:8px 12px;border-radius:7px;border:1px solid rgba(239,68,68,0.48);background:rgba(239,68,68,0.16);color:${dark ? '#f87171' : '#b91c1c'};font-weight:600;font-size:11.5px;cursor:pointer;`, 'Stop Server Mode', { type: 'button', id: 'suite-server-stop-btn' })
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
                    const clrWarn = dark ? '#fbbf24' : '#b45309';
                    const clrErr = dark ? '#f87171' : '#b91c1c';
                    const killSrvBtn = el('button', `padding:7px 10px;border-radius:7px;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.16);color:${clrErr};font-weight:600;font-size:11.5px;cursor:pointer;`, 'Kill All Sessions', { type: 'button' });
                    killSrvBtn.addEventListener('click', async () => {
                        killSrvBtn.disabled = true;
                        try {
                            const kr = await agyShareFetch(`${getRouterBase()}/api/share/server/revoke-sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                            const kj = await kr.json().catch(() => ({}));
                            if (!kr.ok || kj.ok === false) {
                                killSrvBtn.disabled = false;
                                setStatus(kj.error || `Failed to terminate sessions (HTTP ${kr.status})`, clrErr, 5000);
                                return;
                            }
                            killSrvBtn.remove();
                            setStatus('All active server login sessions terminated.', clrWarn, 4000);
                            await m.fetchAndUpdateState({ preserveForm: true });
                        } catch (_) {
                            killSrvBtn.disabled = false;
                            setStatus('Router request failed while revoking sessions.', clrErr, 5000);
                        }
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
                if (m.activeTitle) {
                    card.appendChild(el('div', 'font-size:11px;opacity:0.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', `Chat: ${m.activeTitle}`));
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
                const disp = typeof formatShareAccountLabel === 'function' ? formatShareAccountLabel(a) : (a.display_email || a.label || a.email);
                const o = el('option', '', `${disp} (${a.tier || 'PRO'})`, { value: a.email });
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
                    const clrOk = dark ? '#34d399' : '#047857';
                    const clrErr = dark ? '#f87171' : '#b91c1c';
                    const pr = await agyShareFetch(`${getRouterBase()}/api/share/ports`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ [activeModeKey]: Number(modePortInp.value) }),
                    });
                    const pj = await pr.json();
                    if (!pj.ok) {
                        statusMsg.style.color = clrErr;
                        statusMsg.textContent = pj.error || 'Failed to set mode port.';
                    } else {
                        if (pj.ports) formState.ports = { ...formState.ports, ...pj.ports };
                        statusMsg.style.color = clrOk;
                        statusMsg.textContent = `${isFullScope ? 'Full Access' : 'Single Chat'} port set to ${pj.ports?.[activeModeKey] || modePortInp.value}.`;
                        await m.fetchAndUpdateState({ preserveForm: true });
                    }
                } catch (_) {
                    statusMsg.style.color = dark ? '#f87171' : '#b91c1c';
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
                const clrOk = dark ? '#34d399' : '#047857';
                const clrErr = dark ? '#f87171' : '#b91c1c';
                if (formState.tab !== 'full' && !formState.cascadeId) {
                    statusMsg.style.color = clrErr;
                    statusMsg.textContent = 'Open a conversation first or enter a valid Chat UUID.';
                    return;
                }
                createBtn.disabled = true;
                try {
                    const domTitle = formState.tab === 'chat' ? (detectDomTitle(formState.cascadeId) || m.activeTitle) : '';
                    const payload = {
                        ...formState,
                        scope: formState.tab === 'full' ? 'full' : 'chat',
                        port: Number(formState.ports?.[formState.tab === 'full' ? 'full' : 'chat'] || 0) || undefined,
                        useDomain: formState.lanIp === 'domain',
                        cascadeId: formState.tab === 'full' ? '' : formState.cascadeId,
                        title: formState.tab === 'full' ? 'Full Access (Personal Browser)' : domTitle,
                    };
                    const r = await agyShareFetch(`${getRouterBase()}/api/share/create`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(payload),
                    });
                    const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
                    if (!r.ok || !j.ok) {
                        setStatus(j.error || `Failed to create share link (HTTP ${r.status}).`, clrErr);
                    } else {
                        try { await navigator.clipboard.writeText(j.share.url); } catch (_) {}
                        setStatus('Share link created & copied.', clrOk, 2600);
                        await m.fetchAndUpdateState({ preserveForm: true });
                    }
                } catch (_) {
                    statusMsg.style.color = clrErr;
                    statusMsg.textContent = 'Router request failed.';
                } finally {
                    createBtn.disabled = false;
                }
            });
            card.appendChild(createBtn);
            formSlot.replaceChildren(card);
        }
}
