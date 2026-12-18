function render() {
    try {
        const targetInfo = window.__antigravityFindTarget ? window.__antigravityFindTarget() : null; if (!targetInfo?.target) return;
        const newCid = window.__antigravityDetectCascadeId ? window.__antigravityDetectCascadeId(targetInfo.target) : "default";
        let switchedChatAccount = false;
        const hasAccountsLoaded = Array.isArray(state.accounts) && state.accounts.length > 0;
        const needsInitialBoot = Boolean(!hasBootHydrated && hasAccountsLoaded);
        if (cascadeId !== newCid || needsInitialBoot) {
            isRestoring = true;
            const prevCid = cascadeId;
            cascadeId = newCid;
            const isBootHydration = !hasBootHydrated && hasAccountsLoaded;
            if (hasAccountsLoaded) hasBootHydrated = true;
            if (isRealDraftId(prevCid) && newCid && !isDraftId(newCid) && state.bindings?.[prevCid] && !hasBoundEmailForCid(newCid)) {
                const em = typeof state.bindings[prevCid] === "object" ? state.bindings[prevCid].email : state.bindings[prevCid];
                const mod = (typeof state.bindings[prevCid] === "object" ? state.bindings[prevCid].model : null) || lastSavedModels[prevCid] || '';
                delete state.bindings[prevCid];
                const hasConcreteEmail = Boolean(em && em !== "Account" && em !== "Primary (Native)");
                if (hasConcreteEmail) {
                    state.bindings[newCid] = { email: em, model: mod };
                    lastActiveEmail = em;
                } else if (mod) {
                    state.bindings[newCid] = { model: mod };
                }
                if (mod) lastSavedModels[newCid] = mod;
                if (hasConcreteEmail || mod) {
                    void agyFetch(apiH() + "/api/multi-account/bind", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cascadeId: newCid, email: hasConcreteEmail ? em : '', model: mod }) });
                }
                void handleChatModelRestoration(newCid);
            } else {
                const b = state.bindings?.[newCid];
                const chatBoundEmail = (typeof b === "object" ? b?.email : b);
                const activeDef = state.active_default || state.bindings?.__active_account || '';
                const activeAccObj = activeDef ? state.accounts?.find(a => a.email && a.email.toLowerCase() === activeDef.toLowerCase()) : null;
                const boundAccObj = chatBoundEmail ? state.accounts?.find(a => a.email && a.email.toLowerCase() === chatBoundEmail.toLowerCase()) : null;
                const isBadAcc = (a, allowExhaustedProvider = false) => isAccBadForUi(a, allowExhaustedProvider);
                const hasHealthyBound = Boolean(!isDraftId(newCid) && chatBoundEmail && chatBoundEmail !== "Account" && boundAccObj && !isBadAcc(boundAccObj, true));
                const em = hasHealthyBound
                    ? boundAccObj.email
                    : ((isBootHydration && activeAccObj && !isBadAcc(activeAccObj, true))
                        ? activeAccObj.email
                        : getActive()?.email);
                if (isBootHydration && !hasHealthyBound && em && activeAccObj && em.toLowerCase() === activeAccObj.email.toLowerCase()) {
                    bootLockedEmail = em;
                    bootLockedCid = newCid;
                } else {
                    bootLockedEmail = null;
                    bootLockedCid = null;
                }
                const mod = (typeof b === "object" ? b?.model : null) || lastSavedModels[newCid] || '';
                if (em && em !== "Account") {
                    const accountChanged = Boolean(lastActiveEmail && em.toLowerCase() !== lastActiveEmail.toLowerCase());
                    lastActiveEmail = em;
                    switchedChatAccount = !isBootHydration;
                    const targetAccObj = state.accounts?.find(a => a.email && a.email.toLowerCase() === em.toLowerCase()) || null;
                    const isNonGoogleTarget = Boolean(targetAccObj && targetAccObj.provider && targetAccObj.provider !== 'google_oauth');
                    if (isBootHydration) {
                        if (isNonGoogleTarget) {
                            agyFetch(apiH() + "/api/multi-account/sync-catalog", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cascadeId: newCid, email: em }) })
                                .then(() => { notifyAccountSwitch(em, newCid, 'boot-provider-sync'); })
                                .catch(() => {});
                        } else {
                            const cfgs = window.__antigravityAvailableConfigs || [];
                            if (!cfgs.length || cfgs.length < 15 || cfgs.some(c => c?.disabled)) {
                                try { window.__antigravityRefreshModels?.(); } catch (_) {}
                            }
                        }
                        void handleChatModelRestoration(newCid);
                    } else {
                        const tgtScope = state.shared_app_ide === false ? detectHostTarget() : 'both';
                        agyFetch(apiH() + "/api/multi-account/set-active", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cascadeId: newCid, email: em, model: mod, target: tgtScope }) })
                            .then((res) => (res && typeof res.json === 'function' ? res.json().catch(() => ({})) : {}))
                            .then((sr) => {
                                if (accountChanged) notifyAccountSwitch(em, newCid, 'chat-switch', { lsRefreshInFlight: Boolean(sr?.lsRefreshInFlight) });
                                else {
                                    const cfgs = window.__antigravityAvailableConfigs || [];
                                    if (!cfgs.length || cfgs.length < 15 || cfgs.some(c => c?.disabled)) {
                                        try { window.__antigravityRefreshModels?.(); } catch (_) {}
                                    }
                                }
                                void handleChatModelRestoration(newCid);
                            })
                            .catch(() => {
                                void handleChatModelRestoration(newCid);
                            });
                    }
                } else {
                    void handleChatModelRestoration(newCid);
                }
            }
        }
        const { target, insertAfter, floating } = targetInfo, active = getActive();
        if (active?.email && active.email !== "Account") {
            window.__antigravityActiveAccount = active;
            window.__antigravitySyncQuotaToStore?.(active);
        }
        if (!switchedChatAccount && active?.email && active.email !== "Account") {
            if (!lastActiveEmail) {
                lastActiveEmail = active.email;
            } else if (active.email.toLowerCase() !== lastActiveEmail.toLowerCase()) {
                lastActiveEmail = active.email;
            }
        }
        let pill = document.getElementById("antigravity-account-pill");
        if (!pill || pill.parentElement !== target) {
            if (pill) pill.remove(); pill = document.createElement("div"); pill.id = "antigravity-account-pill";
            (insertAfter?.nextSibling && insertAfter.parentElement === target) ? target.insertBefore(pill, insertAfter.nextSibling) : target.appendChild(pill);
        }
        pill.className = "agy-acc-pill-container" + (floating ? " floating" : "");
        const handle = (active.email && active.email !== "Account")
            ? getAccountShortName(active)
            : (state.accounts?.length ? "Account" : "Add Account");
        const ddOld = (typeof document.getElementById === 'function' ? document.getElementById("agy-acc-dd") : null) || pill.querySelector("#agy-acc-dd");
        if (ddOld?.classList.contains("open") && pill.dataset.email === active.email && pill.dataset.cid === cascadeId) return;
        const accountsSig = (state.accounts || []).map(a => `${a.email || ''}:${a.display_email || ''}:${a.is_primary ? 1 : 0}:${a.license_status || ''}:${a.error_badge || ''}:${a.tier_type || a.tier || ''}:${a.rate_limit_error?.at || ''}:${rowQuotaSig(a)}`).join('|');
        const renderSig = `${active.email || ''}|${cascadeId}|${floating ? 1 : 0}|${accountsSig}`;
        if (pill.dataset.renderSig === renderSig && (pill.childElementCount > 0 || pill.dataset.rendered === '1')) return;
        pill.dataset.email = active.email; pill.dataset.cid = cascadeId; pill.dataset.renderSig = renderSig; pill.dataset.rendered = '1';
        if (typeof pill.replaceChildren === 'function') {
            const btnEl = uiEl('button', {
                id: 'agy-acc-btn',
                className: 'agy-acc-pill-btn flex cursor-pointer items-center h-7 gap-1 rounded-full pl-2 pr-1 text-xs text-secondary-foreground select-none outline-none hover:bg-secondary transition-colors',
                attrs: { type: 'button', title: getAccountDisplayEmail(active) || active.email || 'Account' },
            }, [
                uiEl('span', { className: 'truncate max-w-[130px] font-medium', text: handle }),
                buildChevronSvg(),
            ]);
            const hasNonGoogle = (state.accounts || []).some((a) => (a?.provider || 'google_oauth') !== 'google_oauth');
            const ddHeaderTitle = hasNonGoogle ? 'Accounts' : 'Accounts';
            const ddEl = uiEl('div', { id: 'agy-acc-dd', className: 'agy-acc-dropdown' }, [
                uiEl('div', { className: 'agy-sheet-handle-bar' }, [
                    uiEl('span', { className: 'agy-sheet-handle-pill' }),
                ]),
                uiEl('div', { className: 'agy-acc-header' }, [
                    uiEl('span', { text: ddHeaderTitle }),
                    uiEl('button', {
                        id: 'agy-acc-refresh-all',
                        className: `agy-acc-header-refresh-btn${inFlightRefresh ? ' is-spinning' : ''}`,
                        attrs: {
                            type: 'button',
                            title: inFlightRefresh ? 'Refreshing accounts...' : 'Refresh all accounts quota & status',
                            'aria-label': 'Refresh all accounts',
                        },
                    }, [buildRefreshSvgEl(Boolean(inFlightRefresh), true)]),
                ]),
                uiEl('div', { className: 'agy-acc-list', attrs: { 'data-overlay-scrollbar-track': '' } }, buildAccItemNodes(state.accounts, active.email)),
                uiEl('div', { id: 'agy-provider-menu', style: 'display:none;flex-direction:column;gap:4px;padding:6px;margin:4px 8px 0;border-radius:8px;background:rgba(128,128,128,0.10);border:1px solid rgba(128,128,128,0.18);' }, [
                    state?.patches_enabled?.codex !== false ? uiEl('button', { className: 'agy-acc-btn-action', style: 'justify-content:flex-start;width:100%;padding:5px 8px;', text: 'OpenAI Codex (ChatGPT)', attrs: { type: 'button', 'data-provider-tab': 'codex' } }) : null,
                    state?.patches_enabled?.gemini_key !== false ? uiEl('button', { className: 'agy-acc-btn-action', style: 'justify-content:flex-start;width:100%;padding:5px 8px;', text: 'Gemini API Key', attrs: { type: 'button', 'data-provider-tab': 'gemini_key' } }) : null,
                    state?.patches_enabled?.models !== false ? uiEl('button', { className: 'agy-acc-btn-action', style: 'justify-content:flex-start;width:100%;padding:5px 8px;', text: 'Custom Endpoint / Models', attrs: { type: 'button', 'data-provider-tab': 'models' } }) : null,
                ]),
                uiEl('div', { className: 'agy-acc-footer' }, [
                    uiEl('button', { id: 'agy-acc-add', className: 'agy-acc-btn-action', text: '+ Google', attrs: { type: 'button', title: 'Add another Google OAuth account' } }),
                    uiEl('span', { className: 'agy-acc-footer-sep' }),
                    uiEl('button', { id: 'agy-acc-providers', className: 'agy-acc-btn-action', text: 'Providers', attrs: { type: 'button', title: 'OpenAI Codex, Gemini API Key & Custom Models' } }),
                    uiEl('span', { className: 'agy-acc-footer-sep' }),
                    uiEl('button', { id: 'agy-acc-proxy', className: 'agy-acc-btn-action', attrs: { type: 'button', title: 'Proxy / SOCKS5 Settings' } }, [
                        uiEl('span', { id: 'agy-proxy-pill-dot', style: 'display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--agy-green, #047857);vertical-align:middle;flex-shrink:0;' }),
                        'Proxy',
                    ]),
                ]),
            ]);
            const flyEl = uiEl('div', { id: 'agy-flyout', className: 'agy-usage-flyout' });
            if (typeof document.body?.appendChild === 'function') {
                pill.replaceChildren(...[btnEl].filter(Boolean));
                const existingDd = typeof document.getElementById === 'function' ? document.getElementById('agy-acc-dd') : null;
                if (existingDd && typeof existingDd.replaceWith === 'function') existingDd.replaceWith(ddEl);
                else document.body.appendChild(ddEl);
                const existingFly = typeof document.getElementById === 'function' ? document.getElementById('agy-flyout') : null;
                if (existingFly && typeof existingFly.replaceWith === 'function') existingFly.replaceWith(flyEl);
                else document.body.appendChild(flyEl);
            } else {
                pill.replaceChildren(...[btnEl, ddEl, flyEl].filter(Boolean));
            }
            if (_switchChipText && typeof document.body?.appendChild === 'function') {
                let chip = document.getElementById('agy-switch-chip');
                if (!chip) {
                    chip = document.createElement('span');
                    chip.id = 'agy-switch-chip';
                    chip.className = 'agy-switch-chip';
                    document.body.appendChild(chip);
                }
                chip.textContent = _switchChipText;
                chip.title = _switchChipText;
                positionAbovePromptInput(chip, 12);
            }
        }
        const dd = document.getElementById("agy-acc-dd"), fly = document.getElementById("agy-flyout"), btn = document.getElementById("agy-acc-btn");
        const formatInlineWindow = (q) => {
            const w = String(q?.window || q?.label || '').trim();
            if (/week|7d/i.test(w)) return 'Weekly';
            if (/5h|five/i.test(w)) return '5-Hour';
            return w || 'Quota';
        };
        const dedupeInlineQuotas = (list) => {
            const seen = new Set();
            const out = [];
            for (const q of (Array.isArray(list) ? list : [])) {
                const fam = String(q?.family || '');
                const pct = typeof q?.percent === 'number' ? Math.round(q.percent) : Math.round((Number(q?.fraction ?? 1)) * 100);
                const key = `${fam}|${formatInlineWindow(q)}|${pct}|${q?.reset_in || ''}`;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push({ ...q, _pct: pct });
            }
            return out;
        };
        const buildInlineDetailsEl = (accObj, em) => {
            const dispEm = getAccountDisplayEmail(accObj) || em;
            const panel = uiEl('div', { className: 'agy-acc-inline-panel', attrs: { 'data-for-email': em } });
            panel.addEventListener('click', (ev) => ev.stopPropagation());
            panel.appendChild(uiEl('div', { style: 'font-weight:600;overflow-wrap:anywhere;' }, [dispEm]));
            const metaBits = [accObj?.tier_type || accObj?.tier || 'Free'];
            if (accObj?.license_status && accObj.license_status !== 'ok') metaBits.push(accObj.license_status.toUpperCase());
            if (accObj?.is_primary) metaBits.push('★ Primary');
            panel.appendChild(uiEl('div', { style: 'font-size:11px;color:var(--agy-dropdown-subtext);' }, [metaBits.join(' · ')]));
            if (accObj?.license_message || accObj?.rate_limit_error?.message) {
                panel.appendChild(uiEl('div', { style: 'font-size:11px;color:#ef4444;overflow-wrap:anywhere;' }, [accObj.license_message || accObj.rate_limit_error?.message]));
            }
            const sharedQuotaNode = typeof window.__antigravityBuildQuotaPanel === 'function'
                ? window.__antigravityBuildQuotaPanel(accObj?.quotas, { showHeader: true })
                : null;
            if (sharedQuotaNode) {
                panel.appendChild(sharedQuotaNode);
            } else {
                const uq = dedupeInlineQuotas(accObj?.quotas);
                if (uq.length > 0) {
                    const groups = [
                        { title: 'Gemini Models', items: uq.filter(q => q.family === 'gemini') },
                        { title: 'Claude and GPT models', items: uq.filter(q => q.family === 'claude') },
                        { title: 'ChatGPT Codex Limits', items: uq.filter(q => q.family === 'codex_5h' || q.family === 'codex_7d') },
                        { title: 'Gemini 4 Argon', items: uq.filter(q => q.family === 'argon') },
                        { title: 'Other Models', items: uq.filter(q => !['gemini', 'claude', 'image', 'codex_5h', 'codex_7d', 'argon'].includes(q.family)) },
                    ];
                    const C = 81.68140899333463;
                    for (const g of groups) {
                        if (!g.items.length) continue;
                        const gBox = uiEl('div', { className: 'agy-mqp-group' });
                        gBox.appendChild(uiEl('div', { className: 'agy-mqp-group-title', text: g.title }));
                        for (const q of g.items) {
                            const ringColor = q._pct >= 50 ? 'var(--agy-green, #22c55e)' : (q._pct >= 20 ? 'var(--agy-amber, #eab308)' : 'var(--agy-red, #ef4444)');
                            const rst = q.reset_in ? (/^resets\s+in/i.test(q.reset_in) ? q.reset_in : `Resets in ${q.reset_in}`) : '';
                            const ringWrap = uiEl('div', { className: 'agy-mqp-ring' });
                            if (typeof document.createElementNS === 'function') {
                                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                                svg.setAttribute('aria-hidden', 'true');
                                svg.setAttribute('viewBox', '0 0 32 32');
                                const bgC = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                                bgC.setAttribute('cx', '16'); bgC.setAttribute('cy', '16'); bgC.setAttribute('r', '13');
                                bgC.setAttribute('fill', 'transparent'); bgC.setAttribute('stroke', 'currentColor'); bgC.setAttribute('stroke-opacity', '0.35'); bgC.setAttribute('stroke-width', '3');
                                const fgC = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                                fgC.setAttribute('data-testid', 'quota-progress-circle');
                                fgC.setAttribute('cx', '16'); fgC.setAttribute('cy', '16'); fgC.setAttribute('r', '13');
                                fgC.setAttribute('fill', 'transparent'); fgC.setAttribute('stroke', ringColor); fgC.setAttribute('stroke-width', '4');
                                fgC.setAttribute('stroke-dasharray', String(C)); fgC.setAttribute('stroke-dashoffset', String(C * (1 - Math.max(0, Math.min(100, q._pct)) / 100)));
                                svg.appendChild(bgC); svg.appendChild(fgC); ringWrap.appendChild(svg);
                            }
                            gBox.appendChild(uiEl('div', { className: 'agy-mqp-row' }, [
                                uiEl('span', { className: 'agy-mqp-label', text: formatInlineWindow(q) === 'Weekly' ? 'Weekly limit' : (formatInlineWindow(q) === '5-Hour' ? '5h limit' : formatInlineWindow(q)) }),
                                uiEl('span', { className: 'agy-mqp-right' }, [uiEl('span', { text: `${q._pct}% left` }), ringWrap]),
                                rst ? uiEl('span', { className: 'agy-mqp-reset', text: rst }) : null,
                            ]));
                        }
                        panel.appendChild(gBox);
                    }
                } else {
                    panel.appendChild(uiEl('div', { style: 'font-size:11px;color:var(--agy-dropdown-subtext);', text: 'Loading quota details...' }));
                }
            }
            const actRow = uiEl('div', { className: 'agy-acc-inline-actions' });
            const refB = uiEl('button', { className: 'agy-acc-inline-btn', text: '↻ Refresh', attrs: { type: 'button' } });
            refB.addEventListener('click', async () => {
                refB.disabled = true;
                delete lastAccRefresh[(em || '').toLowerCase()];
                await fetchState(true, true, em, true);
                toast(`✓ Refreshed ${getAccountLabelByEmail(em)}`);
            });
            actRow.appendChild(refB);
            const cpB = uiEl('button', { className: 'agy-acc-inline-btn', text: 'Copy', attrs: { type: 'button' } });
            cpB.addEventListener('click', async () => {
                const ok = await copyTextToClipboard(dispEm);
                toast(ok ? `✓ Copied ${dispEm}` : dispEm);
            });
            actRow.appendChild(cpB);
            const actionHref = accObj?.verify_url || accObj?.appeal_url || accObj?.action_url;
            if (actionHref && /^https?:\/\//i.test(actionHref)) {
                actRow.appendChild(uiEl('a', {
                    className: 'agy-acc-inline-btn',
                    style: 'text-decoration:none;display:inline-flex;align-items:center;color:#ef4444;',
                    text: accObj?.license_status === 'tos_violation' ? 'Appeal ↗' : 'Verify ↗',
                    attrs: { href: actionHref, target: '_blank', rel: 'noopener noreferrer' },
                }));
            }
            const outB = uiEl('button', { className: 'agy-acc-inline-btn danger', text: 'Log Out', attrs: { type: 'button' } });
            outB.addEventListener('click', async () => {
                if (outB.dataset.confirm !== '1') {
                    outB.dataset.confirm = '1';
                    outB.textContent = 'Confirm Log Out';
                    return;
                }
                await executeLogoutAccount(em, outB);
            });
            actRow.appendChild(outB);
            panel.appendChild(actRow);
            return panel;
        };
        window.__antigravityRefreshInlineDetails = () => {
            const listEl = document.getElementById('agy-acc-dd')?.querySelector('.agy-acc-list');
            const openPanel = listEl?.querySelector('.agy-acc-inline-panel');
            if (!openPanel) return;
            const em = openPanel.getAttribute('data-for-email');
            if (!em) return;
            const aObj = state.accounts?.find(x => x.email?.toLowerCase() === em.toLowerCase());
            if (aObj) openPanel.replaceWith(buildInlineDetailsEl(aObj, em));
        };
        const syncAccListScrollFade = () => {
            const listEl = dd?.querySelector?.('.agy-acc-list');
            if (!listEl || !listEl.classList) return;
            const overflow = listEl.scrollHeight > listEl.clientHeight + 3;
            const hasTop = overflow && listEl.scrollTop > 4;
            const hasBottom = overflow && (listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 4);
            listEl.classList.toggle('has-scroll-top', hasTop);
            listEl.classList.toggle('has-scroll-bottom', hasBottom);
        };
        const accListEl = dd?.querySelector?.('.agy-acc-list');
        if (accListEl && typeof accListEl.addEventListener === 'function' && !accListEl.dataset.agyScrollFadeBound) {
            accListEl.dataset.agyScrollFadeBound = '1';
            accListEl.addEventListener('scroll', syncAccListScrollFade, { passive: true });
        }
        if (dd) syncSelectorTheme(dd, fly);
        if (btn && dd) btn.onclick = (e) => {
            e.stopPropagation();
            if (dd.classList.contains("open")) {
                closeAccDropdown();
                return;
            }
            dd.classList.add("open");
            updateDdPos();
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncAccListScrollFade);
            else syncAccListScrollFade();
        };
        if (dd && typeof dd.addEventListener === 'function' && !dd.dataset.agySwipeBound) {
            dd.dataset.agySwipeBound = '1';
            let swArmed = false, swDragging = false, swStartY = 0, swStartX = 0, swStartAt = 0;
            dd.addEventListener('touchstart', (ev) => {
                if (!dd.classList.contains('agy-mobile-sheet') || ev.touches.length !== 1) return;
                if (ev.target?.closest?.('.agy-drag-handle')) return;
                const listEl = dd.querySelector('.agy-acc-list');
                const inTopChrome = Boolean(ev.target?.closest?.('.agy-sheet-handle-bar, .agy-acc-header, .agy-acc-footer'));
                const atListTop = Boolean(listEl && (!listEl.contains(ev.target) || listEl.scrollTop <= 0));
                if (!inTopChrome && !atListTop) return;
                swArmed = true;
                swDragging = false;
                swStartY = ev.touches[0].clientY;
                swStartX = ev.touches[0].clientX;
                swStartAt = Date.now();
            }, { passive: true });
            dd.addEventListener('touchmove', (ev) => {
                if (!swArmed || ev.touches.length !== 1) return;
                const dy = ev.touches[0].clientY - swStartY;
                const dx = ev.touches[0].clientX - swStartX;
                if (!swDragging) {
                    if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
                    if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) { swArmed = false; return; }
                    swDragging = true;
                    dd.style.transition = 'none';
                }
                const clamped = Math.max(0, dy);
                dd.style.transform = `translateY(${clamped}px)`;
                const bd = document.getElementById('agy-acc-backdrop');
                if (bd) bd.style.opacity = String(Math.max(0.15, 1 - clamped / 320));
                if (ev.cancelable) ev.preventDefault();
            }, { passive: false });
            const finishSwipe = (ev) => {
                if (!swDragging) { swArmed = false; return; }
                const endY = ev.changedTouches && ev.changedTouches[0] ? ev.changedTouches[0].clientY : swStartY;
                const dy = Math.max(0, endY - swStartY);
                const vel = dy / Math.max(1, Date.now() - swStartAt);
                swArmed = false;
                swDragging = false;
                if (dy > 90 || (dy > 28 && vel > 0.5)) {
                    dd.style.transition = 'transform 180ms ease-out';
                    dd.style.transform = 'translateY(100%)';
                    setTimeout(() => closeAccDropdown(), 180);
                } else {
                    dd.style.transition = 'transform 200ms cubic-bezier(0.2, 0.9, 0.3, 1)';
                    dd.style.transform = 'translateY(0)';
                    const bd = document.getElementById('agy-acc-backdrop');
                    if (bd) bd.style.opacity = '';
                }
            };
            dd.addEventListener('touchend', finishSwipe, { passive: true });
            dd.addEventListener('touchcancel', finishSwipe, { passive: true });
        }
        let dragEmail = null;
        const clearFlyTimer = () => {
            if (fly && fly._agyHoverTimer) {
                clearTimeout(fly._agyHoverTimer);
                fly._agyHoverTimer = null;
            }
        };
        const scheduleFlyHide = () => {
            clearFlyTimer();
            if (!fly) return;
            fly._agyHoverTimer = setTimeout(() => {
                fly._agyHoverTimer = null;
                fly.classList?.remove?.("visible");
            }, 350);
        };
        if (fly) fly.onclick = async (e) => {
            const rf = e.target.closest(".agy-flyout-refresh-btn");
            if (rf) {
                e.stopPropagation();
                e.preventDefault();
                const rem = rf.getAttribute("data-email");
                if (rem) {
                    delete lastAccRefresh[rem.toLowerCase()];
                    clearFlyTimer();
                    const curAcc = state.accounts?.find(x => x.email?.toLowerCase() === rem.toLowerCase());
                    if (curAcc) window.__antigravityShowFlyout?.(fly, { ...curAcc, _isUpdating: true }, dd, null);
                    await fetchState(true, true, rem, true);
                    const updatedAcc = state.accounts?.find(x => x.email?.toLowerCase() === rem.toLowerCase());
                    if (fly.classList.contains("visible") && updatedAcc) {
                        window.__antigravityShowFlyout?.(fly, updatedAcc, dd, null);
                    }
                    toast(`✓ Refreshed ${getAccountLabelByEmail(rem)}`);
                }
                return;
            }
            const cpe = e.target.closest(".agy-flyout-copy-email");
            if (cpe) {
                e.stopPropagation();
                const emVal = cpe.getAttribute("data-email");
                if (emVal) {
                    const ok = await copyTextToClipboard(emVal);
                    toast(ok ? `✓ Copied ${emVal}` : emVal);
                }
                return;
            }
            const cp = e.target.closest(".agy-flyout-copy-url");
            if (cp) {
                e.stopPropagation();
                const u = cp.getAttribute("data-url");
                if (u) {
                    const ok = await copyTextToClipboard(u);
                    toast(ok ? "✓ Verification link copied" : u);
                }
                return;
            }
            const vl = e.target.closest(".agy-flyout-verify-link");
            if (vl) {
                e.preventDefault();
                e.stopPropagation();
                const u = vl.getAttribute("data-url") || vl.getAttribute("href");
                if (u && /^https?:\/\//i.test(u)) {
                    try {
                        const r = await agyFetch(apiH() + "/api/turbo/open-url", {
                            method: "POST",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ url: u })
                        });
                        if (r && r.ok) {
                            const res = await r.json().catch(() => ({}));
                            if (res && res.ok) return;
                        }
                    } catch (_) {}
                    try { window.open(u, "_blank", "noopener,noreferrer"); } catch (_) {}
                }
                return;
            }
            const mc = e.target.closest(".agy-flyout-manage-custom-btn");
            if (mc) {
                e.stopPropagation();
                const epId = mc.getAttribute("data-email") || "";
                dd?.classList.remove("open");
                fly?.classList.remove("visible");
                window.dispatchEvent(new CustomEvent('antigravity:open-turbo-tab', { detail: { tab: 'models', endpointId: epId } }));
                return;
            }
            const lb = e.target.closest(".agy-flyout-logout-btn");
            if (lb) { e.stopPropagation(); doLogout(lb.getAttribute("data-email"), lb); return; }
            const pb = e.target.closest(".agy-flyout-primary-btn");
            if (pb) {
                e.stopPropagation();
                const pem = pb.getAttribute("data-email");
                if (pem) {
                    try {
                        if (window.antigravityMultiAccount?.setPrimary) await window.antigravityMultiAccount.setPrimary(pem);
                        else await agyFetch(apiH() + "/api/multi-account/set-primary", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: pem }) });
                    } catch (_) {}
                    window.dispatchEvent(new CustomEvent('antigravity:account-switched', {
                        detail: { email: pem, account: (state.accounts || []).find(a => a.email?.toLowerCase() === pem.toLowerCase()) || null }
                    }));
                    try { if (window.__antigravityRefreshModels && !window.__antigravityMountInit) void window.__antigravityRefreshModels(); } catch (_) {}
                    toast(`✓ Set ${getAccountLabelByEmail(pem)} as Primary!`);
                    await fetchState(true, true, null, true);
                }
            }
        };
        const applyOrderUpdate = (nextAccounts) => {
            state.accounts = nextAccounts;
            const nextSig = (state.accounts || []).map(a => `${a.email || ''}:${a.display_email || ''}:${a.is_primary ? 1 : 0}:${a.license_status || ''}:${a.error_badge || ''}:${a.tier_type || a.tier || ''}:${a.rate_limit_error?.at || ''}:${rowQuotaSig(a)}`).join('|');
            pill.dataset.renderSig = `${active.email || ''}|${cascadeId}|${floating ? 1 : 0}|${nextSig}`;
            const listEl = dd?.querySelector(".agy-acc-list");
            if (listEl && typeof listEl.replaceChildren === 'function') {
                listEl.replaceChildren(...buildAccItemNodes(state.accounts, getActive()?.email));
                bindAccountItems();
            }
            void persistAccountOrder((state.accounts || []).map(a => a.email).filter(Boolean));
        };
        const bindAccountItems = () => {
            (dd || pill).querySelectorAll(".agy-acc-item").forEach(item => {
                const em = item.getAttribute("data-email");
                const showFly = (forceClick = false) => {
                    clearFlyTimer();
                    if (fly) fly.dataset.email = em || '';
                    const emKey = (em || '').toLowerCase();
                    const a = state.accounts?.find(x => x.email?.toLowerCase() === emKey);
                    const shouldRefresh = Boolean(emKey && (forceClick || !lastAccRefresh[emKey] || Date.now() - lastAccRefresh[emKey] >= HOVER_REFRESH_COOLDOWN_MS));
                    const isUpd = Boolean(shouldRefresh || (emKey && inFlightByEmail[emKey]) || inFlightRefresh);
                    window.__antigravityShowFlyout?.(fly, (a && isUpd) ? { ...a, _isUpdating: true } : a, dd, item);
                    if (shouldRefresh) {
                        void fetchState(true, true, em, forceClick);
                    }
                };
                const infoBtn = item.querySelector(".agy-acc-info-btn");
                const quotaSlot = item.querySelector(".agy-acc-quota-slot");
                const isMobileOrTouch = () => (Number(window.visualViewport?.width || window.innerWidth) || 1024) <= 640 || Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
                const toggleInlineDetails = (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (!isMobileOrTouch()) {
                        showFly(true);
                        return;
                    }
                    const listEl = dd?.querySelector('.agy-acc-list');
                    const nextEl = item.nextElementSibling;
                    const alreadyOpen = nextEl && nextEl.classList?.contains('agy-acc-inline-panel') && nextEl.getAttribute('data-for-email') === em;
                    listEl?.querySelectorAll('.agy-acc-inline-panel').forEach((n) => n.remove());
                    listEl?.querySelectorAll('.agy-acc-info-btn.is-open').forEach((b) => b.classList.remove('is-open'));
                    if (alreadyOpen) return;
                    infoBtn?.classList.add('is-open');
                    const aObj = state.accounts?.find(x => x.email?.toLowerCase() === (em || '').toLowerCase());
                    const detEl = buildInlineDetailsEl(aObj, em);
                    item.insertAdjacentElement('afterend', detEl);
                    detEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
                    if (!aObj?.quotas?.length) void fetchState(true, true, em, false);
                };
                if (infoBtn) infoBtn.addEventListener('click', toggleInlineDetails);
                if (quotaSlot) {
                    quotaSlot.addEventListener('click', (e) => {
                        if (isMobileOrTouch()) toggleInlineDetails(e);
                    });
                }
                item.onmouseenter = () => { if (!dragEmail && !isMobileOrTouch()) showFly(false); };
                item.onmouseleave = () => { scheduleFlyHide(); };
                item.addEventListener("dragstart", (e) => { e.preventDefault(); e.stopPropagation(); });
                item.addEventListener("pointerdown", (e) => {
                    if (e.button !== 0 || e.target.closest(".agy-usage-flyout, .agy-acc-info-btn")) return;
                    if ((state.accounts || []).length < 2) return;
                    const onHandle = Boolean(e.target.closest(".agy-drag-handle"));
                    if (e.pointerType === "touch" && !onHandle) return;
                    const threshold = onHandle ? 2 : 5;
                    const startY = e.clientY;
                    let activeDrag = false;
                    let targetEm = null;
                    let insertAbove = true;
                    let cachedRows = [];
                    const listEl = dd?.querySelector(".agy-acc-list");
                    const clearDropMarks = () => {
                        (cachedRows.length ? cachedRows.map(c => c.el) : Array.from((dd || pill).querySelectorAll(".agy-acc-item"))).forEach(el => el.classList.remove("agy-dragging", "agy-drop-above", "agy-drop-below"));
                        listEl?.classList.remove("agy-list-dragging");
                    };
                    const onMove = (mv) => {
                        const dy = Math.abs(mv.clientY - startY);
                        if (!activeDrag) {
                            if (dy < threshold) return;
                            activeDrag = true;
                            dragEmail = em;
                            fly?.classList.remove("visible");
                            item.classList.add("agy-dragging");
                            listEl?.classList.add("agy-list-dragging");
                            cachedRows = Array.from((dd || pill).querySelectorAll(".agy-acc-item")).map(row => {
                                const r = row.getBoundingClientRect();
                                return { el: row, rowEm: row.getAttribute("data-email"), top: r.top, bottom: r.bottom, midY: r.top + (r.height / 2) };
                            });
                        }
                        mv.preventDefault();
                        mv.stopPropagation();
                        targetEm = null;
                        for (const cr of cachedRows) {
                            cr.el.classList.remove("agy-drop-above", "agy-drop-below");
                        }
                        for (const cr of cachedRows) {
                            if (mv.clientY >= cr.top && mv.clientY <= cr.bottom) {
                                if (cr.rowEm && cr.rowEm.toLowerCase() !== em?.toLowerCase()) {
                                    targetEm = cr.rowEm;
                                    insertAbove = mv.clientY < cr.midY;
                                    cr.el.classList.toggle("agy-drop-above", insertAbove);
                                    cr.el.classList.toggle("agy-drop-below", !insertAbove);
                                }
                                break;
                            }
                        }
                    };
                    const cleanup = () => {
                        window.removeEventListener("pointermove", onMove, true);
                        window.removeEventListener("pointerup", onUp, true);
                        window.removeEventListener("pointercancel", onCancel, true);
                    };
                    const onCancel = () => {
                        cleanup();
                        if (activeDrag) lastDragEndTs = Date.now();
                        dragEmail = null;
                        clearDropMarks();
                    };
                    const onUp = (up) => {
                        cleanup();
                        const wasDrag = activeDrag;
                        const dropTarget = targetEm;
                        const dropAbove = insertAbove;
                        const srcEm = dragEmail;
                        dragEmail = null;
                        clearDropMarks();
                        if (!wasDrag) return;
                        up.preventDefault();
                        up.stopPropagation();
                        lastDragEndTs = Date.now();
                        if (!srcEm || !dropTarget || srcEm.toLowerCase() === dropTarget.toLowerCase()) return;
                        const list = [...(state.accounts || [])];
                        const fromIdx = list.findIndex(x => x.email?.toLowerCase() === srcEm.toLowerCase());
                        if (fromIdx < 0) return;
                        const [moved] = list.splice(fromIdx, 1);
                        let toIdx = list.findIndex(x => x.email?.toLowerCase() === dropTarget.toLowerCase());
                        if (toIdx < 0) toIdx = list.length;
                        else if (!dropAbove) toIdx += 1;
                        list.splice(toIdx, 0, moved);
                        applyOrderUpdate(list);
                    };
                    window.addEventListener("pointermove", onMove, true);
                    window.addEventListener("pointerup", onUp, true);
                    window.addEventListener("pointercancel", onCancel, true);
                });
                item.onclick = async (e) => {
                    if (Date.now() - lastDragEndTs < 250) { e.stopPropagation(); e.preventDefault(); return; }
                    if (e.target.closest(".agy-usage-flyout, .agy-drag-handle, .agy-acc-info-btn, .agy-acc-inline-panel") || (isMobileOrTouch() && e.target.closest(".agy-acc-quota-slot"))) return; e.stopPropagation();
                    closeAccDropdown();
                    if (em) {
                        const clickSeq = ++switchItemSeq;
                        let bindRes = null;
                        const b = state.bindings?.[cascadeId];
                        const prevAcc = getActive();
                        const clickedAcc = (state.accounts || []).find(a => a.email?.toLowerCase() === em.toLowerCase()) || null;
                        const resolveProv = (accObj) => accObj?.provider || (String(accObj?.email || '').startsWith('codex-') ? 'codex_oauth' : (String(accObj?.email || '').startsWith('gemini-key-') ? 'gemini_api_key' : (String(accObj?.email || '').startsWith('custom-') ? 'custom_endpoint' : 'google_oauth')));
                        const providerChanged = Boolean(clickedAcc && prevAcc && resolveProv(clickedAcc) !== resolveProv(prevAcc));
                        const switchedEmail = Boolean(clickedAcc && prevAcc && clickedAcc.email?.toLowerCase() !== prevAcc.email?.toLowerCase());
                        const rawCurMod = ((typeof b === "object" ? b?.model : null) || lastSavedModels[cascadeId] || '');
                        const stripMod = (s) => String(s || '').trim().toLowerCase()
                            .replace(/^models\//, '')
                            .replace(/\s*\((low|medium|high|extra high|xhigh|max)\)\s*$/i, '')
                            .replace(/(?:-(?:low|medium|high|xhigh|max|tiered))+$/i, '')
                            .replace(/[^a-z0-9]+/g, '');
                        const availTarget = Array.isArray(clickedAcc?.available_models) ? clickedAcc.available_models : [];
                        const compatibleOnSwitch = !providerChanged && (
                            !switchedEmail || !rawCurMod || !availTarget.length
                            || availTarget.some((m) => stripMod(m) === stripMod(rawCurMod))
                        );
                        let curMod = compatibleOnSwitch ? rawCurMod : '';
                        if (!compatibleOnSwitch) delete lastSavedModels[cascadeId];
                        const isDraftTarget = isDraftId(cascadeId);
                        const runningNow = isPromptCurrentlyRunning();
                        try {
                            const tgtScope = state.shared_app_ide === false ? detectHostTarget() : 'both';
                            const payload = { cascadeId, email: em, model: curMod, rememberDefault: true, target: tgtScope };
                            if (isDraftTarget) payload.active = true;
                            const [bindHttpRes] = await Promise.all([
                                agyFetch(apiH() + "/api/multi-account/bind", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
                                (window.antigravityMultiAccount?.bindCascade
                                    ? Promise.race([window.antigravityMultiAccount.bindCascade(cascadeId, em), new Promise(r => setTimeout(r, 150))]).catch(() => null)
                                    : Promise.resolve(null)),
                            ]);
                            bindRes = await bindHttpRes.json();
                        } catch (_) {}
                        if (clickSeq !== switchItemSeq) return;
                        if (bindRes && bindRes.skipped && bindRes.unhealthy) {
                            toast(`⚠ ${getAccountLabelByEmail(em)}: ${bindRes.message || bindRes.reason || 'unhealthy'} (auto-routing kept)`);
                            await fetchState();
                        } else {
                            if (clickSeq !== switchItemSeq) return;
                            if (!state.bindings) state.bindings = {};
                            state.bindings[cascadeId] = { email: em, model: curMod };
                            if (isDraftTarget || (bindRes?.active_default && !bindRes?.active_default_skipped)) {
                                const nextDef = bindRes?.active_default || em;
                                state.active_default = nextDef;
                                state.bindings.__active_account = nextDef;
                            }
                            bootLockedEmail = null; bootLockedCid = null;
                            lastActiveEmail = em;
                            const cachedTarget = (state.accounts || []).find(a => a.email?.toLowerCase() === em.toLowerCase()) || null;
                            const bindAcc = bindRes?.account && bindRes.account.email?.toLowerCase() === em.toLowerCase() ? bindRes.account : null;
                            const targetAcc = (bindAcc && (bindAcc.quotas?.length || !cachedTarget?.quotas?.length)) ? bindAcc : (cachedTarget || bindAcc);
                            if (bindAcc && Array.isArray(state.accounts)) {
                                const idx = state.accounts.findIndex(a => a.email?.toLowerCase() === em.toLowerCase());
                                if (idx >= 0 && bindAcc.quotas?.length) state.accounts[idx] = { ...state.accounts[idx], ...bindAcc };
                            }
                            const switchDetail = { email: em, cascadeId, account: targetAcc, force: true, lsRefreshInFlight: Boolean(bindRes?.lsRefreshInFlight) };
                            window.dispatchEvent(new CustomEvent('antigravity:account-switched', { detail: switchDetail }));
                            try { if (window.__antigravityRefreshModels && !window.__antigravityMountInit) void window.__antigravityRefreshModels(switchDetail); } catch (_) {}
                            _switchChipText = '';
                            if (_switchChipTimer) { clearTimeout(_switchChipTimer); _switchChipTimer = null; }
                            document.getElementById('agy-switch-chip')?.remove();
                            render();
                            const shownName = getAccountDisplayEmail(targetAcc) || em;
                            toast(runningNow ? `Switched to ${shownName} (next request)` : `Switched to ${shownName}`, 3200);
                            if (!runningNow) {
                                setTimeout(() => {
                                    if (clickSeq === switchItemSeq) void handleChatModelRestoration(cascadeId);
                                }, 80);
                            }
                        }
                    }
                };
            });
        };
        bindAccountItems();
        if (fly) { fly.onmouseenter = () => { clearFlyTimer(); }; fly.onmouseleave = () => { scheduleFlyHide(); }; }
        function openRemoteOAuthRelayModal(initRes, prevCount, kind = 'google') {
            const isCodex = kind === 'codex';
            const statusPath = isCodex ? '/api/multi-account/codex-login-status' : '/api/multi-account/login-status';
            const completePath = isCodex ? '/api/multi-account/codex-login-complete' : '/api/multi-account/login-complete';
            const providerTitle = isCodex ? 'ChatGPT (Codex)' : 'Google';
            const defaultPort = initRes.redirectPort || (isCodex ? 1455 : '');
            const cbSample = isCodex
                ? `http://localhost:${defaultPort}/auth/callback?code=...&state=...`
                : `http://127.0.0.1:${defaultPort}/callback?state=...&code=...`;

            const prevBackdrop = document.getElementById('agy-remote-oauth-backdrop');
            if (prevBackdrop) {
                if (typeof prevBackdrop.__agyCleanup === 'function') prevBackdrop.__agyCleanup();
                else prevBackdrop.remove();
            }
            const backdrop = document.createElement('div');
            backdrop.id = 'agy-remote-oauth-backdrop';
            backdrop.style.cssText = 'position:fixed;inset:0;z-index:2147483640;background:rgba(0,0,0,0.62);display:flex;align-items:center;justify-content:center;padding:max(12px,env(safe-area-inset-top,12px)) 12px max(12px,env(safe-area-inset-bottom,12px));direction:ltr;';
            const card = document.createElement('div');
            card.style.cssText = 'width:480px;max-width:100%;max-height:90dvh;overflow-y:auto;overscroll-behavior:contain;box-sizing:border-box;background:var(--agy-dropdown-bg, #18181b);color:var(--agy-dropdown-text, #f4f4f5);border:1px solid var(--agy-dropdown-border, rgba(255,255,255,0.16));border-radius:12px;padding:16px;box-shadow:0 20px 50px rgba(0,0,0,0.55);font:12.5px/1.45 system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;gap:10px;';

            const hdr = document.createElement('div');
            hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
            const hTitle = document.createElement('span');
            hTitle.style.cssText = 'font-weight:700;font-size:14px;';
            hTitle.textContent = `Add ${providerTitle} Account (Paste Redirect URL)`;
            const xBtn = document.createElement('button');
            xBtn.type = 'button';
            xBtn.textContent = '✕';
            xBtn.style.cssText = 'min-width:38px;min-height:38px;border:none;background:transparent;color:var(--agy-dropdown-subtext, #a1a1aa);font-size:16px;cursor:pointer;';
            hdr.appendChild(hTitle);
            hdr.appendChild(xBtn);
            card.appendChild(hdr);

            const desc = document.createElement('div');
            desc.style.cssText = 'font-size:12px;color:var(--agy-dropdown-subtext, #cbd5e1);overflow-wrap:anywhere;';
            desc.textContent = `1. Sign in with ${providerTitle} below. It will redirect to ${cbSample} (page will fail to load remotely). Copy that full URL from your browser address bar and paste it here:`;
            card.appendChild(desc);

            const btnRow = document.createElement('div');
            btnRow.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;';
            const openLink = document.createElement('a');
            openLink.href = initRes.authUrl;
            openLink.target = '_blank';
            openLink.rel = 'noopener noreferrer';
            openLink.textContent = `1. Open ${providerTitle} Sign-In`;
            openLink.style.cssText = 'flex:1;min-width:160px;min-height:40px;display:inline-flex;align-items:center;justify-content:center;text-align:center;padding:8px 12px;border-radius:7px;background:#2563eb;color:#ffffff;font-weight:600;text-decoration:none;font-size:12.5px;box-sizing:border-box;';
            openLink.addEventListener('click', async (ev) => {
                ev.preventDefault();
                try {
                    const r = await agyFetch(apiH() + '/api/turbo/open-url', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ url: initRes.authUrl })
                    });
                    if (r && r.ok) {
                        const res = await r.json().catch(() => ({}));
                        if (res && res.ok) return;
                    }
                } catch (_) {}
                try { window.open(initRes.authUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
            });
            const copyAuthBtn = document.createElement('button');
            copyAuthBtn.type = 'button';
            copyAuthBtn.textContent = 'Copy Link';
            copyAuthBtn.style.cssText = 'min-height:40px;padding:8px 12px;border-radius:7px;border:1px solid var(--agy-dropdown-border, rgba(255,255,255,0.18));background:transparent;color:var(--agy-dropdown-text, #f4f4f5);font-size:12.5px;cursor:pointer;';
            copyAuthBtn.addEventListener('click', async () => {
                if (await copyTextToClipboard(initRes.authUrl)) copyAuthBtn.textContent = 'Copied!';
            });
            btnRow.appendChild(openLink);
            btnRow.appendChild(copyAuthBtn);
            card.appendChild(btnRow);

            const inp = document.createElement('input');
            inp.type = 'text';
            inp.placeholder = `Paste ${cbSample}`;
            inp.style.cssText = 'width:100%;box-sizing:border-box;padding:10px 12px;border-radius:7px;border:1px solid var(--agy-input-border, var(--agy-dropdown-border, #d1d5db));background:var(--agy-input-bg, #f9fafb);color:var(--agy-dropdown-text, #111827);font-size:16px;font-family:monospace;';
            card.appendChild(inp);

            const msg = document.createElement('div');
            msg.style.cssText = 'font-size:12px;min-height:16px;color:var(--agy-amber, #b45309);overflow-wrap:anywhere;';
            card.appendChild(msg);

            const subBtn = document.createElement('button');
            subBtn.type = 'button';
            subBtn.textContent = '2. Complete Sign-In';
            subBtn.style.cssText = 'min-height:42px;padding:9px 14px;border-radius:7px;border:none;background:#16a34a;color:#ffffff;font-weight:600;font-size:13px;cursor:pointer;';
            card.appendChild(subBtn);

            backdrop.appendChild(card);
            document.body.appendChild(backdrop);

            let statusTimer = null;
            const onEscModal = (ev) => { if (ev.key === 'Escape') closeModal(); };
            const closeModal = () => {
                window.removeEventListener('keydown', onEscModal);
                if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
                backdrop.remove();
            };
            backdrop.__agyCleanup = closeModal;
            xBtn.addEventListener('click', closeModal);
            backdrop.addEventListener('click', (ev) => { if (ev.target === backdrop) closeModal(); });
            window.addEventListener('keydown', onEscModal);

            subBtn.addEventListener('click', async () => {
                const val = inp.value.trim();
                if (!val || (!isCodex && !/^https?:\/\//i.test(val) && !val.startsWith('?'))) {
                    msg.style.color = 'var(--agy-red, #b91c1c)';
                    msg.textContent = `Paste the redirected ${cbSample} callback URL first.`;
                    return;
                }
                subBtn.disabled = true;
                msg.style.color = '#94a3b8';
                msg.textContent = 'Exchanging OAuth code...';
                try {
                    const r = await agyFetch(apiH() + completePath, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ sessionId: initRes.sessionId, callbackInput: val }),
                    });
                    const j = await r.json();
                    if (j && j.ok) {
                        closeModal();
                        await fetchState(true, true);
                        const addedDisp = j.account ? (getAccountDisplayEmail(j.account) || getAccountShortName(j.account)) : getAccountLabelByEmail(j.email || '');
                        toast(`✓ Account added: ${addedDisp}`.trim());
                    } else {
                        msg.style.color = 'var(--agy-red, #b91c1c)';
                        msg.textContent = j?.error || 'OAuth verification failed.';
                    }
                } catch (_) {
                    msg.style.color = 'var(--agy-red, #b91c1c)';
                    msg.textContent = 'Failed to reach server.';
                } finally {
                    subBtn.disabled = false;
                }
            });

            let ticks = 0;
            statusTimer = setInterval(async () => {
                if (document.hidden) return;
                ticks += 1;
                if (ticks > 90) { closeModal(); return; }
                try {
                    const sr = await agyFetch(apiH() + `${statusPath}?sessionId=${encodeURIComponent(initRes.sessionId)}`);
                    if (!sr.ok) return;
                    const sj = await sr.json();
                    if (sj.status === 'success') {
                        closeModal();
                        await fetchState(true, true);
                        const addedDisp = sj.account ? (getAccountDisplayEmail(sj.account) || getAccountShortName(sj.account)) : getAccountLabelByEmail(sj.email || '');
                        toast(`✓ Account added: ${addedDisp}`.trim());
                    } else if (sj.status === 'expired' || sj.status === 'error') {
                        msg.style.color = 'var(--agy-red, #b91c1c)';
                        msg.textContent = sj.error || `Login session ${sj.status}. Reopen sign-in.`;
                        if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
                    }
                } catch (_) {}
            }, 2000);
        }

        async function copyTextToClipboard(text) {
            if (window.__AntigravitySuiteUICommon?.copyTextSafe) {
                return window.__AntigravitySuiteUICommon.copyTextSafe(text);
            }
            if (!text) return false;
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext !== false) {
                    await navigator.clipboard.writeText(String(text));
                    return true;
                }
            } catch (_) {}
            try {
                const ta = document.createElement('textarea');
                ta.value = String(text);
                ta.setAttribute('readonly', '');
                ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;font-size:16px;';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                ta.setSelectionRange(0, ta.value.length);
                const ok = typeof document.execCommand === 'function' ? Boolean(document.execCommand('copy')) : false;
                ta.remove();
                return ok;
            } catch (_) {
                return false;
            }
        }

        let _loginClickLockUntil = 0;
        async function handleOAuthSignInClick(e, kind = 'google') {
            e.stopPropagation();
            if (Date.now() < _loginClickLockUntil) return;
            _loginClickLockUntil = Date.now() + 2000;
            const isCodex = kind === 'codex';
            const loginPath = isCodex ? '/api/multi-account/codex-login' : '/api/multi-account/login';
            const statusPath = isCodex ? '/api/multi-account/codex-login-status' : '/api/multi-account/login-status';
            toast(isCodex ? 'Preparing ChatGPT Codex sign-in...' : 'Preparing sign-in link...');
            let launched = false;
            let loginRes = null;
            const gwCfg = typeof window !== 'undefined' ? window.__AGY_SHARE_GATEWAY_CONFIG__ : null;
            const isHttpProto = typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:');
            const hostName = (typeof location !== 'undefined' && location.hostname) ? String(location.hostname).toLowerCase() : '';
            const isLoopbackHost = !hostName || hostName === '127.0.0.1' || hostName === 'localhost' || hostName === '::1' || hostName === '[::1]';
            const isRemote = Boolean(gwCfg) && (Boolean(gwCfg.isRemoteClient) || (isHttpProto && !isLoopbackHost));
            try {
                const res = await agyFetch(apiH() + loginPath, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ remote: isRemote, copyUrl: true, activate: true }),
                });
                loginRes = await res.json().catch(() => null);
                if (res.ok && loginRes?.ok !== false) launched = true;
            } catch (_) {}
            if (!isCodex && (!launched || !loginRes?.authUrl) && window.antigravityMultiAccount?.startLogin) {
                try {
                    const ipcRes = await window.antigravityMultiAccount.startLogin({ remote: isRemote, copyUrl: true });
                    if (ipcRes) {
                        launched = true;
                        if (typeof ipcRes === 'object') loginRes = ipcRes;
                    }
                } catch (_) {}
            }
            if (!launched || loginRes?.ok === false) {
                toast(loginRes?.error || `Could not start ${isCodex ? 'Codex' : 'Google'} login automatically.`, 4500);
                return;
            }
            const authUrl = loginRes && loginRes.authUrl ? String(loginRes.authUrl) : '';
            let copied = Boolean(loginRes && loginRes.clipboardCopied);
            if (authUrl) {
                const browserCopied = await copyTextToClipboard(authUrl);
                copied = browserCopied || copied;
            }
            const prevCount = (state.accounts || []).length;
            if (isRemote && loginRes && loginRes.remote && authUrl && loginRes.sessionId) {
                toast(copied ? '✓ Login link copied to clipboard — paste redirect URL after sign-in' : 'Sign-in link ready — paste redirect URL after sign-in');
                openRemoteOAuthRelayModal(loginRes, prevCount, kind);
                return;
            }
            toast(copied ? '✓ Login link copied to clipboard (opening browser...)' : 'Opening browser sign-in...');
            let attempts = 0;
            const pollId = setInterval(async () => {
                if (document.hidden) return;
                attempts++;
                if (loginRes && loginRes.sessionId && !isRemote) {
                    try {
                        const sr = await agyFetch(apiH() + `${statusPath}?sessionId=${encodeURIComponent(loginRes.sessionId)}`);
                        if (sr.ok) {
                            const sj = await sr.json();
                            if (sj && sj.status === 'success') {
                                clearInterval(pollId);
                                await fetchState(true, true, null, true);
                                const addedDisp = sj.account ? (getAccountDisplayEmail(sj.account) || getAccountShortName(sj.account)) : getAccountLabelByEmail(sj.email || '');
                                toast(`✓ Account added: ${addedDisp}`.trim());
                                return;
                            }
                            if (sj && (sj.status === 'error' || sj.status === 'expired')) {
                                clearInterval(pollId);
                                toast(sj.error || 'OAuth login failed', 4000);
                                return;
                            }
                        }
                    } catch (_) {}
                }
                await fetchState(true);
                if ((state.accounts || []).length > prevCount || attempts >= 90) {
                    clearInterval(pollId);
                    if ((state.accounts || []).length > prevCount) toast('✓ Account added!');
                }
            }, 2000);
        }
        document.getElementById('agy-acc-add')?.addEventListener('click', (e) => handleOAuthSignInClick(e, 'google'));
        document.getElementById('agy-acc-providers')?.addEventListener('click', (e) => {
            e.stopPropagation();
            const menu = document.getElementById('agy-provider-menu');
            if (!menu) return;
            const visible = menu.style.display === 'flex';
            menu.style.display = visible ? 'none' : 'flex';
            updateDdPos();
        });
        document.getElementById('agy-provider-menu')?.addEventListener('click', (e) => {
            const btnTab = e.target.closest('[data-provider-tab]');
            if (!btnTab) return;
            e.stopPropagation();
            const targetTab = btnTab.getAttribute('data-provider-tab');
            dd?.classList.remove("open");
            fly?.classList.remove("visible");
            const menu = document.getElementById('agy-provider-menu');
            if (menu) menu.style.display = 'none';
            if (targetTab) window.dispatchEvent(new CustomEvent('antigravity:open-turbo-tab', { detail: { tab: targetTab } }));
        });
        document.getElementById("agy-acc-proxy")?.addEventListener("click", (e) => {
            e.stopPropagation();
            dd?.classList.remove("open");
            fly?.classList.remove("visible");
            try { window.__antigravityOpenProxySettings?.(); } catch (_) {}
        });
        document.getElementById("agy-acc-refresh-all")?.addEventListener("click", async (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (inFlightRefresh) return;
            lastAccRefresh = {};
            await fetchState(true, true, null, true);
            toast("✓ Refreshed accounts");
        });
    } catch (_) {}
}
