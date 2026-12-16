const gwCfg = window.__AGY_SHARE_GATEWAY_CONFIG__;
const hostName = (typeof location !== 'undefined' && location.hostname) ? String(location.hostname).toLowerCase() : '';
const isLoopback = !hostName || hostName === '127.0.0.1' || hostName === 'localhost' || hostName === '::1' || hostName === '[::1]';
const isServerSession = Boolean(gwCfg?.isServerSession);
const isGuestOrRemote = Boolean(gwCfg?.isGuest || (!isServerSession && (gwCfg?.isRemoteClient || ((location.protocol === 'http:' || location.protocol === 'https:') && !isLoopback))));
const isRemoteServerBrowser = Boolean(isServerSession && (gwCfg?.isRemoteClient || !isLoopback));

const getRouterBase = () => window.__AGY_ROUTER_HOST__ || 'http://127.0.0.1:41999';
function agyFetch(url, opts) {
    const hdr = Object.assign({}, (opts && opts.headers) || {});
    const tok = (typeof window !== 'undefined' && (window.__AGY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN__ || window.__ANTIGRAVITY_SESSION_TOKEN)) || '';
    if (tok && !hdr['X-Agy-Session-Token']) hdr['X-Agy-Session-Token'] = String(tok).trim();
    return fetch(url, Object.assign({}, opts || {}, { headers: hdr }));
}
function getTurboAccountDisplayName(a) {
    if (!a) return '';
    if (a.display_email) return String(a.display_email);
    const em = String(a.email || '');
    const prov = String(a.provider || 'google_oauth');
    if (prov === 'codex_oauth' || /^codex-/i.test(em)) {
        if (a.label) return String(a.label);
        if (/^codex-/i.test(em) && em.slice(6).includes('@')) return em.slice(6);
        return em.replace(/^codex-/i, '');
    }
    return a.label ? String(a.label) : em;
}
function getTurboAccountNameByEmail(em) {
    const raw = String(em || '').trim();
    if (!raw) return '';
    const low = raw.toLowerCase();
    const acc = (lastAccState?.accounts || []).find((a) => String(a?.email || '').toLowerCase() === low);
    if (acc) return getTurboAccountDisplayName(acc);
    if (/^codex-/i.test(raw)) return raw.slice(6);
    return raw;
}
function getTurboAccountShortName(em) {
    const disp = getTurboAccountNameByEmail(em);
    return disp.includes('@') ? disp.split('@')[0] : disp;
}
const GITHUB_REPO_URL = 'https://github.com/RezaRashidi/antigravity-suite-manager';
const detectTarget = () => {
    if (window.__AGY_UPDATER_TARGET__ === 'ide' || window.__AGY_UPDATER_TARGET__ === 'app') return window.__AGY_UPDATER_TARGET__;
    if (window.__ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_LOADED__ || window.__antigravityMountIdeExperiments) return 'ide';
    const url = String(location.href || '');
    if (url.startsWith('vscode-file:') || url.includes('workbench-jetski-agent')) return 'ide';
    return 'app';
};

let viewTarget = null;
let lastInfo = null;
let lastTurboState = null;
let lastAccState = null;
let lastTargetStatuses = { app: null, ide: null };
let lastSelfUpdateStatus = null;
let selfUpdatePollTimer = null;
let serverReconnectTimer = null;
let serverReconnectState = null;
const turboUiBootMs = Date.now();
let pendingRestartTargets = { app: false, ide: false };
let dismissedRestartAt = { app: '', ide: '' };
let activeTab = 'control';
let pollTimer = null;
let fastStatusTimer = null;
let errAutoTimer = null;
let errAutoEnabled = false;
let mountObs = null;
let mountDebounce = null;
let busyPatchMap = {};
let confirmActionMap = {};
let selectedBackupCat = 'all';
let backupLabelVal = '';
let cliOutputText = '';
let benchOutputText = '';
let cliBackups = [];
let cliUsageData = null;
let lastShareSummary = null;
let errSearchQuery = '';
let errCategoryFilter = 'no_spam';
let errIncludeDaemon = false;
let diagBundleConfirm = false;
let diagBundleBusy = false;
let diagBundleResult = null;
let errResults = [];
let errLogTail = '';
let toastMsg = '';
let toastKind = 'info';
let toastTimer = null;
let seenBadgeSig = '';
let pendingPatchConfirm = null;
let codexOAuthSession = null;
let codexOAuthPollTimer = null;
let nativeByokStatus = null;
let customModelsData = null;
let cmDraft = { id: '', provider: 'openai', apiFormat: 'openai', label: '', apiUrl: 'https://api.openai.com/v1/', apiKey: '', keySuffix: '', contextWindow: 0, activate: true, manualOpen: false };
let cmDiscoveredModels = [];
let cmManualIdVal = '';
let cmSearchQuery = '';
let cmFilterMode = 'all';
let cmDiscoverBusy = false;
let cmShowApiKey = false;
let cmStatusNote = null;
let cmManagingEndpointId = '';
let cmManageSearchQuery = '';
let cmManageFilterMode = 'all';
let cmManageManualVal = '';
let cmDiscoverSeq = 0;
let cmEditEndpointId = '';
let cmEditDraft = null;
let cmEditStatusNote = null;
let cmEditBusy = false;
let cmEditShowKey = false;
const cmEndpointNotes = {};
const cmReloadBusyIds = new Set();
const cmReloadSeqMap = {};
let cmArmedDeleteId = '';
let bgPersistChain = Promise.resolve();
let gemDraftLabel = '';
let gemDraftKey = '';
let gemDraftBase = '';
let gemDraftPaid = false;
let gemDraftActivate = true;
let gemDraftContextWindow = 0;

function parseContextTokensInput(raw) {
    if (raw === undefined || raw === null || raw === '') return 0;
    const s = String(raw).trim().toLowerCase();
    if (!s || s === '0' || s === 'auto' || s === 'default') return 0;
    let n = s.endsWith('k') ? Math.round(parseFloat(s.slice(0, -1)) * 1000) : (s.endsWith('m') ? Math.round(parseFloat(s.slice(0, -1)) * 1000000) : Math.round(Number(s)));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(2000000, Math.max(8192, n));
}

function formatContextTokensLabel(val) {
    const n = Number(val || 0);
    if (!n || n <= 0) return 'Default';
    if (n >= 1000000 && n % 1000000 === 0) return `${n / 1000000}M`;
    if (n % 1000 === 0) return `${n / 1000}K`;
    return String(n);
}

function buildContextWindowControl({ value = 0, defaultLabel = 'Model Default', presets = [0, 64000, 128000, 160000, 200000, 256000, 500000, 1000000], compact = false, title = 'Context Window', onSave }) {
    let curVal = parseContextTokensInput(value);
    const presetNums = Array.from(new Set(presets.map((p) => Number(p || 0)))).sort((a, b) => a - b);
    const isPreset = presetNums.includes(curVal);
    const wrap = domEl('div', { style: `display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;` });
    const sel = domEl('select', {
        className: 'tb-input',
        style: compact ? 'padding:2px 6px;font-size:11.5px;min-width:96px;height:26px;' : 'padding:4px 8px;font-size:12px;min-width:140px;',
        title,
    });
    for (const p of presetNums) {
        sel.appendChild(domEl('option', { value: String(p), text: p === 0 ? defaultLabel : formatContextTokensLabel(p) }));
    }
    if (!isPreset && curVal > 0) {
        sel.appendChild(domEl('option', { value: String(curVal), text: `${formatContextTokensLabel(curVal)} (Custom)` }));
    }
    sel.appendChild(domEl('option', { value: '__custom__', text: 'Custom...' }));
    sel.value = String(curVal);

    const custIn = domEl('input', {
        className: 'tb-input',
        type: 'text',
        value: curVal > 0 ? String(curVal) : '',
        placeholder: 'e.g. 192K',
        style: compact ? 'display:none;width:72px;padding:2px 6px;font-size:11.5px;height:26px;' : 'display:none;width:88px;padding:4px 8px;font-size:12px;',
    });
    const custBtn = domEl('button', {
        className: 'tb-btn sec',
        type: 'button',
        text: 'Set',
        style: compact ? 'display:none;padding:2px 6px;font-size:11px;height:26px;' : 'display:none;padding:4px 8px;font-size:11.5px;',
    });

    const commitCustom = async () => {
        const parsed = parseContextTokensInput(custIn.value);
        if (custIn.value.trim() && parsed <= 0 && !/^(0|auto|default)$/i.test(custIn.value.trim())) return;
        curVal = parsed;
        custIn.style.display = 'none';
        custBtn.style.display = 'none';
        const hasOpt = Array.from(sel.options).some((o) => o.value === String(curVal));
        if (!hasOpt && curVal > 0) {
            const opt = domEl('option', { value: String(curVal), text: `${formatContextTokensLabel(curVal)} (Custom)` });
            sel.insertBefore(opt, sel.lastElementChild);
        }
        sel.value = String(curVal);
        if (typeof onSave === 'function') await onSave(curVal);
    };

    sel.addEventListener('change', async (ev) => {
        ev.stopPropagation();
        if (sel.value === '__custom__') {
            custIn.value = curVal > 0 ? String(curVal) : '';
            custIn.style.display = '';
            custBtn.style.display = '';
            custIn.focus();
            return;
        }
        custIn.style.display = 'none';
        custBtn.style.display = 'none';
        curVal = parseContextTokensInput(sel.value);
        if (typeof onSave === 'function') await onSave(curVal);
    });
    custBtn.addEventListener('click', (ev) => { ev.stopPropagation(); void commitCustom(); });
    custIn.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); void commitCustom(); } });
    custIn.addEventListener('click', (ev) => ev.stopPropagation());
    sel.addEventListener('click', (ev) => ev.stopPropagation());
    wrap.append(sel, custIn, custBtn);
    return wrap;
}
let codexCbDraft = '';
let proxyUrlDraft = null;
const rtlFontDrafts = {};
let customRelUrlDraft = '';
let customRelVerDraft = '';
const cachedReleasesByTarget = {};
const loadingReleasesByTarget = {};
function parseSemverParts(v) {
    return String(v || '').trim().replace(/^v/i, '').split(/[+-]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
}
function cmpSemverStr(a, b) {
    const pa = parseSemverParts(a);
    const pb = parseSemverParts(b);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const da = pa[i] || 0;
        const db = pb[i] || 0;
        if (da !== db) return da < db ? -1 : 1;
    }
    return 0;
}
const utilityCustomDrafts = {};
let scrollResetPending = false;
let cmDelArmTimer = null;
let modalEscapeHandler = null;

function getActiveEmailForView() {
    const isShared = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const tgt = getViewTarget();
    if (!isShared && tgt === 'ide') return String(lastAccState?.active_ide || lastAccState?.bindings?.__active_ide_account || lastAccState?.active_default || '').trim();
    if (!isShared && tgt === 'app') return String(lastAccState?.active_app || lastAccState?.bindings?.__active_app_account || lastAccState?.active_default || '').trim();
    return String(lastAccState?.active_default || '').trim();
}

function applyAccountSwitchAndNotify(email, r = null, targetScope = null) {
    const nextEmail = r?.active_default || r?.active_app || r?.active_ide || r?.email || email;
    const hostTgt = detectTarget();
    const isShared = (typeof lastAccState?.shared_app_ide === 'boolean')
        ? lastAccState.shared_app_ide
        : (lastAccState?.bindings?.__shared_app_ide !== false);
    const effScope = targetScope || (isShared ? 'both' : getViewTarget());
    if (lastAccState && r && !r.skipped) {
        if (r.active_default) lastAccState.active_default = r.active_default;
        if (r.active_app) lastAccState.active_app = r.active_app;
        if (r.active_ide) lastAccState.active_ide = r.active_ide;
        if (effScope === 'both' || isShared) {
            if (nextEmail) {
                lastAccState.active_default = nextEmail;
                lastAccState.active_app = nextEmail;
                lastAccState.active_ide = nextEmail;
            }
        } else if (effScope === 'app' && !r.active_app && nextEmail) {
            lastAccState.active_app = nextEmail;
            if (lastAccState.bindings) lastAccState.bindings.__active_app_account = nextEmail;
        } else if (effScope === 'ide' && !r.active_ide && nextEmail) {
            lastAccState.active_ide = nextEmail;
            if (lastAccState.bindings) lastAccState.bindings.__active_ide_account = nextEmail;
        }
    }
    const matchedAcc = (lastAccState?.accounts || []).find((a) => String(a.email || '').toLowerCase() === String(nextEmail || '').toLowerCase()) || r?.account || null;
    if (isShared || effScope === 'both' || effScope === hostTgt) {
        try {
            window.dispatchEvent(new CustomEvent('antigravity:account-switched', {
                detail: { email: nextEmail, target: effScope, account: matchedAcc, reason: 'turbo-modal', force: true },
            }));
            window.__antigravityRefreshModels?.({ email: nextEmail, target: effScope, account: matchedAcc, force: true });
        } catch (_) {}
    }
}

function stopCodexOAuthPoll() {
    if (codexOAuthPollTimer) {
        clearInterval(codexOAuthPollTimer);
        codexOAuthPollTimer = null;
    }
}
try { seenBadgeSig = (typeof localStorage !== 'undefined' && localStorage.getItem('agy_turbo_seen_badge_sig')) || ''; } catch (_) {}

function getViewTarget() {
    return viewTarget || detectTarget();
}

function detectIsDarkTheme() {
    try {
        const rootEl = document.documentElement;
        const bodyEl = document.body;
        const wb = document.querySelector('.monaco-workbench');
        if (wb) {
            if (wb.classList.contains('vs') && !wb.classList.contains('vs-dark')) return false;
            if (wb.classList.contains('vs-dark') || wb.classList.contains('hc-black')) return true;
        }
        if (rootEl?.classList?.contains('light') || bodyEl?.classList?.contains('light') || rootEl?.getAttribute('data-theme') === 'light') return false;
        if (rootEl?.classList?.contains('dark') || bodyEl?.classList?.contains('dark') || rootEl?.getAttribute('data-theme') === 'dark') return true;
        const bgSample = getComputedStyle(bodyEl || rootEl).backgroundColor;
        const m = bgSample && bgSample.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
        if (m && (m[4] === undefined || Number(m[4]) > 0.1)) {
            const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
            return lum < 0.5;
        }
    } catch (_) {}
    return window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)').matches : true;
}

function domEl(tag, opts, children) {
    const n = document.createElement(tag);
    if (opts) {
        if (opts.id) n.id = opts.id;
        if (opts.className) n.className = opts.className;
        if (opts.style && n.style) n.style.cssText = opts.style;
        if (opts.text !== undefined) n.textContent = String(opts.text);
        if (opts.type) n.type = opts.type;
        if (opts.title) n.title = String(opts.title);
        if (opts.placeholder) n.placeholder = String(opts.placeholder);
        if (opts.value !== undefined) n.value = String(opts.value);
        if (opts.disabled !== undefined) n.disabled = Boolean(opts.disabled);
        if (opts.checked !== undefined) n.checked = Boolean(opts.checked);
        if (opts.attrs && typeof n.setAttribute === 'function') {
            for (const [k, v] of Object.entries(opts.attrs)) {
                if (v !== undefined && v !== null) n.setAttribute(k, String(v));
            }
        }
    }
    if (Array.isArray(children) && typeof n.appendChild === 'function') {
        for (const c of children) {
            if (c === null || c === undefined || c === false) continue;
            n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        }
    }
    return n;
}

function buildBoltSvg(sz = 12) {
    if (typeof document.createElementNS !== 'function') return null;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(sz));
    svg.setAttribute('height', String(sz));
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M13.5 2L4 14h6.5l-1 8L20 10h-6.5l0-8z');
    svg.appendChild(p);
    return svg;
}

function ensureStyles() {
    if (document.getElementById('suite-auto-updater-style')) return;
    const st = document.createElement('style');
    st.id = 'suite-auto-updater-style';
    st.textContent = [
        '.suite-turbo-dot{position:absolute;top:4px;right:4px;width:5px;height:5px;border-radius:50%;background:#1A73E8;display:none;}',
        '#suite-turbo-topbar-btn.has-update .suite-turbo-dot{display:block;background:#4C8DF6;}',
        '#suite-turbo-topbar-btn.updating .suite-turbo-dot{display:block;background:#F59E0B;}',
        '.suite-turbo-ide-btn{position:relative;cursor:pointer!important;padding:0 8px!important;display:inline-flex!important;align-items:center!important;gap:4px!important;font-size:11px!important;height:100%!important;line-height:22px!important;user-select:none!important;text-decoration:none!important;white-space:nowrap!important;color:inherit!important;opacity:.92;}',
        '.suite-turbo-ide-btn:hover{opacity:1;background:rgba(128,128,128,0.14);}',
        '.suite-turbo-ide-btn .suite-turbo-dot{position:static;width:5px;height:5px;}',
        '@keyframes tb-scrim-in{from{opacity:0;}to{opacity:1;}}',
        '@keyframes tb-dialog-in{from{opacity:0;transform:scale(0.98);}to{opacity:1;transform:scale(1);}}',
        '#suite-turbo-modal-backdrop{position:fixed;inset:0;z-index:2147483500;display:flex;align-items:center;justify-content:center;padding:max(12px,env(safe-area-inset-top,12px)) 12px max(12px,env(safe-area-inset-bottom,12px));box-sizing:border-box;background:var(--scrim,rgba(0,0,0,0.34));backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);font-family:"Google Sans","Google Sans Text",Inter,var(--vscode-font-family,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;animation:tb-scrim-in 150ms cubic-bezier(0.16,1,0.3,1);transition:opacity 130ms cubic-bezier(0.16,1,0.3,1);}',
        '#suite-turbo-modal-backdrop.tb-closing{opacity:0;pointer-events:none;}',
        '#suite-turbo-modal-sheet{--tb-bg:#FFFFFF;--tb-card:transparent;--tb-sub:#F7F7F8;--tb-alt:transparent;--tb-track:rgba(10,10,12,0.06);--tb-fg:#0A0A0C;--tb-muted:#52525B;--tb-border:rgba(10,10,12,0.09);--tb-accent:#1A73E8;--tb-primary:#1A73E8;--tb-primary-fg:#FFFFFF;--tb-primary-btn:#1A73E8;--tb-sec-bg:rgba(10,10,12,0.06);--tb-sec-hover:rgba(10,10,12,0.10);--tb-input-bg:rgba(10,10,12,0.03);--tb-chk-border:rgba(10,10,12,0.28);--tb-sel-bg:rgba(10,10,12,0.075);--tb-sel-fg:#0A0A0C;--tb-key-bg:#FFFFFF;--tb-switch-off:rgba(10,10,12,0.18);--tb-switch-on:#1A73E8;--tb-green:#15803D;--tb-amber:#B45309;--tb-red:#DC2626;width:960px;max-width:100%;height:660px;max-height:86dvh;box-sizing:border-box;display:flex;flex-direction:column;position:relative;border-radius:16px;background:var(--tb-bg);color:var(--tb-fg);border:1px solid var(--tb-border);box-shadow:0 20px 50px -12px rgba(10,10,12,0.18);overflow:hidden;font-size:13px;direction:ltr;animation:tb-dialog-in 160ms cubic-bezier(0.16,1,0.3,1);transition:opacity 130ms cubic-bezier(0.16,1,0.3,1),transform 130ms cubic-bezier(0.16,1,0.3,1);}',
        '#suite-turbo-modal-backdrop.tb-closing #suite-turbo-modal-sheet{opacity:0;transform:scale(0.98);}',
        '#suite-turbo-modal-sheet.tb-dark{--tb-bg:#141416;--tb-card:transparent;--tb-sub:#1B1B1E;--tb-alt:transparent;--tb-track:rgba(255,255,255,0.08);--tb-fg:#F4F4F5;--tb-muted:#B4B4BD;--tb-border:rgba(255,255,255,0.10);--tb-accent:#60A5FA;--tb-primary:#3B82F6;--tb-primary-fg:#FFFFFF;--tb-primary-btn:#3B82F6;--tb-sec-bg:rgba(255,255,255,0.09);--tb-sec-hover:rgba(255,255,255,0.14);--tb-input-bg:rgba(255,255,255,0.05);--tb-chk-border:rgba(255,255,255,0.32);--tb-sel-bg:rgba(255,255,255,0.10);--tb-sel-fg:#FFFFFF;--tb-key-bg:#27272A;--tb-switch-off:rgba(255,255,255,0.22);--tb-switch-on:#3B82F6;--tb-green:#4ADE80;--tb-amber:#FBBF24;--tb-red:#F87171;background:var(--tb-bg);color:var(--tb-fg);border-color:var(--tb-border);box-shadow:0 20px 50px -12px rgba(0,0,0,0.65);}',
        '#suite-turbo-modal-sheet.tb-light{--tb-bg:#FFFFFF;--tb-card:transparent;--tb-sub:#F7F7F8;--tb-alt:transparent;--tb-track:rgba(10,10,12,0.06);--tb-fg:#0A0A0C;--tb-muted:#52525B;--tb-border:rgba(10,10,12,0.09);--tb-accent:#1A73E8;--tb-primary:#1A73E8;--tb-primary-fg:#FFFFFF;--tb-primary-btn:#1A73E8;--tb-sec-bg:rgba(10,10,12,0.06);--tb-sec-hover:rgba(10,10,12,0.10);--tb-input-bg:rgba(10,10,12,0.03);--tb-chk-border:rgba(10,10,12,0.28);--tb-sel-bg:rgba(10,10,12,0.075);--tb-sel-fg:#0A0A0C;--tb-key-bg:#FFFFFF;--tb-switch-off:rgba(10,10,12,0.18);--tb-switch-on:#1A73E8;--tb-green:#15803D;--tb-amber:#B45309;--tb-red:#DC2626;background:#FFFFFF;color:#0A0A0C;border-color:rgba(10,10,12,0.09);}',
        '.tb-page-hdr{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 28px 10px;background:transparent;flex-shrink:0;}',
        '.tb-page-title{font-size:22px;font-weight:500;letter-spacing:-0.02em;color:var(--tb-fg);line-height:1.25;}',
        '.tb-page-sub{font-size:13px;color:var(--tb-muted);margin-top:3px;line-height:1.4;}',
        '.tb-close-icon-btn{width:28px;height:28px;border-radius:8px;border:none;background:transparent;color:var(--tb-muted);font-size:16px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;transition:background .12s,color .12s;}',
        '.tb-close-icon-btn:hover{background:var(--tb-track);color:var(--tb-fg);}',
        '.tb-split{display:flex;flex:1;min-height:0;overflow:hidden;}',
        '.tb-sidebar{width:200px;flex-shrink:0;padding:12px 8px;display:flex;flex-direction:column;gap:2px;background:var(--tb-sub);overflow-y:auto;overscroll-behavior:contain;scrollbar-width:none;}',
        '.tb-sidebar::-webkit-scrollbar{display:none;}',
        '.tb-side-top{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:2px 8px 10px;}',
        '.tb-side-brand{font-size:13px;font-weight:500;color:var(--tb-muted);}',
        '.tb-nav-sec{font-size:12px;font-weight:500;color:var(--tb-muted);padding:10px 10px 3px;}',
        '.tb-nav-btn{border:none;background:transparent;color:var(--tb-muted);padding:5px 10px;border-radius:8px;font-size:13px;font-weight:400;cursor:pointer;text-align:left;white-space:nowrap;transition:background .12s,color .12s;touch-action:manipulation;}',
        '.tb-nav-btn:hover{color:var(--tb-fg);background:var(--tb-track);}',
        '.tb-nav-btn.active{background:var(--tb-sel-bg);color:var(--tb-sel-fg);font-weight:500;}',
        '.tb-side-foot{margin-top:auto;padding:10px 8px 2px;border-top:1px solid var(--tb-border);display:flex;align-items:center;justify-content:space-between;gap:6px;}',
        '.tb-main{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden;position:relative;background:var(--tb-bg);}',
        '#suite-turbo-toast-slot{position:absolute;left:16px;right:16px;bottom:max(12px,env(safe-area-inset-bottom,12px));z-index:20;display:flex;flex-direction:column;align-items:flex-end;gap:6px;pointer-events:none;}',
        '.tb-toast{display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:10px;background:var(--tb-bg);border:1px solid var(--tb-border);box-shadow:0 8px 24px rgba(0,0,0,0.16);font-size:12px;font-weight:500;pointer-events:auto;color:var(--tb-fg);animation:tb-dialog-in 150ms cubic-bezier(0.16,1,0.3,1);}',
        '.tb-toast.ok{border-color:var(--tb-green);}',
        '.tb-toast.err{border-color:var(--tb-red);}',
        '.tb-toast.warn{border-color:var(--tb-amber);}',
        '.tb-toast.info{border-color:var(--tb-accent);}',
        '.tb-toast-tag{font-size:10.5px;padding:2px 8px;border-radius:9999px;font-weight:600;flex-shrink:0;}',
        '.tb-toast.ok .tb-toast-tag{background:rgba(22,163,74,0.12);color:var(--tb-green);}',
        '.tb-toast.err .tb-toast-tag{background:rgba(220,38,38,0.12);color:var(--tb-red);}',
        '.tb-toast.warn .tb-toast-tag{background:rgba(180,83,9,0.12);color:var(--tb-amber);}',
        '.tb-toast.info .tb-toast-tag{background:rgba(37,99,235,0.12);color:var(--tb-accent);}',
        '.tb-seg{display:inline-flex;padding:2px;border-radius:9999px;background:var(--tb-track);border:none;gap:2px;}',
        '.tb-seg-btn{border:none;background:transparent;color:var(--tb-muted);padding:3px 10px;border-radius:9999px;font-size:11.5px;font-weight:500;cursor:pointer;transition:background .14s,color .14s,box-shadow .14s;}',
        '.tb-seg-btn:hover{color:var(--tb-fg);}',
        '.tb-seg-btn.active{background:var(--tb-key-bg);color:var(--tb-fg);box-shadow:0 1px 2px rgba(0,0,0,0.08);font-weight:500;}',
        '.tb-body{padding:6px 28px 24px;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:14px;flex:1;min-width:0;mask-image:linear-gradient(black calc(100% - 8px),transparent);scrollbar-width:none;}',
        '.tb-body::-webkit-scrollbar{display:none;}',
        '.tb-card{background:transparent;border:1px solid var(--tb-border);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;min-width:0;}',
        '.tb-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 2px;border-radius:0;background:transparent;border:none;border-top:1px solid var(--tb-border);min-width:0;}',
        '.tb-row:first-child{border-top:none;padding-top:2px;}',
        '.tb-kpi-grid>.tb-row{padding:10px 12px;border-radius:12px;border:none;background:var(--tb-sub);}',
        '.tb-div-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 2px;border-bottom:1px solid var(--tb-border);min-width:0;}',
        '.tb-div-row:last-child{border-bottom:none;padding-bottom:2px;}',
        '.tb-kpi-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;}',
        '.tb-radio-card{display:flex;flex-direction:column;gap:3px;padding:10px 12px;border-radius:12px;background:var(--tb-sub);border:1px solid transparent;cursor:pointer;text-align:left;transition:border-color .14s,background .14s;}',
        '.tb-radio-card.selected{border-color:var(--tb-primary);background:var(--tb-track);color:var(--tb-fg);}',
        '.tb-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px;}',
        '.tb-btn{border:none;background:var(--tb-primary);color:var(--tb-primary-fg);border-radius:8px;padding:6px 12px;font-size:12px;line-height:1.35;font-weight:500;cursor:pointer;transition:opacity .12s,background .12s;white-space:nowrap;touch-action:manipulation;}',
        '.tb-btn:hover{opacity:0.9;}',
        '.tb-btn:disabled{opacity:0.45;cursor:not-allowed;}',
        '.tb-btn.sec{background:var(--tb-sec-bg);color:var(--tb-fg);border:none;font-weight:500;}',
        '.tb-btn.sec:hover{background:var(--tb-sec-hover);opacity:1;}',
        '.tb-btn.danger{background:rgba(220,38,38,0.11);color:var(--tb-red);border:none;}',
        '.tb-btn.danger:hover{background:rgba(220,38,38,0.18);opacity:1;}',
        '.tb-btn.warn{background:rgba(180,83,9,0.12);color:var(--tb-amber);border:none;}',
        '.tb-input{background:var(--tb-input-bg);color:var(--tb-fg);border:1px solid var(--tb-border);border-radius:8px;padding:6px 10px;font-size:12.5px;outline:none;max-width:100%;min-width:0;box-sizing:border-box;transition:border-color .14s,box-shadow .14s;}',
        '.tb-input:focus{border-color:var(--tb-primary);box-shadow:0 0 0 2px rgba(26,115,232,0.18);}',
        '#suite-turbo-modal-sheet input[type="checkbox"]{-webkit-appearance:none;appearance:none;width:16px;height:16px;border-radius:4px;border:1.5px solid var(--tb-chk-border);background:transparent;display:inline-grid;place-content:center;cursor:pointer;flex-shrink:0;margin:0;transition:background .12s,border-color .12s;}',
        '#suite-turbo-modal-sheet input[type="checkbox"]:checked{background:var(--tb-primary);border-color:var(--tb-primary);}',
        '#suite-turbo-modal-sheet input[type="checkbox"]:checked::after{content:"";width:4px;height:8px;border:solid #FFFFFF;border-width:0 2px 2px 0;transform:rotate(45deg);margin-top:-2px;}',
        '.tb-switch{position:relative;width:36px;height:20px;border-radius:9999px;border:none;background:var(--tb-switch-off);cursor:pointer;padding:0;flex-shrink:0;transition:background .15s;touch-action:manipulation;}',
        '.tb-switch[aria-checked="true"]{background:var(--tb-switch-on);}',
        '.tb-switch:disabled{opacity:0.45;cursor:wait;}',
        '.tb-switch-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#FFFFFF;box-shadow:0 1px 2px rgba(0,0,0,0.2);transition:transform .15s cubic-bezier(0.16,1,0.3,1);}',
        '.tb-switch[aria-checked="true"] .tb-switch-knob{transform:translateX(16px);}',
        '.tb-badge{display:inline-flex;align-items:center;font-size:10.5px;padding:2px 8px;border-radius:9999px;font-weight:500;background:var(--tb-sec-bg);border:none;color:var(--tb-muted);white-space:normal;overflow-wrap:anywhere;word-break:normal;line-height:1.3;max-width:100%;}',
        '.tb-badge.sel{background:rgba(26,115,232,0.12);color:var(--tb-primary);font-weight:500;}',
        '.tb-badge.warn{background:rgba(180,83,9,0.12);color:var(--tb-amber);}',
        '.tb-field{display:flex;flex-direction:column;gap:4px;min-width:0;}',
        '.tb-field-lbl{font-size:11.5px;font-weight:500;color:var(--tb-muted);letter-spacing:0.01em;}',
        '.tb-chip{border:none;background:var(--tb-sec-bg);color:var(--tb-muted);border-radius:9999px;padding:4px 10px;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;touch-action:manipulation;}',
        '.tb-chip.active{background:var(--tb-key-bg);color:var(--tb-fg);box-shadow:0 1px 2px rgba(0,0,0,0.08);font-weight:500;}',
        '.tb-model-list{max-height:240px;overflow-y:auto;display:flex;flex-direction:column;gap:3px;border:1px solid var(--tb-border);border-radius:12px;padding:6px;background:transparent;}',
        '.tb-model-row{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:5px 8px;border-radius:8px;cursor:pointer;background:transparent;border:none;}',
        '.tb-model-row:hover{background:var(--tb-track);}',
        '.tb-note{padding:8px 11px;border-radius:10px;font-size:12px;line-height:1.4;border:none;background:var(--tb-sec-bg);}',
        '.tb-note.ok{background:rgba(22,163,74,0.11);color:var(--tb-green);}',
        '.tb-note.err{background:rgba(220,38,38,0.11);color:var(--tb-red);}',
        '.tb-pre{margin:0;padding:10px 12px;border-radius:10px;background:var(--tb-sub);border:1px solid var(--tb-border);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.45;max-height:200px;overflow:auto;white-space:pre-wrap;word-break:break-word;}',
        '@media (max-width:740px){.tb-split{flex-direction:column;}.tb-sidebar{width:100%;flex-direction:row;flex-wrap:nowrap;align-items:center;overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;scrollbar-width:none;border-right:none;border-bottom:1px solid var(--tb-border);max-height:none;padding:8px 10px;gap:5px;scroll-snap-type:x proximity;}.tb-sidebar::-webkit-scrollbar{display:none;}.tb-side-top{padding:0 4px 0 0;border-right:1px solid var(--tb-border);margin-right:2px;flex-shrink:0;}.tb-side-brand,.tb-nav-sec,.tb-side-foot{display:none;}.tb-nav-btn{flex-shrink:0;scroll-snap-align:center;padding:5px 11px;font-size:12px;min-height:30px;border-radius:9999px;}.tb-page-hdr{padding:12px 14px 6px;}.tb-body{padding:6px 14px 14px;mask-image:none;}.tb-kpi-grid{grid-template-columns:repeat(auto-fit,minmax(160px,1fr));}.tb-grid2{grid-template-columns:1fr;}.tb-row,.tb-div-row{flex-wrap:wrap;}}',
        '@media (max-width:640px){#suite-turbo-modal-backdrop{padding:0;}#suite-turbo-modal-sheet{width:100vw;max-width:100vw;height:100dvh;max-height:100dvh;border-radius:0;border:none;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px);}.tb-page-hdr{padding:12px 12px 6px;}.tb-page-title{font-size:19px;}.tb-btn{white-space:normal;min-height:34px;padding:6px 12px;font-size:12px;}.tb-input,select.tb-input{font-size:16px !important;min-height:38px;}.tb-chip{min-height:30px;padding:4px 10px;}.tb-switch{width:40px;height:22px;}.tb-switch-knob{top:2.5px;left:3px;width:15px;height:15px;}.tb-switch[aria-checked="true"] .tb-switch-knob{transform:translateX(17px);}.tb-seg{max-width:100%;flex-wrap:wrap;}.tb-kpi-grid{grid-template-columns:1fr;}.tb-card{padding:11px 12px;}.tb-badge{white-space:normal;word-break:normal;overflow-wrap:break-word;}.tb-body{padding:6px 12px 12px;}}',
        '@media (prefers-reduced-motion:reduce){#suite-turbo-modal-backdrop,#suite-turbo-modal-sheet,.tb-toast{animation:none !important;transition:none !important;}}',
    ].join('');
    (document.head || document.documentElement).appendChild(st);
}

function summarizeToastText(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    const firstLine = s.split('\n').map((x) => x.trim()).find(Boolean) || s;
    return firstLine.length > 115 ? `${firstLine.slice(0, 112)}...` : firstLine;
}

function showToast(msg, kind = 'ok', autoMs = 5000) {
    toastMsg = summarizeToastText(msg);
    toastKind = kind;
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    const dur = kind === 'err' ? 9000 : (autoMs > 0 ? autoMs : 4500);
    if (toastMsg) {
        toastTimer = setTimeout(() => {
            toastMsg = '';
            renderToastSlot();
        }, dur);
    }
    renderToastSlot();
}

function clearToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    toastMsg = '';
    renderToastSlot();
}

function renderToastSlot() {
    const slot = document.getElementById('suite-turbo-toast-slot');
    if (!slot) return;
    if (!toastMsg) {
        slot.replaceChildren();
        return;
    }
    const tagLbl = toastKind === 'err' ? 'ERROR' : (toastKind === 'warn' ? 'NOTICE' : (toastKind === 'info' ? 'INFO' : 'OK'));
    const closeBtn = domEl('button', {
        type: 'button',
        className: 'tb-btn sec',
        text: 'Dismiss',
        style: 'padding:4px 10px;font-size:12px;',
        title: 'Dismiss notification',
    });
    closeBtn.addEventListener('click', clearToast);
    slot.replaceChildren(domEl('div', { className: `tb-toast ${toastKind}` }, [
        domEl('span', { className: 'tb-toast-tag', text: tagLbl }),
        domEl('span', { text: toastMsg, style: 'flex:1;min-width:0;word-break:break-word;line-height:1.35;' }),
        closeBtn,
    ]));
}

function findTurboMountPoint() {
    const rtlWrap = document.getElementById('rtl-topbar-wrapper');
    if (rtlWrap && rtlWrap.parentElement) return { host: rtlWrap.parentElement, before: rtlWrap.nextElementSibling, isIdeStatus: false };
    const expWrap = document.getElementById('suite-flags-topbar-wrapper');
    if (expWrap && expWrap.parentElement) return { host: expWrap.parentElement, before: expWrap, isIdeStatus: false };
    const moreBtn = document.querySelector('[data-testid="titlebar-more-actions"], [data-testid="install-editor"]');
    if (moreBtn && moreBtn.parentElement) return { host: moreBtn.parentElement, before: moreBtn, isIdeStatus: false };
    const statusRight = document.querySelector('.part.statusbar .right-items, .part.statusbar .items-container.right-items, [id="workbench.parts.statusbar"] .right-items');
    if (statusRight) return { host: statusRight, before: statusRight.firstElementChild, isIdeStatus: true };
    return null;
}

function getOrMountButton() {
    ensureStyles();
    let wrap = document.getElementById('suite-turbo-topbar-wrapper');
    let btn = document.getElementById('suite-turbo-topbar-btn');
    if (btn && btn.isConnected) return btn;
    const place = findTurboMountPoint();
    if (!place || !place.host) return null;

    if (!wrap) {
        wrap = domEl('div', {
            id: 'suite-turbo-topbar-wrapper',
            style: place.isIdeStatus ? 'display:inline-flex;align-items:center;height:100%;' : 'position:relative;display:inline-flex;align-items:center;app-region:no-drag;',
        });
        const bolt = buildBoltSvg(place.isIdeStatus ? 11 : 12);
        const label = domEl('span', { id: 'suite-turbo-label', text: 'Turbo' });
        const dot = domEl('span', { className: 'suite-turbo-dot', id: 'suite-turbo-dot' });
        btn = domEl(place.isIdeStatus ? 'a' : 'button', {
            id: 'suite-turbo-topbar-btn',
            type: place.isIdeStatus ? undefined : 'button',
            className: place.isIdeStatus
                ? 'statusbar-item right suite-turbo-ide-btn'
                : 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/60',
            style: place.isIdeStatus ? '' : 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;',
            title: 'Antigravity Turbo Control Center',
        }, [bolt, label, dot]);
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            markBadgeSeen();
            updateButtonVisual();
            openUpdaterModal();
        });
        wrap.appendChild(btn);
    }

    if (place.before && place.before.parentElement === place.host) {
        place.host.insertBefore(wrap, place.before);
    } else {
        place.host.appendChild(wrap);
    }
    return btn;
}

function computeBadgeSignature() {
    const info = lastInfo;
    const upds = lastTurboState?.updaters;
    const pendingRestart = Boolean(
        window.__antigravityFlagsController?.getState?.()?.pendingRestart ||
        isTargetRestartRequired('app') ||
        isTargetRestartRequired('ide')
    );
    const appUpd = Boolean(info?.updateAvailable || upds?.app?.updateAvailable);
    const ideUpd = Boolean(upds?.ide?.updateAvailable);
    const turboUpd = Boolean(lastTurboState?.turbo?.updateAvailable);
    const patchUpd = Boolean(info?.patchUpdateAvailable || upds?.app?.patchUpdateAvailable || upds?.ide?.patchUpdateAvailable);
    if (!appUpd && !ideUpd && !turboUpd && !patchUpd && !pendingRestart) return '';
    const appV = appUpd ? String(upds?.app?.latestVersion || info?.latestVersion || '1') : '';
    const ideV = ideUpd ? String(upds?.ide?.latestVersion || '1') : '';
    const turboV = turboUpd ? String(lastTurboState?.turbo?.latestVersion || '1') : '';
    return `a:${appV}|i:${ideV}|t:${turboV}|p:${patchUpd ? 1 : 0}|r:${pendingRestart ? 1 : 0}`;
}

function markBadgeSeen() {
    const sig = computeBadgeSignature();
    if (!sig) return;
    seenBadgeSig = sig;
    try {
        if (typeof localStorage !== 'undefined') localStorage.setItem('agy_turbo_seen_badge_sig', sig);
    } catch (_) {}
}

function updateButtonVisual() {
    const btn = getOrMountButton();
    if (!btn) return;
    const info = lastInfo;
    const st = info && info.status;
    const suSt = getSelfUpdateStatus();
    const badgeSig = computeBadgeSignature();
    const isUnseenUpdate = Boolean(badgeSig && badgeSig !== seenBadgeSig);
    btn.classList.remove('has-update', 'updating');
    if ((st && st.updating) || suSt?.updating || serverReconnectState?.active) {
        btn.classList.add('updating');
        btn.title = serverReconnectState?.message || suSt?.message || st?.message || 'Turbo update in progress...';
        return;
    }
    if (isUnseenUpdate) {
        btn.classList.add('has-update');
        btn.title = 'Antigravity Turbo — Update or Restart pending';
        return;
    }
    btn.title = 'Antigravity Turbo Control Center';
}

async function fetchShareSummary() {
    try {
        const res = await agyFetch(getRouterBase() + '/api/share/list');
        if (!res.ok) return null;
        const j = await res.json();
        if (j && j.counts) {
            lastShareSummary = { ...j.counts, serverEnabled: Boolean(j.server?.enabled), url: j.server?.url || '' };
        } else if (Array.isArray(j?.shares)) {
            let limited = 0, full = 0;
            for (const s of j.shares) { if (s?.scope === 'full') full += 1; else limited += 1; }
            lastShareSummary = { total: limited + full, limited, full, serverEnabled: Boolean(j?.server?.enabled), url: j?.server?.url || '' };
        }
        return lastShareSummary;
    } catch (_) {
        return null;
    }
}

function resolveShareOpener() {
    const sc = window.__antigravityShareController;
    if (sc && typeof sc.isShareVisible === 'function' && !sc.isShareVisible()) return null;
    if (sc && typeof sc.openShare === 'function') return () => sc.openShare();
    const fc = window.__antigravityFlagsController;
    if (fc && typeof fc.isShareVisible === 'function' && !fc.isShareVisible()) return null;
    if (fc && typeof fc.openShare === 'function') return () => fc.openShare();
    const feat = window.__antigravitySuiteFeatures;
    if (feat && typeof feat.openShareChatModal === 'function') return () => feat.openShareChatModal();
    return null;
}

function getTargetStatus(t) {
    const k = t === 'ide' ? 'ide' : 'app';
    return lastTargetStatuses[k]
        || lastTurboState?.updaters?.[k]?.status
        || (getViewTarget() === k ? lastInfo?.status : null)
        || {};
}

function getSelfUpdateStatus() {
    return lastSelfUpdateStatus || lastTurboState?.turbo?.status || {};
}

function stopSelfUpdatePoll() {
    if (selfUpdatePollTimer) { clearInterval(selfUpdatePollTimer); selfUpdatePollTimer = null; }
}

function stopServerReconnectWatch() {
    if (serverReconnectTimer) { clearInterval(serverReconnectTimer); serverReconnectTimer = null; }
}

function stopSelfUpdateTimers() {
    stopSelfUpdatePoll();
    stopServerReconnectWatch();
}

function renderServerReconnectCard(recState) {
    const st = recState || {};
    const active = Boolean(st.active);
    const pct = active ? Math.min(92, 20 + Number(st.attempt || 0) * 3) : (st.error ? 100 : 100);
    const reloadBtn = domEl('button', {
        className: 'tb-btn' + (st.error ? '' : ' sec'),
        type: 'button',
        text: 'Reload Now',
    });
    reloadBtn.addEventListener('click', () => {
        try { window.location.reload(); } catch (_) {}
    });
    const retryBtn = st.error ? domEl('button', {
        className: 'tb-btn sec',
        type: 'button',
        text: 'Retry Probe',
    }) : null;
    if (retryBtn) {
        retryBtn.addEventListener('click', () => {
            startServerReconnectWatch({ expectedVersion: st.expectedVersion, label: 'Checking server connection...' });
        });
    }
    return domEl('div', {
        className: 'tb-card',
        style: st.error
            ? 'border-color:rgba(239,68,68,0.55);background:rgba(239,68,68,0.08);'
            : 'border-color:rgba(59,130,246,0.55);background:rgba(59,130,246,0.08);',
    }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                domEl('div', {
                    text: st.error
                        ? 'Server reconnect timed out'
                        : (st.message || 'Restarting Antigravity server & reconnecting...'),
                    style: 'font-weight:700;',
                }),
                domEl('div', {
                    text: st.error
                        ? st.error
                        : `Waiting for /healthz (${Number(st.attempt || 0)}/45s) — Server Mode session stays signed in.`,
                    style: 'font-size:12.5px;color:var(--tb-muted);margin-top:2px;',
                }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [retryBtn, reloadBtn]),
        ]),
        domEl('div', { style: 'height:6px;border-radius:999px;background:var(--tb-sub);overflow:hidden;margin-top:8px;' }, [
            domEl('div', { style: `height:100%;width:${pct}%;background:${st.error ? 'var(--tb-red)' : 'var(--tb-accent)'};transition:width 0.25s ease;` }),
        ]),
    ]);
}

function startServerReconnectWatch(opts = {}) {
    stopSelfUpdatePoll();
    stopServerReconnectWatch();
    serverReconnectState = {
        active: true,
        startedAt: Date.now(),
        attempt: 0,
        expectedVersion: String(opts.expectedVersion || ''),
        message: String(opts.label || 'Restarting Antigravity server & reconnecting...'),
        error: '',
    };
    updateButtonVisual();
    renderModalBody();

    let probeBusy = false;
    const probe = async () => {
        if (probeBusy || !serverReconnectState?.active) return;
        probeBusy = true;
        try {
            serverReconnectState.attempt += 1;
            const elapsedMs = Date.now() - serverReconnectState.startedAt;
            if (elapsedMs > 45000 || serverReconnectState.attempt > 45) {
                stopServerReconnectWatch();
                serverReconnectState.active = false;
                serverReconnectState.error = 'Server did not respond within 45s. Check daemon/systemd status and reload manually.';
                updateButtonVisual();
                renderModalBody();
                return;
            }
            if (serverReconnectState.attempt >= 2) {
                const ac = typeof AbortController === 'function' ? new AbortController() : null;
                const tid = ac ? setTimeout(() => { try { ac.abort(); } catch (_) {} }, 1800) : null;
                let hOk = false;
                try {
                    const hRes = await agyFetch(getRouterBase() + '/healthz', { cache: 'no-store', ...(ac ? { signal: ac.signal } : {}) });
                    hOk = Boolean(hRes && hRes.ok);
                } catch (_) {
                    hOk = false;
                } finally {
                    if (tid) clearTimeout(tid);
                }
                if (hOk) {
                    try {
                        const stRes = await agyFetch(getRouterBase() + '/api/turbo/state?target=' + encodeURIComponent(getViewTarget()), { cache: 'no-store' });
                        if (stRes && stRes.ok) {
                            const stJson = await stRes.json().catch(() => null);
                            if (stJson && stJson.ok) {
                                lastTurboState = stJson;
                                if (stJson.turbo?.status) lastSelfUpdateStatus = stJson.turbo.status;
                            }
                            stopServerReconnectWatch();
                            const newVer = stJson?.turbo?.version || stJson?.version || serverReconnectState.expectedVersion || '';
                            serverReconnectState = null;
                            updateButtonVisual();
                            showToast(newVer ? `Server online (v${newVer})` : 'Server reconnected', 'ok', 4000);
                            renderModalBody();
                            if (isRemoteServerBrowser || isServerSession) {
                                setTimeout(() => { try { window.location.reload(); } catch (_) {} }, 450);
                            } else {
                                void fetchCheck(true);
                            }
                            return;
                        }
                    } catch (_) {}
                }
            }
            renderModalBody({ fromPoll: true });
        } finally {
            probeBusy = false;
        }
    };
    serverReconnectTimer = setInterval(() => { void probe(); }, 1000);
}

async function fetchSelfUpdateStatusOnly() {
    const prevUpdating = Boolean(getSelfUpdateStatus()?.updating);
    const prevPct = Number(getSelfUpdateStatus()?.progress || 0);
    try {
        const res = await agyFetch(getRouterBase() + '/api/turbo/self-update?status=1', { cache: 'no-store' });
        if (!res || !res.ok) {
            if (prevUpdating && prevPct >= 75) {
                startServerReconnectWatch({ label: 'Server restarting — reconnecting...' });
            }
            return;
        }
        const data = await parseJSONSafe(res);
        if (!data || !data.status) return;
        lastSelfUpdateStatus = data.status;
        if (lastTurboState?.turbo) {
            lastTurboState.turbo.status = data.status;
            if (data.service) lastTurboState.turbo.service = data.service;
        }
        const st = data.status;
        if (st.stage === 'restarting' || st.restarting === true) {
            startServerReconnectWatch({ expectedVersion: st.targetVersion || '', label: st.message || 'Updated — restarting server...' });
            return;
        }
        if (!st.updating) {
            stopSelfUpdatePoll();
            updateButtonVisual();
            renderModalBody();
            if (st.error) showToast(st.error, 'err');
            else if (st.message) showToast(st.message, 'ok');
            void fetchCheck(true);
            return;
        }
        updateButtonVisual();
        renderModalBody({ fromPoll: true });
    } catch (_) {
        if (prevUpdating && prevPct >= 75) {
            startServerReconnectWatch({ label: 'Connection closed during restart — reconnecting...' });
        }
    }
}

function syncSelfUpdatePoll() {
    if (getSelfUpdateStatus()?.updating) {
        if (!selfUpdatePollTimer) {
            selfUpdatePollTimer = setInterval(() => {
                if (!document.hidden) void fetchSelfUpdateStatusOnly();
            }, 1000);
        }
    } else {
        stopSelfUpdatePoll();
    }
}

async function checkTurboSelfUpdateNow(showNotice = true) {
    try {
        const res = await agyFetch(getRouterBase() + '/api/turbo/self-update?force=1', { cache: 'no-store' });
        const data = (await parseJSONSafe(res)) || {};
        if (!res || !res.ok || !data.ok) {
            if (showNotice) showToast(data?.error || `Self-update check failed (HTTP ${res?.status || '?'})`, 'err');
            return data;
        }
        if (!lastTurboState) lastTurboState = {};
        if (!lastTurboState.turbo) lastTurboState.turbo = {};
        Object.assign(lastTurboState.turbo, {
            version: data.version || lastTurboState.turbo.version,
            updateAvailable: Boolean(data.updateAvailable),
            releaseAvailable: Boolean(data.releaseAvailable),
            latestVersion: data.latestVersion || data.version || lastTurboState.turbo.latestVersion,
            repoVersion: data.repoVersion || lastTurboState.turbo.repoVersion,
            releaseUrl: data.releaseUrl || lastTurboState.turbo.releaseUrl,
            service: data.service || lastTurboState.turbo.service,
            status: data.status || lastTurboState.turbo.status,
        });
        if (data.status) lastSelfUpdateStatus = data.status;
        updateButtonVisual();
        renderModalBody();
        if (showNotice) {
            showToast(
                data.updateAvailable
                    ? `Turbo update available: v${data.latestVersion}`
                    : `Turbo Engine is up to date (v${data.latestVersion || data.version || '?'})`,
                'ok'
            );
        }
        return data;
    } catch (err) {
        if (showNotice) showToast(err?.message || 'Self-update check failed', 'err');
        return { ok: false, error: err?.message || 'Request failed' };
    }
}

async function triggerTurboSelfUpdate(opts = {}) {
    const body = {
        force: Boolean(opts.force),
        restart: opts.restart !== false,
        patchInstalled: opts.patchInstalled !== false,
    };
    const r = await postTurbo('self-update', body);
    if (!r.ok) {
        if (r.status === 409) {
            syncSelfUpdatePoll();
            void fetchSelfUpdateStatusOnly();
        }
        showToast(r.error || 'Self-update failed', 'err');
        renderModalBody();
        return r;
    }
    if (r.dryTest) {
        showToast(`Self-update dry test ready (v${r.version || '?'})`, 'ok');
        renderModalBody();
        return r;
    }
    lastSelfUpdateStatus = r.status || { updating: true, stage: 'starting', progress: 4, message: 'Starting Antigravity Turbo self-update...' };
    if (lastTurboState?.turbo) lastTurboState.turbo.status = lastSelfUpdateStatus;
    updateButtonVisual();
    syncSelfUpdatePoll();
    renderModalBody();
    showToast('Updating Turbo Engine & syncing patches...', 'info');
    return r;
}

async function triggerDaemonRestart() {
    const r = await postTurbo('daemon-restart', {});
    if (!r.ok) {
        showToast(r.error || 'Server restart failed', 'err');
        return r;
    }
    if (r.dryTest) {
        showToast(`Daemon restart test (${r.method || 'exec'}) OK`, 'ok');
        return r;
    }
    startServerReconnectWatch({
        expectedVersion: r.version || lastTurboState?.turbo?.version || '',
        label: `Restarting server (${r.method || 'daemon'}) & reconnecting...`,
    });
    return r;
}

function renderProgressBannerCard(targetKey, st) {
    const pct = Math.max(4, Math.min(100, Number(st?.progress || 10)));
    return domEl('div', { className: 'tb-card' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;font-weight:600;' }, [
            domEl('span', { text: `[${targetKey.toUpperCase()}] ${st?.message || st?.stage || 'Updating...'}` }),
            domEl('span', { text: `${pct}%` }),
        ]),
        domEl('div', { style: 'height:6px;border-radius:999px;background:var(--tb-sub);overflow:hidden;' }, [
            domEl('div', { style: `height:100%;width:${pct}%;background:var(--tb-accent);transition:width 0.2s ease;` }),
        ]),
    ]);
}

function isTargetRestartRequired(targetKey) {
    const k = targetKey === 'ide' ? 'ide' : 'app';
    if (pendingRestartTargets[k]) return true;
    const st = getTargetStatus(k);
    if (!st || st.updating || !st.restartRequired || st.error) return false;
    const updAt = String(st.updatedAt || '');
    const updMs = updAt ? Date.parse(updAt) : 0;
    if (updMs > 0 && updMs <= turboUiBootMs) return false;
    if (updAt && dismissedRestartAt[k] === updAt) return false;
    return true;
}

function markTargetRestartRequired(targetKey, st) {
    const k = targetKey === 'ide' ? 'ide' : 'app';
    pendingRestartTargets[k] = true;
    dismissedRestartAt[k] = '';
    if (st && typeof st === 'object') {
        lastTargetStatuses[k] = { ...(lastTargetStatuses[k] || {}), ...st, updating: false, restartRequired: true };
    }
    updateButtonVisual();
}

function dismissTargetRestartRequired(targetKey) {
    const k = targetKey === 'ide' ? 'ide' : 'app';
    pendingRestartTargets[k] = false;
    const st = getTargetStatus(k);
    dismissedRestartAt[k] = String(st?.updatedAt || 'manual');
    updateButtonVisual();
}

async function triggerTargetRestart(targetKey) {
    const k = targetKey === 'ide' ? 'ide' : 'app';
    const hostTarget = detectTarget();
    dismissTargetRestartRequired(k);
    if (k === hostTarget && window.antigravityMultiAccount?.relaunchApp) {
        try {
            showToast(`Restarting Antigravity ${k.toUpperCase()}...`, 'info');
            await window.antigravityMultiAccount.relaunchApp();
            return;
        } catch (_) {}
    }
    if (k === hostTarget && window.__antigravityFlagsController?.relaunch) {
        try {
            window.__antigravityFlagsController.relaunch();
            return;
        } catch (_) {}
    }
    const r = await postTurbo('relaunch', { target: k });
    showToast(r?.ok ? `Restarting Antigravity ${k.toUpperCase()}...` : (r?.error || `Could not restart ${k.toUpperCase()}`), r?.ok ? 'ok' : 'err');
    renderModalBody();
}

function renderRestartBannerCard(targetKey, st) {
    const k = targetKey === 'ide' ? 'ide' : 'app';
    const label = k === 'ide' ? 'Antigravity IDE' : 'Antigravity App';
    const restartBtn = domEl('button', { className: 'tb-btn warn', type: 'button', text: `↻ Restart ${k.toUpperCase()} Now` });
    restartBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        restartBtn.disabled = true;
        restartBtn.textContent = 'Restarting...';
        void triggerTargetRestart(k);
    });
    const dismissBtn = domEl('button', { className: 'tb-btn sec', type: 'button', text: 'Dismiss' });
    dismissBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissTargetRestartRequired(k);
        renderModalBody();
    });
    return domEl('div', { className: 'tb-card', style: 'border-color:rgba(245,158,11,0.55);background:rgba(245,158,11,0.10);' }, [
        domEl('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;' }, [
            domEl('div', { style: 'min-width:0;flex:1 1 220px;max-width:100%;' }, [
                domEl('div', { text: `${label} updated — restart required`, style: 'font-weight:700;color:var(--tb-amber);' }),
                domEl('div', { text: st?.message || `Update or patches finished for ${label}. Restart to load changes.`, style: 'font-size:12.5px;color:var(--tb-fg);margin-top:2px;' }),
            ]),
            domEl('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;' }, [dismissBtn, restartBtn]),
        ]),
    ]);
}

async function fetchCheck(force) {
    try {
        const target = getViewTarget();
        const q = `?target=${encodeURIComponent(target)}${force ? '&force=1' : ''}`;
        const [updRes, turboRes, accRes] = await Promise.all([
            agyFetch(getRouterBase() + '/api/updater/check' + q),
            agyFetch(getRouterBase() + '/api/turbo/state' + q).catch(() => null),
            agyFetch(getRouterBase() + '/api/multi-account/state').catch(() => null),
        ]);
        if (turboRes && turboRes.ok) {
            try {
                lastTurboState = await turboRes.json();
                if (lastTurboState?.updaters?.app?.status) lastTargetStatuses.app = lastTurboState.updaters.app.status;
                if (lastTurboState?.updaters?.ide?.status) lastTargetStatuses.ide = lastTurboState.updaters.ide.status;
                if (lastTurboState?.turbo?.status) lastSelfUpdateStatus = lastTurboState.turbo.status;
            } catch (_) {}
        }
        if (accRes && accRes.ok) {
            try { lastAccState = await accRes.json(); } catch (_) {}
        }
        if (updRes && updRes.ok) {
            const data = await updRes.json();
            if (data && data.ok) {
                lastInfo = data;
                if (data.status) lastTargetStatuses[target] = data.status;
            }
        }
        updateButtonVisual();
        syncFastPoll();
        renderModalBody();
        return lastInfo;
    } catch (_) {
        return null;
    }
}

async function fetchErrors(refreshNotice = false, fromPoll = false) {
    try {
        const q = String(errSearchQuery || '').trim();
        const params = ['limit=35'];
        if (/^ERR-/i.test(q)) {
            params.push(`id=${encodeURIComponent(q)}`);
        } else if (/^CORR-/i.test(q)) {
            params.push(`corrId=${encodeURIComponent(q)}`);
        } else if (q) {
            params.push(`search=${encodeURIComponent(q)}`);
        }
        if (errCategoryFilter === 'no_spam') {
            params.push('excludeCategory=security_block');
        } else if (errCategoryFilter && errCategoryFilter !== 'all') {
            params.push(`category=${encodeURIComponent(errCategoryFilter)}`);
        }
        const qs = '?' + params.join('&');
        const res = await agyFetch(getRouterBase() + '/api/turbo/errors' + qs);
        const data = await parseJSONSafe(res);
        if (!res.ok || !data) {
            throw new Error(data?.error || `HTTP ${res.status}`);
        }
        errResults = Array.isArray(data.errors) ? data.errors : [];
        if (!errLogTail || q || errIncludeDaemon) {
            const tgtParam = errIncludeDaemon ? '&target=daemon' : '';
            const lr = await agyFetch(getRouterBase() + '/api/turbo/logs?q=' + encodeURIComponent(q) + tgtParam);
            const ld = await parseJSONSafe(lr);
            errLogTail = data.logText || ld?.text || '';
        }
        if (refreshNotice) showToast(`Refreshed ${errResults.length} error log entry(ies)`, 'ok', 3500);
    } catch (err) {
        if (refreshNotice) showToast(`Error refresh failed: ${err?.message || 'network'}`, 'err');
    }
    renderModalBody({ fromPoll });
}

async function fetchStatusOnly() {
    try {
        const cur = getViewTarget();
        const targets = Array.from(new Set([
            cur,
            ...(lastTargetStatuses.app?.updating ? ['app'] : []),
            ...(lastTargetStatuses.ide?.updating ? ['ide'] : []),
        ]));
        const prevAppUpd = Boolean(lastTargetStatuses.app?.updating);
        const prevIdeUpd = Boolean(lastTargetStatuses.ide?.updating);
        await Promise.all(targets.map(async (t) => {
            const res = await agyFetch(getRouterBase() + `/api/updater/status?target=${encodeURIComponent(t)}`);
            if (!res.ok) return;
            const st = await res.json();
            lastTargetStatuses[t] = st;
            if (lastTurboState?.updaters?.[t]) lastTurboState.updaters[t].status = st;
            if (t === cur) {
                if (lastInfo) lastInfo.status = st;
                else lastInfo = { target: cur, status: st };
            }
        }));
        const anyUpdating = Boolean(lastTargetStatuses.app?.updating || lastTargetStatuses.ide?.updating);
        const appDoneNow = Boolean(prevAppUpd && !lastTargetStatuses.app?.updating);
        const ideDoneNow = Boolean(prevIdeUpd && !lastTargetStatuses.ide?.updating);
        const finishedNow = appDoneNow || ideDoneNow;
        if (appDoneNow && !lastTargetStatuses.app?.error && (lastTargetStatuses.app?.restartRequired || lastTargetStatuses.app?.stage === 'done')) {
            if (lastTargetStatuses.app?.restartRequired !== false) markTargetRestartRequired('app', lastTargetStatuses.app);
        }
        if (ideDoneNow && !lastTargetStatuses.ide?.error && (lastTargetStatuses.ide?.restartRequired || lastTargetStatuses.ide?.stage === 'done')) {
            if (lastTargetStatuses.ide?.restartRequired !== false) markTargetRestartRequired('ide', lastTargetStatuses.ide);
        }
        updateButtonVisual();
        renderModalBody({ fromPoll: !finishedNow });
        if (finishedNow) {
            const doneSt = appDoneNow ? lastTargetStatuses.app : lastTargetStatuses.ide;
            if (doneSt?.error) showToast(doneSt.error, 'err');
            else if (doneSt?.message) showToast(doneSt.message, 'ok');
            void fetchCheck(true);
        }
        if (!anyUpdating) {
            stopFastPoll();
        }
    } catch (_) {}
}

function syncFastPoll() {
    syncSelfUpdatePoll();
    if (lastInfo?.status?.updating || lastTargetStatuses.app?.updating || lastTargetStatuses.ide?.updating) {
        if (!fastStatusTimer) fastStatusTimer = setInterval(() => { if (!document.hidden) void fetchStatusOnly(); }, 1600);
    } else {
        stopFastPoll();
    }
}

function stopFastPoll() {
    if (fastStatusTimer) { clearInterval(fastStatusTimer); fastStatusTimer = null; }
}

async function parseJSONSafe(res) {
    try {
        const txt = await res.text();
        if (!txt) return null;
        return JSON.parse(txt);
    } catch (_) {
        return null;
    }
}

async function postTurbo(pathSuffix, body) {
    try {
        const res = await agyFetch(getRouterBase() + '/api/turbo/' + pathSuffix, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
        });
        const data = (await parseJSONSafe(res)) || {};
        if (!res.ok) {
            const msg = res.status === 404
                ? `HTTP 404 (daemon endpoint missing — restart daemon/Antigravity)`
                : (data?.error || `HTTP ${res.status}`);
            return { ...data, ok: false, status: res.status, error: msg };
        }
        return data;
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'Request failed' };
    }
}

async function getMultiAccount(pathSuffix) {
    try {
        const res = await agyFetch(getRouterBase() + '/api/multi-account/' + pathSuffix, {
            method: 'GET',
            cache: 'no-store',
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            return { ok: false, status: res.status, error: data?.error || `HTTP ${res.status}`, ...data };
        }
        return data;
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'Request failed' };
    }
}

async function postMultiAccount(pathSuffix, body) {
    try {
        const res = await agyFetch(getRouterBase() + '/api/multi-account/' + pathSuffix, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            return { ok: false, status: res.status, error: data?.error || `HTTP ${res.status}`, ...data };
        }
        return data;
    } catch (err) {
        return { ok: false, error: err && err.message ? err.message : 'Request failed' };
    }
}
