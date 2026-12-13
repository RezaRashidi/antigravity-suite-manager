function findSettingsMount() {
    const modalContainer = document.querySelector('[role="dialog"], [role="tabpanel"], [class*="modal" i], [class*="dialog" i], [class*="settings" i]');
    if (!modalContainer && !document.querySelector('button[aria-label*="refresh quota" i]')) {
        return null;
    }
    const searchRoot = modalContainer || document;
    const headings = Array.from(searchRoot.querySelectorAll('h1,h2,h3,h4,[role="heading"],div,span'));
    const heading = headings.find((node) => node.children.length === 0 &&
        /^(Models\s*(?:&|and)\s*Usage|Model Settings|MCP Servers|MCP)$/i.test(node.textContent?.trim() || '') &&
        !node.closest('#agy-custom-models-section,button,nav,[role="tablist"],[hidden],[aria-hidden="true"]'));
    if (heading) {
        const section = heading.closest('section');
        if (section)
            return section;
        const panel = heading.closest('[role="tabpanel"]');
        if (panel)
            return panel;
        let content = heading;
        while (content.parentElement && content.parentElement !== document.body) {
            if (content.parentElement.classList.contains('overflow-y-auto'))
                return content;
            content = content.parentElement;
        }
        return heading.parentElement?.parentElement || heading.parentElement;
    }
    const refresh = Array.from(searchRoot.querySelectorAll('button')).find((node) =>
        !node.closest('#agy-custom-models-section') &&
        /refresh quota/i.test(`${node.getAttribute('aria-label') || ''} ${node.title || ''}`));
    const legacy = refresh?.parentElement?.parentElement?.parentElement;
    if (legacy && /MCP|Model Context Protocol/i.test(legacy.textContent || ''))
        return legacy;
    return null;
}
function injectCustomModelsSection() {
    if (document.getElementById('agy-custom-models-section'))
        return;
    const mount = findSettingsMount();
    if (!mount)
        return;
    installStyles();
    const section = element('section');
    section.id = 'agy-custom-models-section';
    section.setAttribute('aria-label', 'Custom Models');
    const header = element('div', 'agy-toolbar');
    const titleBox = element('div', 'agy-toolbar');
    titleBox.style.margin = '0';
    titleBox.append(element('h2', '', 'Custom Models'));
    const setProxyBadge = (badge, className, text, title) => {
        badge.className = className;
        badge.replaceChildren(element('span', 'agy-dot'), element('span', '', text));
        if (title !== undefined) badge.title = title;
    };
    const proxyBadge = element('div', 'agy-proxy-pill direct');
    setProxyBadge(proxyBadge, 'agy-proxy-pill direct', 'Checking proxy...');
    titleBox.append(proxyBadge);
    header.append(titleBox, button('Add model', () => openModelModal(), undefined, true));
    void (async () => {
        try {
            const res = (await electron_1.ipcRenderer.invoke('storage:get-proxy-status'));
            if (res?.proxy) {
                const port = res.proxy.split(':').pop();
                setProxyBadge(proxyBadge, 'agy-proxy-pill active', `Bypass Active (${port})`, `Google bypass proxy active: ${res.proxy}`);
            }
            else {
                setProxyBadge(proxyBadge, 'agy-proxy-pill direct', 'Direct (No Proxy)', 'No active proxy detected');
            }
        }
        catch {
            proxyBadge.remove();
        }
    })();
    const actions = element('div', 'agy-actions');
    actions.append(
        button('🔄 Sync to Chat', async () => {
            setStatus(status, 'Syncing models dynamically to Chat…');
            await storageAPI.syncModels();
            await refreshChatModelSelectorDynamically();
            setStatus(status, '✓ Models synced dynamically to Chat!');
        }, undefined, true),
        button('Sign in Codex (OAuth)', async () => {
            setStatus(status, 'Opening ChatGPT Codex login in browser…');
            const res = await electron_1.ipcRenderer.invoke('storage:codex-login', {});
            if (res?.success) {
                setStatus(status, `✓ Signed in Codex: ${res.account?.email || 'ready'}`);
                await refreshChatModelSelectorDynamically();
            } else {
                setStatus(status, res?.error || 'Codex login failed', true);
            }
        }),
        button('Import Codex CLI', async () => {
            const res = await electron_1.ipcRenderer.invoke('storage:codex-import-cli');
            if (res?.success) {
                setStatus(status, `✓ Imported ~/.codex/auth.json (${res.account?.email || 'ready'})`);
                await refreshChatModelSelectorDynamically();
            } else {
                setStatus(status, res?.error || 'Import failed', true);
            }
        }),
        button('+ Add gateway', openAddGatewayModal),
        button('Discover local', discoverLocal),
        button('Import', () => openImportExport('import')),
        button('Export', () => openImportExport('export')),
        button('Remote gateway', openGateway)
    );
    const bgBox = element('div', 'agy-row');
    bgBox.style.marginBottom = '10px';
    const bgInfo = element('div', 'agy-row-info');
    bgInfo.append(
        element('strong', '', 'Background & Utility Requests (Codex / Custom Models)'),
        element('div', 'agy-muted', 'Where internal chat title/autocomplete calls go when using non-Google providers.')
    );
    const bgCtrl = element('div', 'agy-actions');
    bgCtrl.style.margin = '0';
    const bgSel = element('select');
    bgSel.style.width = 'auto';
    for (const [val, txt] of [['google', 'Google OAuth (Recommended)'], ['active', 'Active Provider Account'], ['custom', 'Custom Model Slug']]) {
        const opt = element('option', '', txt);
        opt.value = val;
        bgSel.append(opt);
    }
    const bgIn = element('input');
    bgIn.style.width = '155px';
    bgIn.placeholder = 'Model slug';
    bgIn.hidden = true;
    const routerBase = window.__AGY_ROUTER_HOST__ || 'http://127.0.0.1:41999';
    let currentBgPolicy = { byProvider: {}, byAccount: {} };
    void fetch(`${routerBase}/api/multi-account/failover-policy`).then((r) => r.json()).then((pol) => {
        if (pol?.backgroundModelRouting) {
            currentBgPolicy = {
                byProvider: (pol.backgroundModelRouting.byProvider && typeof pol.backgroundModelRouting.byProvider === 'object') ? pol.backgroundModelRouting.byProvider : {},
                byAccount: (pol.backgroundModelRouting.byAccount && typeof pol.backgroundModelRouting.byAccount === 'object') ? pol.backgroundModelRouting.byAccount : {},
            };
            bgSel.value = pol.backgroundModelRouting.mode || 'google';
            bgIn.value = pol.backgroundModelRouting.modelId || pol.backgroundModelRouting.customModel || '';
            bgIn.hidden = bgSel.value !== 'custom';
        }
    }).catch(() => {});
    const saveBg = async () => {
        bgIn.hidden = bgSel.value !== 'custom';
        const r = await fetch(`${routerBase}/api/multi-account/failover-policy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                backgroundModelRouting: {
                    mode: bgSel.value,
                    modelId: bgIn.value.trim(),
                    byProvider: currentBgPolicy.byProvider,
                    byAccount: currentBgPolicy.byAccount,
                },
            }),
        }).then((x) => x.json()).catch(() => null);
        setStatus(status, r?.ok ? `✓ Background routing saved (${bgSel.value})` : 'Router offline — could not save background routing', !r?.ok);
    };
    bgSel.addEventListener('change', () => void saveBg());
    bgIn.addEventListener('change', () => void saveBg());
    bgCtrl.append(bgSel, bgIn);
    bgBox.append(bgInfo, bgCtrl);
    const search = field(section, 'Search models', 'agy-model-search', searchTerm, 'search');
    search.placeholder = 'Search by name, model ID or provider';
    search.addEventListener('input', () => {
        searchTerm = search.value.trim().toLowerCase();
        void renderCustomModelsList();
    });
    const content = element('div');
    content.id = 'agy-custom-models-content';
    const status = statusNode();
    status.id = 'agy-main-status';
    const guide = element('details', 'agy-guide');
    guide.open = true;
    guide.append(element('summary', '', 'Setup Guide · How to Configure a Custom Model or Gateway'));
    const steps = element('ol', 'agy-guide-steps');
    const stepNodes = [
        [
            element('strong', '', 'Starter Model or New Provider:'),
            ' Click ',
            element('strong', '', 'Edit'),
            ' on the starter ',
            element('code', '', 'Custom Model'),
            ' below, click ',
            element('strong', '', 'Add model'),
            ', or click ',
            element('strong', '', '+ Add gateway'),
            ' to connect OpenAI, Anthropic, DeepSeek, OpenRouter, LiteLLM, or local Ollama/LM Studio.',
        ],
        [
            element('strong', '', 'Base URL & Format:'),
            ' Enter only the base URL (e.g. ',
            element('code', '', 'https://api.example.com/v1/'),
            ' or ',
            element('code', '', 'http://localhost:11434/v1/'),
            ' — without ',
            element('code', '', '/chat/completions'),
            '), pick the matching API format (OpenAI, Anthropic, or Gemini), add your API key (optional for local Ollama), and enter the exact ',
            element('strong', '', 'Model ID'),
            '.',
        ],
        [
            element('strong', '', 'Test & Sync:'),
            ' Click ',
            element('strong', '', 'Test'),
            ' to verify connectivity, click ',
            element('strong', '', 'Enable'),
            ' if disabled, then click ',
            element('strong', '', '🔄 Sync to Chat'),
            ' so the model appears in your chat model selector.',
        ],
    ];
    for (const parts of stepNodes) {
        const li = document.createElement('li');
        for (const p of parts) {
            li.append(typeof p === 'string' ? document.createTextNode(p) : p);
        }
        steps.append(li);
    }
    guide.append(steps);
    section.prepend(header, element('p', 'agy-muted', 'Connect Codex OAuth, Gemini Native BYOK, external AI APIs, local LLM servers (Ollama/LM Studio/vLLM), or remote gateways through the local Turbo model bridge.'), guide, bgBox, actions);
    section.append(status, content);
    mount.append(section);
    void renderCustomModelsList();
}
function setupInjectionObserver() {
    injectCustomModelsSection();
    if (!document.body)
        return;
    let pending;
    const observer = new MutationObserver((mutations) => {
        if (document.getElementById('agy-custom-models-section'))
            return;
        let hasElementAdd = false;
        for (let i = 0; i < mutations.length && !hasElementAdd; i++) {
            const added = mutations[i].addedNodes;
            for (let j = 0; j < added.length; j++) {
                if (added[j].nodeType === 1) {
                    hasElementAdd = true;
                    break;
                }
            }
        }
        if (!hasElementAdd || pending)
            return;
        pending = setTimeout(() => {
            pending = undefined;
            if (!document.getElementById('agy-custom-models-section') &&
                document.querySelector('[role="dialog"], [role="tabpanel"], [class*="modal" i], [class*="dialog" i], [class*="settings" i], button[aria-label*="refresh quota" i]')) {
                injectCustomModelsSection();
            }
        }, 120);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('pagehide', () => {
        observer.disconnect();
        if (pending)
            clearTimeout(pending);
    }, { once: true });
}
// --- Network Interceptor for Model Injection --------------------------
function isSafeToIntercept(url) {
    // Never touch the internal Connect-RPC LanguageServerService channel —
    // those responses are protocol-framed, not plain JSON, and rewriting
    // them corrupts the renderer's RPC client / store hydration.
    if (url.includes('exa.language_server_pb.'))
        return false;
    if (url.includes('/LanguageServerService/'))
        return false;
    return true;
}
function isJsonResponse(contentType) {
    return contentType?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}
const customModelsCache = { models: [], ts: 0 };
async function getCustomModelsForInjection() {
    if (Date.now() - customModelsCache.ts < 30000)
        return customModelsCache.models;
    try {
        customModelsCache.models = (await storageAPI.getCustomModels()).filter((model) => model.enabled !== false);
        customModelsCache.ts = Date.now();
    }
    catch {
        /* ignore */
    }
    return customModelsCache.models;
}
// Intercept XHR to inject custom models into GetAvailableModels responses
const origXHROpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (method, url, async, username, password) {
    this._agy_url = typeof url === 'string' ? url : url.toString();
    this._agy_method = method;
    this._agy_async = async !== false;
    return origXHROpen.call(this, method, url, async !== false, username, password);
};
const origXHRSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send = function (body) {
    const url = this._agy_url || '';
    if ((url.includes('GetAvailableModels') || url.includes('fetchAvailableModels')) && isSafeToIntercept(url)) {
        // Warm the cache without delaying native XHR events. If it is not ready by
        // DONE, leave the response alone; load/readystatechange ordering must survive.
        if (this._agy_async)
            void getCustomModelsForInjection();
        const origOnReady = this.onreadystatechange;
        this.onreadystatechange = (ev) => {
            if (this.readyState === 4 &&
                this.status === 200 &&
                (this.responseType === '' || this.responseType === 'text') &&
                isJsonResponse(this.getResponseHeader('content-type'))) {
                const customModels = customModelsCache.models;
                if (customModels && customModels.length > 0) {
                    try {
                        const responseText = this.responseText;
                        if (responseText && responseText.length > 10) {
                            const parsed = JSON.parse(responseText);
                            const modelsObj = (parsed.models || parsed.availableModels || parsed.available_models || {});
                            for (const m of customModels) {
                                const slug = 'custom-' +
                                    (m.externalModelName || m.name || '')
                                        .replace(/^models\//, '')
                                        .replace(/[^a-zA-Z0-9]+/g, '-')
                                        .replace(/^-+|-+$/g, '')
                                        .toLowerCase();
                                modelsObj[slug] = {
                                    displayName: m.displayName || m.name,
                                    recommended: true,
                                    maxTokens: m.contextWindow || 1048576,
                                    maxOutputTokens: m.maxOutputTokens || 4096,
                                    tokenizerType: 'LLAMA_WITH_SPECIAL',
                                    model: 'MODEL_PLACEHOLDER_M' +
                                        (400 + (Math.abs(hashCodeStr(m.displayName || m.name || '')) % 200)),
                                    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                                    modelProvider: 'MODEL_PROVIDER_GOOGLE',
                                };
                            }
                            // Override response
                            Object.defineProperty(this, 'responseText', { value: JSON.stringify(parsed), writable: true });
                            Object.defineProperty(this, 'response', { value: JSON.stringify(parsed), writable: true });
                        }
                    }
                    catch {
                        /* ignore parse errors */
                    }
                }
            }
            if (origOnReady)
                origOnReady.call(this, ev);
        };
    }
    return origXHRSend.call(this, body);
};
// Intercept fetch responses for model endpoints
const origFetch = window.fetch;
window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const response = await origFetch.call(window, input, init);
    if ((url.includes('GetAvailableModels') || url.includes('fetchAvailableModels')) &&
        isSafeToIntercept(url) &&
        response.ok) {
        if (!isJsonResponse(response.headers.get('content-type'))) {
            return response;
        }
        const customModels = await getCustomModelsForInjection();
        if (customModels && customModels.length > 0) {
            try {
                const cloned = response.clone();
                const text = await cloned.text();
                if (text && text.length > 10) {
                    const parsed = JSON.parse(text);
                    const modelsObj = (parsed.models || parsed.availableModels || parsed.available_models || {});
                    for (const m of customModels) {
                        const slug = 'custom-' +
                            (m.externalModelName || m.name || '')
                                .replace(/^models\//, '')
                                .replace(/[^a-zA-Z0-9]+/g, '-')
                                .replace(/^-+|-+$/g, '')
                                .toLowerCase();
                        modelsObj[slug] = {
                            displayName: m.displayName || m.name,
                            recommended: true,
                            maxTokens: m.contextWindow || 1048576,
                            maxOutputTokens: m.maxOutputTokens || 4096,
                            tokenizerType: 'LLAMA_WITH_SPECIAL',
                            model: 'MODEL_PLACEHOLDER_M' +
                                (400 + (Math.abs(hashCodeStr(m.displayName || m.name || '')) % 200)),
                            apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                            modelProvider: 'MODEL_PROVIDER_GOOGLE',
                        };
                    }
                    return new Response(JSON.stringify(parsed), {
                        status: response.status,
                        statusText: response.statusText,
                        headers: response.headers,
                    });
                }
            }
            catch {
                /* ignore parse errors */
            }
        }
    }
    return response;
};
function hashCodeStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
        h = (h << 5) + h + s.charCodeAt(i);
        h = h & h;
    }
    return Math.abs(h);
}
// Start the observer
setupInjectionObserver();
