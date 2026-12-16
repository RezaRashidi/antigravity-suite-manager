function renderAccountsTab(turboState, nodes) {
    const policyObj = lastAccState?.policy || {};
    const policy = (policyObj.failoverPolicy || turboState?.failoverPolicy) === 'manual' ? 'manual' : 'smart';
    const allowPaidFailover = Boolean(policyObj.allowPaidKeyFailover);
    const bgRouting = policyObj.backgroundModelRouting && typeof policyObj.backgroundModelRouting === 'object'
        ? policyObj.backgroundModelRouting
        : { mode: 'google', modelId: '' };
    const wlDist = policyObj.workloadDistribution && typeof policyObj.workloadDistribution === 'object'
        ? policyObj.workloadDistribution
        : {};
    const imageDistMode = wlDist.imageMode === 'round_robin' ? 'round_robin' : 'off';
    const claudeDistMode = (wlDist.claudeMode === 'per_chat' || wlDist.claudeMode === 'per_request')
        ? wlDist.claudeMode
        : 'off';
    const accList = lastAccState?.accounts || [];
    const activeEmail = lastAccState?.active_default || '';
    const isSharedScope = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const activeAppEmail = lastAccState?.active_app || lastAccState?.bindings?.__active_app_account || activeEmail;
    const activeIdeEmail = lastAccState?.active_ide || lastAccState?.bindings?.__active_ide_account || activeEmail;

    const addGoogleBtn = domEl('button', {
        className: 'tb-btn',
        type: 'button',
        text: '+ Add Google Account',
    });
    addGoogleBtn.addEventListener('click', async () => {
        addGoogleBtn.disabled = true;
        const r = await postMultiAccount('login', {});
        addGoogleBtn.disabled = false;
        showToast(r?.ok ? 'Complete Google login in browser; click Refresh once done' : (r?.error || 'Could not start Google OAuth'), r?.ok ? 'ok' : 'err');
    });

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
        smartBtn.disabled = true;
        const r = await postTurbo('failover-policy', { policy: 'smart' });
        smartBtn.disabled = false;
        if (!r?.ok) {
            showToast(r?.error || 'Could not update failover policy', 'err');
            return;
        }
        if (lastTurboState) lastTurboState.failoverPolicy = 'smart';
        if (lastAccState) lastAccState.policy = { ...(lastAccState.policy || {}), failoverPolicy: 'smart' };
        showToast('Failover set to Smart Quota-Aware (switches to next healthy account with >0% quota)', 'ok');
        renderModalBody();
    });
    const manBtn = domEl('button', { className: policy === 'manual' ? 'tb-btn' : 'tb-btn sec', type: 'button', text: 'Strict Manual' });
    manBtn.addEventListener('click', async () => {
        manBtn.disabled = true;
        const r = await postTurbo('failover-policy', { policy: 'manual' });
        manBtn.disabled = false;
        if (!r?.ok) {
            showToast(r?.error || 'Could not update failover policy', 'err');
            return;
        }
        if (lastTurboState) lastTurboState.failoverPolicy = 'manual';
        if (lastAccState) lastAccState.policy = { ...(lastAccState.policy || {}), failoverPolicy: 'manual' };
        showToast('Failover set to Strict Manual (never auto-switches on 403/429)', 'ok');
        renderModalBody();
    });
    const refBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh & Sync Quotas' });
    refBtn.addEventListener('click', async () => {
        refBtn.disabled = true;
        const [res] = await Promise.all([
            agyFetch(getRouterBase() + '/api/multi-account/state?refresh=1&wait=1&force=1').then((x) => x.json()).catch(() => null),
            postTurbo('cli-action', { action: 'accounts' }).catch(() => null),
        ]);
        const freshState = await agyFetch(getRouterBase() + '/api/multi-account/state').then((x) => x.json()).catch(() => res);
        if (freshState && freshState.accounts) lastAccState = freshState;
        else if (res && res.accounts) lastAccState = res;
        await fetchCheck(false);
        refBtn.disabled = false;
        showToast(freshState ? `Synced ${freshState.accounts?.length || 0} account(s) & refreshed quotas` : 'Router offline — could not refresh live quotas', freshState ? 'ok' : 'err');
    });
    const smartSwitchBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Smart Switch Best' });
    smartSwitchBtn.addEventListener('click', async () => {
        smartSwitchBtn.disabled = true;
        const switchScope = isSharedScope ? 'both' : getViewTarget();
        const r = await postMultiAccount('smart-switch', { target: switchScope });
        smartSwitchBtn.disabled = false;
        if (!r || !r.ok) {
            showToast(r?.error || 'No healthy account with remaining quota found', 'err');
            return;
        }
        applyAccountSwitchAndNotify(r.email, r, switchScope);
        renderModalBody();
        void fetchCheck(false);
        showToast(`Smart switched to ${getTurboAccountNameByEmail(r.email)}`, 'ok');
    });

    const paidFailBtn = domEl('button', {
        className: allowPaidFailover ? 'tb-btn warn' : 'tb-btn sec',
        type: 'button',
        text: allowPaidFailover ? 'Paid Key Failover: ON' : 'Paid Key Failover: OFF',
    });
    paidFailBtn.addEventListener('click', async () => {
        const nextVal = !allowPaidFailover;
        paidFailBtn.disabled = true;
        const r = await postMultiAccount('failover-policy', { allowPaidKeyFailover: nextVal });
        paidFailBtn.disabled = false;
        if (!r?.ok) {
            showToast(r?.error || 'Could not update paid-key failover setting', 'err');
            return;
        }
        if (lastAccState) {
            lastAccState.policy = { ...(lastAccState.policy || {}), allowPaidKeyFailover: nextVal };
        }
        showToast(nextVal ? 'Failover may now rotate across paid API keys too' : 'Paid/metered API keys excluded from free failover', 'ok');
        renderModalBody();
    });

    let wlUpdating = false;
    async function saveWorkloadDist(patch, okMsg) {
        if (wlUpdating) return;
        wlUpdating = true;
        const nextWl = { imageMode: imageDistMode, claudeMode: claudeDistMode, ...patch };
        let r = await postMultiAccount('failover-policy', { workloadDistribution: nextWl });
        if (!r || !r.ok) {
            r = await postTurbo('failover-policy', { workloadDistribution: nextWl });
        }
        wlUpdating = false;
        if (!r || !r.ok) {
            showToast(r?.error || 'Could not update workload distribution', 'err');
            return;
        }
        if (lastAccState) {
            lastAccState.policy = {
                ...(lastAccState.policy || {}),
                workloadDistribution: r.workloadDistribution || nextWl,
            };
        }
        showToast(okMsg, 'ok');
        renderModalBody();
    }
    const imgOffBtn = domEl('button', {
        className: imageDistMode === 'off' ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: 'Default',
        onclick: () => saveWorkloadDist({ imageMode: 'off' }, 'Image requests now follow active/bound account'),
    });
    const imgRrBtn = domEl('button', {
        className: imageDistMode === 'round_robin' ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: 'Round-Robin',
        onclick: () => saveWorkloadDist({ imageMode: 'round_robin' }, 'Image generation now distributes round-robin across accounts'),
    });
    const claudeOffBtn = domEl('button', {
        className: claudeDistMode === 'off' ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: 'Default',
        onclick: () => saveWorkloadDist({ claudeMode: 'off' }, 'Claude Sonnet/Opus now follow active/bound account'),
    });
    const claudeChatBtn = domEl('button', {
        className: claudeDistMode === 'per_chat' ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: 'Per Chat',
        onclick: () => saveWorkloadDist({ claudeMode: 'per_chat' }, 'New Claude Sonnet/Opus chats now rotate across accounts'),
    });
    const claudeReqBtn = domEl('button', {
        className: claudeDistMode === 'per_request' ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: 'Per Request',
        onclick: () => saveWorkloadDist({ claudeMode: 'per_request' }, 'Every Claude Sonnet/Opus request now rotates across accounts'),
    });

    const primAcc = accList.find((x) => x.is_primary);
    const primEmail = primAcc ? (getTurboAccountDisplayName(primAcc) || '-') : '-';
    const activeAppDisp = getTurboAccountNameByEmail(activeAppEmail) || 'None';
    const activeIdeDisp = getTurboAccountNameByEmail(activeIdeEmail) || 'None';
    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [addGoogleBtn, sharedBtn]),
            domEl('div', {
                text: isSharedScope ? 'Shared Vault (:41999) — switching updates both App & IDE' : 'Separate Mode — assign different accounts to App & IDE',
                style: 'font-size:13.5px;color:var(--tb-muted);',
            }),
        ]),
        domEl('div', { style: 'font-size:12px;color:var(--tb-muted);' }, [
            'Multi-Account Add Account handles Google Cloud Code OAuth only. Manage ',
            domEl('strong', { text: 'Custom Models, OpenAI Codex, and Gemini Key' }),
            ' (including per-provider Chat Title & Utility model settings) inside their own sidebar menus.',
        ]),
        domEl('div', { className: 'tb-kpi-grid' }, [
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:3px;' }, [
                domEl('div', { text: 'Antigravity App Active', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: activeAppDisp, style: 'font-weight:700;font-size:13px;overflow-wrap:anywhere;' }),
                domEl('span', { className: 'tb-badge sel', text: isSharedScope ? 'Shared w/ IDE (:41999)' : 'App Only' }),
            ]),
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:3px;' }, [
                domEl('div', { text: 'Antigravity IDE Active', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: activeIdeDisp, style: 'font-weight:700;font-size:13px;overflow-wrap:anywhere;' }),
                domEl('span', { className: 'tb-badge sel', text: isSharedScope ? 'Shared w/ App (:41999)' : 'IDE Only' }),
            ]),
            domEl('div', { className: 'tb-row', style: 'flex-direction:column;align-items:flex-start;gap:3px;' }, [
                domEl('div', { text: '★ Startup Default (Fallback)', style: 'font-size:11.5px;color:var(--tb-muted);font-weight:500;' }),
                domEl('div', { text: primEmail, style: 'font-weight:700;font-size:13px;overflow-wrap:anywhere;' }),
                domEl('span', { className: 'tb-badge', text: policy === 'smart' ? 'Smart Quota Failover' : 'Strict Manual' }),
            ]),
        ]),
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;' }, [
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [paidFailBtn]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [smartBtn, manBtn, smartSwitchBtn, refBtn]),
        ]),
        domEl('div', { className: 'tb-row', style: 'justify-content:space-between;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                domEl('div', { text: 'Workload Distribution (Cross-Account)', style: 'font-weight:600;font-size:13px;' }),
                domEl('div', { text: 'Spread Image Generation & Claude Sonnet/Opus across eligible Google accounts without affecting chat state.', style: 'font-size:12px;color:var(--tb-muted);' }),
            ]),
            domEl('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;align-items:center;' }, [
                domEl('div', { style: 'display:flex;gap:5px;flex-wrap:wrap;align-items:center;' }, [
                    domEl('span', { text: 'Image Gen:', style: 'font-size:12px;color:var(--tb-muted);font-weight:600;' }),
                    imgOffBtn,
                    imgRrBtn,
                ]),
                domEl('div', { style: 'display:flex;gap:5px;flex-wrap:wrap;align-items:center;' }, [
                    domEl('span', { text: 'Claude (Sonnet/Opus):', style: 'font-size:12px;color:var(--tb-muted);font-weight:600;' }),
                    claudeOffBtn,
                    claudeChatBtn,
                    claudeReqBtn,
                ]),
            ]),
        ]),
    ]));

    accList.forEach((a, idx) => {
        const prov = String(a.provider || 'google_oauth');
        const shownName = getTurboAccountDisplayName(a);
        const emLow = String(a.email || '').toLowerCase();
        const isAppAct = emLow === String(activeAppEmail || '').toLowerCase();
        const isIdeAct = emLow === String(activeIdeEmail || '').toLowerCase();
        const isAct = isAppAct || isIdeAct;
        const isBad = a.license_status === 'verify_required' || a.license_status === 'auth_failed' || a.license_status === 'no_license' || a.license_status === 'tos_violation' || a.license_status === 'google_blocked';
        const badgeClr = isBad || a.rate_limit_error ? 'var(--tb-red)' : (a.license_status === 'exhausted' ? 'var(--tb-amber)' : 'var(--tb-green)');
        const stText = a.rate_limit_error ? `HTTP 429 (${a.rate_limit_error.model || 'quota'})` : (a.license_status || 'healthy').toUpperCase();
        const qSummary = (a.quotas || []).slice(0, 5).map((q) => {
            const p = typeof q.percent === 'number' ? q.percent : Math.round((q.fraction ?? 1) * 100);
            return `${String(q.family || '').toUpperCase()}:${p}%`;
        }).join(' • ');

        const scopeBtns = [];
        if (isSharedScope) {
            const bothAct = isAppAct && isIdeAct;
            const setActBtn = domEl('button', { className: bothAct ? 'tb-btn sec' : 'tb-btn', type: 'button', text: bothAct ? '✓ Active in App & IDE' : 'Use in App & IDE' });
            setActBtn.addEventListener('click', async () => {
                const r = await postMultiAccount('set-active', { email: a.email, target: 'both' });
                if (!r || r.ok === false) { showToast(r?.error || 'Failed to switch account', 'err'); return; }
                if (!r.skipped) applyAccountSwitchAndNotify(a.email, r, 'both');
                renderModalBody();
                void fetchCheck(false);
                showToast(r.skipped ? `Skipped: ${r.reason}` : `Active account locked to ${shownName}`, r.skipped ? 'err' : 'ok');
            });
            scopeBtns.push(setActBtn);
        } else {
            const setAppBtn = domEl('button', { className: isAppAct ? 'tb-btn sec' : 'tb-btn', type: 'button', text: isAppAct ? '✓ App Active' : 'Use in App' });
            setAppBtn.addEventListener('click', async () => {
                const r = await postMultiAccount('set-active', { email: a.email, target: 'app' });
                if (!r || r.ok === false) { showToast(r?.error || 'Failed to set App account', 'err'); return; }
                if (!r.skipped) applyAccountSwitchAndNotify(a.email, r, 'app');
                renderModalBody();
                void fetchCheck(false);
                showToast(r.skipped ? `Skipped: ${r.reason}` : `Antigravity App account set to ${shownName}`, r.skipped ? 'err' : 'ok');
            });
            const setIdeBtn = domEl('button', { className: isIdeAct ? 'tb-btn sec' : 'tb-btn', type: 'button', text: isIdeAct ? '✓ IDE Active' : 'Use in IDE' });
            setIdeBtn.addEventListener('click', async () => {
                const r = await postMultiAccount('set-active', { email: a.email, target: 'ide' });
                if (!r || r.ok === false) { showToast(r?.error || 'Failed to set IDE account', 'err'); return; }
                if (!r.skipped) applyAccountSwitchAndNotify(a.email, r, 'ide');
                renderModalBody();
                void fetchCheck(false);
                showToast(r.skipped ? `Skipped: ${r.reason}` : `Antigravity IDE account set to ${shownName}`, r.skipped ? 'err' : 'ok');
            });
            scopeBtns.push(setAppBtn, setIdeBtn);
        }
        const refOneBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh' });
        refOneBtn.addEventListener('click', async () => {
            refOneBtn.disabled = true;
            refOneBtn.textContent = 'Refreshing...';
            const res = await agyFetch(getRouterBase() + `/api/multi-account/state?refresh=1&wait=1&force=1&email=${encodeURIComponent(a.email)}`).then((x) => x.json()).catch(() => null);
            refOneBtn.disabled = false;
            refOneBtn.textContent = '↻ Refresh';
            if (res && res.accounts) {
                lastAccState = res;
                renderModalBody();
                showToast(`Refreshed ${shownName}`, 'ok');
            } else {
                showToast(`Could not refresh ${shownName}`, 'err');
            }
        });
        const primBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: a.is_primary ? '★ Startup Default' : 'Set ★ Startup Default' });
        primBtn.addEventListener('click', async () => {
            await postMultiAccount('set-primary', { email: a.email });
            await fetchCheck(false);
            showToast(`Set ${shownName} as ★ Startup Default`, 'ok');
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

        const provPill = prov === 'codex_oauth' ? 'CODEX' : (prov === 'gemini_api_key' ? 'GEMINI KEY' : (prov === 'custom_endpoint' ? 'CUSTOM' : (prov === 'openai_api_key' ? 'OPENAI KEY' : 'GOOGLE')));
        const rmBtn = confirmTwiceBtn('acc-rm:' + a.email, 'Remove', 'Confirm Remove?', 'tb-btn sec', async () => {
            const r = await postMultiAccount('remove', { email: a.email });
            if (r?.ok) {
                await fetchCheck(false);
                showToast(`Removed ${shownName}`, 'ok');
            } else {
                showToast(r?.error || 'Remove failed', 'err');
            }
        });
        if (!rmBtn.classList.contains('warn')) rmBtn.style.color = 'var(--tb-red)';

        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'display:flex;flex-direction:column;gap:4px;' }, [
                    domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                        domEl('span', { text: `#${idx + 1}  ${shownName}`, style: `font-weight:700;font-size:13px;${isAct ? 'color:var(--tb-accent);' : ''}` }),
                        prov !== 'google_oauth' ? domEl('span', { className: 'tb-badge', text: provPill + (a.key_suffix ? ` ••••${a.key_suffix}` : '') }) : null,
                        a.paid_metered ? domEl('span', { className: 'tb-badge', text: 'Metered' }) : null,
                        (isSharedScope && isAppAct && isIdeAct) ? domEl('span', { className: 'tb-badge sel', text: '✓ Active in App & IDE (Shared)' }) : null,
                        (!isSharedScope && isAppAct) ? domEl('span', { className: 'tb-badge sel', text: '✓ App Active' }) : null,
                        (!isSharedScope && isIdeAct) ? domEl('span', { className: 'tb-badge sel', text: '✓ IDE Active' }) : null,
                        (!isAppAct && !isIdeAct) ? domEl('span', { className: 'tb-badge', text: 'App & IDE Pool' }) : null,
                        a.is_primary ? domEl('span', { className: 'tb-badge', text: '★ Startup Default' }) : null,
                    ]),
                    domEl('div', { text: `${a.tier_type || a.tier || a.plan || provPill} • ${qSummary || (prov !== 'google_oauth' ? `${(a.available_models || []).length || 'Dynamic'} model(s)` : 'No quota telemetry yet')}`, style: 'font-size:12.5px;color:var(--tb-muted);' }),
                ]),
                domEl('span', { className: 'tb-badge', text: stText, style: `color:${badgeClr};` }),
            ]),
            (a.license_message || a.rate_limit_error?.message) ? domEl('div', { text: a.rate_limit_error?.message || a.license_message, style: 'font-size:12.5px;color:var(--tb-red);' }) : null,
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;' }, [...scopeBtns, (prov === 'google_oauth' || prov === 'codex_oauth') ? refOneBtn : null, prov === 'google_oauth' ? primBtn : null, upBtn, dnBtn, rmBtn]),
        ]));
    });
}

async function loadCustomModelsData() {
    try {
        const res = await agyFetch(getRouterBase() + '/api/turbo/custom-models').then((r) => r.json());
        if (res && res.ok) {
            customModelsData = res;
            renderModalBody();
        }
    } catch (_) {}
}

function isTargetPatchActive(turboState, target, patchId) {
    const list = (target === 'ide' ? turboState?.patches?.ide : turboState?.patches?.app) || [];
    const entry = list.find((p) => p?.id === patchId);
    return Boolean(entry && entry.installed);
}

function renderAddonPatchGuard(turboState, patchId, addonLabel, nodes) {
    const target = getViewTarget();
    const selectorOn = isTargetPatchActive(turboState, target, 'selector');
    const addonOn = isTargetPatchActive(turboState, target, patchId);
    if (addonOn) return true;
    const busy = Boolean(busyPatchMap[`${target}:${patchId}`] || busyPatchMap[`${target}:selector`]);
    const step1 = selectorOn ? 'Step 1: Multi-Account & Router (Active ✓)' : 'Step 1: Multi-Account & Router (Base — Not Installed)';
    const step2 = `Step 2: ${addonLabel} (Add-on — Inactive on ${target.toUpperCase()})`;
    const enableBtn = domEl('button', {
        className: 'tb-btn',
        type: 'button',
        disabled: busy,
        text: busy ? 'Installing...' : (selectorOn ? `Enable ${addonLabel} (${target.toUpperCase()})` : `Enable Multi-Account + ${addonLabel}`),
    });
    enableBtn.addEventListener('click', async () => {
        busyPatchMap[`${target}:${patchId}`] = true;
        renderModalBody();
        const res = await postTurbo('patch-single', { target, patchId, action: 'patch' });
        delete busyPatchMap[`${target}:${patchId}`];
        if (res?.ok && res.patches && lastTurboState) lastTurboState.patches = res.patches;
        const added = Array.isArray(res?.autoAddedPrereqs) && res.autoAddedPrereqs.length
            ? `Installed Multi-Account prerequisite + ${addonLabel}`
            : `Enabled ${addonLabel}`;
        showToast(res?.ok ? added : (res?.error || 'Patch failed'), res?.ok ? 'ok' : 'err');
        await fetchCheck(true);
        void loadCustomModelsData();
    });
    nodes.push(domEl('div', { className: 'tb-card', style: 'border-color:rgba(245,158,11,0.45);background:rgba(245,158,11,0.08);' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                domEl('div', { text: `${addonLabel} Patch Inactive on ${target.toUpperCase()}`, style: 'font-weight:700;color:var(--tb-amber);' }),
                domEl('div', { text: `${step1}  •  ${step2}`, style: 'font-size:12.5px;color:var(--tb-muted);margin-top:3px;' }),
            ]),
            enableBtn,
        ]),
    ]));
    return false;
}

function buildUtilityRuleSection({ targetKind, targetKey, defaultAccountId = '', title = 'Chat Title & Utility Model', subtitle = '', inline = false }) {
    const bgRouting = lastAccState?.policy?.backgroundModelRouting || { mode: 'google', modelId: '', accountId: '', byProvider: {}, byAccount: {} };
    const accList = Array.isArray(lastAccState?.accounts) ? lastAccState.accounts : [];
    const normKey = targetKind === 'account' ? String(targetKey || '').trim().toLowerCase() : String(targetKey || '').trim();
    const stored = targetKind === 'account'
        ? (bgRouting.byAccount && bgRouting.byAccount[normKey])
        : (bgRouting.byProvider && bgRouting.byProvider[normKey]);
    const draftKey = `${targetKind}:${normKey}`;
    const curRule = {
        mode: (stored?.mode && stored.mode !== 'inherit') ? stored.mode : 'google',
        accountId: stored?.accountId || '',
        modelId: Object.prototype.hasOwnProperty.call(utilityCustomDrafts, draftKey)
            ? utilityCustomDrafts[draftKey]
            : (stored?.modelId || ''),
    };
    const modeOpts = [
        ['google', 'Google OAuth (Auto Free first)'],
        ['custom', targetKind === 'account' ? 'This Provider / Specific Model' : 'Specific Account & Model'],
        ['active', 'Same Active Account (No Reroute)'],
    ];
    const modeSel = domEl('select', { className: 'tb-input', style: 'min-width:0;max-width:100%;flex:1 1 190px;' },
        modeOpts.map(([v, t]) => domEl('option', { value: v, text: t }))
    );
    modeSel.value = curRule.mode;
    const accSel = domEl('select', { className: 'tb-input', style: 'min-width:0;max-width:100%;flex:1 1 170px;' });
    const modSel = domEl('select', { className: 'tb-input', style: 'min-width:0;max-width:100%;flex:1 1 170px;' });
    const customIn = domEl('input', {
        className: 'tb-input',
        style: 'min-width:0;max-width:100%;flex:1 1 160px;',
        value: curRule.modelId || '',
        placeholder: 'Model slug (e.g. gemini-2.5-flash-lite)',
        attrs: { 'data-tb-focus': `util-custom-${draftKey}` },
    });
    customIn.addEventListener('input', () => { utilityCustomDrafts[draftKey] = customIn.value; });

    const getModelsForAcc = (accId, mVal) => {
        if (mVal === 'google') {
            return ['gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen-sonar'];
        }
        const lowAcc = String(accId || '').toLowerCase();
        const liveEp = Array.isArray(customModelsData?.endpoints)
            ? customModelsData.endpoints.find((ep) => String(ep.email || '').toLowerCase() === lowAcc)
            : null;
        const target = liveEp || accList.find((a) => String(a.email || '').toLowerCase() === lowAcc);
        if (!target) return ['gemini-2.5-flash-lite', 'gpt-6-luna', 'gpt-6.3-astra'];
        const prov = String(target.provider || (liveEp ? 'custom_endpoint' : 'google_oauth'));
        if (prov === 'google_oauth') return ['gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
        if (prov === 'custom_endpoint' && Array.isArray(target.discovered_models) && target.discovered_models.length) {
            return target.discovered_models.filter((m) => m && m.id && m.enabled !== false).map((m) => m.id);
        }
        if (Array.isArray(target.available_models) && target.available_models.length) return target.available_models;
        if (prov === 'codex_oauth') return ['gpt-6-luna', 'gpt-6.3-astra', 'gpt-5.6-luna'];
        if (prov === 'gemini_api_key') return ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash-lite'];
        return [];
    };

    const populate = () => {
        const mVal = modeSel.value;
        const showPickers = mVal === 'google' || mVal === 'custom';
        accSel.style.display = showPickers ? '' : 'none';
        modSel.style.display = showPickers ? '' : 'none';
        if (!showPickers) { customIn.style.display = 'none'; return; }
        const accOpts = mVal === 'google'
            ? [['', 'Account: Auto Google (Free first)'], ...accList.filter((a) => (a.provider || 'google_oauth') === 'google_oauth').map((a) => [a.email, a.display_email || a.email])]
            : [['', 'Account: Same Active Account'], ...accList.map((a) => [a.email, `${a.display_email || a.label || a.email} (${a.provider || 'google'})`])];
        accSel.replaceChildren(...accOpts.map(([v, t]) => domEl('option', { value: v, text: t })));
        let wantedAcc = curRule.accountId || '';
        if (mVal === 'custom' && !wantedAcc && defaultAccountId) wantedAcc = defaultAccountId;
        accSel.value = accOpts.some(([v]) => v === wantedAcc) ? wantedAcc : '';

        const models = getModelsForAcc(accSel.value, mVal);
        let curModVal = customIn.value.trim();
        if (mVal === 'custom' && !curModVal && models.length) {
            curModVal = models[0];
            customIn.value = curModVal;
        }
        const mOpts = [
            ...(mVal === 'google' ? [['', 'Model: Auto (gemini-2.5-flash-lite)']] : []),
            ...models.map((id) => [id, id]),
            ['__custom__', 'Custom slug...'],
        ];
        modSel.replaceChildren(...mOpts.map(([v, t]) => domEl('option', { value: v, text: t })));
        if (!curModVal && mVal === 'google') {
            modSel.value = '';
            customIn.style.display = 'none';
        } else if (models.includes(curModVal)) {
            modSel.value = curModVal;
            customIn.style.display = 'none';
        } else {
            modSel.value = '__custom__';
            customIn.style.display = '';
        }
    };
    populate();

    const persist = (nextRule, msg) => {
        bgPersistChain = bgPersistChain.then(async () => {
            const latestBg = (lastAccState?.policy && lastAccState.policy.backgroundModelRouting) || bgRouting;
            const nextBg = {
                mode: latestBg.mode || 'google',
                accountId: latestBg.accountId || '',
                modelId: latestBg.modelId || '',
                byProvider: { ...(latestBg.byProvider || {}) },
                byAccount: { ...(latestBg.byAccount || {}) },
            };
            if (targetKind === 'account') nextBg.byAccount[normKey] = nextRule;
            else nextBg.byProvider[normKey] = nextRule;
            const r = await postMultiAccount('failover-policy', { backgroundModelRouting: nextBg });
            if (r?.ok && lastAccState) {
                lastAccState.policy = { ...(lastAccState.policy || {}), backgroundModelRouting: r.backgroundModelRouting || nextBg };
            }
            if (msg) showToast(msg, r?.ok ? 'ok' : 'err');
        });
        return bgPersistChain;
    };

    modeSel.addEventListener('change', async () => {
        curRule.mode = modeSel.value;
        if (modeSel.value === 'active') {
            curRule.accountId = '';
            curRule.modelId = '';
            customIn.value = '';
            populate();
            await persist({ mode: 'active', accountId: '', modelId: '' }, `Saved ${title}: active`);
            return;
        }
        if (modeSel.value === 'custom' && !curRule.accountId && defaultAccountId) curRule.accountId = defaultAccountId;
        if (modeSel.value === 'google') {
            if (!accList.some((a) => (a.provider || 'google_oauth') === 'google_oauth' && a.email === curRule.accountId)) curRule.accountId = '';
            if (!customIn.value.trim().toLowerCase().startsWith('gemini-')) customIn.value = '';
        }
        populate();
        await persist({ mode: modeSel.value, accountId: accSel.value, modelId: customIn.value.trim() }, `Saved ${title}: ${modeSel.value}`);
    });
    accSel.addEventListener('change', async () => {
        curRule.accountId = accSel.value;
        const avail = getModelsForAcc(accSel.value, modeSel.value);
        if (modeSel.value === 'custom' && avail.length && !avail.includes(customIn.value.trim())) customIn.value = avail[0];
        curRule.modelId = customIn.value.trim();
        populate();
        await persist({ mode: modeSel.value, accountId: accSel.value, modelId: curRule.modelId }, `Updated title utility account (${accSel.value || 'Auto'})`);
    });
    modSel.addEventListener('change', async () => {
        if (modSel.value === '__custom__') { customIn.style.display = ''; customIn.focus(); return; }
        customIn.value = modSel.value;
        customIn.style.display = 'none';
        curRule.modelId = modSel.value;
        await persist({ mode: modeSel.value, accountId: accSel.value, modelId: modSel.value }, `Saved title utility model: ${modSel.value || 'Auto'}`);
    });
    customIn.addEventListener('change', async () => {
        curRule.modelId = customIn.value.trim();
        utilityCustomDrafts[draftKey] = curRule.modelId;
        await persist({ mode: modeSel.value, accountId: accSel.value, modelId: curRule.modelId }, `Saved title utility model: ${curRule.modelId || 'Auto'}`);
    });

    const innerNodes = [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('span', { text: title, style: inline ? 'font-size:12.5px;font-weight:700;' : 'font-size:13.5px;font-weight:700;' }),
            subtitle ? domEl('span', { text: subtitle, style: 'font-size:11.5px;color:var(--tb-muted);' }) : null,
        ]),
        domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [modeSel, accSel, modSel, customIn]),
    ];
    if (inline) {
        return domEl('div', { style: 'border-top:1px solid var(--tb-border);padding-top:8px;margin-top:4px;display:flex;flex-direction:column;gap:6px;' }, innerNodes);
    }
    return domEl('div', { className: 'tb-card' }, innerNodes);
}
