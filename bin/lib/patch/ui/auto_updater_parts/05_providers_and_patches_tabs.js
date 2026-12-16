function renderCodexTab(turboState, nodes) {
    const active = renderAddonPatchGuard(turboState, 'codex', 'OpenAI Codex (ChatGPT OAuth)', nodes);
    const isSharedCodex = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const codexSwitchTgt = isSharedCodex ? 'both' : getViewTarget();
    const startCodexLoginPoll = (sessionId) => {
        stopCodexOAuthPoll();
        let ticks = 0;
        codexOAuthPollTimer = setInterval(async () => {
            if (document.hidden) return;
            ticks += 1;
            if (!codexOAuthSession || codexOAuthSession.sessionId !== sessionId || ticks > 180) { stopCodexOAuthPoll(); return; }
            const st = await getMultiAccount(`codex-login-status?sessionId=${encodeURIComponent(sessionId)}`);
            if (!st?.ok) return;
            if (st.status === 'success') {
                stopCodexOAuthPoll();
                codexOAuthSession = null;
                codexCbDraft = '';
                if (st.email) applyAccountSwitchAndNotify(st.email, st, codexSwitchTgt);
                await fetchCheck(true);
                const addedName = st.account ? getTurboAccountDisplayName(st.account) : (getTurboAccountNameByEmail(st.email) || 'ready');
                showToast(`Added Codex account: ${addedName}`, 'ok');
            } else if (st.status === 'error' || st.status === 'expired') {
                stopCodexOAuthPoll();
                codexOAuthSession = null;
                codexCbDraft = '';
                renderModalBody();
                showToast(st.error || 'Codex login expired', 'err');
            }
        }, 1500);
    };

    const cLoginBtn = domEl('button', {
        className: 'tb-btn',
        type: 'button',
        disabled: !active,
        text: codexOAuthSession ? 'Restart ChatGPT OAuth' : 'Sign in with ChatGPT (Codex OAuth)',
    });
    cLoginBtn.addEventListener('click', async () => {
        cLoginBtn.disabled = true;
        const r = await postMultiAccount('codex-login', { activate: true, target: codexSwitchTgt, copyUrl: true });
        cLoginBtn.disabled = false;
        if (r?.ok && r.sessionId) {
            codexOAuthSession = r;
            startCodexLoginPoll(r.sessionId);
            renderModalBody();
            showToast(r.clipboardCopied ? 'ChatGPT login opened & link copied' : 'Complete ChatGPT login in browser', 'ok');
        } else if (r?.ok) {
            codexCbDraft = '';
            if (r.account?.email) applyAccountSwitchAndNotify(r.account.email, r, codexSwitchTgt);
            await fetchCheck(true);
            showToast(`Added Codex account: ${getTurboAccountDisplayName(r.account) || 'ready'}`, 'ok');
        } else {
            showToast(r?.error || 'Codex login failed', 'err');
        }
    });
    const cImpBtn = domEl('button', { className: 'tb-btn sec', type: 'button', disabled: !active, text: 'Import ~/.codex/auth.json' });
    cImpBtn.addEventListener('click', async () => {
        cImpBtn.disabled = true;
        const r = await postMultiAccount('codex-import-cli', { activate: true, target: codexSwitchTgt });
        cImpBtn.disabled = false;
        if (r?.ok) {
            stopCodexOAuthPoll();
            codexOAuthSession = null;
            codexCbDraft = '';
            if (r.account?.email) applyAccountSwitchAndNotify(r.account.email, r, codexSwitchTgt);
            await fetchCheck(true);
            showToast(`Imported Codex CLI account: ${getTurboAccountDisplayName(r.account) || 'ready'}`, 'ok');
        } else {
            showToast(r?.error || 'Could not import ~/.codex/auth.json', 'err');
        }
    });

    const cardNodes = [
        domEl('div', { text: 'OpenAI Codex (ChatGPT Subscription OAuth)', style: 'font-weight:700;font-size:13.5px;' }),
        domEl('div', { text: 'Connect ChatGPT Plus/Pro/Free OAuth accounts on localhost:1455 or import ~/.codex/auth.json with automatic 5h/weekly quota tracking.', style: 'font-size:11.5px;color:var(--tb-muted);' }),
        domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [cLoginBtn, cImpBtn]),
    ];
    if (codexOAuthSession) {
        const cbIn = domEl('input', { className: 'tb-input', value: codexCbDraft, style: 'flex:1 1 200px;min-width:0;max-width:100%;font-family:monospace;font-size:12px;', placeholder: `Paste http://localhost:${codexOAuthSession.redirectPort || 1455}/auth/callback?code=...&state=...`, attrs: { 'data-tb-focus': 'codex-cb-in' } });
        cbIn.addEventListener('input', () => { codexCbDraft = cbIn.value; });
        const cbOpenBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Open URL' });
        cbOpenBtn.addEventListener('click', async () => {
            if (isRemoteServerBrowser) {
                try { window.open(codexOAuthSession.authUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
                return;
            }
            const r = await postTurbo('open-url', { url: codexOAuthSession.authUrl });
            if (r?.ok) {
                showToast('Opened sign-in page in browser', 'ok');
                return;
            }
            try { window.open(codexOAuthSession.authUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
            showToast(r?.error || 'Could not open browser URL', 'err');
        });
        const cbCopyBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Copy Link' });
        cbCopyBtn.addEventListener('click', async () => {
            const copyFn = window.__AntigravitySuiteUICommon?.copyTextSafe;
            const ok = copyFn ? await copyFn(codexOAuthSession.authUrl) : await navigator.clipboard?.writeText(codexOAuthSession.authUrl).then(() => true).catch(() => false);
            if (ok) showToast('Copied', 'ok');
        });
        const cbDoneBtn = domEl('button', { className: 'tb-btn', type: 'button', text: 'Complete Sign-In' });
        cbDoneBtn.addEventListener('click', async () => {
            const val = cbIn.value.trim();
            if (!val || cbDoneBtn.disabled) return;
            cbDoneBtn.disabled = true;
            const cr = await postMultiAccount('codex-login-complete', { sessionId: codexOAuthSession.sessionId, callbackInput: val, activate: true, target: codexSwitchTgt });
            cbDoneBtn.disabled = false;
            if (cr?.ok) {
                stopCodexOAuthPoll();
                codexOAuthSession = null;
                codexCbDraft = '';
                const addedEm = cr.email || cr.account?.email || '';
                if (addedEm) applyAccountSwitchAndNotify(addedEm, cr, codexSwitchTgt);
                await fetchCheck(true);
                showToast('Added Codex account', 'ok');
            }
            else showToast(cr?.error || 'Verification failed', 'err');
        });
        cardNodes.push(domEl('div', { style: 'display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;border:1px solid var(--tb-border);' }, [
            domEl('div', { text: `Waiting for ChatGPT callback on localhost:${codexOAuthSession.redirectPort || 1455}...`, style: 'font-size:12.5px;color:var(--tb-accent);font-weight:600;' }),
            domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [cbOpenBtn, cbCopyBtn]),
            domEl('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;' }, [cbIn, cbDoneBtn]),
        ]));
    }
    nodes.push(domEl('div', { className: 'tb-card' }, cardNodes));
    nodes.push(buildUtilityRuleSection({
        targetKind: 'provider',
        targetKey: 'codex_oauth',
        title: 'Codex Chat Title & Utility Model',
        subtitle: 'Used for chat naming, summaries & helper calls while Codex is active',
    }));

    const codexAccounts = (lastAccState?.accounts || []).filter((a) => String(a?.provider || '') === 'codex_oauth');
    const actDefault = getActiveEmailForView().toLowerCase();
    const isSharedScope = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const switchTgt = isSharedScope ? 'both' : getViewTarget();
    for (const a of codexAccounts) {
        const dispName = getTurboAccountDisplayName(a);
        const isAct = String(a.email || '').toLowerCase() === actDefault;
        const qStr = (a.quotas || []).map((q) => `${q.window || q.family}:${Math.round(q.percent ?? (q.fraction * 100))}%`).join(' • ') || 'No quota synced yet';
        const useBtn = domEl('button', { className: isAct ? 'tb-btn sec' : 'tb-btn', type: 'button', disabled: !active, text: isAct ? '✓ Active' : 'Use in App/IDE' });
        useBtn.addEventListener('click', async () => {
            const r = await postMultiAccount('set-active', { email: a.email, target: switchTgt });
            if (!r?.ok || r.skipped) { showToast(r?.reason || r?.error || 'Could not switch account', 'err'); return; }
            applyAccountSwitchAndNotify(a.email, r, switchTgt);
            await fetchCheck(false);
            showToast(`Switched to ${dispName}`, 'ok');
        });
        const refBtn = domEl('button', { className: 'tb-btn sec', type: 'button', disabled: !active, text: '↻ Refresh' });
        refBtn.addEventListener('click', async () => { await agyFetch(getRouterBase() + `/api/multi-account/state?refresh=1&wait=1&force=1&email=${encodeURIComponent(a.email)}`); await fetchCheck(false); showToast('Refreshed Codex quota', 'ok'); });
        const rmBtn = confirmTwiceBtn('codex-rm:' + a.email, 'Log Out', 'Confirm Log Out?', 'tb-btn sec', async () => {
            const rr = await postMultiAccount('remove', { email: a.email });
            if (rr?.ok) { await fetchCheck(false); showToast(`Removed ${dispName}`, 'ok'); }
            else showToast(rr?.error || 'Log out failed', 'err');
        });
        if (!rmBtn.classList.contains('warn')) rmBtn.style.color = 'var(--tb-red)';
        const ctxCtrl = buildContextWindowControl({
            value: a.context_window || 0,
            defaultLabel: 'Model Default (272K/500K)',
            presets: [0, 128000, 200000, 272000, 400000, 500000, 1000000],
            compact: true,
            title: 'Context window for this Codex account',
            onSave: async (v) => {
                const rr = await postMultiAccount('provider-context', { email: a.email, contextWindow: v });
                if (rr?.ok) {
                    if (isAct) {
                        try { window.__antigravityRefreshModels?.({ email: a.email, force: true }); } catch (_) {}
                    }
                    await fetchCheck(false);
                    showToast(`Codex context set to ${v ? formatContextTokensLabel(v) : 'Model Default'}`, 'ok');
                } else {
                    showToast(rr?.error || 'Could not update Codex context', 'err');
                }
            },
        });
        const sumSel = domEl('select', { className: 'tb-input', style: 'padding:2px 6px;font-size:11.5px;height:26px;', title: 'Reasoning detail shown in Thought blocks' }, [
            domEl('option', { value: 'detailed', text: 'Detailed Thinking (Default)' }),
            domEl('option', { value: 'auto', text: 'Concise / Auto' }),
        ]);
        sumSel.value = (a.reasoning_summary === 'auto' || a.reasoning_summary === 'concise') ? 'auto' : 'detailed';
        sumSel.addEventListener('change', async () => {
            const rr = await postMultiAccount('provider-context', { email: a.email, reasoningSummary: sumSel.value });
            if (rr?.ok) {
                await fetchCheck(false);
                showToast(`Codex thinking summary: ${sumSel.value}`, 'ok');
            } else {
                showToast(rr?.error || 'Could not update Codex reasoning mode', 'err');
            }
        });
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'flex:1 1 200px;min-width:0;max-width:100%;' }, [
                    domEl('div', { text: a.display_email || a.label || a.email, style: 'font-weight:700;font-size:13px;overflow-wrap:anywhere;' }),
                    domEl('div', { text: `${a.plan || 'ChatGPT Codex'}  •  ${qStr}`, style: 'font-size:11.5px;color:var(--tb-muted);margin-top:2px;' }),
                    domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;' }, [
                        domEl('span', { text: 'Context:', style: 'font-size:11.5px;color:var(--tb-muted);' }),
                        ctxCtrl,
                        domEl('span', { text: 'Thinking:', style: 'font-size:11.5px;color:var(--tb-muted);margin-left:4px;' }),
                        sumSel,
                    ]),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [useBtn, refBtn, rmBtn]),
            ]),
        ]));
    }
}

function renderGeminiKeyTab(turboState, nodes) {
    const active = renderAddonPatchGuard(turboState, 'gemini_key', 'Gemini API Key (BYOK)', nodes);
    if (active && nativeByokStatus === null) {
        void agyFetch(getRouterBase() + '/api/multi-account/native-gemini-key').then((x) => x.json()).then((st) => {
            nativeByokStatus = st;
            renderModalBody();
        }).catch(() => {});
    }
    const lblIn = domEl('input', { className: 'tb-input', value: gemDraftLabel, style: 'min-width:0;flex:1 1 160px;max-width:100%;', placeholder: 'Label (e.g. Work Gemini Key)', attrs: { 'data-tb-focus': 'gem-label-in' } });
    const keyIn = domEl('input', { className: 'tb-input', type: 'password', value: gemDraftKey, style: 'min-width:0;flex:2 1 200px;max-width:100%;', placeholder: 'Gemini API Key (AIza... / AQ...)', attrs: { 'data-tb-focus': 'gem-key-in' } });
    const baseIn = domEl('input', { className: 'tb-input', value: gemDraftBase, style: 'min-width:0;flex:1 1 180px;max-width:100%;', placeholder: 'Optional Base URL (default Google)', attrs: { 'data-tb-focus': 'gem-base-in' } });
    const gemCtxIn = buildContextWindowControl({
        value: gemDraftContextWindow || 0,
        defaultLabel: 'Model Default (1M)',
        presets: [0, 128000, 200000, 256000, 500000, 1000000],
        compact: true,
        title: 'Context window cap for this Gemini Key',
        onSave: (v) => { gemDraftContextWindow = v; },
    });
    const paidChk = domEl('input', { type: 'checkbox', checked: gemDraftPaid });
    const actChk = domEl('input', { type: 'checkbox', checked: gemDraftActivate });
    lblIn.addEventListener('input', () => { gemDraftLabel = lblIn.value; });
    keyIn.addEventListener('input', () => { gemDraftKey = keyIn.value; });
    baseIn.addEventListener('input', () => { gemDraftBase = baseIn.value; });
    paidChk.addEventListener('change', () => { gemDraftPaid = paidChk.checked; });
    actChk.addEventListener('change', () => { gemDraftActivate = actChk.checked; });
    const saveBtn = domEl('button', { className: 'tb-btn', type: 'button', disabled: !active, text: 'Verify & Save Gemini Key' });
    saveBtn.addEventListener('click', async () => {
        const kVal = keyIn.value.trim();
        if (!kVal) { showToast('Enter Gemini API key first.', 'err'); return; }
        saveBtn.disabled = true;
        const isSharedGem = (typeof lastAccState?.shared_app_ide === 'boolean')
            ? lastAccState.shared_app_ide
            : (lastAccState?.bindings?.__shared_app_ide !== false);
        const gemSwitchTgt = isSharedGem ? 'both' : getViewTarget();
        const r = await postMultiAccount('add-provider', {
            provider: 'gemini_api_key',
            label: lblIn.value.trim(),
            apiKey: kVal,
            baseUrl: baseIn.value.trim(),
            paidMetered: paidChk.checked,
            contextWindow: Number(gemDraftContextWindow || 0),
            activate: actChk.checked,
            target: gemSwitchTgt,
            validate: true,
        });
        saveBtn.disabled = false;
        if (r?.ok) {
            gemDraftLabel = ''; gemDraftKey = ''; gemDraftBase = ''; gemDraftPaid = false; gemDraftContextWindow = 0;
            lblIn.value = ''; keyIn.value = ''; baseIn.value = '';
            if (actChk.checked && r.account?.email) applyAccountSwitchAndNotify(r.account.email, r, gemSwitchTgt);
            await fetchCheck(true);
            showToast(`Verified & saved Gemini Key (${r.account?.display_email || r.account?.email || 'ready'})`, 'ok');
        } else {
            showToast(r?.error || 'Could not verify Gemini key', 'err');
        }
    });
    const byokBar = nativeByokStatus ? domEl('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12.5px;color:var(--tb-muted);' }, [
        domEl('span', { text: nativeByokStatus.supported ? (nativeByokStatus.configured ? `Native LS BYOK: Active (${nativeByokStatus.maskedKey || 'configured'})` : 'Native LS BYOK: Off (Cloud Code OAuth)') : 'Native LS BYOK: Router v1beta Mode' }),
        nativeByokStatus.configured ? (() => {
            const cb = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Clear Native LS Key' });
            cb.addEventListener('click', async () => {
                const r = await postMultiAccount('native-gemini-key', { action: 'clear' });
                nativeByokStatus = { supported: r?.supported, configured: false, maskedKey: '' };
                renderModalBody();
                showToast(r?.ok ? 'Cleared Native LS Gemini Key' : (r?.error || 'Failed'), r?.ok ? 'ok' : 'err');
            });
            return cb;
        })() : null,
    ]) : null;

    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { text: 'Gemini Developer API Key (Native BYOK)', style: 'font-weight:700;font-size:13.5px;' }),
        domEl('div', { text: 'Add Google AI Studio / Gemini Developer API keys, verify live model access, and configure Native Language Server BYOK sync.', style: 'font-size:11.5px;color:var(--tb-muted);' }),
        domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [lblIn, keyIn, baseIn]),
        domEl('div', { style: 'display:flex;gap:14px;flex-wrap:wrap;align-items:center;' }, [
            domEl('label', { style: 'display:inline-flex;gap:6px;align-items:center;font-size:12.5px;cursor:pointer;' }, [paidChk, 'Metered/Paid Key']),
            domEl('label', { style: 'display:inline-flex;gap:6px;align-items:center;font-size:12.5px;cursor:pointer;' }, [actChk, 'Activate in Chat']),
            domEl('span', { style: 'display:inline-flex;gap:6px;align-items:center;font-size:12.5px;' }, ['Context:', gemCtxIn]),
            saveBtn,
        ]),
        byokBar,
    ]));
    nodes.push(buildUtilityRuleSection({
        targetKind: 'provider',
        targetKey: 'gemini_api_key',
        title: 'Gemini Keys Chat Title & Utility Model',
        subtitle: 'Used for chat naming, summaries & helper calls while Gemini Key is active',
    }));

    const gemAccounts = (lastAccState?.accounts || []).filter((a) => String(a?.provider || '') === 'gemini_api_key');
    const actDefault = getActiveEmailForView().toLowerCase();
    const isSharedScope = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const switchTgt = isSharedScope ? 'both' : getViewTarget();
    for (const a of gemAccounts) {
        const isAct = String(a.email || '').toLowerCase() === actDefault;
        const useBtn = domEl('button', { className: isAct ? 'tb-btn sec' : 'tb-btn', type: 'button', disabled: !active, text: isAct ? '✓ Active' : 'Use in App/IDE' });
        useBtn.addEventListener('click', async () => {
            const r = await postMultiAccount('set-active', { email: a.email, target: switchTgt });
            if (!r?.ok || r.skipped) { showToast(r?.reason || r?.error || 'Could not switch account', 'err'); return; }
            applyAccountSwitchAndNotify(a.email, r, switchTgt);
            await fetchCheck(false);
            showToast(`Switched to ${a.display_email || a.email}`, 'ok');
        });
        const rmBtn = confirmTwiceBtn('gem-rm:' + a.email, 'Remove', 'Confirm Remove?', 'tb-btn sec', async () => {
            const rr = await postMultiAccount('remove', { email: a.email });
            if (rr?.ok) { await fetchCheck(false); showToast(`Removed ${a.display_email || a.email}`, 'ok'); }
            else showToast(rr?.error || 'Remove failed', 'err');
        });
        if (!rmBtn.classList.contains('warn')) rmBtn.style.color = 'var(--tb-red)';
        const keyCtxCtrl = buildContextWindowControl({
            value: a.context_window || 0,
            defaultLabel: 'Model Default (1M)',
            presets: [0, 128000, 200000, 256000, 500000, 1000000],
            compact: true,
            title: 'Context window cap for this Gemini API key',
            onSave: async (v) => {
                const rr = await postMultiAccount('provider-context', { email: a.email, contextWindow: v });
                if (rr?.ok) {
                    if (isAct) {
                        try { window.__antigravityRefreshModels?.({ email: a.email, force: true }); } catch (_) {}
                    }
                    await fetchCheck(false);
                    showToast(`Gemini Key context set to ${v ? formatContextTokensLabel(v) : 'Model Default'}`, 'ok');
                } else {
                    showToast(rr?.error || 'Could not update Gemini Key context', 'err');
                }
            },
        });
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'flex:1 1 240px;min-width:200px;' }, [
                    domEl('div', { text: `${a.display_email || a.label || a.email}${a.key_suffix ? ` (••••${a.key_suffix})` : ''}`, style: 'font-weight:700;font-size:13px;' }),
                    domEl('div', { text: `${(a.available_models || []).length || a.model_count || 0} Gemini models  •  ${a.paid_metered ? 'Paid/Metered' : 'Free Tier'}`, style: 'font-size:11.5px;color:var(--tb-muted);margin-top:2px;' }),
                    domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:6px;' }, [
                        domEl('span', { text: 'Context:', style: 'font-size:11.5px;color:var(--tb-muted);' }),
                        keyCtxCtrl,
                    ]),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [useBtn, rmBtn]),
            ]),
        ]));
    }
}

function renderPatchesAndUpdatesTab(info, turboState, nodes) {
    const target = getViewTarget();
    const st = info?.status || {};
    const upds = turboState?.updaters || {};
    const curUpd = target === 'ide' ? (upds.ide || info) : (upds.app || info);

    const checkBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Check Updates Now' });
    checkBtn.addEventListener('click', async () => {
        checkBtn.disabled = true;
        delete cachedReleasesByTarget.app;
        delete cachedReleasesByTarget.ide;
        await fetchCheck(true);
        checkBtn.disabled = false;
        showToast('Updated release & patch status for App & IDE', 'ok');
    });
    const appSt = getTargetStatus('app');
    const ideSt = getTargetStatus('ide');
    const updAppBtn = domEl('button', {
        className: upds.app?.updateAvailable ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: upds.app?.updateAvailable ? `Update APP -> v${upds.app.latestVersion}` : (turboState?.app?.installed === false ? 'Install APP' : 'Update APP Latest'),
        disabled: Boolean(appSt.updating),
    });
    updAppBtn.addEventListener('click', () => void triggerApply('full', { target: 'app', force: false }));
    const updIdeBtn = domEl('button', {
        className: upds.ide?.updateAvailable ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        text: upds.ide?.updateAvailable ? `Update IDE -> v${upds.ide.latestVersion}` : (turboState?.ide?.installed === false ? 'Install IDE' : 'Update IDE Latest'),
        disabled: Boolean(ideSt.updating),
    });
    updIdeBtn.addEventListener('click', () => void triggerApply('full', { target: 'ide', force: false }));
    const turboMeta = turboState?.turbo || {};
    const suSt = getSelfUpdateStatus();
    const suBusy = Boolean(suSt?.updating || serverReconnectState?.active);
    const selfBtn = domEl('button', {
        className: turboMeta.updateAvailable ? 'tb-btn' : 'tb-btn sec',
        type: 'button',
        disabled: suBusy,
        text: suSt?.updating
            ? `Updating Turbo (${Math.max(4, Number(suSt.progress || 5))}%)`
            : (turboMeta.updateAvailable ? `Update Turbo -> v${turboMeta.latestVersion} & Restart` : 'Self-Update & Restart Turbo'),
    });
    selfBtn.addEventListener('click', () => {
        void triggerTurboSelfUpdate({ force: !turboMeta.updateAvailable, restart: true, patchInstalled: true });
    });
    const srvRestartBtn = confirmTwiceBtn('patches_daemon_restart', 'Restart Server', 'Confirm Server Restart', 'tb-btn sec', () => triggerDaemonRestart());
    if (suBusy) srvRestartBtn.disabled = true;

    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('div', {}, [
                domEl('div', { text: `App: v${upds.app?.currentVersion || '?'} (Latest v${upds.app?.latestVersion || '?'})  •  IDE: v${upds.ide?.currentVersion || '?'} (Latest v${upds.ide?.latestVersion || '?'})`, style: 'font-weight:700;' }),
                domEl('div', { text: `Turbo Engine v${turboState?.turbo?.version || '?'}${turboMeta.updateAvailable ? ' (Latest v' + turboMeta.latestVersion + ')' : ''} • Outdated patches: App ${upds.app?.outdatedPatches?.length || 0}, IDE ${upds.ide?.outdatedPatches?.length || 0}`, style: 'font-size:13px;color:var(--tb-muted);' }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [checkBtn, updAppBtn, updIdeBtn, selfBtn, srvRestartBtn]),
        ]),
    ]));

    if (serverReconnectState) {
        nodes.push(renderServerReconnectCard(serverReconnectState));
    } else if (suSt?.updating) {
        nodes.push(renderProgressBannerCard('turbo', suSt));
    }
    for (const tk of ['app', 'ide']) {
        const tst = getTargetStatus(tk);
        if (tst?.updating) nodes.push(renderProgressBannerCard(tk, tst));
        else if (isTargetRestartRequired(tk)) nodes.push(renderRestartBannerCard(tk, tst));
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
                domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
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

    const PATCH_DATA_FALLBACK = {
        rtl: 'RTL settings (rtl_config.json)',
        selector: 'Google accounts, chat bindings, router & proxy configs',
        codex: 'Codex & OpenAI API key accounts',
        gemini_key: 'Gemini API key accounts',
        experiments: 'Experiment flags & cached pricing',
        share: 'LAN share links & server config (shares.json)',
        models: 'Custom endpoint accounts & model lists',
        auto_updater: 'Updater cache & check state',
    };

    const buildPatchConfirmPanel = (pc) => {
        const cYesBtn = domEl('button', { className: 'tb-btn', type: 'button', text: pc.confirmLabel });
        cYesBtn.addEventListener('click', async () => {
            const pKey = `${pc.target}:${pc.patchId}`;
            pendingPatchConfirm = null;
            busyPatchMap[pKey] = true;
            renderModalBody();
            const res = await postTurbo('patch-single', { target: pc.target, patchId: pc.patchId, action: pc.isUnpatch ? 'unpatch' : 'patch', purgeData: false });
            delete busyPatchMap[pKey];
            if (res?.ok && res.patches && lastTurboState) lastTurboState.patches = res.patches;
            showToast(res?.ok ? pc.doneText : (res?.error || 'Failed'), res?.ok ? 'ok' : 'err');
            await fetchCheck(true);
        });
        let cPurgeBtn = null;
        if (pc.isUnpatch && pc.hasData) {
            cPurgeBtn = domEl('button', { className: 'tb-btn danger', type: 'button', text: 'Unpatch & Delete Data' });
            cPurgeBtn.addEventListener('click', async () => {
                const pKey = `${pc.target}:${pc.patchId}`;
                pendingPatchConfirm = null;
                busyPatchMap[pKey] = true;
                renderModalBody();
                const res = await postTurbo('patch-single', { target: pc.target, patchId: pc.patchId, action: 'unpatch', purgeData: true });
                delete busyPatchMap[pKey];
                if (res?.ok && res.patches && lastTurboState) lastTurboState.patches = res.patches;
                showToast(res?.ok ? (pc.purgeDoneText || 'Unpatched & deleted saved data') : (res?.error || 'Failed'), res?.ok ? 'ok' : 'err');
                await fetchCheck(true);
            });
        }
        const cNoBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Cancel' });
        cNoBtn.addEventListener('click', () => { pendingPatchConfirm = null; renderModalBody(); });
        return domEl('div', {
            style: 'margin-top:6px;padding:10px 12px;border-radius:10px;border:1px solid rgba(245,158,11,0.55);background:rgba(245,158,11,0.10);',
            attrs: { 'data-patch-confirm': pc.patchId },
        }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                    domEl('div', { text: pc.title, style: 'font-weight:700;color:var(--tb-amber);' }),
                    domEl('div', { text: pc.message, style: 'font-size:12.5px;color:var(--tb-fg);margin-top:2px;' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [cNoBtn, cYesBtn, cPurgeBtn]),
            ]),
        ]);
    };

    const labelMap = new Map(rawVisible.map((x) => [x.id, x.label || x.id]));
    const fmtOs = (plats) => !Array.isArray(plats) || !plats.length ? 'Linux • Windows' : (plats.length === 1 ? `${plats[0]} only` : plats.join(' • '));
    const anyTargetBusy = Object.keys(busyPatchMap).some((k) => k.startsWith(target + ':') && busyPatchMap[k]);
    for (const p of visiblePatches) {
        const key = `${target}:${p.id}`;
        const busy = Boolean(busyPatchMap[key]) || anyTargetBusy;
        const osLabel = fmtOs(p.platforms);
        const tv = p.testedVersions && p.testedVersions[target] ? `Antigravity ${target.toUpperCase()} v${p.testedVersions[target]}` : '';
        const verBase = p.installed ? (p.outdated ? `OUTDATED v${p.installedVersion} -> v${p.latestVersion}` : `v${p.installedVersion}`) : `Latest v${p.latestVersion}`;
        const badgeTxt = [verBase, osLabel, tv].filter(Boolean).join(' • ');

        const reqs = Array.isArray(p.requires) ? p.requires : [];
        const missingReqs = Array.isArray(p.missingPrereqs) ? p.missingPrereqs : [];
        const reqBy = Array.isArray(p.requiredBy) ? p.requiredBy : [];
        const actDeps = Array.isArray(p.activeDependents) ? p.activeDependents : [];
        const depChip = reqs.length
            ? domEl('span', {
                className: missingReqs.length ? 'tb-badge warn' : 'tb-badge sel',
                text: missingReqs.length
                    ? `Requires: ${missingReqs.map((id) => labelMap.get(id) || id).join(', ')} (Missing)`
                    : `Prerequisite: ${reqs.map((id) => labelMap.get(id) || id).join(', ')} ✓`,
            })
            : (reqBy.length
                ? domEl('span', {
                    className: 'tb-badge',
                    text: `BASE • Used by: ${reqBy.map((id) => labelMap.get(id) || id).join(', ')}`,
                })
                : null);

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
                if (res?.ok) markTargetRestartRequired(target, { message: `Updated ${p.label} on ${target.toUpperCase()} — restart required.` });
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
            if (!p.installed && missingReqs.length) {
                const reqNames = missingReqs.map((id) => labelMap.get(id) || id).join(', ');
                pendingPatchConfirm = {
                    target,
                    patchId: p.id,
                    isUnpatch: false,
                    title: `Prerequisite Required for ${p.label}`,
                    message: `${p.label} requires ${reqNames}. Install ${reqNames} + ${p.label} together?`,
                    confirmLabel: `Install Both`,
                    doneText: `Installed ${reqNames} + ${p.label}`,
                };
                renderModalBody();
                return;
            }
            const dataLbl = p.dataLabel || PATCH_DATA_FALLBACK[p.id] || '';
            const hasData = Boolean(p.hasData || dataLbl);
            if (p.installed && (actDeps.length || hasData)) {
                const depNames = actDeps.map((id) => labelMap.get(id) || id).join(', ');
                const msgParts = [];
                if (actDeps.length) msgParts.push(`Removing ${p.label} will also unpatch dependent add-on(s): ${depNames}.`);
                if (hasData) msgParts.push(`Saved data (${dataLbl}) is kept by default unless you choose "Unpatch & Delete Data".`);
                pendingPatchConfirm = {
                    target,
                    patchId: p.id,
                    isUnpatch: true,
                    hasData,
                    title: actDeps.length ? `Cascade Unpatch Warning for ${p.label}` : `Unpatch ${p.label}`,
                    message: msgParts.join(' '),
                    confirmLabel: actDeps.length ? `Keep Data & Remove (${1 + actDeps.length}) (Default)` : `Keep Data & Unpatch (Default)`,
                    doneText: actDeps.length ? `Unpatched ${p.label} + ${depNames} (data kept)` : `Unpatched ${p.label} (data kept)`,
                    purgeDoneText: actDeps.length ? `Unpatched ${p.label} + ${depNames} & deleted saved data` : `Unpatched ${p.label} & deleted saved data`,
                };
                renderModalBody();
                return;
            }
            busyPatchMap[key] = true;
            renderModalBody();
            const res = await postTurbo('patch-single', { target, patchId: p.id, action: p.installed ? 'unpatch' : 'patch' });
            delete busyPatchMap[key];
            if (res?.ok && res.patches && lastTurboState) lastTurboState.patches = res.patches;
            if (res?.ok) markTargetRestartRequired(target, { message: `${p.installed ? 'Unpatched' : 'Patched'} ${p.label} on ${target.toUpperCase()} — restart required.` });
            showToast(res?.ok ? `${p.installed ? 'Unpatched' : 'Patched'} ${p.label}` : (res?.error || 'Failed'), res?.ok ? 'ok' : 'err');
            await fetchCheck(true);
        });
        const showInlineConfirm = Boolean(pendingPatchConfirm && pendingPatchConfirm.target === target && pendingPatchConfirm.patchId === p.id);
        const rowMain = domEl('div', { style: 'display:flex;align-items:flex-start;justify-content:space-between;gap:12px;width:100%;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 240px;max-width:100%;' }, [
                domEl('div', { style: 'display:flex;gap:7px;align-items:center;flex-wrap:wrap;min-width:0;max-width:100%;' }, [
                    domEl('span', { text: p.label || p.id, style: 'font-weight:600;' }),
                    domEl('span', { className: `tb-badge${(p.installed && p.outdated) ? ' warn' : ''}`, text: badgeTxt }),
                    depChip,
                ]),
                p.description ? domEl('div', { text: p.description, style: 'font-size:13px;color:var(--tb-muted);margin-top:4px;overflow-wrap:anywhere;' }) : null,
            ]),
            domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-shrink:0;padding-top:1px;' }, [updBtn, sw]),
        ]);
        const rowChildren = showInlineConfirm ? [rowMain, buildPatchConfirmPanel(pendingPatchConfirm)] : [rowMain];
        card.appendChild(domEl('div', {
            className: 'tb-div-row',
            style: `flex-direction:column;align-items:stretch;gap:4px;${reqs.length ? 'padding-left:16px;border-left:2px solid var(--tb-border);' : ''}`,
            attrs: { 'data-patch-row': p.id },
        }, rowChildren));
    }
    nodes.push(card);

    // Releases / Downgrade + Custom Version / URL
    const curTargetVer = String(curUpd?.currentVersion || '').trim();
    const tgtLabel = target.toUpperCase();
    const tgtBusy = Boolean(target === 'ide' ? ideSt.updating : appSt.updating);
    const loadReleasesFor = async (forceReload = false) => {
        if (loadingReleasesByTarget[target]) return;
        if (!forceReload && Array.isArray(cachedReleasesByTarget[target])) return;
        loadingReleasesByTarget[target] = true;
        try {
            const res = await agyFetch(getRouterBase() + `/api/turbo/releases?target=${encodeURIComponent(target)}`);
            const data = await res.json();
            if (Array.isArray(data?.releases)) cachedReleasesByTarget[target] = data.releases;
        } catch (_) {}
        loadingReleasesByTarget[target] = false;
        if (document.getElementById('turbo-auto-updater-overlay')) renderModalBody();
    };
    if (!Array.isArray(cachedReleasesByTarget[target]) && !loadingReleasesByTarget[target]) {
        void loadReleasesFor(false);
    }
    const rels = Array.isArray(cachedReleasesByTarget[target]) ? cachedReleasesByTarget[target] : [];
    const hasCurVer = Boolean(curTargetVer && curTargetVer !== '?' && curTargetVer !== 'Unknown');
    const prevRel = rels.find((r) => hasCurVer && cmpSemverStr(r.version, curTargetVer) < 0) || (rels.length > 1 ? rels[1] : null);
    const listBox = domEl('div', { style: 'display:flex;flex-direction:column;gap:5px;' });
    if (loadingReleasesByTarget[target] && !rels.length) {
        listBox.appendChild(domEl('div', { text: `Loading ${tgtLabel} version history...`, style: 'font-size:12.5px;color:var(--tb-muted);' }));
    } else if (!rels.length) {
        listBox.appendChild(domEl('div', { text: `Click Refresh Releases to list ${tgtLabel} versions for upgrade or downgrade.`, style: 'font-size:12.5px;color:var(--tb-muted);' }));
    } else {
        for (const r of rels.slice(0, 10)) {
            const cmp = hasCurVer ? cmpSemverStr(r.version, curTargetVer) : 0;
            const isCur = hasCurVer && cmp === 0;
            const isOlder = hasCurVer && cmp < 0;
            const btnTxt = isCur ? 'Reinstall' : (isOlder ? `Downgrade -> v${r.version}` : (hasCurVer ? `Upgrade -> v${r.version}` : `Install v${r.version}`));
            const badge = isCur
                ? domEl('span', { className: 'tb-badge sel', text: 'Current' })
                : (isOlder ? domEl('span', { className: 'tb-badge warn', text: 'Downgrade' }) : null);
            const ib = domEl('button', { className: isOlder ? 'tb-btn warn' : 'tb-btn sec', type: 'button', disabled: tgtBusy, text: btnTxt });
            ib.addEventListener('click', () => void triggerApply('full', { target, version: r.version, url: r.url, force: false }));
            listBox.appendChild(domEl('div', { className: 'tb-row' }, [
                domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                    domEl('span', { text: `${tgtLabel} v${r.version}${r.cached ? ' (cached)' : ''}`, style: 'font-weight:600;' }),
                    badge,
                ]),
                ib,
            ]));
        }
    }
    const dgQuickBtn = domEl('button', {
        className: 'tb-btn warn',
        type: 'button',
        disabled: tgtBusy,
        text: prevRel ? `Downgrade ${tgtLabel} -> v${prevRel.version}` : `Downgrade ${tgtLabel} (Prev)`,
    });
    dgQuickBtn.addEventListener('click', () => {
        const ver = prevRel ? prevRel.version : 'downgrade';
        void triggerApply('full', { target, version: ver, url: prevRel?.url || '', force: false });
    });
    const loadRelBtn = domEl('button', { className: 'tb-btn sec', type: 'button', disabled: Boolean(loadingReleasesByTarget[target]), text: loadingReleasesByTarget[target] ? 'Loading...' : 'Refresh Releases' });
    loadRelBtn.addEventListener('click', () => void loadReleasesFor(true));
    const verIn = domEl('input', { className: 'tb-input', style: 'width:150px;', value: customRelVerDraft, placeholder: 'Exact version (e.g. 2.40.0)', attrs: { 'data-tb-focus': 'patch-custom-ver' } });
    verIn.addEventListener('input', () => { customRelVerDraft = verIn.value; });
    const verGo = domEl('button', { className: 'tb-btn sec', type: 'button', disabled: tgtBusy, text: 'Install Version' });
    verGo.addEventListener('click', () => { if (verIn.value.trim()) void triggerApply('full', { target, version: verIn.value.trim(), force: false }); });
    const urlIn = domEl('input', { className: 'tb-input', style: 'flex:1;', value: customRelUrlDraft, placeholder: 'Custom .tar.gz / .zip / .exe release URL...', attrs: { 'data-tb-focus': 'patch-custom-url' } });
    urlIn.addEventListener('input', () => { customRelUrlDraft = urlIn.value; });
    const urlGo = domEl('button', { className: 'tb-btn', type: 'button', disabled: tgtBusy, text: 'Install URL' });
    urlGo.addEventListener('click', () => { if (urlIn.value.trim()) void triggerApply('full', { target, url: urlIn.value.trim(), force: true }); });
    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('div', { text: `${tgtLabel} Versions (Upgrade / Downgrade) & Custom URL`, style: 'font-weight:700;' }),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [dgQuickBtn, loadRelBtn]),
        ]),
        listBox,
        domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' }, [verIn, verGo, urlIn, urlGo]),
    ]));
}
