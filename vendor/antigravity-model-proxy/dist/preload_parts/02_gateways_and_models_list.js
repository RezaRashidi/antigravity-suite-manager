let refreshResolvers = [];
const deletedModelIdentifiers = new Set();
const knownCustomModelLabels = new Set();
function recordDeletedModel(m) {
    if (!m) return;
    const candidates = typeof m === 'string' ? [m] : [m.name, m.displayName, m.externalModelName];
    for (const c of candidates) {
        if (c && typeof c === 'string') {
            const norm = c.toLowerCase().trim();
            deletedModelIdentifiers.add(norm);
            deletedModelIdentifiers.add(norm.replace(/^models\//, ''));
            deletedModelIdentifiers.add('models/' + norm.replace(/^models\//, ''));
        }
    }
}
function refreshChatModelSelectorDynamically() {
    if (refreshSelectorTimeout) clearTimeout(refreshSelectorTimeout);
    return new Promise((resolve) => {
        refreshResolvers.push(resolve);
        refreshSelectorTimeout = setTimeout(async () => {
            refreshSelectorTimeout = undefined;
            const currentResolvers = refreshResolvers;
            refreshResolvers = [];
            try {
                customModelsCache.ts = 0;

                let customModels = [];
                try {
                    const raw = await storageAPI.getCustomModels();
                    if (Array.isArray(raw)) customModels = raw;
                } catch (_) {}

                const enabledModels = customModels.filter((m) => m.enabled !== false);
                const disabledModels = customModels.filter((m) => m.enabled === false);

                const disabledSet = new Set();
                for (const m of disabledModels) {
                    for (const k of [m.displayName, m.name, m.externalModelName]) {
                        if (k && typeof k === 'string') {
                            const norm = k.toLowerCase().trim();
                            disabledSet.add(norm);
                            disabledSet.add(norm.replace(/^models\//, ''));
                        }
                    }
                }

                const activeSet = new Set();
                for (const m of enabledModels) {
                    for (const k of [m.displayName, m.name, m.externalModelName]) {
                        if (k && typeof k === 'string') {
                            const norm = k.toLowerCase().trim();
                            activeSet.add(norm);
                            activeSet.add(norm.replace(/^models\//, ''));
                        }
                    }
                }

                for (const prev of knownCustomModelLabels) {
                    if (!activeSet.has(prev) && !disabledSet.has(prev)) {
                        deletedModelIdentifiers.add(prev);
                    }
                }
                for (const k of activeSet) knownCustomModelLabels.add(k);
                for (const k of disabledSet) knownCustomModelLabels.add(k);

                const csrfToken = window.__APP_CONFIG__?.csrfToken;
                if (csrfToken) {
                    try {
                        await fetch('/exa.language_server_pb.LanguageServerService/GetAvailableModels', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'Connect-Protocol-Version': '1',
                                'x-codeium-csrf-token': csrfToken,
                            },
                            body: JSON.stringify({ forceRefresh: true }),
                        });
                    } catch (_) {}
                }

                const filterPayload = JSON.stringify({
                    active: Array.from(activeSet),
                    deleted: Array.from(deletedModelIdentifiers),
                    disabled: Array.from(disabledSet)
                });

                const mainWorldCode = `(async () => {
                    try {
                        const payload = ${filterPayload};
                        const activeSet = new Set(payload.active || []);
                        const deletedSet = new Set(payload.deleted || []);
                        const disabledSet = new Set(payload.disabled || []);

                        for (const a of activeSet) {
                            deletedSet.delete(a);
                            deletedSet.delete(a.replace(/^models\\//, ''));
                        }

                        const root = document.getElementById('root') || document.body.firstElementChild;
                        if (!root) return;
                        const keys = Object.keys(root);
                        const fiberKey = keys.find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$') || k.startsWith('__reactInternalInstance$'))
                            || (root.firstElementChild && Object.keys(root.firstElementChild).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$') || k.startsWith('__reactInternalInstance$')));
                        if (!fiberKey) return;
                        const startNode = root[fiberKey] || (root.firstElementChild && root.firstElementChild[fiberKey]);
                        if (!startNode) return;
                        const rootNode = startNode.current || startNode;

                        const queue = [rootNode];
                        let client = null;
                        let store = null;
                        let visited = 0;
                        while (queue.length > 0 && visited < 8000) {
                            const node = queue.shift();
                            visited++;
                            if (!node) continue;
                            if (!store) {
                                if (node.memoizedProps?.store?.dispatch) store = node.memoizedProps.store;
                                else if (node.stateNode?.store?.dispatch) store = node.stateNode.store;
                            }
                            if (!client) {
                                if (node.memoizedProps?.value && typeof node.memoizedProps.value.getUserStatus === 'function') {
                                    client = node.memoizedProps.value;
                                } else if (node.memoizedProps?.client && typeof node.memoizedProps.client.getUserStatus === 'function') {
                                    client = node.memoizedProps.client;
                                }
                            }
                            if (store && client) break;
                            if (node.child) queue.push(node.child);
                            if (node.sibling) queue.push(node.sibling);
                        }

                        if (store) {
                            let statusObj = null;
                            if (client && typeof client.getUserStatus === 'function') {
                                try {
                                    const statusRes = await client.getUserStatus();
                                    if (statusRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs) {
                                        statusObj = statusRes.userStatus;
                                    }
                                } catch (_) {}
                            }
                            if (!statusObj && typeof store.getState === 'function') {
                                statusObj = store.getState()?.userStatus;
                            }

                            if (statusObj?.cascadeModelConfigData?.clientModelConfigs) {
                                const rawConfigs = statusObj.cascadeModelConfigData.clientModelConfigs;
                                const filteredConfigs = rawConfigs.filter((cfg) => {
                                    if (!cfg) return false;
                                    const lbl = (cfg.label || '').toLowerCase().trim();
                                    const stripped = lbl.replace(/^models\\//, '');
                                    const modelTarget = (cfg?.modelOrAlias?.choice?.case === 'model' ? cfg.modelOrAlias.choice.value : null)
                                        || cfg?.modelOrAlias?.model
                                        || (cfg?.modelOrAlias?.choice?.value);
                                    const modelName = (typeof modelTarget === 'string' ? modelTarget : modelTarget?.name || '').toLowerCase().trim();
                                    const modelStripped = modelName.replace(/^models\\//, '');
                                    const isActive = activeSet.has(lbl) || activeSet.has(stripped) || (modelName && (activeSet.has(modelName) || activeSet.has(modelStripped)));
                                    if (!isActive) {
                                        if (deletedSet.has(lbl) || deletedSet.has(stripped) || (modelName && (deletedSet.has(modelName) || deletedSet.has(modelStripped)))) return false;
                                        if (disabledSet.has(lbl) || disabledSet.has(stripped) || (modelName && (disabledSet.has(modelName) || disabledSet.has(modelStripped)))) return false;
                                    }
                                    return true;
                                });

                                const validConfigs = filteredConfigs.filter((cfg) => {
                                    if (!cfg?.modelOrAlias) return false;
                                    if (cfg?.modelOrAlias?.choice) {
                                        return cfg.modelOrAlias.choice.case !== undefined && cfg.modelOrAlias.choice.value !== undefined;
                                    }
                                    return Boolean(cfg.modelOrAlias.model || cfg.modelOrAlias.alias);
                                });

                                const rawSorts = statusObj.cascadeModelConfigData.clientModelSorts;
                                const filteredSorts = Array.isArray(rawSorts) ? rawSorts.map((sort) => {
                                    if (!sort || !Array.isArray(sort.groups)) return sort;
                                    return {
                                        ...sort,
                                        groups: sort.groups.map((grp) => {
                                            if (!grp || !Array.isArray(grp.modelLabels)) return grp;
                                            return {
                                                ...grp,
                                                modelLabels: grp.modelLabels.filter((lbl) => {
                                                    const norm = (lbl || '').toLowerCase().trim();
                                                    const stripped = norm.replace(/^models\\//, '');
                                                    const isActive = activeSet.has(norm) || activeSet.has(stripped);
                                                    if (!isActive) {
                                                        if (deletedSet.has(norm) || deletedSet.has(stripped)) return false;
                                                        if (disabledSet.has(norm) || disabledSet.has(stripped)) return false;
                                                    }
                                                    return true;
                                                })
                                            };
                                        })
                                    };
                                }) : rawSorts;

                                if (validConfigs.length > 0) {
                                    const nextUserStatus = {
                                        ...statusObj,
                                        cascadeModelConfigData: {
                                            ...statusObj.cascadeModelConfigData,
                                            clientModelConfigs: validConfigs,
                                            ...(filteredSorts ? { clientModelSorts: filteredSorts } : {}),
                                        }
                                    };
                                    store.dispatch({ type: 'userStatus/setUserStatus', payload: nextUserStatus });
                                }
                            }
                        }
                    } catch (err) {
                        console.warn('[CustomModels] Dynamic main world sync error:', err);
                    }
                })()`;

                let executed = false;
                if (electron_1 && electron_1.webFrame && typeof electron_1.webFrame.executeJavaScript === 'function') {
                    try {
                        await electron_1.webFrame.executeJavaScript(mainWorldCode);
                        executed = true;
                    } catch (err) {
                        console.warn('[CustomModels] webFrame.executeJavaScript error, trying script fallback:', err);
                    }
                }
                if (!executed && typeof document !== 'undefined') {
                    try {
                        const scriptEl = document.createElement('script');
                        const nonce = document.querySelector('script[nonce]')?.nonce;
                        if (nonce) scriptEl.setAttribute('nonce', nonce);
                        scriptEl.textContent = mainWorldCode;
                        (document.head || document.documentElement).appendChild(scriptEl);
                        scriptEl.remove();
                    } catch (err) {
                        console.warn('[CustomModels] Dynamic script fallback error:', err);
                    }
                }
            } catch (e) {
                console.warn('[CustomModels] Dynamic model refresh error:', e);
            } finally {
                for (const r of currentResolvers) {
                    try { r(); } catch (_) {}
                }
            }
        }, 60);
    });
}
window.__customModelsRefreshChatSelector = refreshChatModelSelectorDynamically;
window.__antigravityRefreshModels = refreshChatModelSelectorDynamically;
window.addEventListener('antigravity:account-switched', () => {
    customModelsCache.ts = 0;
    void refreshChatModelSelectorDynamically();
});
electron_1.ipcRenderer.on('storage:models-changed', () => {
    customModelsCache.ts = 0;
    void refreshChatModelSelectorDynamically();
});
async function modelsChanged() {
    customModelsCache.ts = 0;
    await renderCustomModelsList();
    window.dispatchEvent(new CustomEvent('agy-models-changed'));
    await refreshChatModelSelectorDynamically();
    const mainStatus = document.getElementById('agy-main-status');
    if (mainStatus) {
        mainStatus.textContent = '';
        const msg = element('span', '', '✓ Models saved & synced to Chat dynamically');
        msg.className = 'agy-status';
        msg.style.color = '#10b981';
        mainStatus.append(msg);
    }
}
function uniqueName(base) {
    let name = base, index = 2;
    while (modelList.some((model) => model.name === name))
        name = `${base}-${index++}`;
    return name;
}
function openConfigureGateway(existing) {
    const gwName = existing?.provider || 'Gateway';
    const { body, status, close } = openModal(`Configure Gateway: ${gwName}`);
    body.append(element('p', 'agy-muted', `Set the base URL and API token for ${gwName}. All models under this gateway will automatically share this endpoint and credential without re-entering them.`));
    const urlField = field(body, 'Gateway Base URL', 'agy-gw-url', normalizeBaseUrl(existing?.apiUrl) || '', 'url');
    urlField.placeholder = 'https://api.example.com/v1/';
    const keyField = field(body, 'API Key / Token', 'agy-gw-key', existing?.apiKey === 'none' ? '' : existing?.apiKey || '', 'password');
    keyField.placeholder = 'Enter provider token (e.g. sk-...)';
    const formatField = selectField(body, 'API Format', 'agy-gw-format', [
        ['openai', 'OpenAI compatible'],
        ['responses', 'OpenAI Responses (/v1/responses)'],
        ['anthropic', 'Anthropic Messages'],
        ['google', 'Google Gemini'],
    ], existing?.apiFormat || 'openai');

    const actions = element('div', 'agy-actions');
    actions.append(button('Test Gateway Connection', async () => {
        setStatus(status, 'Testing gateway…');
        const targetUrl = normalizeBaseUrl(validUrl(urlField.value));
        const targetKey = keyField.value.trim() || existing?.apiKey || 'none';
        const result = requireSuccess(await storageAPI.testModelConnection({
            provider: existing.provider,
            apiUrl: targetUrl,
            apiKey: targetKey,
            apiFormat: formatField.value,
        }));
        setStatus(status, result.message || 'Gateway connection successful!');
    }, status), button('Save Gateway Settings', async () => {
        setStatus(status, 'Updating models in gateway…');
        const targetUrl = normalizeBaseUrl(validUrl(urlField.value));
        const targetKey = keyField.value.trim();
        const models = await storageAPI.getCustomModels();
        let count = 0;
        for (const m of models) {
            if (m.provider === existing.provider) {
                m.apiUrl = targetUrl;
                if (targetKey && !targetKey.includes('***')) {
                    m.apiKey = targetKey;
                }
                m.apiFormat = formatField.value;
                requireSuccess(await storageAPI.saveCustomModel(m));
                count++;
            }
        }
        await modelsChanged();
        setStatus(status, `Gateway settings updated for ${count} models.`);
        setTimeout(close, 800);
    }, status, true));
    body.append(actions);
}
function openAddGatewayModal() {
    const { body, status, close } = openModal('Add Gateway / Provider');
    body.append(element('p', 'agy-muted', 'Connect an AI gateway or provider (e.g. OpenAI, DeepSeek, LiteLLM, Ollama). You can fetch models or add models under it without re-entering the URL.'));
    const nameField = field(body, 'Gateway Identifier', 'agy-newgw-id', '');
    nameField.placeholder = 'e.g. gateway, openai, custom';
    const urlField = field(body, 'Gateway Base URL', 'agy-newgw-url', '', 'url');
    urlField.placeholder = 'https://api.example.com/v1/';
    const keyField = field(body, 'API Key / Token', 'agy-newgw-key', '', 'password');
    keyField.placeholder = 'Enter token (e.g. sk-...)';
    const formatField = selectField(body, 'API Format', 'agy-newgw-format', [
        ['openai', 'OpenAI Chat Completions (/v1/chat/completions)'],
        ['responses', 'OpenAI Responses API (/v1/responses)'],
        ['anthropic', 'Anthropic Messages'],
        ['google', 'Google Gemini'],
    ], 'openai');

    const actions = element('div', 'agy-actions');
    actions.append(button('Fetch and Select Models', async () => {
        const gwId = nameField.value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'custom';
        const gwUrl = normalizeBaseUrl(validUrl(urlField.value));
        const gwKey = keyField.value.trim() || 'none';
        setStatus(status, 'Connecting to gateway and fetching models…');
        const probe = {
            provider: gwId,
            apiUrl: gwUrl,
            apiKey: gwKey,
            apiFormat: formatField.value,
        };
        const res = requireSuccess(await storageAPI.discoverModels(probe));
        if (!res.models?.length)
            throw new Error('Gateway returned no models. Check the URL and token.');
        close();
        openModelModal(probe, 'discover');
    }, status, true), button('Save Gateway', async () => {
        const gwId = nameField.value.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'custom';
        const gwUrl = normalizeBaseUrl(validUrl(urlField.value));
        const gwKey = keyField.value.trim() || 'none';
        requireSuccess(await storageAPI.saveCustomModel({
            name: `models/${gwId}-default`,
            displayName: `${nameField.value.trim() || gwId} Model`,
            provider: gwId,
            apiUrl: gwUrl,
            apiKey: gwKey,
            apiFormat: formatField.value,
            externalModelName: 'default',
            enabled: true,
        }));
        await modelsChanged();
        close();
    }, status));
    body.append(actions);
}
async function renderCustomModelsList() {
    const target = document.getElementById('agy-custom-models-content');
    if (!target)
        return;
    const version = ++renderVersion;
    try {
        const models = await storageAPI.getCustomModels();
        if (version !== renderVersion || !target.isConnected)
            return;
        modelList = models;
        target.replaceChildren();
        const groups = new Map();
        for (const model of models) {
            if (searchTerm &&
                !`${model.displayName} ${model.name} ${model.externalModelName} ${model.provider}`
                    .toLowerCase()
                    .includes(searchTerm))
                continue;
            const key = model.provider || 'custom';
            groups.set(key, [...(groups.get(key) || []), model]);
        }
        if (!groups.size)
            target.append(element('p', 'agy-muted', models.length
                ? 'No models match this search.'
                : 'Add a provider model, discover a local server, or import a configuration to get started.'));
        for (const models of groups.values()) {
            const first = models[0];
            const group = element('section', 'agy-group');
            const header = element('div', 'agy-group-heading');
            const heading = element('div');
            const enabledCount = models.filter((model) => model.enabled !== false).length;
            heading.append(element('h3', '', `${first.provider} · ${enabledCount}/${models.length} models enabled`), element('div', 'agy-muted', normalizeBaseUrl(first.apiUrl)));
            const groupStatus = statusNode();
            const actions = element('div', 'agy-actions');
            actions.append(button('Configure gateway', () => openConfigureGateway(first), groupStatus));
            actions.append(button('+ Add model', () => openModelModal(first, 'add-to-gateway'), groupStatus));
            actions.append(button('Discover models', () => openDiscoverGatewayModels(first), groupStatus));
            actions.append(button('Auto-import Free & Stealth', () => autoImportFreeModels(first, groupStatus), groupStatus));
            const allEnabled = models.every((model) => model.enabled !== false);
            actions.append(button(allEnabled ? 'Disable all' : 'Enable all', async () => {
                for (const model of models)
                    requireSuccess(await storageAPI.saveCustomModel({ ...model, enabled: !allEnabled }));
                await modelsChanged();
            }, groupStatus));
            header.append(heading, actions);
            group.append(header, groupStatus);
            for (const model of models) {
                const row = element('div', 'agy-row');
                row.dataset.enabled = String(model.enabled !== false);
                const info = element('div', 'agy-row-info');
                info.append(element('strong', '', model.displayName || model.name), element('div', 'agy-muted', model.externalModelName));
                const rowStatus = statusNode();
                info.append(rowStatus);
                const actions = element('div', 'agy-actions');
                actions.append(button(model.enabled === false ? 'Enable' : 'Disable', async () => {
                    requireSuccess(await storageAPI.saveCustomModel({ ...model, enabled: model.enabled === false }));
                    await modelsChanged();
                }, rowStatus), button('Test', async () => {
                    setStatus(rowStatus, 'Testing…');
                    const result = requireSuccess(await storageAPI.testModelConnection(model));
                    setStatus(rowStatus, result.message || 'Connection successful.');
                }, rowStatus), button('Edit', () => openModelModal(model, 'edit'), rowStatus), button('Duplicate', () => openModelModal(model, 'duplicate'), rowStatus), button('Delete', async () => {
                    setStatus(rowStatus, 'Deleting…');
                    recordDeletedModel(model);
                    requireSuccess(await storageAPI.deleteCustomModel(model.name || model.displayName || model.externalModelName));
                    await modelsChanged();
                }, rowStatus));
                row.append(info, actions);
                group.append(row);
            }
            target.append(group);
        }
    }
    catch (error) {
        setStatus(target, error instanceof Error ? error.message : 'Could not load custom models.', true);
    }
}
async function autoImportFreeModels(gateway, status) {
    setStatus(status, 'Fetching models from gateway…');
    try {
        const result = requireSuccess(await storageAPI.discoverModels(gateway));
        const choices = result.models || [];
        const freeChoices = choices.filter((m) =>
            /free|stealth/i.test(m.id || '') || /free|stealth/i.test(m.displayName || '') || /free|stealth/i.test(m.name || '')
        );
        if (!freeChoices.length) {
            setStatus(status, 'No models containing "free" or "stealth" were found in this gateway.');
            return;
        }
        let count = 0;
        const allocatedNames = new Set(modelList.map((m) => m.name));
        const getUniqueBatchName = (base) => {
            let name = base, index = 2;
            while (allocatedNames.has(name) || modelList.some((model) => model.name === name))
                name = `${base}-${index++}`;
            allocatedNames.add(name);
            return name;
        };
        for (const choice of freeChoices) {
            const prior = modelList.find((m) => m.provider === gateway.provider && (m.externalModelName === choice.id || m.name === `models/${gateway.provider}/${choice.id}`));
            if (prior) {
                if (prior.enabled === false) {
                    requireSuccess(await storageAPI.saveCustomModel({ ...prior, enabled: true, originalName: prior.name }));
                    count++;
                }
            } else {
                let ctx = choice.contextWindow;
                let maxOut = choice.maxOutputTokens;
                if (ctx && maxOut && maxOut >= ctx) {
                    maxOut = Math.min(maxOut, Math.floor(ctx * 0.75));
                }
                const config = {
                    name: getUniqueBatchName(`models/${gateway.provider}/${choice.id}`),
                    displayName: choice.displayName || choice.id,
                    provider: gateway.provider,
                    apiUrl: normalizeBaseUrl(gateway.apiUrl),
                    apiKey: gateway.apiKey,
                    copyFrom: gateway.name,
                    apiFormat: gateway.apiFormat || 'openai',
                    externalModelName: choice.id,
                    enabled: true,
                    contextWindow: ctx,
                    maxOutputTokens: maxOut,
                    supportsVision: choice.supportsVision,
                    supportsThinking: choice.supportsThinking,
                };
                requireSuccess(await storageAPI.saveCustomModel(config));
                count++;
            }
        }
        await modelsChanged();
        setStatus(status, `Imported/enabled ${count} Free & Stealth models! Models synced dynamically to Chat.`);
    } catch (err) {
        setStatus(status, String(err?.message || err), true);
    }
}
