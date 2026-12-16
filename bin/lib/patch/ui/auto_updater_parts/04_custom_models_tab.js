function renderCustomModelsTab(turboState, nodes) {
    const active = renderAddonPatchGuard(turboState, 'models', 'Custom Models', nodes);
    if (!customModelsData) {
        void loadCustomModelsData();
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'Custom Models (URL Discovery & Account Pool)', style: 'font-weight:700;font-size:13.5px;' }),
            domEl('div', { text: 'Loading saved custom endpoints and provider presets...', style: 'font-size:12px;color:var(--tb-muted);' }),
        ]));
        return;
    }
    const endpoints = Array.isArray(customModelsData.endpoints) ? customModelsData.endpoints : [];
    const savedList = Array.isArray(customModelsData.models) ? customModelsData.models.filter((m) => !m.endpointId) : [];
    const fallbackPresets = [
        { id: 'openai', label: 'OpenAI Compatible', defaultUrl: 'https://api.openai.com/v1/', apiFormat: 'openai' },
        { id: 'openai-responses', label: 'OpenAI Responses (/v1/responses)', defaultUrl: 'https://api.openai.com/v1/responses', apiFormat: 'responses' },
        { id: 'openrouter', label: 'OpenRouter', defaultUrl: 'https://openrouter.ai/api/v1/', apiFormat: 'openai' },
        { id: 'anthropic', label: 'Anthropic', defaultUrl: 'https://api.anthropic.com/v1/', apiFormat: 'anthropic' },
        { id: 'google', label: 'Google Gemini', defaultUrl: 'https://generativelanguage.googleapis.com/v1beta/', apiFormat: 'google' },
        { id: 'ollama', label: 'Ollama (Local)', defaultUrl: 'http://localhost:11434/v1/', apiFormat: 'openai' },
        { id: 'custom', label: 'Custom endpoint', defaultUrl: '', apiFormat: 'openai' },
    ];
    const API_FORMAT_OPTIONS = [
        ['openai', 'OpenAI (/v1)'],
        ['responses', 'OpenAI Responses (/v1/responses)'],
        ['anthropic', 'Anthropic (/v1)'],
        ['google', 'Gemini (v1beta)'],
    ];
    const buildApiFormatSelect = (val) => {
        const sel = domEl('select', { className: 'tb-input', style: 'width:100%;' },
            API_FORMAT_OPTIONS.map(([v, t]) => domEl('option', { value: v, text: t }))
        );
        sel.value = API_FORMAT_OPTIONS.some(([v]) => v === val) ? val : 'openai';
        return sel;
    };
    const rawPresets = Array.isArray(customModelsData.presets)
        ? customModelsData.presets.filter((p) => p && p.id !== 'codex' && p.id !== 'google-cloudcode')
        : [];
    const presets = rawPresets.length ? rawPresets : fallbackPresets;

    const refCmBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '↻ Refresh' });
    refCmBtn.addEventListener('click', () => void loadCustomModelsData());
    const codexJumpBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'ChatGPT Codex →', title: 'Open OpenAI Codex (ChatGPT OAuth) tab' });
    codexJumpBtn.addEventListener('click', () => { activeTab = 'codex'; scrollResetPending = true; renderModalBody(); });

    nodes.push(domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('div', null, [
                domEl('div', { text: 'Custom Models (URL Loader & Account Manager)', style: 'font-weight:700;font-size:13.5px;' }),
                domEl('div', { text: 'Connect an endpoint URL to auto-fetch models, pick enabled models, and use or edit it as a dedicated chat account.', style: 'font-size:11.5px;color:var(--tb-muted);margin-top:2px;' }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [codexJumpBtn, refCmBtn]),
        ]),
    ]));

    // Step 1: Add New Custom Endpoint URL
    const pSel = domEl('select', { className: 'tb-input', style: 'width:100%;' },
        presets.map((pr) => domEl('option', { value: pr.id, text: pr.label }))
    );
    if (!presets.some((pr) => pr.id === cmDraft.provider)) {
        pSel.appendChild(domEl('option', { value: cmDraft.provider || 'custom', text: cmDraft.provider || 'Custom' }));
    }
    pSel.value = cmDraft.provider || 'openai';

    const fmtSel = buildApiFormatSelect(cmDraft.apiFormat || 'openai');

    const lblIn = domEl('input', { className: 'tb-input', style: 'width:100%;box-sizing:border-box;', value: cmDraft.label || '', placeholder: 'e.g. OpenRouter / Local Ollama / Gateway', attrs: { 'data-tb-focus': 'cm-label' } });
    const urlIn = domEl('input', { className: 'tb-input', style: 'width:100%;box-sizing:border-box;', value: cmDraft.apiUrl || '', placeholder: 'https://api.example.com/v1', attrs: { 'data-tb-focus': 'cm-url' } });
    const keyIn = domEl('input', { className: 'tb-input', type: cmShowApiKey ? 'text' : 'password', style: 'flex:1;min-width:0;', value: cmDraft.apiKey || '', placeholder: 'API Key (blank if local / none)', attrs: { 'data-tb-focus': 'cm-key' } });
    const eyeBtn = domEl('button', { className: 'tb-btn sec', type: 'button', style: 'padding:6px 10px;font-size:12px;', text: cmShowApiKey ? 'Hide' : 'Show' });
    eyeBtn.addEventListener('click', () => {
        cmShowApiKey = !cmShowApiKey;
        keyIn.type = cmShowApiKey ? 'text' : 'password';
        eyeBtn.textContent = cmShowApiKey ? 'Hide' : 'Show';
    });

    lblIn.addEventListener('input', () => { cmDraft.label = lblIn.value; });
    urlIn.addEventListener('input', () => { cmDraft.apiUrl = urlIn.value; });
    keyIn.addEventListener('input', () => { cmDraft.apiKey = keyIn.value; });
    fmtSel.addEventListener('change', () => { cmDraft.apiFormat = fmtSel.value; });
    pSel.addEventListener('change', () => {
        cmDraft.provider = pSel.value;
        const found = presets.find((pr) => pr.id === pSel.value);
        if (found) {
            if (found.defaultUrl !== undefined && (found.defaultUrl || !urlIn.value.trim())) {
                cmDraft.apiUrl = found.defaultUrl;
                urlIn.value = found.defaultUrl;
            }
            if (found.apiFormat) { cmDraft.apiFormat = found.apiFormat; fmtSel.value = found.apiFormat; }
        }
    });

    const defCtxCtrl = buildContextWindowControl({
        value: cmDraft.contextWindow || 0,
        defaultLabel: 'Model Default (128K)',
        presets: [0, 64000, 128000, 160000, 200000, 256000, 400000, 500000, 1000000],
        onSave: (v) => { cmDraft.contextWindow = v; },
    });

    const resetDraft = () => {
        cmDraft = { id: '', provider: 'openai', apiFormat: 'openai', label: '', apiUrl: 'https://api.openai.com/v1/', apiKey: '', keySuffix: '', contextWindow: 0, activate: true, manualOpen: false };
        cmDiscoveredModels = [];
        cmSearchQuery = '';
        cmFilterMode = 'all';
        cmManualIdVal = '';
        cmStatusNote = null;
    };

    const runDiscoverDraft = async () => {
        const u = urlIn.value.trim();
        if (!u) {
            cmStatusNote = { kind: 'err', text: 'Enter an Endpoint URL first.' };
            showToast('Enter endpoint URL first.', 'err');
            renderModalBody();
            return;
        }
        const reqSeq = ++cmDiscoverSeq;
        cmDiscoverBusy = true;
        cmStatusNote = null;
        renderModalBody();
        const r = await postTurbo('custom-models/discover', {
            provider: pSel.value,
            apiFormat: fmtSel.value,
            apiUrl: u,
            apiKey: keyIn.value.trim() || undefined,
        });
        if (reqSeq !== cmDiscoverSeq) return;
        cmDiscoverBusy = false;
        if (r?.ok && Array.isArray(r.models) && r.models.length > 0) {
            const prevEnabled = new Map(cmDiscoveredModels.map((m) => [String(m.id || '').toLowerCase(), m.enabled !== false]));
            const manualOnly = cmDiscoveredModels.filter((m) => (m._manual || m.manual) && !r.models.some((rm) => String(rm.id || '').toLowerCase() === String(m.id || '').toLowerCase()));
            let keptCount = 0;
            const mapped = r.models.map((m) => {
                const low = String(m.id || '').toLowerCase();
                const had = prevEnabled.has(low);
                if (had) keptCount += 1;
                return { ...m, enabled: had ? prevEnabled.get(low) : true };
            });
            cmDiscoveredModels = [...manualOnly, ...mapped];
            const preservedNote = keptCount > 0 ? ` (preserved ${keptCount} existing selection${keptCount === 1 ? '' : 's'})` : '';
            cmStatusNote = { kind: 'ok', text: `Loaded ${r.models.length} model(s) from URL${preservedNote}. Pick models below and click Save.` };
            showToast(`Loaded ${r.models.length} model(s) from URL`, 'ok');
        } else {
            cmDraft.manualOpen = true;
            const errMsg = r?.error || 'Could not auto-load /models from URL';
            cmStatusNote = { kind: 'err', text: `${errMsg} — verify URL/Key above or add model IDs manually in Step 2 below.` };
            showToast(errMsg, 'err');
        }
        renderModalBody();
    };

    const loadUrlBtn = domEl('button', {
        className: 'tb-btn',
        type: 'button',
        disabled: cmDiscoverBusy || !active,
        text: cmDiscoverBusy ? '↻ Loading Models...' : 'Load Models from URL',
    });
    loadUrlBtn.addEventListener('click', () => { void runDiscoverDraft(); });
    urlIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); void runDiscoverDraft(); } });
    keyIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); void runDiscoverDraft(); } });

    const manualToggleBtn = (!cmDiscoveredModels.length && !cmDraft.manualOpen)
        ? domEl('button', { className: 'tb-btn sec', type: 'button', text: '+ Add Model ID Manually' })
        : null;
    if (manualToggleBtn) {
        manualToggleBtn.addEventListener('click', () => { cmDraft.manualOpen = true; renderModalBody(); });
    }

    const step1Children = [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('div', { text: '1. Connect Custom URL & Auto-Load Models', style: 'font-weight:700;font-size:13px;' }),
        ]),
        domEl('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;' }, [
            domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Provider Preset' }), pSel]),
            domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'API Format' }), fmtSel]),
            domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Account Label' }), lblIn]),
            domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Default Context' }), defCtxCtrl]),
        ]),
        domEl('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;align-items:end;' }, [
            domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Endpoint Base URL' }), urlIn]),
            domEl('div', { className: 'tb-field' }, [
                domEl('span', { className: 'tb-field-lbl', text: 'API Key' }),
                domEl('div', { style: 'display:flex;gap:6px;align-items:center;' }, [keyIn, eyeBtn]),
            ]),
        ]),
        domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [loadUrlBtn, manualToggleBtn]),
    ];
    if (cmStatusNote && cmStatusNote.text) {
        step1Children.push(domEl('div', { className: `tb-note ${cmStatusNote.kind === 'err' ? 'err' : 'ok'}`, text: cmStatusNote.text }));
    }
    nodes.push(domEl('div', { className: 'tb-card', style: 'border-color:var(--tb-accent);', attrs: { id: 'tb-cm-editor-card' } }, step1Children));

    // Step 2: Model Management Checklist (active for new discovery and manual add)
    if (cmDiscoveredModels.length > 0 || cmDraft.manualOpen) {
        const getCounts = () => {
            const total = cmDiscoveredModels.length;
            const enabled = cmDiscoveredModels.filter((m) => m.enabled !== false).length;
            return { total, enabled, disabled: total - enabled };
        };
        const getFiltered = () => {
            const q = cmSearchQuery.trim().toLowerCase();
            return cmDiscoveredModels.filter((m) => {
                if (cmFilterMode === 'enabled' && m.enabled === false) return false;
                if (cmFilterMode === 'disabled' && m.enabled !== false) return false;
                if (!q) return true;
                return `${m.id} ${m.displayName || ''}`.toLowerCase().includes(q);
            });
        };

        const titleEl = domEl('div', { style: 'font-weight:700;font-size:13px;' });
        const chipAll = domEl('button', { className: 'tb-chip', type: 'button' });
        const chipEn = domEl('button', { className: 'tb-chip', type: 'button' });
        const chipDis = domEl('button', { className: 'tb-chip', type: 'button' });
        const selVisBtn = domEl('button', { className: 'tb-btn sec', type: 'button' });
        const clrVisBtn = domEl('button', { className: 'tb-btn sec', type: 'button' });
        const saveEpBtn = domEl('button', { className: 'tb-btn', type: 'button' });
        const listWrap = domEl('div', { className: 'tb-model-list' });
        const capHint = domEl('div', { style: 'font-size:12px;color:var(--tb-muted);' });

        const syncStep2Chrome = () => {
            const { total, enabled, disabled } = getCounts();
            const filtLen = getFiltered().length;
            const isSubset = cmSearchQuery.trim() !== '' || cmFilterMode !== 'all';
            titleEl.textContent = `2. Manage Models from URL (${enabled} enabled / ${total} loaded)`;
            chipAll.textContent = `All (${total})`;
            chipEn.textContent = `Enabled (${enabled})`;
            chipDis.textContent = `Disabled (${disabled})`;
            chipAll.classList.toggle('active', cmFilterMode === 'all');
            chipEn.classList.toggle('active', cmFilterMode === 'enabled');
            chipDis.classList.toggle('active', cmFilterMode === 'disabled');
            selVisBtn.textContent = isSubset ? `Select Matching (${filtLen})` : 'Select All';
            clrVisBtn.textContent = isSubset ? `Clear Matching (${filtLen})` : 'Clear All';
            selVisBtn.disabled = filtLen === 0;
            clrVisBtn.disabled = filtLen === 0;
            saveEpBtn.textContent = `Save Custom Account (${enabled})`;
        };

        const rebuildStep2List = () => {
            const prevListScroll = listWrap.scrollTop;
            const filtered = getFiltered();
            const rows = [];
            if (filtered.length === 0) {
                rows.push(domEl('div', {
                    style: 'padding:14px;text-align:center;font-size:12.5px;color:var(--tb-muted);',
                    text: cmDiscoveredModels.length === 0 ? 'No models loaded yet. Click "Load Models from URL" or add a model ID manually below.' : 'No models match the current search/filter.',
                }));
            } else {
                const maxShow = 400;
                for (const m of filtered.slice(0, maxShow)) {
                    const chk = domEl('input', { type: 'checkbox', checked: m.enabled !== false });
                    chk.addEventListener('change', () => {
                        m.enabled = chk.checked;
                        syncStep2Chrome();
                        if (cmFilterMode !== 'all') rebuildStep2List();
                    });
                    const rmModBtn = domEl('button', {
                        className: 'tb-btn sec',
                        type: 'button',
                        title: 'Remove from list',
                        style: 'padding:2px 7px;font-size:11.5px;color:var(--tb-muted);',
                        text: '✕',
                    });
                    rmModBtn.addEventListener('click', (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        cmDiscoveredModels = cmDiscoveredModels.filter((x) => x !== m);
                        syncStep2Chrome();
                        rebuildStep2List();
                    });
                    const ctxCtrl = buildContextWindowControl({
                        value: m.contextWindow || 0,
                        defaultLabel: 'Endpoint Def',
                        presets: [0, 64000, 128000, 160000, 200000, 256000, 400000, 500000, 1000000],
                        compact: true,
                        title: `Context window for ${m.id}`,
                        onSave: (v) => {
                            if (v > 0) m.contextWindow = v;
                            else delete m.contextWindow;
                        },
                    });
                    rows.push(domEl('div', { className: 'tb-model-row' }, [
                        domEl('label', { style: 'display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 180px;max-width:100%;cursor:pointer;' }, [
                            chk,
                            domEl('span', { text: m.displayName || m.id, style: 'font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;' }),
                            m.displayName && m.displayName !== m.id ? domEl('span', { text: m.id, style: 'font-size:11.5px;color:var(--tb-muted);font-family:ui-monospace,monospace;overflow-wrap:anywhere;' }) : null,
                        ]),
                        domEl('div', { style: 'display:flex;align-items:center;gap:4px;flex-wrap:wrap;max-width:100%;' }, [
                            ctxCtrl,
                            m.supportsThinking ? domEl('span', { className: 'tb-badge', text: 'Reasoning' }) : null,
                            m.supportsVision ? domEl('span', { className: 'tb-badge', text: 'Vision' }) : null,
                            rmModBtn,
                        ]),
                    ]));
                }
                if (filtered.length > maxShow) {
                    capHint.textContent = `Showing ${maxShow} of ${filtered.length} matching models — narrow search to reach others.`;
                    capHint.style.display = '';
                } else {
                    capHint.textContent = '';
                    capHint.style.display = 'none';
                }
            }
            if (filtered.length === 0) {
                capHint.textContent = '';
                capHint.style.display = 'none';
            }
            listWrap.replaceChildren(...rows);
            listWrap.scrollTop = prevListScroll;
            syncStep2Chrome();
        };

        const srchIn = domEl('input', { className: 'tb-input', style: 'min-width:170px;flex:1;', value: cmSearchQuery, placeholder: 'Filter loaded models by ID or name...', attrs: { 'data-tb-focus': 'cm-step2-search' } });
        let cmSearchDeb = null;
        srchIn.addEventListener('input', () => {
            cmSearchQuery = srchIn.value;
            if (cmSearchDeb) clearTimeout(cmSearchDeb);
            cmSearchDeb = setTimeout(rebuildStep2List, 100);
        });
        chipAll.addEventListener('click', () => { cmFilterMode = 'all'; rebuildStep2List(); });
        chipEn.addEventListener('click', () => { cmFilterMode = 'enabled'; rebuildStep2List(); });
        chipDis.addEventListener('click', () => { cmFilterMode = 'disabled'; rebuildStep2List(); });
        selVisBtn.addEventListener('click', () => { getFiltered().forEach((m) => { m.enabled = true; }); rebuildStep2List(); });
        clrVisBtn.addEventListener('click', () => { getFiltered().forEach((m) => { m.enabled = false; }); rebuildStep2List(); });

        const actChk = domEl('input', { type: 'checkbox', checked: cmDraft.activate !== false });
        actChk.addEventListener('change', () => { cmDraft.activate = actChk.checked; });
        const actWrap = domEl('label', { style: 'display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--tb-muted);cursor:pointer;white-space:nowrap;' }, [actChk, 'Activate in Chat on Save']);

        saveEpBtn.addEventListener('click', async () => {
            const { enabled } = getCounts();
            if (!urlIn.value.trim()) { showToast('Enter endpoint URL first.', 'err'); return; }
            if (cmDiscoveredModels.length === 0) { showToast('Load or add at least 1 model first.', 'err'); return; }
            if (enabled === 0) { showToast('Enable at least 1 model before saving.', 'err'); return; }
            saveEpBtn.disabled = true;
            const isSharedEp = (typeof lastAccState?.shared_app_ide === 'boolean')
                ? lastAccState.shared_app_ide
                : (lastAccState?.bindings?.__shared_app_ide !== false);
            const epSwitchTgt = isSharedEp ? 'both' : getViewTarget();
            const r = await postTurbo('custom-models/endpoint', {
                id: cmDraft.id || '',
                label: lblIn.value.trim(),
                provider: pSel.value,
                apiFormat: fmtSel.value,
                apiUrl: urlIn.value.trim(),
                apiKey: keyIn.value.trim(),
                contextWindow: Number(cmDraft.contextWindow || 0),
                activate: actChk.checked,
                target: epSwitchTgt,
                discoveredModels: cmDiscoveredModels,
            });
            saveEpBtn.disabled = false;
            if (r?.ok) {
                const epLabel = r.endpoint?.label || lblIn.value.trim() || 'custom endpoint';
                if (actChk.checked && r.endpoint?.email) applyAccountSwitchAndNotify(r.endpoint.email, r, epSwitchTgt);
                resetDraft();
                await loadCustomModelsData();
                await fetchCheck(true);
                showToast(`Saved custom account "${epLabel}" (${enabled} models)`, 'ok');
            } else {
                showToast(r?.error || 'Could not save endpoint account', 'err');
            }
        });

        const manIn = domEl('input', { className: 'tb-input', style: 'min-width:180px;flex:1;', value: cmManualIdVal, placeholder: 'Optional extra model slug (if /models omits one)...', attrs: { 'data-tb-focus': 'cm-step2-manual' } });
        manIn.addEventListener('input', () => { cmManualIdVal = manIn.value; });
        const addManualModel = () => {
            const v = manIn.value.trim();
            if (!v) return;
            const existing = cmDiscoveredModels.find((x) => String(x.id || '').toLowerCase() === v.toLowerCase());
            if (existing) {
                existing.enabled = true;
            } else {
                cmDiscoveredModels.unshift({ id: v, displayName: v, enabled: true, supportsVision: true, _manual: true });
            }
            cmManualIdVal = '';
            manIn.value = '';
            rebuildStep2List();
        };
        const manAddBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '+ Add ID' });
        manAddBtn.addEventListener('click', addManualModel);
        manIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); addManualModel(); } });

        rebuildStep2List();
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                titleEl,
                domEl('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;' }, [actWrap, saveEpBtn]),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [srchIn, chipAll, chipEn, chipDis, selVisBtn, clrVisBtn]),
            listWrap,
            capHint,
            domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [manIn, manAddBtn]),
        ]));
    }

    // Step 3: Saved Custom Endpoint Accounts
    if (!endpoints.length && !savedList.length) {
        nodes.push(domEl('div', { className: 'tb-card' }, [
            domEl('div', { text: 'No Custom Model accounts configured yet. Enter a URL above and click "Load Models from URL".', style: 'font-size:13px;color:var(--tb-muted);' }),
        ]));
        return;
    }
    const activeDefault = getActiveEmailForView().toLowerCase();
    const isSharedScope = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const switchTgt = isSharedScope ? 'both' : getViewTarget();
    for (const ep of endpoints) {
        const epMods = Array.isArray(ep.discovered_models)
            ? ep.discovered_models.map((m) => ({ ...m }))
            : (Array.isArray(ep.available_models) ? ep.available_models.map((id) => ({ id, displayName: id, enabled: true })) : []);
        const isEpActive = activeDefault === String(ep.email || '').toLowerCase();
        const isManaging = cmManagingEndpointId === ep.email;
        const isEditingThis = cmEditEndpointId === ep.email && cmEditDraft && cmEditDraft.id === ep.email;
        const countBadge = domEl('span', { className: 'tb-badge sel' });
        const mngBtn = domEl('button', { className: isManaging ? 'tb-btn' : 'tb-btn sec', type: 'button' });

        const syncEpBadges = () => {
            const enCount = epMods.filter((m) => m.enabled !== false).length;
            countBadge.textContent = `${enCount}/${epMods.length} models`;
            mngBtn.textContent = isManaging ? `Hide Models (${enCount}/${epMods.length})` : `Manage Models (${enCount}/${epMods.length})`;
        };
        syncEpBadges();

        const useBtn = domEl('button', { className: isEpActive ? 'tb-btn sec' : 'tb-btn', type: 'button', disabled: !active, text: isEpActive ? '✓ Active in Chat' : 'Use Account' });
        useBtn.addEventListener('click', async () => {
            const r = await postMultiAccount('set-active', { email: ep.email, target: switchTgt });
            if (!r?.ok || r.skipped) { showToast(r?.reason || r?.error || 'Could not switch account', 'err'); return; }
            applyAccountSwitchAndNotify(ep.email, r, switchTgt);
            await fetchCheck(false);
            showToast(`Switched active account to ${ep.label || ep.email}`, 'ok');
        });

        const editBtn = domEl('button', { className: isEditingThis ? 'tb-btn' : 'tb-btn sec', type: 'button', text: isEditingThis ? 'Close Edit' : 'Edit' });
        editBtn.addEventListener('click', () => {
            if (isEditingThis) {
                cmEditEndpointId = '';
                cmEditDraft = null;
                cmEditStatusNote = null;
            } else {
                cmEditEndpointId = ep.email;
                cmEditDraft = {
                    id: ep.email,
                    provider: ep.provider_preset || 'custom',
                    apiFormat: ep.api_format || 'openai',
                    label: ep.label || ep.email,
                    apiUrl: ep.base_url || ep.api_url || '',
                    apiKey: '',
                    keySuffix: ep.key_suffix || '',
                    contextWindow: Number(ep.context_window || 0),
                    activate: isEpActive,
                };
                cmEditStatusNote = null;
                cmEditShowKey = false;
                delete cmEndpointNotes[ep.email];
            }
            renderModalBody();
        });

        mngBtn.addEventListener('click', () => {
            cmManagingEndpointId = isManaging ? '' : ep.email;
            cmManageSearchQuery = '';
            cmManageFilterMode = 'all';
            cmManageManualVal = '';
            renderModalBody();
        });

        const isReloading = cmReloadBusyIds.has(ep.email);
        const reloadBtn = domEl('button', { className: 'tb-btn sec', type: 'button', disabled: isReloading || !active, text: isReloading ? '↻ Reloading...' : '↻ Reload URL' });
        reloadBtn.addEventListener('click', async () => {
            const rSeq = (cmReloadSeqMap[ep.email] || 0) + 1;
            cmReloadSeqMap[ep.email] = rSeq;
            cmReloadBusyIds.add(ep.email);
            delete cmEndpointNotes[ep.email];
            renderModalBody();
            const r = await postTurbo('custom-models/discover', { id: ep.email });
            if (cmReloadSeqMap[ep.email] !== rSeq) return;
            cmReloadBusyIds.delete(ep.email);
            if (r?.ok && Array.isArray(r.models) && r.models.length > 0) {
                const prevMap = new Map(epMods.map((x) => [String(x.id || '').toLowerCase(), x.enabled !== false]));
                const prevCtxMap = new Map(epMods.map((x) => [String(x.id || '').toLowerCase(), Number(x.contextWindow || 0)]));
                const discoveredIds = new Set(r.models.map((m) => String(m.id || '').toLowerCase()));
                const manualOnly = epMods.filter((x) => (x._manual || x.manual) && x.id && !discoveredIds.has(String(x.id).toLowerCase()));
                let addedNew = 0;
                const mapped = r.models.map((m) => {
                    const low = String(m.id || '').toLowerCase();
                    const had = prevMap.has(low);
                    if (!had) addedNew += 1;
                    const savedCtx = prevCtxMap.get(low) || 0;
                    const nextMod = { ...m, enabled: had ? prevMap.get(low) : true };
                    if (savedCtx > 0) nextMod.contextWindow = savedCtx;
                    return nextMod;
                });
                const merged = [...manualOnly, ...mapped];
                const saveRes = await postTurbo('custom-models/endpoint/models', { id: ep.email, discoveredModels: merged });
                if (saveRes?.ok) {
                    await loadCustomModelsData();
                    await fetchCheck(false);
                    if (isEpActive || getActiveEmailForView().toLowerCase() === String(ep.email || '').toLowerCase()) {
                        try { window.__antigravityRefreshModels?.({ email: ep.email, force: true }); } catch (_) {}
                    }
                    showToast(`Reloaded ${merged.length} models for ${ep.label || ep.email} (${addedNew} new)`, 'ok');
                    return;
                }
            }
            const errTxt = `${r?.error || 'Reload failed'} — click Edit in this row to inspect URL/Key or manage models below.`;
            if (cmEditEndpointId === ep.email) {
                cmEditStatusNote = { kind: 'err', text: errTxt };
            } else {
                cmEndpointNotes[ep.email] = { kind: 'err', text: errTxt };
            }
            renderModalBody();
            showToast(r?.error || 'Reload failed', 'err');
        });

        const armedDel = cmArmedDeleteId === ep.email;
        const delBtn = domEl('button', { className: armedDel ? 'tb-btn warn' : 'tb-btn sec', type: 'button', style: armedDel ? '' : 'color:var(--tb-red);', text: armedDel ? 'Confirm Delete?' : 'Delete' });
        delBtn.addEventListener('click', () => {
            cmArmedDeleteId = armedDel ? '' : ep.email;
            renderModalBody();
        });

        const epCtxCtrl = buildContextWindowControl({
            value: ep.context_window || 0,
            defaultLabel: 'Model Default (128K)',
            presets: [0, 64000, 128000, 160000, 200000, 256000, 400000, 500000, 1000000],
            compact: true,
            title: 'Default context window for models on this provider',
            onSave: async (v) => {
                const res = await postTurbo('custom-models/endpoint/models', { id: ep.email, contextWindow: v });
                if (res?.ok && customModelsData) {
                    const idx = (customModelsData.endpoints || []).findIndex((x) => x.email === ep.email);
                    if (idx >= 0 && res.endpoint) customModelsData.endpoints[idx] = res.endpoint;
                    if (isEpActive) {
                        try { window.__antigravityRefreshModels?.({ email: ep.email, force: true }); } catch (_) {}
                    }
                    showToast(`Updated default context for ${ep.label || ep.email}`, 'ok');
                } else {
                    showToast(res?.error || 'Could not update default context', 'err');
                }
            },
        });

        const keyMeta = ep.key_suffix ? `  •  Key: ••••${ep.key_suffix}` : '';
        const cardChildren = [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'flex:1 1 260px;min-width:220px;' }, [
                    domEl('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;' }, [
                        domEl('span', { text: ep.label || ep.email, style: 'font-weight:700;font-size:13px;' }),
                        domEl('span', { className: 'tb-badge', text: String(ep.api_format || 'openai').toUpperCase() }),
                        countBadge,
                        isEpActive ? domEl('span', { className: 'tb-badge', style: 'background:rgba(52,199,89,0.16);color:var(--tb-green);', text: 'Active' }) : null,
                    ]),
                    domEl('div', { text: `${ep.base_url || ep.api_url || ''}  •  ID: ${ep.email}${keyMeta}`, style: 'font-size:12.5px;color:var(--tb-muted);overflow-wrap:anywhere;word-break:normal;line-height:1.45;margin-top:4px;' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;max-width:100%;' }, [useBtn, editBtn, mngBtn, reloadBtn, delBtn]),
            ]),
            domEl('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('span', { text: 'Default Context:', style: 'font-size:12px;font-weight:600;color:var(--tb-muted);' }),
                epCtxCtrl,
            ]),
        ];

        if (armedDel) {
            const cancelDelBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Cancel' });
            cancelDelBtn.addEventListener('click', () => { cmArmedDeleteId = ''; renderModalBody(); });
            const confirmDelBtn = domEl('button', { className: 'tb-btn danger', type: 'button', text: 'Confirm Delete' });
            confirmDelBtn.addEventListener('click', async () => {
                cmArmedDeleteId = '';
                const r = await postTurbo('custom-models/endpoint/delete', { id: ep.email });
                if (r?.ok) {
                    if (cmManagingEndpointId === ep.email) cmManagingEndpointId = '';
                    if (cmEditEndpointId === ep.email) { cmEditEndpointId = ''; cmEditDraft = null; cmEditStatusNote = null; }
                    delete cmEndpointNotes[ep.email];
                    await loadCustomModelsData();
                    await fetchCheck(false);
                    try { window.__antigravityRefreshModels?.({ force: true }); } catch (_) {}
                    showToast(`Deleted custom endpoint ${ep.label || ep.email}`, 'ok');
                } else {
                    cmEndpointNotes[ep.email] = { kind: 'err', text: r?.error || 'Could not delete custom endpoint' };
                    renderModalBody();
                    showToast(r?.error || 'Could not delete custom endpoint', 'err');
                }
            });
            cardChildren.push(domEl('div', {
                style: 'padding:10px 12px;border-radius:10px;border:1px solid rgba(242,139,130,0.55);background:rgba(242,139,130,0.10);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;',
                attrs: { 'data-cm-delete-confirm': ep.email },
            }, [
                domEl('div', { style: 'font-size:12.5px;color:var(--tb-fg);min-width:0;flex:1 1 220px;max-width:100%;' }, [
                    domEl('span', { text: `Delete provider "${ep.label || ep.email}"? `, style: 'font-weight:700;color:var(--tb-red);' }),
                    'Removes this endpoint account and its saved model configuration.',
                ]),
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [cancelDelBtn, confirmDelBtn]),
            ]));
        }

        if (cmEndpointNotes[ep.email]?.text) {
            cardChildren.push(domEl('div', { className: `tb-note ${cmEndpointNotes[ep.email].kind === 'err' ? 'err' : 'ok'}`, text: cmEndpointNotes[ep.email].text }));
        }

        if (isEditingThis) {
            const ed = cmEditDraft;
            const epPSel = domEl('select', { className: 'tb-input', style: 'width:100%;' },
                presets.map((pr) => domEl('option', { value: pr.id, text: pr.label }))
            );
            if (!presets.some((pr) => pr.id === ed.provider)) {
                epPSel.appendChild(domEl('option', { value: ed.provider || 'custom', text: ed.provider || 'Custom' }));
            }
            epPSel.value = ed.provider || 'custom';
            const epFmtSel = buildApiFormatSelect(ed.apiFormat || 'openai');
            const epLblIn = domEl('input', { className: 'tb-input', style: 'width:100%;box-sizing:border-box;', value: ed.label || '', placeholder: 'Provider Label', attrs: { 'data-tb-focus': `cm-edit-label-${ep.email}` } });
            const epUrlIn = domEl('input', { className: 'tb-input', style: 'width:100%;box-sizing:border-box;', value: ed.apiUrl || '', placeholder: 'https://api.example.com/v1', attrs: { 'data-tb-focus': `cm-edit-url-${ep.email}` } });
            const epKeyPh = ed.keySuffix ? `Saved (••••${ed.keySuffix}) — blank keeps current, "none" clears` : 'Blank keeps existing key (or paste new key)';
            const epKeyIn = domEl('input', { className: 'tb-input', type: cmEditShowKey ? 'text' : 'password', style: 'flex:1;min-width:0;', value: ed.apiKey || '', placeholder: epKeyPh, attrs: { 'data-tb-focus': `cm-edit-key-${ep.email}` } });
            const epEyeBtn = domEl('button', { className: 'tb-btn sec', type: 'button', style: 'padding:6px 10px;font-size:12px;', text: cmEditShowKey ? 'Hide' : 'Show' });
            epEyeBtn.addEventListener('click', () => {
                cmEditShowKey = !cmEditShowKey;
                epKeyIn.type = cmEditShowKey ? 'text' : 'password';
                epEyeBtn.textContent = cmEditShowKey ? 'Hide' : 'Show';
            });
            epLblIn.addEventListener('input', () => { ed.label = epLblIn.value; });
            epUrlIn.addEventListener('input', () => { ed.apiUrl = epUrlIn.value; });
            epKeyIn.addEventListener('input', () => { ed.apiKey = epKeyIn.value; });
            epFmtSel.addEventListener('change', () => { ed.apiFormat = epFmtSel.value; });
            epPSel.addEventListener('change', () => {
                ed.provider = epPSel.value;
                const found = presets.find((pr) => pr.id === epPSel.value);
                if (found?.apiFormat) { ed.apiFormat = found.apiFormat; epFmtSel.value = found.apiFormat; }
            });
            const epEditCtxCtrl = buildContextWindowControl({
                value: ed.contextWindow || 0,
                defaultLabel: 'Model Default (128K)',
                presets: [0, 64000, 128000, 160000, 200000, 256000, 400000, 500000, 1000000],
                onSave: (v) => { ed.contextWindow = v; },
            });
            const epReloadSyncBtn = domEl('button', { className: 'tb-btn sec', type: 'button', disabled: cmEditBusy || !active, text: cmEditBusy ? '↻ Syncing...' : '↻ Re-load Models from URL' });
            epReloadSyncBtn.addEventListener('click', async () => {
                const u = epUrlIn.value.trim();
                if (!u) { cmEditStatusNote = { kind: 'err', text: 'Enter an Endpoint Base URL first.' }; renderModalBody(); return; }
                cmEditBusy = true;
                cmEditStatusNote = null;
                renderModalBody();
                const dr = await postTurbo('custom-models/discover', {
                    id: ep.email,
                    provider: epPSel.value,
                    apiFormat: epFmtSel.value,
                    apiUrl: u,
                    apiKey: epKeyIn.value.trim() || undefined,
                });
                cmEditBusy = false;
                if (dr?.ok && Array.isArray(dr.models) && dr.models.length > 0) {
                    const prevEn = new Map(epMods.map((m) => [String(m.id || '').toLowerCase(), m.enabled !== false]));
                    const prevCx = new Map(epMods.map((m) => [String(m.id || '').toLowerCase(), Number(m.contextWindow || 0)]));
                    const seenIds = new Set();
                    const nextMods = dr.models.map((m) => {
                        const low = String(m.id || '').toLowerCase();
                        seenIds.add(low);
                        const savedCtx = prevCx.get(low) || 0;
                        const nm = { ...m, enabled: prevEn.has(low) ? prevEn.get(low) : true };
                        if (savedCtx > 0) nm.contextWindow = savedCtx;
                        return nm;
                    });
                    nextMods.unshift(...epMods.filter((m) => (m._manual || m.manual) && !seenIds.has(String(m.id || '').toLowerCase())));
                    epMods.splice(0, epMods.length, ...nextMods);
                    const saveSynced = await postTurbo('custom-models/endpoint', {
                        id: ep.email,
                        label: epLblIn.value.trim(),
                        provider: epPSel.value,
                        apiFormat: epFmtSel.value,
                        apiUrl: u,
                        apiKey: epKeyIn.value.trim(),
                        contextWindow: Number(ed.contextWindow || 0),
                        activate: isEpActive,
                        target: switchTgt,
                        discoveredModels: epMods,
                    });
                    if (saveSynced?.ok) {
                        cmEditStatusNote = { kind: 'ok', text: `Synced ${dr.models.length} model(s) from URL for ${epLblIn.value.trim() || ep.email}.` };
                        await loadCustomModelsData();
                        await fetchCheck(false);
                        showToast(`Synced ${dr.models.length} models for ${ep.label || ep.email}`, 'ok');
                        return;
                    }
                    cmEditStatusNote = { kind: 'err', text: saveSynced?.error || 'Could not save synced models.' };
                } else {
                    cmEditStatusNote = { kind: 'err', text: `${dr?.error || 'Could not load /models from URL'} — check URL or API Key.` };
                }
                renderModalBody();
            });
            const epCancelEditBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Cancel' });
            epCancelEditBtn.addEventListener('click', () => {
                cmEditEndpointId = '';
                cmEditDraft = null;
                cmEditStatusNote = null;
                renderModalBody();
            });
            const epSaveEditBtn = domEl('button', { className: 'tb-btn', type: 'button', disabled: cmEditBusy, text: 'Save Changes' });
            epSaveEditBtn.addEventListener('click', async () => {
                const u = epUrlIn.value.trim();
                if (!u) { cmEditStatusNote = { kind: 'err', text: 'Endpoint Base URL is required.' }; renderModalBody(); return; }
                epSaveEditBtn.disabled = true;
                const sr = await postTurbo('custom-models/endpoint', {
                    id: ep.email,
                    label: epLblIn.value.trim(),
                    provider: epPSel.value,
                    apiFormat: epFmtSel.value,
                    apiUrl: u,
                    apiKey: epKeyIn.value.trim(),
                    contextWindow: Number(ed.contextWindow || 0),
                    activate: isEpActive,
                    target: switchTgt,
                    discoveredModels: epMods,
                });
                epSaveEditBtn.disabled = false;
                if (sr?.ok) {
                    const nextLbl = sr.endpoint?.label || epLblIn.value.trim() || ep.email;
                    cmEditEndpointId = '';
                    cmEditDraft = null;
                    cmEditStatusNote = null;
                    delete cmEndpointNotes[ep.email];
                    await loadCustomModelsData();
                    await fetchCheck(true);
                    showToast(`Updated provider "${nextLbl}"`, 'ok');
                } else {
                    cmEditStatusNote = { kind: 'err', text: sr?.error || 'Could not save provider changes.' };
                    renderModalBody();
                }
            });
            cardChildren.push(domEl('div', {
                style: 'display:flex;flex-direction:column;gap:8px;margin-top:6px;border-top:1px solid var(--tb-border);padding-top:10px;',
                attrs: { 'data-cm-inline-edit': ep.email },
            }, [
                domEl('div', { style: 'font-weight:700;font-size:13px;color:var(--tb-accent);', text: `Edit Provider Settings: ${ep.label || ep.email}` }),
                domEl('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;' }, [
                    domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Provider Preset' }), epPSel]),
                    domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'API Format' }), epFmtSel]),
                    domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Account Label' }), epLblIn]),
                    domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Default Context' }), epEditCtxCtrl]),
                ]),
                domEl('div', { style: 'display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;align-items:end;' }, [
                    domEl('div', { className: 'tb-field' }, [domEl('span', { className: 'tb-field-lbl', text: 'Endpoint Base URL' }), epUrlIn]),
                    domEl('div', { className: 'tb-field' }, [
                        domEl('span', { className: 'tb-field-lbl', text: 'API Key' }),
                        domEl('div', { style: 'display:flex;gap:6px;align-items:center;' }, [epKeyIn, epEyeBtn]),
                    ]),
                ]),
                cmEditStatusNote?.text ? domEl('div', { className: `tb-note ${cmEditStatusNote.kind === 'err' ? 'err' : 'ok'}`, text: cmEditStatusNote.text }) : null,
                domEl('div', { style: 'display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;align-items:center;' }, [epReloadSyncBtn, epCancelEditBtn, epSaveEditBtn]),
            ]));
        }

        if (isManaging) {
            const epListEl = domEl('div', { className: 'tb-model-list', style: 'max-height:240px;' });
            const epCapHint = domEl('div', { style: 'font-size:12px;color:var(--tb-muted);display:none;' });
            const getInlineFiltered = () => {
                const iq = cmManageSearchQuery.trim().toLowerCase();
                return epMods.filter((m) => {
                    if (cmManageFilterMode === 'enabled' && m.enabled === false) return false;
                    if (!iq) return true;
                    return `${m.id} ${m.displayName || ''}`.toLowerCase().includes(iq);
                });
            };
            const mngSrch = domEl('input', { className: 'tb-input', style: 'min-width:160px;flex:1;', value: cmManageSearchQuery, placeholder: `Filter ${epMods.length} models...`, attrs: { 'data-tb-focus': `cm-mng-search-${ep.email}` } });
            const mngChipAll = domEl('button', { className: 'tb-chip', type: 'button', text: 'All' });
            const mngChipEn = domEl('button', { className: 'tb-chip', type: 'button', text: 'Enabled' });
            const mngSelVis = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Enable Shown' });
            const mngClrVis = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Disable Shown' });

            const persistInlineFull = async (prevSnapshot = null) => {
                syncEpBadges();
                const res = await postTurbo('custom-models/endpoint/models', { id: ep.email, discoveredModels: epMods });
                if (res?.ok && customModelsData) {
                    const idx = (customModelsData.endpoints || []).findIndex((x) => x.email === ep.email);
                    if (idx >= 0 && res.endpoint) customModelsData.endpoints[idx] = res.endpoint;
                    if (isEpActive) {
                        try { window.__antigravityRefreshModels?.({ email: ep.email, force: true }); } catch (_) {}
                    }
                } else if (!res?.ok) {
                    if (Array.isArray(prevSnapshot)) {
                        epMods.splice(0, epMods.length, ...prevSnapshot);
                        rebuildInlineList();
                    }
                    showToast(res?.error || 'Could not update endpoint models', 'err');
                }
            };

            const rebuildInlineList = () => {
                const prevInlineScroll = epListEl.scrollTop;
                mngChipAll.classList.toggle('active', cmManageFilterMode === 'all');
                mngChipEn.classList.toggle('active', cmManageFilterMode === 'enabled');
                const filtered = getInlineFiltered();
                mngSelVis.textContent = (cmManageSearchQuery.trim() || cmManageFilterMode !== 'all') ? `Enable Shown (${filtered.length})` : 'Enable All';
                mngClrVis.textContent = (cmManageSearchQuery.trim() || cmManageFilterMode !== 'all') ? `Disable Shown (${filtered.length})` : 'Disable All';
                const items = [];
                const maxInlineShow = 400;
                if (!filtered.length) {
                    items.push(domEl('div', { style: 'padding:12px;text-align:center;font-size:12.5px;color:var(--tb-muted);', text: 'No models match filter.' }));
                    epCapHint.textContent = '';
                    epCapHint.style.display = 'none';
                } else {
                    for (const m of filtered.slice(0, maxInlineShow)) {
                        const cb = domEl('input', { type: 'checkbox', checked: m.enabled !== false });
                        cb.addEventListener('change', async () => {
                            const prevVal = !cb.checked;
                            m.enabled = cb.checked;
                            syncEpBadges();
                            if (cmManageFilterMode === 'enabled' && !cb.checked) rebuildInlineList();
                            const res = await postTurbo('custom-models/endpoint/models', { id: ep.email, toggleModelId: m.id, enabled: cb.checked });
                            if (res?.ok && customModelsData) {
                                const idx = (customModelsData.endpoints || []).findIndex((x) => x.email === ep.email);
                                if (idx >= 0 && res.endpoint) customModelsData.endpoints[idx] = res.endpoint;
                                if (isEpActive) {
                                    try { window.__antigravityRefreshModels?.({ email: ep.email, force: true }); } catch (_) {}
                                }
                            } else if (!res?.ok) {
                                m.enabled = prevVal;
                                cb.checked = prevVal;
                                syncEpBadges();
                                rebuildInlineList();
                                showToast(res?.error || 'Could not update model toggle', 'err');
                            }
                        });
                        const modelCtxCtrl = buildContextWindowControl({
                            value: m.contextWindow || 0,
                            defaultLabel: 'Endpoint Def',
                            presets: [0, 64000, 128000, 160000, 200000, 256000, 400000, 500000, 1000000],
                            compact: true,
                            title: `Context window for ${m.id}`,
                            onSave: async (v) => {
                                const hadPrev = Object.prototype.hasOwnProperty.call(m, 'contextWindow');
                                const prevCtx = m.contextWindow;
                                if (v > 0) m.contextWindow = v;
                                else delete m.contextWindow;
                                const res = await postTurbo('custom-models/endpoint/models', { id: ep.email, modelContextId: m.id, contextWindow: v });
                                if (res?.ok && customModelsData) {
                                    const idx = (customModelsData.endpoints || []).findIndex((x) => x.email === ep.email);
                                    if (idx >= 0 && res.endpoint) customModelsData.endpoints[idx] = res.endpoint;
                                    if (isEpActive) {
                                        try { window.__antigravityRefreshModels?.({ email: ep.email, force: true }); } catch (_) {}
                                    }
                                    showToast(`Updated ${m.id} context to ${v ? formatContextTokensLabel(v) : 'Endpoint Default'}`, 'ok');
                                } else {
                                    if (hadPrev) m.contextWindow = prevCtx;
                                    else delete m.contextWindow;
                                    showToast(res?.error || 'Could not update model context', 'err');
                                }
                            },
                        });
                        items.push(domEl('div', { className: 'tb-model-row' }, [
                            domEl('label', { style: 'display:flex;align-items:center;gap:8px;min-width:0;flex:1 1 180px;max-width:100%;cursor:pointer;' }, [
                                cb,
                                domEl('span', { text: m.displayName || m.id, style: 'font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;' }),
                                m.displayName && m.displayName !== m.id ? domEl('span', { text: m.id, style: 'font-size:11.5px;color:var(--tb-muted);font-family:ui-monospace,monospace;overflow-wrap:anywhere;' }) : null,
                            ]),
                            domEl('div', { style: 'display:flex;align-items:center;gap:4px;flex-wrap:wrap;max-width:100%;' }, [
                                modelCtxCtrl,
                                m.supportsThinking ? domEl('span', { className: 'tb-badge', text: 'Reasoning' }) : null,
                                m.supportsVision ? domEl('span', { className: 'tb-badge', text: 'Vision' }) : null,
                            ]),
                        ]));
                    }
                    if (filtered.length > maxInlineShow) {
                        epCapHint.textContent = `Showing ${maxInlineShow} of ${filtered.length} matching models — narrow search to reach others.`;
                        epCapHint.style.display = '';
                    } else {
                        epCapHint.textContent = '';
                        epCapHint.style.display = 'none';
                    }
                }
                epListEl.replaceChildren(...items);
                epListEl.scrollTop = prevInlineScroll;
                syncEpBadges();
            };

            let mngSearchDeb = null;
            mngSrch.addEventListener('input', () => {
                cmManageSearchQuery = mngSrch.value;
                if (mngSearchDeb) clearTimeout(mngSearchDeb);
                mngSearchDeb = setTimeout(rebuildInlineList, 100);
            });
            mngChipAll.addEventListener('click', () => { cmManageFilterMode = 'all'; rebuildInlineList(); });
            mngChipEn.addEventListener('click', () => { cmManageFilterMode = 'enabled'; rebuildInlineList(); });
            mngSelVis.addEventListener('click', () => {
                const snap = epMods.map((x) => ({ ...x }));
                getInlineFiltered().forEach((m) => { m.enabled = true; });
                rebuildInlineList();
                void persistInlineFull(snap);
            });
            mngClrVis.addEventListener('click', () => {
                const snap = epMods.map((x) => ({ ...x }));
                getInlineFiltered().forEach((m) => { m.enabled = false; });
                rebuildInlineList();
                void persistInlineFull(snap);
            });

            const mngManIn = domEl('input', { className: 'tb-input', style: 'min-width:160px;flex:1;', value: cmManageManualVal, placeholder: 'Add extra model ID to this endpoint...', attrs: { 'data-tb-focus': `cm-mng-man-${ep.email}` } });
            mngManIn.addEventListener('input', () => { cmManageManualVal = mngManIn.value; });
            const addInlineModel = async () => {
                const slug = mngManIn.value.trim();
                if (!slug) return;
                const snap = epMods.map((x) => ({ ...x }));
                const existing = epMods.find((x) => String(x.id || '').toLowerCase() === slug.toLowerCase());
                if (existing) { existing.enabled = true; existing._manual = true; existing.manual = true; }
                else epMods.unshift({ id: slug, displayName: slug, enabled: true, supportsVision: true, _manual: true, manual: true });
                cmManageManualVal = '';
                mngManIn.value = '';
                rebuildInlineList();
                await persistInlineFull(snap);
                showToast(`Added "${slug}" to ${ep.label || ep.email}`, 'ok');
            };
            const mngManBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: '+ Add ID' });
            mngManBtn.addEventListener('click', () => { void addInlineModel(); });
            mngManIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); void addInlineModel(); } });

            rebuildInlineList();
            cardChildren.push(domEl('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-top:6px;border-top:1px solid var(--tb-border);padding-top:10px;' }, [
                domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;' }, [mngSrch, mngChipAll, mngChipEn, mngSelVis, mngClrVis]),
                epListEl,
                epCapHint,
                domEl('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center;' }, [mngManIn, mngManBtn]),
            ]));
        }
        cardChildren.push(buildUtilityRuleSection({
            targetKind: 'account',
            targetKey: ep.email,
            defaultAccountId: ep.email,
            title: 'Chat Title & Utility Model (This Provider)',
            subtitle: 'Separate rule for ' + (ep.label || ep.email),
            inline: true,
        }));
        nodes.push(domEl('div', { className: 'tb-card', style: isEditingThis ? 'border-color:var(--tb-accent);' : '' }, cardChildren));
    }
    for (const m of savedList) {
        const legKey = `legacy:${m.name}`;
        const armedLegDel = cmArmedDeleteId === legKey;
        const togBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: m.enabled === false ? 'Enable' : 'Disable' });
        togBtn.addEventListener('click', async () => { const r = await postTurbo('custom-models', { model: { ...m, enabled: m.enabled === false } }); if (r?.ok) void loadCustomModelsData(); });
        const delBtn = domEl('button', { className: armedLegDel ? 'tb-btn warn' : 'tb-btn sec', type: 'button', style: armedLegDel ? '' : 'color:var(--tb-red);', text: armedLegDel ? 'Confirm Delete?' : 'Delete' });
        delBtn.addEventListener('click', () => { cmArmedDeleteId = armedLegDel ? '' : legKey; renderModalBody(); });
        const legChildren = [
            domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
                domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                    domEl('div', { text: `${m.displayName || m.name} (Legacy Entry)`, style: 'font-weight:700;font-size:13px;' }),
                    domEl('div', { text: `${m.externalModelName || m.name}  •  ${m.apiUrl || ''}`, style: 'font-size:12px;color:var(--tb-muted);' }),
                ]),
                domEl('div', { style: 'display:flex;gap:6px;' }, [togBtn, delBtn]),
            ]),
        ];
        if (armedLegDel) {
            const cLegBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Cancel' });
            cLegBtn.addEventListener('click', () => { cmArmedDeleteId = ''; renderModalBody(); });
            const yLegBtn = domEl('button', { className: 'tb-btn danger', type: 'button', text: 'Confirm Delete' });
            yLegBtn.addEventListener('click', async () => {
                cmArmedDeleteId = '';
                const r = await postTurbo('custom-models/delete', { name: m.name });
                if (r?.ok) void loadCustomModelsData();
            });
            legChildren.push(domEl('div', {
                style: 'padding:8px 10px;border-radius:10px;border:1px solid rgba(242,139,130,0.55);background:rgba(242,139,130,0.10);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;',
            }, [
                domEl('span', { text: `Delete legacy entry "${m.displayName || m.name}"?`, style: 'font-size:12.5px;color:var(--tb-red);font-weight:600;' }),
                domEl('div', { style: 'display:flex;gap:6px;' }, [cLegBtn, yLegBtn]),
            ]));
        }
        nodes.push(domEl('div', { className: 'tb-card' }, legChildren));
    }
}
