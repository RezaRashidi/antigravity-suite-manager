'use strict';
/**
 * HTML head rewriting, guest script injection, suite asset serving, local router proxy, and login page rendering.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { requireParentCompat } = require('./bindings.js');
const {
    gwState,
    isTestRuntime,
    extractHostname,
    escapeHtmlText,
    safeJsonForScript,
    normalizeShareTitle,
} = require('./share_gateway_store.js');
const {
    isLoopbackSocket,
    getEffectiveClientIp,
    normalizeLoginNextPath,
} = require('./share_gateway_security.js');


function buildRandomUuidPolyfillJs() {
    return `
// Polyfill crypto.randomUUID on non-localhost plain HTTP (where window.isSecureContext is false)
try {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function' && typeof crypto.getRandomValues === 'function') {
    crypto.randomUUID = function() {
      var b = new Uint8Array(16);
      crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      var h = [];
      for (var i = 0; i < 16; i++) h.push((b[i] + 0x100).toString(16).slice(1));
      return h.slice(0,4).join('') + '-' + h.slice(4,6).join('') + '-' + h.slice(6,8).join('') + '-' + h.slice(8,10).join('') + '-' + h.slice(10,16).join('');
    };
  }
} catch(_) {}
`;
}


function sanitizeHtmlHeadForBrowser(html, share) {
    const cleanSvgIcon = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><rect width='64' height='64' rx='14' fill='%230f172a'/><path d='M32 13L18 50h7.5l3.2-9h6.6l3.2 9H46L32 13zm-1.2 21l1.2-3.8 1.2 3.8h-2.4z' fill='%23f8fafc'/></svg>";
    const cleanTitle = share.scope === 'full'
        ? 'Antigravity'
        : `${normalizeShareTitle(share.title, 'chat', share.cascadeId)} - Antigravity`;

    let out = String(html || '');
    // Replace Jetbox's hardcoded gift-emoji (🎁) SVG favicon with a clean vector Antigravity monogram
    // Attribute-aware regex so <svg>...</svg> inside href="..." does not truncate on inner '>'
    out = out.replace(
        /<link\b(?:[^>"']|"[^"]*"|'[^']*')*\brel=["'](?:shortcut\s+)?icon["'](?:[^>"']|"[^"]*"|'[^']*')*\/?>/gi,
        () => `<link rel="icon" type="image/svg+xml" href="${cleanSvgIcon}" />`
    );
    out = out.replace(
        /<title>[^<]*<\/title>/i,
        () => `<title>${escapeHtmlText(cleanTitle)}</title>`
    );
    return out;
}

function buildTitleGuardJs(defaultTitle, isGuest) {
    return `
try {
  var _cleanTitleStr = function(v) {
    var s = String(v || '').replace(/[\\u2600-\\u27BF]|\\uD83C[\\uDF00-\\uDFFF]|\\uD83D[\\uDC00-\\uDE4F]|\\uD83D[\\uDE80-\\uDEFF]|\\uD83E[\\uDD00-\\uDDFF]|\\uFE0E|\\uFE0F/g, '').replace(/\\s{2,}/g, ' ').trim();
    s = s.replace(/ - (?:Jetbox|Jetski Web)$/i, ' - Antigravity').replace(/^(?:Jetbox|Jetski Web)$/i, 'Antigravity');
    if (${isGuest ? 'true' : 'false'}) {
      if (/^Untitled Conversation(?:\\s+-|$)/i.test(s) && ${safeJsonForScript(defaultTitle)}) {
        s = ${safeJsonForScript(defaultTitle)} + ' - Antigravity';
      }
      if (!s || /^Antigravity$/i.test(s)) {
        s = ${safeJsonForScript(defaultTitle)} ? (${safeJsonForScript(defaultTitle)} + ' - Antigravity') : 'Antigravity';
      }
    }
    return s;
  };
  var _tdesc = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
  if (_tdesc && typeof _tdesc.set === 'function' && typeof _tdesc.get === 'function') {
    Object.defineProperty(document, 'title', {
      configurable: true,
      get: function() { return _tdesc.get.call(document); },
      set: function(val) { return _tdesc.set.call(document, _cleanTitleStr(val)); }
    });
  }
  document.title = _cleanTitleStr(document.title || ${safeJsonForScript(defaultTitle || 'Antigravity')});
} catch(_) {}`;
}

function buildBrowserPolyfillJs() {
    return `
// 0. Dummy client-side CSRF placeholder; share_gateway swaps in the real token strictly server-side
window.__APP_CONFIG__ = Object.assign(window.__APP_CONFIG__ || {}, { csrfToken: 'guest-proxy-session' });
${buildRandomUuidPolyfillJs()}`;
}

function buildSuiteAssetTags(share) {
    if (share.scope === 'full') {
        return [
            '<link rel="stylesheet" href="/_suite/multi_account.css" />',
            '<script defer src="/_suite/rtl.js"></script>',
            '<script defer src="/_suite/multi_account.js"></script>',
            '<script defer src="/_suite/experiments.js"></script>',
        ].join('\n');
    }
    return '<script defer src="/_suite/rtl.js"></script>';
}

function loadRtlConfigSafe() {
    const defaults = { faFont: '', enFont: '', codeFont: '', lh: '1.6', fs: '16', fw: '', isRTL: true, forceRTL: false, panelSeen: false };
    try {
        const cfgFile = path.join(process.env.REAL_HOME || os.homedir(), '.antigravity-rtl.json');
        if (fs.existsSync(cfgFile)) return { ...defaults, ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')) };
    } catch (_) {}
    return defaults;
}

function isRemoteBrowserClient(req, socket) {
    if (!req) return false;
    const sock = socket || req.socket;
    const clientIp = getEffectiveClientIp(req, sock);
    const ipIsLoopback = !clientIp || clientIp === '127.0.0.1' || clientIp === '::1';
    const rawHostHdr = (gwState.serverConfig.trustProxy && isLoopbackSocket(sock) && req.headers?.['x-forwarded-host'])
        ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
        : String(req.headers?.host || '').trim();
    const hostname = extractHostname(rawHostHdr);
    const hostIsLoopback = !hostname || hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    return !ipIsLoopback || !hostIsLoopback;
}

const _assetFileCache = new Map();

function readCachedAssetBuf(filePath) {
    try {
        const st = fs.statSync(filePath);
        const stamp = `${st.mtimeMs}:${st.size}`;
        const prev = _assetFileCache.get(filePath);
        if (prev && prev.stamp === stamp) return prev.buf;
        const buf = fs.readFileSync(filePath);
        _assetFileCache.set(filePath, { stamp, buf });
        return buf;
    } catch (_) {
        _assetFileCache.delete(filePath);
        return null;
    }
}

function readCachedAssetUtf8(filePath) {
    const buf = readCachedAssetBuf(filePath);
    return buf !== null ? buf.toString('utf8') : null;
}

function getUiPartsCacheStamp(filePath, loaderMod) {
    const parts = [];
    try {
        const st = fs.statSync(filePath);
        parts.push(`${st.mtimeMs}:${st.size}`);
    } catch (_) {
        parts.push('0');
    }
    try {
        const specs = loaderMod?.BUNDLE_SPECS;
        const base = path.basename(String(filePath || ''), '.js');
        const spec = specs && specs[base];
        if (spec && spec.partsRel) {
            const dir = path.dirname(path.resolve(String(filePath)));
            const candidates = [
                path.join(path.dirname(dir), spec.partsRel),
                path.join(dir, spec.partsRel),
                path.join(dir, path.basename(spec.partsRel)),
            ];
            for (const cand of candidates) {
                if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
                    const files = fs.readdirSync(cand).filter((f) => f.endsWith('.js') && !f.startsWith('.')).sort();
                    for (const f of files) {
                        const pst = fs.statSync(path.join(cand, f));
                        parts.push(`${f}:${pst.mtimeMs}:${pst.size}`);
                    }
                    break;
                }
            }
        }
    } catch (_) {}
    return parts.join('|');
}

function readCachedUiParts(filePath) {
    try {
        let loaderMod = null;
        try { loaderMod = require('../ui_parts_loader.js'); } catch (_) {}
        const stamp = getUiPartsCacheStamp(filePath, loaderMod);
        const key = `ui:${filePath}`;
        const prev = _assetFileCache.get(key);
        if (prev && prev.stamp === stamp) return prev.text;
        const text = loaderMod && typeof loaderMod.loadUiSource === 'function'
            ? loaderMod.loadUiSource(filePath)
            : fs.readFileSync(filePath, 'utf8');
        _assetFileCache.set(key, { stamp, text });
        return text;
    } catch (_) {
        return fs.readFileSync(filePath, 'utf8');
    }
}

function serveSuiteAsset(pathname, share, res, req) {
    const distDir = path.join(__dirname, '..');
    const isRemote = isRemoteBrowserClient(req, req?.socket);
    const send = (status, ct, body) => {
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
        res.writeHead(status, { 'Content-Type': ct, 'Content-Length': buf.length, 'Cache-Control': 'no-cache' });
        res.end(buf);
    };

    if (pathname === '/_suite/Vazirmatn-Variable.woff2') {
        try {
            const fp = path.join(distDir, 'rtl', 'Vazirmatn-Variable.woff2');
            const fontBuf = readCachedAssetBuf(fp);
            if (!fontBuf) return send(404, 'text/plain', 'Font not found');
            res.writeHead(200, { 'Content-Type': 'font/woff2', 'Content-Length': fontBuf.length, 'Cache-Control': 'public, max-age=86400' });
            res.end(fontBuf);
            return true;
        } catch (_) {
            return send(500, 'text/plain', 'Font load error');
        }
    }

    if (pathname === '/_suite/rtl.js') {
        try {
            const rtlDir = path.join(distDir, 'rtl');
            const parts = ['rtl_engine.js', 'rtl_styles.js', 'rtl_ui_app.js']
                .map((f) => path.join(rtlDir, f))
                .map((p) => readCachedAssetUtf8(p))
                .filter((s) => s !== null);
            if (!parts.length) return send(200, 'text/javascript; charset=utf-8', '// RTL bundle not present');
            if (gwState.cachedRtlFontB64 === null) {
                const fp = path.join(rtlDir, 'Vazirmatn-Variable.woff2');
                const fBuf = readCachedAssetBuf(fp);
                gwState.cachedRtlFontB64 = fBuf ? fBuf.toString('base64') : '';
            }
            const cfg = loadRtlConfigSafe();
            const isGuest = share.scope !== 'full';
            const sysFonts = { all: ['Vazirmatn'], fa: ['Vazirmatn'], en: [], code: [], weights: {} };
            const boot = [
                parts.join('\n;\n'),
                `window.__AGY_RTL_FONTS__ = ${safeJsonForScript(sysFonts)};`,
                `if (window.__antigravityMountAppRtl) { window.__antigravityMountAppRtl(${safeJsonForScript(gwState.cachedRtlFontB64)}, ${safeJsonForScript(cfg)}, ${safeJsonForScript(sysFonts)}, ${Boolean(isGuest)}, ""); }`,
            ].join('\n;\n');
            return send(200, 'text/javascript; charset=utf-8', boot);
        } catch (err) {
            return send(500, 'text/javascript; charset=utf-8', `// RTL load error: ${err?.message || ''}`);
        }
    }

    if (share.scope !== 'full') {
        return send(403, 'application/json', JSON.stringify({ error: 'Forbidden in single-chat guest session' }));
    }

    if (pathname === '/_suite/multi_account.css') {
        try {
            const cssPath = path.join(distDir, 'ui', 'styles.css');
            const css = readCachedAssetUtf8(cssPath) || '';
            return send(200, 'text/css; charset=utf-8', css);
        } catch (_) {
            return send(200, 'text/css; charset=utf-8', '');
        }
    }

    if (pathname === '/_suite/multi_account.js') {
        try {
            const bridge = `
(function(){
  var B = window.location.origin;
  window.__AGY_ROUTER_HOST__ = B;
  if (!window.antigravityMultiAccount) {
    window.antigravityMultiAccount = {
      getState: function(){ return fetch(B + '/api/multi-account/state').then(function(r){ return r.json(); }); },
      bindCascade: function(c, e, m){ return fetch(B + '/api/multi-account/bind', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ cascadeId:c, email:e, model:m }) }).then(function(r){ return r.json(); }); },
      setActiveAccount: function(e){ return fetch(B + '/api/multi-account/bind', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ cascadeId:'__default__', email:e, active:true }) }).then(function(r){ return r.json(); }); },
      setPrimary: function(e){ return fetch(B + '/api/multi-account/set-primary', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ email:e }) }).then(function(r){ return r.json(); }); },
      reorder: function(o){ return fetch(B + '/api/multi-account/reorder', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ order:o }) }).then(function(r){ return r.json(); }); },
      removeAccount: function(e){ return fetch(B + '/api/multi-account/remove', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ email:e }) }).then(function(r){ return r.json(); }); },
      startLogin: function(opts){ return fetch(B + '/api/multi-account/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ remote: opts && opts.remote !== undefined ? Boolean(opts.remote) : ${isRemote ? 'true' : 'false'} }) }).then(function(r){ return r.json(); }); },
      log: function(){ return Promise.resolve(true); }
    };
  }
})();`;
            const files = ['ui/flyout.js', 'ui/mount.js', 'multi_account_ui.js']
                .map((f) => path.join(distDir, f))
                .filter((p) => fs.existsSync(p))
                .map(readCachedUiParts);
            return send(200, 'text/javascript; charset=utf-8', bridge + '\n;\n' + files.join('\n;\n'));
        } catch (err) {
            return send(500, 'text/javascript; charset=utf-8', `// Multi-account UI error: ${err?.message || ''}`);
        }
    }

    if (pathname === '/_suite/experiments.js') {
        try {
            const expDir = path.join(distDir, 'experiments');
            const featPath = path.join(expDir, 'suite_features_ui.js');
            const uiPath = path.join(expDir, 'experiments_ui_app.js');
            const cat = requireParentCompat('experiments_catalog');
            const expRouter = require('./experiments.js');
            const cfg = expRouter.readExperimentsState();
            const gwCfg = {
                scope: 'full',
                isServerSession: Boolean(share.isServerSession),
                isRemoteClient: isRemote,
                allowShare: Boolean(share.allowShare),
                maxViewers: Number(share.maxViewers || 0),
                oneTime: Boolean(share.oneTime),
            };
            const parts = [];
            parts.push('window.__AGY_ROUTER_HOST__ = window.location.origin;');
            parts.push(`window.__AGY_SHARE_GATEWAY_CONFIG__ = ${safeJsonForScript(gwCfg)};`);
            if (fs.existsSync(featPath)) parts.push(readCachedUiParts(featPath));
            const uiText = readCachedAssetUtf8(uiPath);
            if (uiText) parts.push(uiText);
            parts.push(`if (window.__antigravityMountAppExperiments) { window.__antigravityMountAppExperiments(${safeJsonForScript(cat.EXPERIMENT_CATALOG)}, ${safeJsonForScript(cfg)}, ${safeJsonForScript(cfg.flags)}, false, ""); }`);
            return send(200, 'text/javascript; charset=utf-8', parts.join('\n;\n'));
        } catch (err) {
            return send(500, 'text/javascript; charset=utf-8', `// Experiments UI error: ${err?.message || ''}`);
        }
    }

    return send(404, 'text/plain', 'Not Found');
}

function proxyToLocalRouter(req, res, rawUrl, share = null) {
    const routerPort = Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999;
    const chunks = [];
    let bytes = 0;
    let aborted = false;
    req.on('data', (c) => {
        if (aborted) return;
        bytes += c.length;
        if (bytes > 2 * 1024 * 1024) {
            aborted = true;
            if (!res.headersSent) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end('{"error":"Payload too large"}'); }
            req.destroy();
            return;
        }
        chunks.push(c);
    });
    req.on('end', () => {
        if (aborted) return;
        const body = Buffer.concat(chunks);
        let internalGwTok = '';
        try { internalGwTok = require('./api_session.js').getInternalGatewayToken(); } catch (_) {}
        const hdrs = {
            host: `127.0.0.1:${routerPort}`,
            origin: `http://127.0.0.1:${routerPort}`,
            'x-agy-remote-gateway': '1',
            'x-agy-remote-client': isRemoteBrowserClient(req, req.socket) ? '1' : '0',
            'x-agy-share-scope': share?.isServerSession ? 'server' : String(share?.scope || 'full'),
            ...(internalGwTok ? { 'x-agy-gateway-internal': internalGwTok } : {}),
        };
        if (req.headers['content-type']) hdrs['content-type'] = req.headers['content-type'];
        if (body.length > 0) hdrs['content-length'] = body.length;
        const r = http.request({
            hostname: '127.0.0.1',
            port: routerPort,
            path: rawUrl,
            method: req.method,
            headers: hdrs,
            timeout: 15000,
        }, (upRes) => {
            const rh = { ...upRes.headers };
            delete rh['access-control-allow-origin'];
            if (!res.headersSent) res.writeHead(upRes.statusCode || 200, rh);
            upRes.pipe(res);
            upRes.on('error', () => {
                if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"Local router response error"}'); }
                else if (!res.destroyed) res.destroy();
            });
            upRes.on('close', () => {
                if (!res.writableEnded && !res.destroyed) res.destroy();
            });
        });
        r.on('timeout', () => {
            r.destroy(new Error('timeout'));
        });
        r.on('error', () => {
            if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end('{"error":"Local router unreachable"}'); }
        });
        res.on('close', () => { if (!res.writableEnded) r.destroy(); });
        if (body.length > 0) r.write(body);
        r.end();
    });
}

const SAFE_FULL_ACCESS_UI_STORAGE_KEYS = new Set([
    'projectsGroupBy',
    'projectsGroupByInternal',
    'projectsSortBy',
    'projectsFolderSortBy',
    'projectsOrder',
    'projectsArchivedOnlyView',
    'projectsFilterBy',
    'projectsConversationOrder',
    'pinned_conversations_order',
    'pinned_conversations_sort',
    'pinned_workspace_row_order',
    'pinnedProjectIds',
    'coordinator_conversations_order',
    'conversationsPaletteSortBy',
    'sidebar_auto_pin',
    'sidebar_collapsed_sections',
    'sidebar_collapsed_section_headers',
    'sidebar_hidden_plugin_views',
    'sidebar_plugin_views_order',
    'sidebar_section_display',
    'sidebar_last_activity_days',
    'sidebar_hidden_coordinators',
    'sidebar_hidden_agents',
    'sidebar_inbox_mode',
    'sidebar_inbox_fold_working',
    'sidebar_inbox_auto_resolve_days',
    'sidebar_inbox_resolved_state',
    'sidebarWidth',
    'inTabSidebarWidth',
    'auxPaneWidth',
    'bottomTerminalPanelHeight',
    'hubSurfaceBackgroundColor',
    'contextUsageIndicatorEnabled',
    'defaultLinkOpenTarget',
    'enable-wcv-three-layer-stack',
    'fileViewerWordWrap',
    'reviewChangesIgnoreWhitespace',
    'reviewChangesSidebarSplitPercent',
    'newConversationDefault',
    'new-convo-magic-workspace-selected',
    'new-convo-last-selected-project',
    'new-convo-selected-environments',
    'overview-panel-sections',
    'jetski.developer.customFlagOverrides',
]);

function readSafeHostUiPrefs(options = {}) {
    const out = {};
    const candidates = [];
    if (typeof options.appStorageFile === 'string') {
        if (options.appStorageFile) candidates.push(options.appStorageFile);
    } else if (process.env.ANTIGRAVITY_APP_STORAGE_FILE) {
        candidates.push(process.env.ANTIGRAVITY_APP_STORAGE_FILE);
    } else if (process.env.ANTIGRAVITY_TEST !== '1' && process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
        candidates.push(path.join(os.homedir(), '.config', 'Antigravity', 'app_storage.json'));
        if (process.env.ANTIGRAVITY_PROFILE_ISOLATED_CHATS !== '1' && process.env.REAL_HOME) {
            candidates.push(path.join(process.env.REAL_HOME, '.config', 'Antigravity', 'app_storage.json'));
        }
    }
    for (const fp of candidates) {
        try {
            if (!fp || !fs.existsSync(fp)) continue;
            const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed)) {
                    if (v === undefined || v === null) continue;
                    if (SAFE_FULL_ACCESS_UI_STORAGE_KEYS.has(k) || /^(?:theme|colorTheme|jetski\.theme)/i.test(k)) {
                        out[k] = typeof v === 'string' ? v : JSON.stringify(v);
                    }
                }
                break;
            }
        } catch (_) {}
    }
    let expState = null;
    try {
        const expRouter = require('./experiments.js');
        if (expRouter && typeof expRouter.readExperimentsState === 'function') {
            expState = expRouter.readExperimentsState();
        }
    } catch (_) {}
    return { storage: out, experiments: expState };
}

function buildHostUiPrefsSyncJs(options = {}) {
    const prefs = readSafeHostUiPrefs(options);
    const storageJson = safeJsonForScript(prefs.storage || {});
    const flagsJson = safeJsonForScript(prefs.experiments?.flags || {});
    const cfgJson = safeJsonForScript(prefs.experiments?.config || {});
    return `
try {
  var _hostUi = ${storageJson};
  var _syncKey = '__agy_host_ui_sync__';
  var _prev = {};
  try { _prev = JSON.parse(localStorage.getItem(_syncKey) || '{}') || {}; } catch(_) {}
  if (!_prev || typeof _prev !== 'object' || Array.isArray(_prev)) _prev = {};
  for (var _k in _hostUi) {
    if (!Object.prototype.hasOwnProperty.call(_hostUi, _k)) continue;
    var _nv = String(_hostUi[_k]);
    if (!Object.prototype.hasOwnProperty.call(_prev, _k) || _prev[_k] !== _nv || localStorage.getItem(_k) === null) {
      localStorage.setItem(_k, _nv);
    }
    _prev[_k] = _nv;
  }
  localStorage.setItem(_syncKey, JSON.stringify(_prev));
  var _expFlags = ${flagsJson};
  var _expCfg = ${cfgJson};
  if (_expFlags && typeof _expFlags === 'object' && Object.keys(_expFlags).length > 0) {
    var _fk = 'jetski.developer.customFlagOverrides';
    var _fo = {};
    try { _fo = JSON.parse(localStorage.getItem(_fk) || '{}') || {}; } catch(_) {}
    if (!_fo || typeof _fo !== 'object' || Array.isArray(_fo)) _fo = {};
    for (var _fi in _expFlags) { if (typeof _expFlags[_fi] === 'boolean') _fo[_fi] = _expFlags[_fi]; }
    localStorage.setItem(_fk, JSON.stringify(_fo));
    if (typeof _expFlags['enable-context-usage-indicator'] === 'boolean') {
      localStorage.setItem('contextUsageIndicatorEnabled', _expFlags['enable-context-usage-indicator'] ? 'true' : 'false');
    }
    if (document.documentElement) {
      if (_expFlags['enable-compact-layout']) document.documentElement.dataset.suiteCompact = '1';
      else delete document.documentElement.dataset.suiteCompact;
    }
  }
  if (_expCfg && typeof _expCfg === 'object') {
    globalThis.__SUITE_SIDEBAR_LIMIT = Number(_expCfg.sidebarChatLimit || 0);
    globalThis.__SUITE_CONTEXT_TARGET = Number(_expCfg.contextTarget || 0);
  }
} catch(_) {}`;
}

function buildGuestInjectScript(share, options = {}) {
    const isFull = share.scope === 'full';
    const cleanShareTitle = normalizeShareTitle(share.title, share.scope, share.cascadeId);
    const cfg = {
        scope: isFull ? 'full' : 'chat',
        cascadeId: share.cascadeId || '',
        title: cleanShareTitle,
        mode: share.mode,
        allowFiles: Boolean(share.allowFiles),
        allowFileWrite: Boolean(share.allowFileWrite),
        allowCommands: Boolean(share.allowCommands),
        allowShare: Boolean(share.allowShare),
        accountEmail: share.accountEmail || '',
        maxViewers: Number(share.maxViewers || 0),
        oneTime: Boolean(share.oneTime),
    };
    if (isFull) {
        const gwCfg = {
            scope: 'full',
            isServerSession: Boolean(share.isServerSession),
            isRemoteClient: Boolean(options.isRemoteClient),
            allowShare: Boolean(share.allowShare),
            maxViewers: Number(share.maxViewers || 0),
            oneTime: Boolean(share.oneTime),
        };
        const remoteOnboardingHelperJs = `
// Remote Sign-In Helper: only in remote browsers, when native Antigravity Sign-In appears, guide user to authCode mode
(function(){
  if (typeof document === 'undefined') return;
  if (!${Boolean(options.isRemoteClient) ? 'true' : 'false'} && (location.hostname === '127.0.0.1' || location.hostname === 'localhost')) return;
  var mountHelper = function() {
    var switchBtn = document.querySelector('[data-testid="onboarding-switch-to-auth-code"]');
    var copyBtn = document.querySelector('[data-testid="onboarding-copy-sign-in-link"]');
    var codePanel = document.querySelector('[data-testid="onboarding-auth-code-panel"]');
    var host = switchBtn || copyBtn || codePanel;
    var existing = document.getElementById('agy-remote-login-helper');
    if (!host) { if (existing) existing.remove(); return; }
    if (existing) return;
    var box = document.createElement('div');
    box.id = 'agy-remote-login-helper';
    box.style.cssText = 'position:fixed;bottom:14px;left:50%;transform:translateX(-50%);z-index:2147483645;max-width:520px;width:92vw;padding:10px 14px;border-radius:10px;background:#0f172a;color:#e2e8f0;border:1px solid rgba(56,189,248,0.45);box-shadow:0 12px 30px rgba(0,0,0,0.45);font:12px/1.45 system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:space-between;gap:10px;direction:ltr;';
    var txt = document.createElement('span');
    txt.textContent = 'Remote Server Login: Google redirects back to localhost. Click "Enter authorization code" or "Copy sign-in link" to complete sign-in from this browser.';
    box.appendChild(txt);
    if (switchBtn) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Use Code Mode';
      btn.style.cssText = 'flex-shrink:0;padding:5px 10px;border-radius:6px;border:none;background:#2563eb;color:#fff;font-size:11.5px;font-weight:600;cursor:pointer;';
      btn.addEventListener('click', function(){ try { switchBtn.click(); } catch(_) {} });
      box.appendChild(btn);
    }
    if (document.body) { document.body.appendChild(box); return true; }
    return false;
  };
  if (!mountHelper()) {
    var attempts = 0;
    var hTid = setInterval(function(){
      attempts++;
      if (mountHelper() || attempts > 40) clearInterval(hTid);
    }, 1500);
  }
})();`;
        const bootTokJs = options.bootstrapToken ? `
try {
  if (!/(?:^|[#&])t=/.test(location.hash || '')) {
    try { localStorage.removeItem('agy_session_csrf_token'); } catch(_) {}
    var _curH = (location.hash || '').replace(/^#/, '');
    var _hParts = _curH ? _curH.split('&').filter(function(p){ return p && p.indexOf('t=') !== 0; }) : [];
    _hParts.push('t=' + encodeURIComponent(${safeJsonForScript(String(options.bootstrapToken))}));
    history.replaceState(history.state, '', location.pathname + location.search + '#' + _hParts.join('&'));
  }
} catch(_) {}` : '';
        return `<script>(function(){
'use strict';
window.__AGY_ROUTER_HOST__ = window.location.origin;
window.__AGY_SHARE_GATEWAY_CONFIG__ = ${safeJsonForScript(gwCfg)};${bootTokJs}${buildRandomUuidPolyfillJs()}${buildHostUiPrefsSyncJs(options)}${buildTitleGuardJs('Antigravity', false)}
${remoteOnboardingHelperJs}
})();</script>\n${buildSuiteAssetTags(share)}`;
    }
    return `<script>(function(){
'use strict';
var CFG = ${safeJsonForScript(cfg)};
var TARGET_PATH = '/c/' + encodeURIComponent(CFG.cascadeId);${buildBrowserPolyfillJs()}${buildTitleGuardJs(cleanShareTitle, true)}

// 1. Lock client-side router strictly to this shared chat
function enforceRoute() {
  try {
    var p = window.location.pathname || '/';
    if (p !== TARGET_PATH && !p.startsWith(TARGET_PATH + '/')) {
      window.history.replaceState(null, '', TARGET_PATH);
    }
  } catch(_) {}
}
try {
  var origPush = history.pushState.bind(history);
  history.pushState = function(st, ti, url) {
    if (typeof url === 'string' && !url.includes(CFG.cascadeId)) return;
    return origPush(st, ti, url);
  };
  var origReplace = history.replaceState.bind(history);
  history.replaceState = function(st, ti, url) {
    if (typeof url === 'string' && url !== '/' && !url.includes(CFG.cascadeId) && !url.startsWith('#')) return;
    return origReplace(st, ti, url);
  };
} catch(_) {}
enforceRoute();

// 2. Inject guest layout lock CSS (hide sidebar, settings, other chats, account switcher, flags)
var st = document.createElement('style');
st.id = 'agy-guest-share-style';
var css = [
  '.agy-layout-vars, .agy-portaled-layout-vars, [data-testid="sidebar-split"] { --sidebar-width: 0px !important; }',
  '[data-testid="sidebar-split"] > :first-child, [data-testid="sidebar-split"] > [data-split-sash="true"], [data-testid="sidebar-peek-hot-zone"], [data-testid="sidebar-popover-backdrop"], [data-testid="sidebar-popover-backdrop"] + [role="dialog"], [data-testid="conversation-list-sidebar"], [data-testid="sidebar-navigation-items"], [data-testid="sidebar-header-logo"], [data-testid="sidebar-add-project-button"], [data-testid="customize-sidebar-button"], [data-testid="in-tab-sidebar-overlay"], [data-testid="in-tab-sidebar-scrim"], [data-testid="settings-sidebar"], [data-testid="app-logo-menu-trigger"], [data-testid="app-icon-new-conversation-button"], [data-testid="new-conversation-button"], [data-testid="project-selector-trigger"], [data-testid="conversations-palette-filter-trigger"], aside, #suite-flags-topbar-wrapper, #agy-multi-account-pill, #suite-speed-telemetry-pill { display: none !important; width: 0 !important; min-width: 0 !important; flex: 0 0 0px !important; pointer-events: none !important; }',
  '[data-testid="sidebar-split"] > :last-child { flex: 1 1 100% !important; width: 100% !important; max-width: 100% !important; min-width: 100% !important; left: 0 !important; }',
  'a[href="/"], a[href^="/customizations"], a[href^="/sidecars"], a[href^="/feeds"], button[aria-label*="sidebar" i], button[aria-label*="New Conversation" i], button[aria-label*="New chat" i], button[aria-label*="Settings" i] { display: none !important; }',
  'body { padding-top: 30px !important; box-sizing: border-box !important; }'
];
if (CFG.mode === 'readonly') {
  css.push('.surface-composer, [data-testid="composer"], [aria-label="Message input"], [data-testid="chat-composer-send-wrapper"] { display: none !important; }');
}
if (!CFG.allowFiles) {
  css.push('[data-testid="file-tree"], [data-testid="workspace-panel"], [data-testid="files-pane"] { display: none !important; }');
}
st.textContent = css.join('\\n');
(document.head || document.documentElement).appendChild(st);

    // 4. Render compact guest status banner (pure DOM, zero innerHTML)
function mountBanner() {
  if (document.getElementById('agy-guest-share-banner') || !document.body) return;
  var bar = document.createElement('div');
  bar.id = 'agy-guest-share-banner';
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;height:30px;z-index:2147483647;display:flex;align-items:center;justify-content:space-between;padding:0 12px;background:#0f172a;color:#e2e8f0;border-bottom:1px solid rgba(148,163,184,0.28);font:500 11.5px/1 system-ui,-apple-system,sans-serif;direction:ltr;';
  var left = document.createElement('span');
  left.textContent = 'Antigravity Shared Chat · ' + (CFG.mode === 'interactive' ? 'Interactive' : 'Read-Only');
  var right = document.createElement('span');
  right.style.cssText = 'opacity:0.82;display:flex;gap:10px;';
  var perms = [
    'Files: ' + (CFG.allowFiles ? (CFG.allowFileWrite ? 'Read+Write' : 'Read') : 'Blocked'),
    'Cmds: ' + (CFG.allowCommands ? 'Allowed' : 'Blocked')
  ];
  if (CFG.maxViewers === 1) perms.push('1-Device Lock');
  if (CFG.oneTime) perms.push('One-Time');
  if (CFG.accountEmail) perms.push('Acct: ' + CFG.accountEmail);
  right.textContent = perms.join(' · ');
  bar.appendChild(left);
  bar.appendChild(right);
  document.body.appendChild(bar);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBanner);
else mountBanner();
window.addEventListener('popstate', enforceRoute);
window.addEventListener('hashchange', enforceRoute);
setInterval(function(){ if (!document.hidden) { enforceRoute(); mountBanner(); } }, 10000);
})();</script>\n${buildSuiteAssetTags(share)}`;
}


function renderServerLoginHtml(nextPath, domainLabel, errMsg = '') {
    const nextSafe = normalizeLoginNextPath(nextPath);
    const titleSub = domainLabel ? `Host: ${escapeHtmlText(domainLabel)}` : 'Remote Workspace Access';
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign In - Antigravity Server</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#09090b;color:#f4f4f5;font:13.5px/1.5 system-ui,-apple-system,sans-serif}
  .card{width:380px;max-width:100%;background:#18181b;border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,0.55)}
  h1{margin:0 0 4px;font-size:18px;font-weight:700}
  .sub{margin:0 0 18px;font-size:12px;color:#a1a1aa}
  label{display:block;font-size:12px;font-weight:600;margin:10px 0 5px;color:#d4d4d8}
  input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.16);background:#27272a;color:#f4f4f5;font-size:13px;outline:none}
  input:focus{border-color:#3b82f6}
  .pw-wrap{display:flex;gap:6px;align-items:center}
  .pw-wrap input{flex:1}
  .pw-toggle{width:auto;margin:0;padding:9px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.16);background:#27272a;color:#d4d4d8;font-size:12px;font-weight:600;cursor:pointer}
  .pw-toggle:hover{background:#3f3f46}
  .kb-hint{margin-top:6px;font-size:11px;color:#fbbf24;display:none}
  button{width:100%;margin-top:16px;padding:10px;border-radius:8px;border:none;background:#2563eb;color:#fff;font-size:13px;font-weight:600;cursor:pointer}
  button:hover{background:#1d4ed8}
  .err{margin-top:12px;padding:8px 10px;border-radius:8px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);color:#fca5a5;font-size:12px;display:${errMsg ? 'block' : 'none'}}
  .sec{margin-top:14px;font-size:11px;color:#71717a;text-align:center}
</style></head>
<body><form class="card" id="loginForm" method="POST" action="/_auth/login">
  <h1>Antigravity Server</h1>
  <p class="sub">${titleSub}</p>
  <input type="hidden" name="next" value="${escapeHtmlText(nextSafe)}">
  <label for="u">Username</label>
  <input id="u" name="username" autocomplete="username" required autofocus>
  <label for="p">Password</label>
  <div class="pw-wrap">
    <input id="p" name="password" type="password" autocomplete="current-password" required>
    <button type="button" class="pw-toggle" id="pwToggle" aria-label="Toggle password visibility">Show</button>
  </div>
  <div class="kb-hint" id="kbHint">Non-ASCII keyboard characters detected — click Show to verify password.</div>
  <div class="err" id="errBox">${escapeHtmlText(errMsg)}</div>
  <button type="submit" id="subBtn">Sign In</button>
  <div class="sec">Protected session cookie (HttpOnly · SameSite=Lax · Rate-Limited)</div>
</form>
<script>
(function(){
  var pEl = document.getElementById('p'), tEl = document.getElementById('pwToggle'), hEl = document.getElementById('kbHint');
  tEl.addEventListener('click', function(){
    var show = pEl.type === 'password';
    pEl.type = show ? 'text' : 'password';
    tEl.textContent = show ? 'Hide' : 'Show';
  });
  pEl.addEventListener('input', function(){
    hEl.style.display = /[^\\x00-\\x7F]/.test(pEl.value || '') ? 'block' : 'none';
  });
})();
document.getElementById('loginForm').addEventListener('submit', async function(e){
  e.preventDefault();
  var err = document.getElementById('errBox'), btn = document.getElementById('subBtn');
  err.style.display='none'; btn.disabled=true;
  try {
    var r = await fetch('/_auth/login', {
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ username: document.getElementById('u').value, password: document.getElementById('p').value, next: ${safeJsonForScript(nextSafe)} })
    });
    var j = await r.json().catch(function(){ return {}; });
    if (r.ok && j.ok) { window.location.assign(j.redirect || '/'); return; }
    err.textContent = j.error || ('Sign-in failed (HTTP ' + r.status + ')');
    err.style.display='block';
  } catch(_) {
    err.textContent = 'Network error while signing in.'; err.style.display='block';
  } finally { btn.disabled=false; }
});
</script></body></html>`;
}


module.exports = {
    buildRandomUuidPolyfillJs,
    sanitizeHtmlHeadForBrowser,
    buildTitleGuardJs,
    buildBrowserPolyfillJs,
    buildSuiteAssetTags,
    loadRtlConfigSafe,
    isRemoteBrowserClient,
    serveSuiteAsset,
    proxyToLocalRouter,
    readSafeHostUiPrefs,
    buildHostUiPrefsSyncJs,
    buildGuestInjectScript,
    renderServerLoginHtml,
};
