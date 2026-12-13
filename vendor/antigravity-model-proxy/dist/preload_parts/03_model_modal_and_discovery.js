async function openDiscoverGatewayModels(gateway) {
    const { body, status, close } = openModal(`Discover Models · ${gateway.provider}`);
    setStatus(status, 'Fetching models from gateway…');
    const container = element('div');
    body.append(container);

    try {
        const result = requireSuccess(await storageAPI.discoverModels(gateway));
        const choices = result.models || [];
        if (!choices.length) {
            setStatus(status, 'Gateway returned no models. You can enter a model ID manually below.');
        } else {
            setStatus(status, `Found ${choices.length} models. Select models to add:`);
        }

        const selected = new Set();
        const discoveryFilter = element('div', 'agy-filter');
        const searchInput = field(discoveryFilter, 'Search models', 'agy-disc-search', '', 'search');
        searchInput.placeholder = 'Filter models by name or ID';

        const toolbar = element('div', 'agy-actions');
        const countLabel = element('span', 'agy-muted', `${choices.length} models found`);
        const selectAllBtn = button('Select All', () => {
            const q = searchInput.value.trim().toLowerCase();
            choices.forEach((m) => {
                if (!q || (m.id && m.id.toLowerCase().includes(q)) || (m.displayName && m.displayName.toLowerCase().includes(q))) {
                    selected.add(m.id);
                }
            });
            renderChoices();
        });
        const selectFreeBtn = button('Select Free & Stealth', () => {
            choices.forEach((m) => {
                if (/free|stealth/i.test(m.id || '') || /free|stealth/i.test(m.displayName || '') || /free|stealth/i.test(m.name || '')) {
                    selected.add(m.id);
                }
            });
            renderChoices();
        });
        const deselectAllBtn = button('Deselect All', () => {
            selected.clear();
            renderChoices();
        });
        toolbar.append(countLabel, selectAllBtn, selectFreeBtn, deselectAllBtn);

        const listWrapper = element('div', 'agy-discovery-list');
        listWrapper.style.maxHeight = '280px';
        listWrapper.style.overflowY = 'auto';
        listWrapper.style.margin = '10px 0';

        function renderChoices() {
            listWrapper.replaceChildren();
            const q = searchInput.value.trim().toLowerCase();
            const filtered = choices.filter((m) =>
                !q || (m.id && m.id.toLowerCase().includes(q)) || (m.displayName && m.displayName.toLowerCase().includes(q))
            );
            countLabel.textContent = `${filtered.length} of ${choices.length} models · ${selected.size} selected`;
            for (const choice of filtered) {
                const isAlreadyAdded = modelList.some((m) => m.provider === gateway.provider && m.externalModelName === choice.id);
                const label = element('label', 'agy-checkbox-item');
                label.style.display = 'flex';
                label.style.alignItems = 'center';
                label.style.gap = '8px';
                label.style.padding = '4px 0';
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = selected.has(choice.id);
                cb.addEventListener('change', () => {
                    if (cb.checked)
                        selected.add(choice.id);
                    else
                        selected.delete(choice.id);
                    countLabel.textContent = `${filtered.length} of ${choices.length} models · ${selected.size} selected`;
                });
                const nameSpan = element('span', '', choice.displayName && choice.displayName !== choice.id ? `${choice.displayName} (${choice.id})` : choice.id);
                if (isAlreadyAdded) {
                    const badge = element('span', 'agy-badge', ' (added)');
                    badge.style.opacity = '0.6';
                    badge.style.fontSize = '11px';
                    nameSpan.append(badge);
                }
                label.append(cb, nameSpan);
                listWrapper.append(label);
            }
        }

        searchInput.addEventListener('input', renderChoices);
        renderChoices();

        const bottomActions = element('div', 'agy-actions');
        bottomActions.append(button('Add Selected Models', async () => {
            if (!selected.size)
                throw new Error('Please select at least one model.');
            let saved = 0;
            const allocatedNames = new Set(modelList.map((m) => m.name));
            const getUniqueBatchName = (base) => {
                let name = base, index = 2;
                while (allocatedNames.has(name) || modelList.some((model) => model.name === name))
                    name = `${base}-${index++}`;
                allocatedNames.add(name);
                return name;
            };
            for (const choice of choices.filter((m) => selected.has(m.id))) {
                const prior = modelList.find((m) => m.provider === gateway.provider && (m.externalModelName === choice.id || m.name === `models/${gateway.provider}/${choice.id}`));
                let ctx = choice.contextWindow;
                let maxOut = choice.maxOutputTokens;
                if (ctx && maxOut && maxOut >= ctx) {
                    maxOut = Math.min(maxOut, Math.floor(ctx * 0.75));
                }
                const config = {
                    name: prior?.name || getUniqueBatchName(`models/${gateway.provider}/${choice.id}`),
                    displayName: choice.displayName || choice.id,
                    provider: gateway.provider,
                    apiUrl: normalizeBaseUrl(gateway.apiUrl),
                    apiKey: gateway.apiKey,
                    ...(prior ? { originalName: prior.name } : { copyFrom: gateway.name }),
                    apiFormat: gateway.apiFormat || 'openai',
                    externalModelName: choice.id,
                    enabled: true,
                    contextWindow: ctx,
                    maxOutputTokens: maxOut,
                    supportsVision: choice.supportsVision,
                    supportsThinking: choice.supportsThinking,
                };
                requireSuccess(await storageAPI.saveCustomModel(config));
                saved++;
            }
            await modelsChanged();
            setStatus(status, `Successfully added ${saved} models! Models synced dynamically to Chat.`);
            setTimeout(close, 700);
        }, status, true));

        // Manual entry toggle
        const manualToggle = element('details');
        manualToggle.style.marginTop = '14px';
        const manualSummary = element('summary', 'agy-muted', 'Enter model ID manually');
        manualSummary.style.cursor = 'pointer';
        manualSummary.style.fontSize = '12px';
        const manualBox = element('div');
        manualBox.style.padding = '8px 0';
        const manualId = field(manualBox, 'Model ID', 'agy-manual-model-id', '');
        manualId.placeholder = 'e.g. gpt-4o, claude-3-5-sonnet';
        const manualName = field(manualBox, 'Display Name (optional)', 'agy-manual-model-name', '');
        const manualBtn = button('+ Add Manual Model', async () => {
            const idVal = manualId.value.trim();
            if (!idVal)
                throw new Error('Model ID is required.');
            const prior = modelList.find((m) => m.provider === gateway.provider && (m.externalModelName === idVal || m.name === `models/${gateway.provider}/${idVal}`));
            const config = {
                name: prior?.name || uniqueName(`models/${gateway.provider}/${idVal}`),
                displayName: manualName.value.trim() || idVal,
                provider: gateway.provider,
                apiUrl: gateway.apiUrl,
                apiKey: gateway.apiKey,
                ...(prior ? { originalName: prior.name } : { copyFrom: gateway.name }),
                apiFormat: gateway.apiFormat || 'openai',
                externalModelName: idVal,
                enabled: true,
            };
            requireSuccess(await storageAPI.saveCustomModel(config));
            await modelsChanged();
            setStatus(status, `Model ${idVal} added successfully!`);
            setTimeout(close, 700);
        }, status);
        manualBox.append(manualBtn);
        manualToggle.append(manualSummary, manualBox);

        container.append(discoveryFilter, toolbar, listWrapper, bottomActions, manualToggle);
    }
    catch (err) {
        setStatus(status, String(err?.message || err), true);
        const manualBox = element('div');
        manualBox.style.marginTop = '12px';
        const manualId = field(manualBox, 'Model ID', 'agy-manual-model-id-err', '');
        manualId.placeholder = 'e.g. gpt-4o, claude-3-5-sonnet';
        const manualName = field(manualBox, 'Display Name (optional)', 'agy-manual-model-name-err', '');
        const manualBtn = button('Save Manual Model', async () => {
            const idVal = manualId.value.trim();
            if (!idVal)
                throw new Error('Model ID is required.');
            const prior = modelList.find((m) => m.provider === gateway.provider && (m.externalModelName === idVal || m.name === `models/${gateway.provider}/${idVal}`));
            const config = {
                name: prior?.name || uniqueName(`models/${gateway.provider}/${idVal}`),
                displayName: manualName.value.trim() || idVal,
                provider: gateway.provider,
                apiUrl: gateway.apiUrl,
                apiKey: gateway.apiKey,
                ...(prior ? { originalName: prior.name } : { copyFrom: gateway.name }),
                apiFormat: gateway.apiFormat || 'openai',
                externalModelName: idVal,
                enabled: true,
            };
            requireSuccess(await storageAPI.saveCustomModel(config));
            await modelsChanged();
            setStatus(status, `Model ${idVal} added successfully!`);
            setTimeout(close, 700);
        }, status, true);
        manualBox.append(manualBtn);
        container.append(manualBox);
    }
}
async function openModelModal(existing, mode = 'edit') {
    const { body, status, close } = openModal(mode === 'duplicate'
        ? 'Duplicate model'
        : mode === 'discover'
            ? 'Discover provider models'
            : mode === 'add-to-gateway'
                ? `Add model to ${existing?.provider || 'gateway'}`
                : existing
                    ? 'Edit model'
                    : 'Add custom model');
    try {
        const presets = await storageAPI.getPresets();
        if (!body.isConnected)
            return;
        const providers = [...presets];
        if (existing && !providers.some((preset) => preset.id === existing.provider))
            providers.push({
                id: existing.provider,
                label: existing.provider,
                defaultUrl: existing.apiUrl,
                apiFormat: existing.apiFormat || 'openai',
                keyRequired: false,
            });
        if (!providers.length)
            throw new Error('Provider presets are unavailable. Close this dialog and try again.');
        const provider = selectField(body, 'Provider', 'agy-provider', providers.map((preset) => [preset.id, preset.label]), existing?.provider || providers[0].id);
        const preset = () => providers.find((value) => value.id === provider.value) || providers[0];
        const apiUrl = field(body, 'API URL', 'agy-api-url', normalizeBaseUrl(existing?.apiUrl || preset().defaultUrl), 'url');
        const apiKey = field(body, 'API key', 'agy-api-key', existing?.apiKey === 'none' ? '' : existing?.apiKey || '', 'password');
        apiKey.placeholder = preset().keyRequired ? 'Enter provider API key' : 'Optional for local servers';
        const apiFormat = selectField(body, 'API format', 'agy-api-format', [
            ['openai', 'OpenAI compatible'],
            ['responses', 'OpenAI Responses (/v1/responses)'],
            ['codex', 'OpenAI Codex (Responses)'],
            ['anthropic', 'Anthropic Messages'],
            ['google', 'Google Gemini'],
        ], existing?.apiFormat || preset().apiFormat);
        const grid = element('div', 'agy-grid');
        const modelId = field(grid, 'Provider model ID', 'agy-model-id', mode === 'discover' || mode === 'add-to-gateway' ? '' : existing?.externalModelName || '');
        const displayName = field(grid, 'Display name', 'agy-display-name', mode === 'duplicate'
            ? `${existing?.displayName || existing?.externalModelName || ''} copy`
            : mode === 'discover' || mode === 'add-to-gateway'
                ? ''
                : existing?.displayName || '');
        body.append(grid);
        const name = field(body, 'Configuration name (unique)', 'agy-model-name', mode === 'duplicate' ? uniqueName(`${existing?.name}-copy`) : mode === 'discover' || mode === 'add-to-gateway' ? '' : existing?.name || '');
        name.placeholder = 'Generated from provider and model ID when left blank';
        const description = field(body, 'Description', 'agy-description', String(existing?.description || ''));
        const googleConfig = element('div');
        googleConfig.id = 'agy-google-account-config';
        const googleProject = field(googleConfig, 'Default Cloud Code project (optional)', 'agy-google-project', String(existing?.googleProject || ''));
        const initialPool = existing?.googlePool;
        const poolGrid = element('div', 'agy-grid');
        const poolStrategy = selectField(poolGrid, 'Account selection', 'agy-google-pool-strategy', [
            ['round-robin', 'Round robin'],
            ['least-loaded', 'Least loaded'],
            ['quota', 'Remaining quota'],
        ], initialPool?.strategy || 'least-loaded');
        const poolConcurrency = field(poolGrid, 'Maximum requests per account', 'agy-google-pool-concurrency', String(initialPool?.maxConcurrency || 2), 'number');
        const poolCooldown = field(poolGrid, 'Account cooldown (milliseconds)', 'agy-google-pool-cooldown', String(initialPool?.cooldownMs || 60000), 'number');
        googleConfig.append(poolGrid);
        const readAccounts = createGoogleAccountPanel(googleConfig, Array.isArray(existing?.googleAccounts) ? existing.googleAccounts : [], existing?.name);
        const updateGoogleVisibility = () => {
            const isGoogle = provider.value === 'google-cloudcode';
            googleConfig.hidden = !isGoogle;
            apiKey.closest('label').hidden = isGoogle;
            apiFormat.closest('label').hidden = isGoogle;
        };
        updateGoogleVisibility();
        body.append(googleConfig);
        const advanced = element('details');
        advanced.append(element('summary', '', 'Advanced settings'));
        const advancedGrid = element('div', 'agy-grid');
        const effort = selectField(advancedGrid, 'Reasoning effort', 'agy-reasoning-effort', ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((value) => [
            value,
            value || 'Provider default',
        ]), String(existing?.reasoningEffort || ''));
        const thinking = field(advancedGrid, 'Thinking budget (tokens)', 'agy-thinking-budget', existing?.thinkingBudget != null ? String(existing.thinkingBudget) : '', 'number');
        const maxOutput = field(advancedGrid, 'Maximum output tokens', 'agy-max-output', existing?.maxOutputTokens != null ? String(existing.maxOutputTokens) : '', 'number');
        const context = field(advancedGrid, 'Context window (tokens)', 'agy-context-window', existing?.contextWindow != null ? String(existing.contextWindow) : '', 'number');
        const timeout = field(advancedGrid, 'Request timeout (milliseconds)', 'agy-timeout', existing?.timeout != null ? String(existing.timeout) : '', 'number');
        const retries = field(advancedGrid, 'Maximum retries (0–5)', 'agy-max-retries', existing?.maxRetries != null ? String(existing.maxRetries) : '', 'number');
        retries.max = '5';
        const vision = selectField(advancedGrid, 'Image input', 'agy-vision', [
            ['', 'Auto detect'],
            ['true', 'Supported'],
            ['false', 'Unsupported'],
        ], existing?.supportsVision == null ? '' : String(existing.supportsVision));
        const rawUrl = selectField(advancedGrid, 'Endpoint path', 'agy-raw-url', [
            ['false', 'Normalize for provider'],
            ['true', 'Use exactly as entered'],
        ], String(existing?.rawUrl === true));
        const tls = selectField(advancedGrid, 'TLS certificates', 'agy-tls', [
            ['false', 'Verify certificates'],
            ['true', 'Allow self-signed certificates'],
        ], String(existing?.allowUnauthorized === true));
        const enabled = selectField(advancedGrid, 'Model state', 'agy-enabled', [
            ['true', 'Enabled'],
            ['false', 'Disabled'],
        ], String(existing?.enabled !== false));
        advanced.append(advancedGrid);
        const fallbacks = field(advanced, 'Fallback model configuration names (comma separated)', 'agy-fallback-models', Array.isArray(existing?.fallbackModels) ? existing.fallbackModels.join(', ') : '');
        const headers = jsonField(advanced, 'Custom headers (JSON)', 'agy-custom-headers', existing?.customHeaders);
        const extraBody = jsonField(advanced, 'Additional request fields (JSON)', 'agy-extra-body', existing?.extraBody);
        const breaker = existing?.circuitBreaker;
        const breakerGrid = element('div', 'agy-grid');
        const breakerEnabled = selectField(breakerGrid, 'Circuit breaker', 'agy-breaker-enabled', [
            ['', 'Default'],
            ['true', 'Enabled'],
            ['false', 'Disabled'],
        ], breaker?.enabled == null ? '' : String(breaker.enabled));
        const breakerThreshold = field(breakerGrid, 'Failures before cooldown', 'agy-breaker-threshold', breaker?.failureThreshold != null ? String(breaker.failureThreshold) : '', 'number');
        const breakerCooldown = field(breakerGrid, 'Cooldown (milliseconds)', 'agy-breaker-cooldown', breaker?.cooldownMs != null ? String(breaker.cooldownMs) : '', 'number');
        advanced.append(breakerGrid);
        body.append(advanced);
        const discovery = element('div', 'agy-discovery');
        const discoveryFilter = element('div');
        discoveryFilter.hidden = true;
        const discoverySearch = field(discoveryFilter, 'Search provider models', 'agy-discovery-search', '', 'search');
        discoverySearch.placeholder = 'Filter by model name or ID';
        discoverySearch.addEventListener('input', () => showChoices());
        let choices = [];
        const selected = new Set();
        function connection() {
            return {
                provider: provider.value,
                apiUrl: validUrl(apiUrl.value),
                apiKey: apiKey.value.trim() || 'none',
                apiFormat: apiFormat.value,
                name: existing?.name,
                allowUnauthorized: tls.value === 'true',
                externalModelName: modelId.value.trim(),
                customHeaders: readJson(headers, 'Custom headers'),
                rawUrl: rawUrl.value === 'true',
                ...(provider.value === 'google-cloudcode'
                    ? {
                        googleAccounts: readAccounts(),
                        googleProject: googleProject.value.trim(),
                        googlePool: {
                            strategy: poolStrategy.value,
                            maxConcurrency: readNumber(poolConcurrency, 'Account concurrency', 1),
                            cooldownMs: readNumber(poolCooldown, 'Account cooldown', 1),
                        },
                    }
                    : {}),
            };
        }
        function modelConfig(id, title, localName) {
            if (!id.trim() || /\s/.test(id.trim()))
                throw new Error('Enter a model ID without spaces.');
            if (preset().keyRequired && !apiKey.value.trim())
                throw new Error('Enter an API key for this provider.');
            if (provider.value === 'google-cloudcode' && !readAccounts().some((account) => account.enabled !== false))
                throw new Error('Add and enable at least one Google account.');
            const maxRetries = readNumber(retries, 'Maximum retries');
            if (maxRetries != null && maxRetries > 5)
                throw new Error('Maximum retries cannot exceed 5.');
            const customHeaders = readJson(headers, 'Custom headers');
            if (customHeaders && Object.values(customHeaders).some((value) => typeof value !== 'string'))
                throw new Error('Custom header values must be strings.');
            return {
                ...(mode === 'edit' && existing ? existing : {}),
                ...connection(),
                name: localName || name.value.trim() || uniqueName(`models/${provider.value}/${id}`),
                provider: provider.value,
                apiUrl: normalizeBaseUrl(apiUrl.value.trim()),
                apiKey: apiKey.value.trim() || 'none',
                externalModelName: id.trim(),
                displayName: title || id.trim(),
                description: description.value.trim(),
                enabled: enabled.value === 'true',
                apiFormat: apiFormat.value,
                googleAccounts: provider.value === 'google-cloudcode' ? readAccounts() : undefined,
                googleProject: provider.value === 'google-cloudcode' ? googleProject.value.trim() || undefined : undefined,
                googlePool: provider.value === 'google-cloudcode'
                    ? {
                        strategy: poolStrategy.value,
                        maxConcurrency: readNumber(poolConcurrency, 'Account concurrency', 1),
                        cooldownMs: readNumber(poolCooldown, 'Account cooldown', 1),
                    }
                    : undefined,
                reasoningEffort: effort.value || undefined,
                thinkingBudget: readNumber(thinking, 'Thinking budget'),
                maxOutputTokens: readNumber(maxOutput, 'Maximum output tokens', 1),
                contextWindow: readNumber(context, 'Context window', 1),
                timeout: readNumber(timeout, 'Timeout', 1),
                maxRetries,
                fallbackModels: fallbacks.value
                    .split(',')
                    .map((value) => value.trim())
                    .filter(Boolean),
                customHeaders,
                extraBody: readJson(extraBody, 'Additional request fields'),
                supportsVision: vision.value === '' ? undefined : vision.value === 'true',
                rawUrl: rawUrl.value === 'true',
                allowUnauthorized: tls.value === 'true',
                circuitBreaker: breakerEnabled.value || breakerThreshold.value || breakerCooldown.value
                    ? {
                        enabled: breakerEnabled.value !== 'false',
                        failureThreshold: readNumber(breakerThreshold, 'Failure threshold', 1),
                        cooldownMs: readNumber(breakerCooldown, 'Cooldown', 1),
                    }
                    : undefined,
                ...(existing?.name && mode === 'edit'
                    ? { originalName: existing.name }
                    : existing?.name
                        ? { copyFrom: existing.name }
                        : {}),
            };
        }
        function showChoices() {
            discovery.replaceChildren();
            discoveryFilter.hidden = !choices.length;
            if (!choices.length)
                return;
            const query = discoverySearch.value.trim().toLowerCase();
            const visible = choices.filter((model) => `${model.displayName || ''} ${model.id}`.toLowerCase().includes(query));
            const toolbar = element('div', 'agy-actions');
            const count = element('span', 'agy-muted', `${visible.length} of ${choices.length} models · ${selected.size} selected`);
            toolbar.append(count, button(query ? 'Select filtered' : 'Select all', () => {
                for (const model of visible)
                    selected.add(model.id);
                showChoices();
            }, status), button('Clear selection', () => {
                selected.clear();
                showChoices();
            }, status));
            discovery.append(toolbar);
            if (!visible.length)
                discovery.append(element('p', 'agy-muted', 'No provider models match this search.'));
            for (const model of visible) {
                const label = element('label', 'agy-choice');
                const checkbox = element('input');
                checkbox.type = 'checkbox';
                checkbox.checked = selected.has(model.id);
                checkbox.addEventListener('change', () => {
                    if (checkbox.checked)
                        selected.add(model.id);
                    else
                        selected.delete(model.id);
                    count.textContent = `${visible.length} of ${choices.length} models · ${selected.size} selected`;
                });
                label.append(checkbox, element('span', '', model.displayName && model.displayName !== model.id ? `${model.displayName} · ${model.id}` : model.id));
                discovery.append(label);
            }
        }
        const actions = element('div', 'agy-actions');
        actions.append(button('Test connection', async () => {
            setStatus(status, 'Testing…');
            const result = requireSuccess(await storageAPI.testModelConnection(connection()));
            setStatus(status, result.message || 'Connection successful.');
        }, status), button('Fetch provider models', async () => {
            setStatus(status, 'Fetching models…');
            const result = await storageAPI.discoverModels(connection());
            requireSuccess(result);
            choices = result.models || [];
            discoverySearch.value = '';
            selected.clear();
            showChoices();
            setStatus(status, choices.length
                ? 'Select models below, then choose Add selected.'
                : 'This provider returned no models. You can enter a model ID manually.');
        }, status), button('Save model', async () => {
            if (existing && (existing.name || existing.displayName || existing.externalModelName)) {
                const nextCfg = modelConfig(modelId.value, displayName.value.trim());
                if (existing.name && existing.name !== nextCfg.name) {
                    recordDeletedModel(existing);
                }
            }
            requireSuccess(await storageAPI.saveCustomModel(modelConfig(modelId.value, displayName.value.trim())));
            await modelsChanged();
            close();
        }, status, true));
        body.append(actions, discoveryFilter, discovery);
        body.append(button('Add selected', async () => {
            if (!selected.size)
                throw new Error('Select at least one model from the fetched list.');
            let saved = 0;
            for (const choice of choices.filter((model) => selected.has(model.id))) {
                const prior = modelList.find((model) => model.provider === provider.value &&
                    model.apiUrl === apiUrl.value.trim() &&
                    model.externalModelName === choice.id);
                const config = modelConfig(choice.id, choice.displayName || choice.id, prior?.name || uniqueName(`models/${provider.value}/${choice.id}`));
                // Prefer explicit form overrides; otherwise retain the catalog's advertised limits/capabilities.
                for (const key of ['contextWindow', 'maxOutputTokens', 'supportsVision', 'supportsThinking']) {
                    if (config[key] === undefined && choice[key] !== undefined)
                        config[key] = choice[key];
                }
                if (typeof config.contextWindow === 'number' &&
                    typeof config.maxOutputTokens === 'number' &&
                    config.maxOutputTokens >= config.contextWindow &&
                    !maxOutput.value.trim()) {
                    config.maxOutputTokens = config.contextWindow > 1 ? config.contextWindow - 1 : undefined;
                }
                delete config.originalName;
                if (prior)
                    config.originalName = prior.name;
                else if (existing?.name)
                    config.copyFrom = existing.name;
                requireSuccess(await storageAPI.saveCustomModel(config));
                saved++;
            }
            await modelsChanged();
            setStatus(status, `Saved ${saved} models.`);
        }, status));
        provider.addEventListener('change', () => {
            apiUrl.value = normalizeBaseUrl(preset().defaultUrl);
            apiFormat.value = preset().apiFormat;
            apiKey.value = '';
            choices = [];
            selected.clear();
            discoverySearch.value = '';
            showChoices();
            updateGoogleVisibility();
        });
    }
    catch (error) {
        setStatus(status, error instanceof Error ? error.message : 'Could not open model settings.', true);
    }
}
async function openImportExport(kind) {
    const { body, status } = openModal(kind === 'export' ? 'Export models' : 'Import models');
    body.append(element('p', 'agy-muted', kind === 'export'
        ? 'Credentials are removed from this export. Add API keys on the destination device.'
        : 'Paste a model configuration as JSON or an exported base64 string. Existing configurations are merged by name.'));
    const input = jsonField(body, 'Configuration', 'agy-config-json', undefined);
    input.rows = 14;
    if (kind === 'export') {
        input.readOnly = true;
        try {
            input.value = JSON.stringify(await electron_1.ipcRenderer.invoke('storage:export-custom-models'), null, 2);
        }
        catch (error) {
            setStatus(status, String(error), true);
        }
        const actions = element('div', 'agy-actions');
        actions.append(button('Select all', () => {
            input.focus();
            input.select();
        }, status), button('Copy JSON', async () => {
            await navigator.clipboard.writeText(input.value);
            setStatus(status, 'Configuration copied.');
        }, status));
        body.append(actions);
    }
    else {
        const file = field(body, 'Or choose a JSON file', 'agy-import-file', '', 'file');
        file.accept = '.json,application/json';
        file.addEventListener('change', async () => {
            try {
                const selected = file.files?.[0];
                if (!selected)
                    return;
                if (selected.size > 2 * 1024 * 1024)
                    throw new Error('Configuration files must be smaller than 2 MB.');
                input.value = await selected.text();
            }
            catch (error) {
                setStatus(status, String(error), true);
            }
        });
        body.append(button('Import configuration', async () => {
            if (!input.value.trim())
                throw new Error('Paste a configuration or choose a file first.');
            const result = requireSuccess(await electron_1.ipcRenderer.invoke('storage:import-custom-models', input.value.trim()));
            await modelsChanged();
            setStatus(status, `Imported ${result.count ?? 0} models. Add any missing API keys before use.`);
        }, status, true));
    }
}
async function discoverLocal() {
    const { body, status } = openModal('Local model servers');
    setStatus(status, 'Checking Ollama, LM Studio and llama.cpp on this computer…');
    try {
        const result = (await electron_1.ipcRenderer.invoke('storage:discover-local'));
        requireSuccess(result);
        if (!body.isConnected)
            return;
        setStatus(status, result.servers?.length
            ? 'Choose a server to configure its models.'
            : 'No local model servers were found. Start a server or add its URL manually.');
        for (const server of result.servers || []) {
            const row = element('div', 'agy-row');
            row.append(element('span', '', `${server.provider} · ${server.models.length} models`), element('div', 'agy-muted', server.apiUrl), button('Configure', () => openModelModal({ name: '', provider: server.provider, apiUrl: server.apiUrl, apiKey: 'none', externalModelName: '' }, 'discover'), status));
            body.append(row);
        }
    }
    catch (error) {
        setStatus(status, String(error), true);
    }
}
async function openGateway() {
    const { body, status } = openModal('Remote gateway');
    try {
        const saved = (await electron_1.ipcRenderer.invoke('storage:get-gateway'));
        if (!body.isConnected)
            return;
        body.append(element('p', 'agy-muted', 'Connect to your proxy gateway to import its model aliases and open its management dashboard.'));
        const url = field(body, 'Gateway URL', 'agy-gateway-url', saved?.url || '', 'url');
        const token = field(body, 'Gateway token', 'agy-gateway-token', saved?.token || '', 'password');
        const dashboard = field(body, 'Dashboard URL (optional)', 'agy-dashboard-url', saved?.dashboardUrl || '', 'url');
        const config = () => ({
            url: validUrl(url.value),
            token: token.value.trim(),
            dashboardUrl: dashboard.value.trim() ? validUrl(dashboard.value) : '',
        });
        const save = async () => {
            requireSuccess(await electron_1.ipcRenderer.invoke('storage:save-gateway', config()));
        };
        const actions = element('div', 'agy-actions');
        actions.append(button('Save connection', async () => {
            await save();
            setStatus(status, 'Gateway connection saved.');
        }, status, true), button('Test gateway', async () => {
            setStatus(status, 'Connecting…');
            const result = requireSuccess(await electron_1.ipcRenderer.invoke('storage:test-gateway', config()));
            setStatus(status, result.message || 'Gateway reachable and authentication accepted.');
        }, status), button('Import model aliases', async () => {
            await save();
            const result = requireSuccess(await electron_1.ipcRenderer.invoke('storage:import-gateway-models'));
            await modelsChanged();
            setStatus(status, `Imported ${result.count ?? 0} gateway models.`);
        }, status), button('Open dashboard', async () => {
            await save();
            requireSuccess(await electron_1.ipcRenderer.invoke('storage:open-gateway-dashboard'));
        }, status));
        body.append(actions);
    }
    catch (error) {
        setStatus(status, String(error), true);
    }
}
