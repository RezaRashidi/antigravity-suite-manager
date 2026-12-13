let modelList = [];
let renderVersion = 0;
let searchTerm = '';
let cancelModalOperation;
const requireSuccess = (result) => {
    if (!result?.success)
        throw new Error(result?.error || 'The operation could not be completed.');
    return result;
};
function normalizeBaseUrl(url) {
    if (!url || typeof url !== 'string') return '';
    let cleaned = url.trim();
    if (!cleaned) return '';
    cleaned = cleaned.split(/[?#]/)[0].trim();
    cleaned = cleaned.replace(/\/+(?:chat\/completions|completions|messages|models(?:\/.*)?|v1beta\/(?:models|chat\/completions))(?:\/.*)?$/, '');
    cleaned = cleaned.replace(/:?(?:streamGenerateContent|generateContent)$/, '');
    cleaned = cleaned.replace(/\/+$/, '');
    if (cleaned) {
        cleaned += '/';
    }
    return cleaned;
}
function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    if (text)
        node.textContent = text;
    return node;
}
function setStatus(target, text, error = false) {
    target.textContent = text;
    target.className = `agy-status${error ? ' agy-error' : ''}`;
}
function statusNode() {
    const node = element('div', 'agy-status');
    node.setAttribute('role', 'status');
    node.setAttribute('aria-live', 'polite');
    return node;
}
function button(label, action, status, primary = false) {
    const node = element('button', `agy-btn${primary ? ' agy-primary' : ''}`, label);
    node.type = 'button';
    node.addEventListener('click', async () => {
        if (node.disabled)
            return;
        node.disabled = true;
        try {
            await action();
        }
        catch (error) {
            const target = status || document.getElementById('agy-main-status');
            if (target)
                setStatus(target, error instanceof Error ? error.message : String(error), true);
        }
        finally {
            node.disabled = false;
        }
    });
    return node;
}
function field(parent, title, id, value = '', type = 'text') {
    const label = element('label', 'agy-field');
    label.htmlFor = id;
    label.append(element('span', '', title));
    const input = element('input');
    input.id = id;
    input.type = type;
    input.value = value;
    input.autocomplete = 'off';
    label.append(input);
    parent.append(label);
    return input;
}
function selectField(parent, title, id, options, value) {
    const label = element('label', 'agy-field');
    label.htmlFor = id;
    label.append(element('span', '', title));
    const select = element('select');
    select.id = id;
    for (const [key, caption] of options) {
        const option = element('option', '', caption);
        option.value = key;
        select.append(option);
    }
    select.value = value;
    label.append(select);
    parent.append(label);
    return select;
}
function jsonField(parent, title, id, value) {
    const label = element('label', 'agy-field');
    label.htmlFor = id;
    label.append(element('span', '', title));
    const input = element('textarea');
    input.id = id;
    input.rows = 3;
    input.spellcheck = false;
    input.value = value ? JSON.stringify(value, null, 2) : '';
    input.placeholder = '{}';
    label.append(input);
    parent.append(label);
    return input;
}
function readJson(input, title) {
    if (!input.value.trim())
        return undefined;
    try {
        const value = JSON.parse(input.value);
        if (!value || Array.isArray(value) || typeof value !== 'object')
            throw new Error();
        return value;
    }
    catch {
        throw new Error(`${title} must be a JSON object.`);
    }
}
function readNumber(input, title, minimum = 0) {
    if (!input.value.trim())
        return undefined;
    const value = Number(input.value);
    if (!Number.isSafeInteger(value) || value < minimum)
        throw new Error(`${title} must be a whole number of at least ${minimum}.`);
    return value;
}
function validUrl(value) {
    let val = value.trim();
    if (val && !/^https?:\/\//i.test(val))
        val = 'https://' + val;
    let url;
    try {
        url = new URL(val);
    }
    catch {
        throw new Error('Enter a complete http:// or https:// API URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error('Use an HTTP or HTTPS URL. Enter credentials in the API key field.');
    return val;
}
function installStyles() {
    if (document.getElementById('agy-manager-style'))
        return;
    const style = element('style');
    style.id = 'agy-manager-style';
    style.textContent = `
  #agy-custom-models-section,#agy-modal-overlay{
    --agy-bg:var(--vscode-sideBar-background,#1b1c20);
    --agy-card-bg:var(--vscode-editor-background,#23252b);
    --agy-row-bg:var(--vscode-list-hoverBackground,rgba(255,255,255,0.04));
    --agy-fg:var(--vscode-foreground,#e3e3e3);
    --agy-heading:var(--vscode-foreground,#f1f3f4);
    --agy-muted:var(--vscode-descriptionForeground,#9aa0a6);
    --agy-border:var(--vscode-panel-border,rgba(255,255,255,0.11));
    --agy-input-bg:var(--vscode-input-background,#2a2c34);
    --agy-input-fg:var(--vscode-input-foreground,#f1f3f4);
    --agy-input-border:var(--vscode-input-border,rgba(255,255,255,0.14));
    --agy-btn-bg:var(--vscode-button-secondaryBackground,#2d3039);
    --agy-btn-fg:var(--vscode-button-secondaryForeground,#e3e3e3);
    --agy-btn-border:var(--vscode-panel-border,rgba(255,255,255,0.12));
    --agy-btn-hover:var(--vscode-button-secondaryHoverBackground,#383c47);
    --agy-primary-bg:var(--vscode-button-background,#8ab4f8);
    --agy-primary-fg:var(--vscode-button-foreground,#062e6f);
    --agy-overlay-bg:rgba(0,0,0,0.62);
    --agy-shadow:var(--vscode-widget-shadow,0 24px 72px rgba(0,0,0,0.48));
    font:13.5px/1.55 'Google Sans','Vazirmatn',-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
    color:var(--agy-fg);
    box-sizing:border-box;
  }
  body.vscode-light #agy-custom-models-section,body.vscode-light #agy-modal-overlay,
  [data-theme="light"] #agy-custom-models-section,[data-theme="light"] #agy-modal-overlay,
  .theme-light #agy-custom-models-section,.theme-light #agy-modal-overlay{
    --agy-bg:var(--vscode-editor-background,#f8fafd);
    --agy-card-bg:var(--vscode-sideBar-background,#ffffff);
    --agy-row-bg:var(--vscode-list-hoverBackground,#f0f4f9);
    --agy-fg:var(--vscode-foreground,#1f1f1f);
    --agy-heading:var(--vscode-foreground,#1f1f1f);
    --agy-muted:var(--vscode-descriptionForeground,#5f6368);
    --agy-border:var(--vscode-panel-border,#e0e3e7);
    --agy-input-bg:var(--vscode-input-background,#ffffff);
    --agy-input-fg:var(--vscode-input-foreground,#1f1f1f);
    --agy-input-border:var(--vscode-input-border,#dadce0);
    --agy-btn-bg:var(--vscode-button-secondaryBackground,#f0f4f9);
    --agy-btn-fg:var(--vscode-button-secondaryForeground,#1f1f1f);
    --agy-btn-border:var(--vscode-panel-border,#dadce0);
    --agy-btn-hover:var(--vscode-button-secondaryHoverBackground,#e3e8ee);
    --agy-primary-bg:var(--vscode-button-background,#0b57d0);
    --agy-primary-fg:var(--vscode-button-foreground,#ffffff);
    --agy-overlay-bg:rgba(0,0,0,0.32);
    --agy-shadow:var(--vscode-widget-shadow,0 20px 60px rgba(0,0,0,0.14));
  }
  @media(prefers-color-scheme:light){
    body:not(.vscode-dark):not(.vscode-high-contrast) #agy-custom-models-section,
    body:not(.vscode-dark):not(.vscode-high-contrast) #agy-modal-overlay{
      --agy-bg:var(--vscode-editor-background,#f8fafd);
      --agy-card-bg:var(--vscode-sideBar-background,#ffffff);
      --agy-row-bg:var(--vscode-list-hoverBackground,#f0f4f9);
      --agy-fg:var(--vscode-foreground,#1f1f1f);
      --agy-heading:var(--vscode-foreground,#1f1f1f);
      --agy-muted:var(--vscode-descriptionForeground,#5f6368);
      --agy-border:var(--vscode-panel-border,#e0e3e7);
      --agy-input-bg:var(--vscode-input-background,#ffffff);
      --agy-input-fg:var(--vscode-input-foreground,#1f1f1f);
      --agy-input-border:var(--vscode-input-border,#dadce0);
      --agy-btn-bg:var(--vscode-button-secondaryBackground,#f0f4f9);
      --agy-btn-fg:var(--vscode-button-secondaryForeground,#1f1f1f);
      --agy-btn-border:var(--vscode-panel-border,#dadce0);
      --agy-btn-hover:var(--vscode-button-secondaryHoverBackground,#e3e8ee);
      --agy-primary-bg:var(--vscode-button-background,#0b57d0);
      --agy-primary-fg:var(--vscode-button-foreground,#ffffff);
      --agy-overlay-bg:rgba(0,0,0,0.32);
      --agy-shadow:var(--vscode-widget-shadow,0 20px 60px rgba(0,0,0,0.14));
    }
  }
  #agy-custom-models-section *,#agy-modal-overlay *{box-sizing:border-box}
  #agy-custom-models-section [hidden],#agy-modal-overlay [hidden]{display:none!important}
  #agy-custom-models-section{margin:24px 0;padding:24px;border:1px solid var(--agy-border);border-radius:20px;background:var(--agy-bg);min-width:0}
  #agy-custom-models-section h2,#agy-modal-overlay h2{font-size:20px;margin:0;color:var(--agy-heading);font-weight:600;letter-spacing:-0.015em;unicode-bidi:plaintext;text-align:start}
  #agy-custom-models-section h3{font-size:14px;margin:0;color:var(--agy-heading);font-weight:600;unicode-bidi:plaintext;text-align:start}
  .agy-toolbar,.agy-actions,.agy-group-heading,.agy-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .agy-toolbar{justify-content:space-between;margin-bottom:14px}.agy-actions{margin:12px 0}
  .agy-muted{color:var(--agy-muted);font-size:12.5px;overflow-wrap:anywhere;unicode-bidi:plaintext;text-align:start}.agy-group{margin-top:18px;border-top:1px solid var(--agy-border);padding-top:16px}
  .agy-group-heading{justify-content:space-between}.agy-row{justify-content:space-between;border:1px solid var(--agy-border);border-radius:14px;padding:14px 16px;margin-top:10px;background:var(--agy-row-bg)}
  .agy-row-info{flex:1;min-width:150px;overflow-wrap:anywhere;unicode-bidi:plaintext;text-align:start}.agy-row[data-enabled="false"] .agy-row-info{opacity:.55}
  #agy-custom-models-section .agy-btn,#agy-modal-overlay .agy-btn{appearance:none;font:inherit;font-weight:500;color:var(--agy-btn-fg);background:var(--agy-btn-bg);border:1px solid var(--agy-btn-border);border-radius:999px;padding:7px 15px;cursor:pointer;white-space:nowrap;transition:background-color .15s,border-color .15s,filter .15s}
  #agy-custom-models-section .agy-primary,#agy-modal-overlay .agy-primary{background:var(--agy-primary-bg)!important;color:var(--agy-primary-fg)!important;border-color:var(--agy-primary-bg)!important;font-weight:600}
  #agy-custom-models-section .agy-btn:hover,#agy-modal-overlay .agy-btn:hover{filter:brightness(1.06);background:var(--agy-btn-hover)}
  #agy-custom-models-section .agy-btn:disabled,#agy-modal-overlay .agy-btn:disabled{opacity:.5;cursor:wait}
  #agy-custom-models-section :focus-visible,#agy-modal-overlay :focus-visible{outline:2px solid var(--agy-primary-bg);outline-offset:3px}
  .agy-status{color:#16a34a;font-size:12px;margin-top:8px;white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext;text-align:start}
  body.vscode-dark .agy-status{color:#86efac}.agy-status:empty{display:none}.agy-error{color:#dc2626!important}
  body.vscode-dark .agy-error{color:#fca5a5!important}
  .agy-field{display:flex;flex-direction:column;gap:5px;margin-bottom:12px;min-width:0;color:var(--agy-muted);unicode-bidi:plaintext;text-align:start}
  #agy-custom-models-section input,#agy-custom-models-section select,#agy-modal-overlay input,#agy-modal-overlay select,#agy-modal-overlay textarea{font:inherit;width:100%;background:var(--agy-input-bg);border:1px solid var(--agy-input-border);border-radius:10px;color:var(--agy-input-fg);padding:8px 12px;min-width:0;unicode-bidi:plaintext;text-align:start}
  #agy-modal-overlay textarea{font-family:ui-monospace,Menlo,Monaco,monospace;resize:vertical;direction:ltr}#agy-modal-overlay input[type=checkbox]{width:auto;accent-color:var(--agy-primary-bg)}
  #agy-modal-overlay{position:fixed;inset:0;z-index:999999;background:var(--agy-overlay-bg);display:flex;align-items:center;justify-content:center;padding:20px}
  #agy-modal-card{width:680px;max-width:100%;max-height:90vh;overflow:auto;background:var(--agy-card-bg);border:1px solid var(--agy-border);border-radius:20px;padding:24px;box-shadow:var(--agy-shadow)}
  .agy-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 14px}.agy-discovery{max-height:240px;overflow:auto;margin:12px 0}
  .agy-choice{display:flex;gap:10px;align-items:center;padding:7px 0;overflow-wrap:anywhere;unicode-bidi:plaintext;text-align:start}.agy-choice span{min-width:0}
  #agy-modal-overlay details{border:1px solid var(--agy-border);border-radius:14px;margin:12px 0;padding:12px}#agy-modal-overlay summary{cursor:pointer;margin-bottom:10px;font-weight:500;unicode-bidi:plaintext;text-align:start}
  .agy-proxy-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;font-size:11.5px;font-weight:500;border:1px solid var(--agy-border);background:var(--agy-row-bg);user-select:none}
  .agy-proxy-pill.active{border-color:#22c55e55;color:#16a34a;background:rgba(34,197,94,0.1)}
  body.vscode-dark .agy-proxy-pill.active{color:#86efac;background:#052e1666}
  .agy-proxy-pill.direct{border-color:var(--agy-border);color:var(--agy-muted);background:var(--agy-row-bg)}
  .agy-dot{width:6px;height:6px;border-radius:50%;background:currentColor;display:inline-block}
  .agy-guide{border:1px solid var(--agy-border);border-radius:14px;background:var(--agy-row-bg);padding:12px 16px;margin:10px 0 12px}
  .agy-guide summary{cursor:pointer;font-weight:600;color:var(--agy-heading);font-size:12.5px;user-select:none;unicode-bidi:plaintext;text-align:start}
  .agy-guide-steps{margin:8px 0 2px;padding-inline-start:18px;font-size:12px;line-height:1.6;color:var(--agy-muted);unicode-bidi:plaintext;text-align:start}
  .agy-guide-steps li{margin:3px 0}
  .agy-guide-steps code{font-family:ui-monospace,Menlo,Monaco,monospace;font-size:11.5px;padding:1px 5px;border-radius:4px;background:var(--agy-card-bg);border:1px solid var(--agy-border);color:var(--agy-fg)}
  @media(max-width:600px){.agy-grid{grid-template-columns:1fr}#agy-modal-card{padding:16px}.agy-row .agy-actions{width:100%}}
`;
    document.head.append(style);
}
function openModal(title) {
    cancelModalOperation?.();
    cancelModalOperation = undefined;
    document.getElementById('agy-modal-overlay')?.remove();
    const previousFocus = document.activeElement;
    const overlay = element('div');
    overlay.id = 'agy-modal-overlay';
    const card = element('div');
    card.id = 'agy-modal-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'agy-modal-title');
    const header = element('div', 'agy-toolbar');
    const heading = element('h2', '', title);
    heading.id = 'agy-modal-title';
    const close = () => {
        cancelModalOperation?.();
        cancelModalOperation = undefined;
        overlay.remove();
        if (previousFocus?.isConnected)
            previousFocus.focus();
    };
    header.append(heading, button('Close', close));
    const body = element('div');
    const status = statusNode();
    card.append(header, body, status);
    overlay.append(card);
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay)
            close();
    });
    overlay.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        }
        if (event.key !== 'Tab')
            return;
        const controls = Array.from(card.querySelectorAll('button:not(:disabled),input:not(:disabled),select,textarea,summary'));
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
        }
        else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
        }
    });
    document.body.append(overlay);
    header.querySelector('button')?.focus();
    return { body, status, close };
}
function createGoogleAccountPanel(parent, initialAccounts, modelName) {
    let accounts = initialAccounts.map((account) => ({ ...account }));
    const locallyEdited = new Set();
    const panel = element('details');
    panel.open = true;
    panel.append(element('summary', '', 'Google accounts'));
    panel.append(element('p', 'agy-muted', 'Add accounts you own using your Desktop OAuth client or a credential file. Save the model to retain changes. Existing secrets stay masked.'));
    const list = element('div');
    list.id = 'agy-google-accounts-list';
    const editor = element('div');
    const status = statusNode();
    const randomId = () => `account-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const addAccount = (account) => {
        if (!account.id || (!account.refreshToken && !account.accessToken))
            throw new Error('An account needs an ID and a refresh token or access token.');
        if (account.refreshToken && !account.clientId)
            throw new Error('An OAuth client ID is required with a refresh token.');
        const index = accounts.findIndex((value) => value.id === account.id);
        if (index < 0) {
            if (accounts.length >= 50)
                throw new Error('A model can contain at most 50 Google accounts.');
            accounts.push(account);
        }
        else
            accounts[index] = account;
        locallyEdited.add(account.id);
        renderAccounts();
    };
    function editAccount(account) {
        editor.replaceChildren();
        editor.append(element('h3', '', account ? 'Edit account' : 'Add account credentials'));
        const accountGrid = element('div', 'agy-grid');
        const id = field(accountGrid, 'Account ID', 'agy-account-id', account?.id || randomId());
        const label = field(accountGrid, 'Label', 'agy-account-label', account?.label || '');
        const clientId = field(accountGrid, 'Desktop OAuth client ID', 'agy-account-client-id', account?.clientId || '');
        const clientSecret = field(accountGrid, 'OAuth client secret (if required)', 'agy-account-client-secret', account?.clientSecret || '', 'password');
        const refresh = field(accountGrid, 'Refresh token', 'agy-account-refresh-token', account?.refreshToken || '', 'password');
        const access = field(accountGrid, 'Access token (optional with refresh token)', 'agy-account-access-token', account?.accessToken || '', 'password');
        const expires = field(accountGrid, 'Access token expiry (Unix milliseconds)', 'agy-account-expires-at', account?.expiresAt != null ? String(account.expiresAt) : '', 'number');
        const project = field(accountGrid, 'Cloud project (optional)', 'agy-account-project', account?.project || '');
        editor.append(accountGrid);
        const actions = element('div', 'agy-actions');
        actions.append(button('Apply account', () => {
            const accountId = id.value.trim();
            if (account && accountId !== account.id && accounts.some((value) => value.id === accountId))
                throw new Error('That account ID already exists.');
            const updated = {
                id: accountId,
                label: label.value.trim(),
                clientId: clientId.value.trim(),
                clientSecret: clientSecret.value.trim(),
                refreshToken: refresh.value.trim(),
                accessToken: access.value.trim(),
                expiresAt: readNumber(expires, 'Token expiry', 1),
                project: project.value.trim(),
                enabled: account?.enabled !== false,
            };
            // IDs bind masked secrets to their stored record, so changing an existing ID requires fresh credentials.
            if (account &&
                accountId !== account.id &&
                [updated.refreshToken, updated.accessToken, updated.clientSecret].some((value) => value?.includes('***')))
                throw new Error('Keep the account ID unchanged when using masked credentials.');
            addAccount(updated);
            if (account && accountId !== account.id)
                accounts = accounts.filter((value) => value.id !== account.id);
            editor.replaceChildren();
            renderAccounts();
            setStatus(status, 'Account updated. Save the model to keep these changes.');
        }, status), button('Cancel account edit', () => editor.replaceChildren(), status));
        editor.append(actions);
    }
    function renderAccounts() {
        list.replaceChildren();
        if (!accounts.length)
            list.append(element('p', 'agy-muted', 'No Google accounts configured.'));
        for (const account of accounts) {
            const row = element('div', 'agy-row');
            const info = element('div', 'agy-row-info');
            info.append(element('strong', '', account.label || account.id), element('div', 'agy-muted', `${account.id} · ${account.enabled === false ? 'Disabled' : 'Enabled'}${account.project ? ` · ${account.project}` : ''}`));
            const actions = element('div', 'agy-actions');
            actions.append(button('Edit account', () => editAccount(account), status), button(account.enabled === false ? 'Enable account' : 'Disable account', () => {
                account.enabled = account.enabled === false;
                renderAccounts();
            }, status), button('Test account', async () => {
                setStatus(status, 'Checking account access and quota…');
                const result = await electron_1.ipcRenderer.invoke('storage:google-test-account', modelName && !locallyEdited.has(account.id)
                    ? { modelName, accountId: account.id }
                    : { account, ...(modelName ? { modelName } : {}) });
                requireSuccess(result);
                setStatus(status, result.message ||
                    (result.quota
                        ? `Account verified. Quota: ${JSON.stringify(result.quota)}`
                        : 'Account verified. Generation was not tested.'));
            }, status), button('Remove account', () => {
                accounts = accounts.filter((value) => value.id !== account.id);
                locallyEdited.delete(account.id);
                renderAccounts();
            }, status));
            row.append(info, actions);
            list.append(row);
        }
    }
    const actions = element('div', 'agy-actions');
    actions.append(button('Add account', () => editAccount(), status), button('Pool status', async () => {
        const result = await electron_1.ipcRenderer.invoke('storage:google-pool-status');
        if (result?.success === false)
            requireSuccess(result);
        setStatus(status, JSON.stringify(result, null, 2));
    }, status));
    const login = element('details');
    login.append(element('summary', '', 'Sign in with your OAuth client'));
    login.append(element('p', 'agy-muted', 'Enter a Desktop OAuth client from your Google Cloud project. The browser opens only when you choose Sign in. Your project and account must be eligible for Cloud Code.'));
    const loginLabel = field(login, 'Account label', 'agy-google-login-label');
    const loginClient = field(login, 'Desktop OAuth client ID', 'agy-google-login-client-id');
    const loginSecret = field(login, 'OAuth client secret (if required)', 'agy-google-login-client-secret', '', 'password');
    const loginActions = element('div', 'agy-actions');
    loginActions.append(button('Sign in with Google', async () => {
        if (!loginClient.value.trim())
            throw new Error('Enter your Desktop OAuth client ID.');
        const cancel = () => {
            void electron_1.ipcRenderer.invoke('storage:google-login-cancel').catch(() => { });
        };
        cancelModalOperation = cancel;
        setStatus(status, 'Complete consent in your browser. This login expires after two minutes.');
        try {
            const result = await electron_1.ipcRenderer.invoke('storage:google-login', {
                clientId: loginClient.value.trim(),
                clientSecret: loginSecret.value.trim() || undefined,
                label: loginLabel.value.trim() || undefined,
            });
            requireSuccess(result);
            if (!panel.isConnected)
                return;
            if (!result.account)
                throw new Error('Google login did not return an account.');
            addAccount(result.account);
            loginSecret.value = '';
            setStatus(status, 'Account authorized. Save the model within 10 minutes to retain it; otherwise sign in again.');
        }
        finally {
            if (cancelModalOperation === cancel)
                cancelModalOperation = undefined;
        }
    }, status), button('Cancel Google login', async () => {
        requireSuccess(await electron_1.ipcRenderer.invoke('storage:google-login-cancel'));
        cancelModalOperation = undefined;
        setStatus(status, 'Google login cancelled.');
    }, status));
    login.append(loginActions);
    const importer = element('details');
    importer.append(element('summary', '', 'Import account credentials'));
    importer.append(element('p', 'agy-muted', 'Import your own authorized_user JSON, an account object, or an accounts array. Importing does not open a browser or make network requests.'));
    const accountJson = jsonField(importer, 'Account JSON', 'agy-google-account-json', undefined);
    const file = field(importer, 'Credential JSON file', 'agy-google-account-file', '', 'file');
    file.accept = '.json,application/json';
    file.addEventListener('change', async () => {
        try {
            const selected = file.files?.[0];
            if (!selected)
                return;
            if (selected.size > 512 * 1024)
                throw new Error('Account files must be smaller than 512 KB.');
            accountJson.value = await selected.text();
        }
        catch (error) {
            setStatus(status, String(error), true);
        }
    });
    importer.append(button('Import accounts', () => {
        let data;
        try {
            data = JSON.parse(accountJson.value);
        }
        catch {
            throw new Error('Account credentials must be valid JSON.');
        }
        const root = data;
        const values = Array.isArray(data) ? data : root?.accounts || root?.googleAccounts || [data];
        if (!Array.isArray(values) || !values.length || values.length + accounts.length > 50)
            throw new Error('Import between 1 and 50 accounts.');
        const incoming = values.map((value) => {
            if (!value || typeof value !== 'object' || Array.isArray(value))
                throw new Error('Each account must be a JSON object.');
            const entry = value;
            const text = (key, alternate = key) => String(entry[key] || entry[alternate] || '');
            const account = {
                id: text('id') || randomId(),
                label: text('label', 'accountEmail') || 'Imported account',
                refreshToken: text('refreshToken', 'refresh_token'),
                accessToken: text('accessToken', 'access_token'),
                clientId: text('clientId', 'client_id'),
                clientSecret: text('clientSecret', 'client_secret'),
                project: text('project', 'quota_project_id'),
                enabled: entry.enabled !== false,
                ...(entry.expiresAt != null ? { expiresAt: Number(entry.expiresAt) } : {}),
            };
            if (!account.refreshToken && !account.accessToken)
                throw new Error('An imported account must contain a refresh token or access token.');
            if (account.refreshToken && !account.clientId)
                throw new Error('An imported refresh token requires its OAuth client ID.');
            return account;
        });
        for (const account of incoming)
            addAccount(account);
        accountJson.value = '';
        file.value = '';
        setStatus(status, `Imported ${incoming.length} accounts. Save the model to encrypt and retain them.`);
    }, status));
    panel.append(list, actions, editor, login, importer, status);
    parent.append(panel);
    renderAccounts();
    return () => accounts.map((account) => ({ ...account }));
}
let refreshSelectorTimeout;
