package sharegw

import (
	"encoding/json"
	"html"
	"net/http"
	"regexp"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

var (
	reIconLink     = regexp.MustCompile(`(?i)<link\b(?:[^>"']|"[^"]*"|'[^']*')*\brel=["'](?:shortcut\s+)?icon["'](?:[^>"']|"[^"]*"|'[^']*')*/?>`)
	reViewportMeta = regexp.MustCompile(`(?i)<meta\b(?:[^>"']|"[^"]*"|'[^']*')*\bname=["']viewport["'](?:[^>"']|"[^"]*"|'[^']*')*/?>`)
	reHTMLCsrf     = regexp.MustCompile(`"?csrfToken"?\s*:\s*"[^"]+"`)
	reMetaTitle    = regexp.MustCompile(`(?is)<title>[^<]*</title>`)
)

const cleanSvgIconDataURI = `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0%25' y1='0%25' x2='100%25' y2='100%25'%3E%3Cstop offset='0%25' stop-color='%2338bdf8'/%3E%3Cstop offset='100%25' stop-color='%236366f1'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' rx='14' fill='%230f172a'/%3E%3Cpath d='M32 14L48 50H40L32 31L24 50H16L32 14Z' fill='url(%23g)'/%3E%3C/svg%3E`

func sanitizeHTMLHeadForBrowser(htmlTxt string, entry *ShareEntry) string {
	title := "Antigravity"
	if entry != nil {
		if t := strings.TrimSpace(redact.Text(entry.Title)); t != "" && entry.Scope != "full" {
			title = t + " · Antigravity Share"
		} else if t != "" && entry.Scope == "full" {
			title = "Antigravity"
		}
	}
	out := reViewportMeta.ReplaceAllString(htmlTxt, "")
	out = reIconLink.ReplaceAllString(out, `<link rel="icon" type="image/svg+xml" href="`+cleanSvgIconDataURI+`" />`)
	out = reMetaTitle.ReplaceAllString(out, "<title>"+html.EscapeString(title)+"</title>")
	if entry != nil && entry.Scope != "full" {
		out = reHTMLCsrf.ReplaceAllString(out, `"csrfToken":"guest-proxy-session"`)
	}
	return out
}

func buildTitleGuardJS(defaultTitle string, isGuest bool) string {
	rawDef, _ := json.Marshal(defaultTitle)
	guestFlag := "false"
	if isGuest {
		guestFlag = "true"
	}
	return `
(function(){
  var DEF = ` + string(rawDef) + `;
  var IS_GUEST = ` + guestFlag + `;
  function cleanTitle(raw) {
    var t = String(raw || '').trim();
    if (!t || /^antigravity(?:\s+agent\s+manager)?$/i.test(t) || /antigravity\s*\(\d+\)/i.test(t) || /^local_/.test(t)) return DEF;
    t = t.replace(/^local_[a-z0-9_]+[:\s-]*/i, '').trim();
    if (t.length > 72) t = t.slice(0, 72) + '...';
    return IS_GUEST ? (t + ' · Shared') : (t + ' · Antigravity');
  }
  try {
    document.title = cleanTitle(document.title);
    var obs = new MutationObserver(function(){
      var want = cleanTitle(document.title);
      if (document.title !== want) document.title = want;
    });
    var tEl = document.querySelector('title');
    if (tEl) obs.observe(tEl, { childList: true, characterData: true, subtree: true });
  } catch(_) {}
})();`
}

func buildRandomUUIDPolyfillJS() string {
	return `
if (typeof crypto !== 'undefined' && typeof crypto.randomUUID !== 'function' && typeof crypto.getRandomValues === 'function') {
  crypto.randomUUID = function() {
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = []; for (var i = 0; i < 16; i++) h.push((b[i] + 0x100).toString(16).slice(1));
    return h.slice(0,4).join('')+'-'+h.slice(4,6).join('')+'-'+h.slice(6,8).join('')+'-'+h.slice(8,10).join('')+'-'+h.slice(10,16).join('');
  };
}`
}

func buildBrowserPolyfillJS() string {
	return buildRandomUUIDPolyfillJS() + `
if (typeof AudioWorkletNode === 'undefined' && typeof window !== 'undefined') {
  window.AudioWorkletNode = function() {};
}`
}

func buildServerNotificationJS() string {
	return `
(function(){
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  function b64uToUint8(b64u) {
    var pad = '='.repeat((4 - b64u.length % 4) % 4);
    var b64 = (b64u + pad).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(b64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function bufToB64u(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  var swPromise = null;
  function ensureSW() {
    if (!swPromise) {
      swPromise = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function(){ return null; });
    }
    return swPromise;
  }
  var syncing = false;
  var hasPushSub = false;
  function clearUnreadBadge() {
    try { if (navigator.clearAppBadge) navigator.clearAppBadge().catch(function(){}); } catch (_) {}
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'agy-clear-badge' });
      }
    } catch (_) {}
  }
  function syncPushSubscription() {
    if (syncing || !('Notification' in window) || Notification.permission !== 'granted' || !('PushManager' in window)) return;
    syncing = true;
    ensureSW().then(function(){
      return Promise.all([
        navigator.serviceWorker.ready,
        fetch('/api/server/push/vapid-key', { credentials: 'same-origin' }).then(function(r){ return r.ok ? r.json() : null; })
      ]);
    }).then(function(res){
      var reg = res[0], meta = res[1];
      if (!reg || !reg.pushManager || !meta || !meta.publicKey) return null;
      var appKey = b64uToUint8(meta.publicKey);
      return reg.pushManager.getSubscription().then(function(existing){
        if (existing) {
          var ek = existing.options && existing.options.applicationServerKey ? bufToB64u(existing.options.applicationServerKey) : '';
          if (!ek || ek === meta.publicKey) return existing;
          return existing.unsubscribe().catch(function(){ return false; }).then(function(){
            return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
          });
        }
        return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
      });
    }).then(function(sub){
      if (!sub || !sub.toJSON) return;
      hasPushSub = true;
      var j = sub.toJSON();
      if (!j || !j.endpoint || !j.keys || !j.keys.p256dh || !j.keys.auth) return;
      return fetch('/api/server/push/subscribe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: j.endpoint, keys: j.keys })
      });
    }).catch(function(){}).then(function(){ syncing = false; });
  }
  ensureSW();
  if ('Notification' in window) {
    var NativeNotif = window.Notification;
    if (typeof NativeNotif.requestPermission === 'function') {
      var origReq = NativeNotif.requestPermission.bind(NativeNotif);
      NativeNotif.requestPermission = function(cb) {
        return Promise.resolve(origReq(cb)).then(function(perm){
          if (perm === 'granted') syncPushSubscription();
          return perm;
        });
      };
    }
    var WrappedNotif = function(title, opts) {
      // Suppress foreground duplicate toasts once server Web Push is active.
      if (hasPushSub) {
        return { close: function(){}, addEventListener: function(){}, removeEventListener: function(){} };
      }
      try {
        return new NativeNotif(title, opts);
      } catch (_) {
        ensureSW().then(function(){ return navigator.serviceWorker.ready; }).then(function(reg){
          if (reg && reg.showNotification) return reg.showNotification(title, opts || {});
        }).catch(function(){});
        return { close: function(){}, addEventListener: function(){}, removeEventListener: function(){} };
      }
    };
    WrappedNotif.prototype = NativeNotif.prototype;
    Object.defineProperty(WrappedNotif, 'permission', { get: function(){ return NativeNotif.permission; } });
    WrappedNotif.requestPermission = NativeNotif.requestPermission;
    try { window.Notification = WrappedNotif; } catch (_) {}
    if (NativeNotif.permission === 'granted') syncPushSubscription();
  }
  clearUnreadBadge();
  window.addEventListener('focus', clearUnreadBadge);
  document.addEventListener('visibilitychange', function(){ if (!document.hidden) clearUnreadBadge(); });
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: 'notifications' }).then(function(st){
      if (st) {
        st.onchange = function(){ if (st.state === 'granted') syncPushSubscription(); };
      }
    }).catch(function(){});
  }
  window.__agySyncPushSubscription = syncPushSubscription;
})();`
}

func buildSuiteAssetTags(entry *ShareEntry, isServerSess bool) string {
	tags := []string{
		mobileViewportMetaTag,
		`<link rel="stylesheet" href="/_suite/mobile.css" />`,
		`<script defer src="/_suite/rtl.js"></script>`,
	}
	if isServerSess || (entry != nil && entry.Scope == "full") {
		front := []string{
			mobileViewportMetaTag,
			`<link rel="stylesheet" href="/_suite/multi_account.css" />`,
			`<link rel="stylesheet" href="/_suite/mobile.css" />`,
			`<script defer src="/_suite/multi_account.js"></script>`,
			`<script defer src="/_suite/experiments.js"></script>`,
		}
		if isServerSess {
			front = append(front,
				`<meta name="mobile-web-app-capable" content="yes" />`,
				`<meta name="apple-mobile-web-app-capable" content="yes" />`,
				`<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />`,
				`<meta name="theme-color" content="#0f172a" />`,
				`<link rel="apple-touch-icon" href="/_suite/icon-192.png" />`,
				`<link rel="manifest" href="/_suite/manifest.webmanifest" crossorigin="use-credentials" />`,
				`<script defer src="/_suite/auto_updater.js"></script>`,
			)
		}
		// Keep mobile/rtl tags once without duplicate viewport/stylesheet tags.
		tags = append(front, `<script defer src="/_suite/rtl.js"></script>`)
	}
	return strings.Join(tags, "\n")
}

func isRemoteBrowserClient(r *http.Request, cfg Config) bool {
	ip := ResolveClientIP(r, cfg.TrustProxy)
	return ip != "" && ip != "127.0.0.1" && ip != "::1" && ip != "unknown"
}

func buildGuestHTMLInjection(entry *ShareEntry, isServerSess, isRemote bool, bootstrapTok string) string {
	scope := "chat"
	mode := "readonly"
	cid := ""
	title := "Shared Chat"
	var allowFiles, allowFileWrite, allowCommands, allowShare, oneTime bool
	var maxViewers int
	if entry != nil {
		if entry.Scope == "full" {
			scope = "full"
		}
		if entry.Interactive || entry.Mode == "interactive" {
			mode = "interactive"
		}
		cid = entry.CascadeID
		if cid == "" {
			cid = entry.ConversationID
		}
		if t := strings.TrimSpace(redact.Text(entry.Title)); t != "" {
			title = t
		}
		allowFiles = entry.AllowFiles
		allowFileWrite = entry.AllowFileWrite
		allowCommands = entry.AllowCommands
		allowShare = entry.AllowShare
		oneTime = entry.OneTime
		maxViewers = entry.MaxViewers
	}

	if scope == "full" || isServerSess {
		gwCfgJSON, _ := json.Marshal(map[string]any{
			"scope":           "full",
			"isServerSession": isServerSess,
			"isRemoteClient":  isRemote,
			"allowShare":      allowShare || isServerSess,
			"maxViewers":      maxViewers,
			"oneTime":         oneTime,
		})
		bootTokJS := ""
		if bootstrapTok != "" {
			tokJSON, _ := json.Marshal(bootstrapTok)
			bootTokJS = `
try {
  if (!/(?:^|[#&])t=/.test(location.hash || '')) {
    try { localStorage.removeItem('agy_session_csrf_token'); } catch(_) {}
    var _curH = (location.hash || '').replace(/^#/, '');
    var _hParts = _curH ? _curH.split('&').filter(function(p){ return p && p.indexOf('t=') !== 0; }) : [];
    _hParts.push('t=' + encodeURIComponent(` + string(tokJSON) + `));
    history.replaceState(history.state, '', location.pathname + location.search + '#' + _hParts.join('&'));
  }
  var _scrubTries = 0;
  var _totalTries = 0;
  var _scrubTimer = setInterval(function(){
    _totalTries++;
    var hasTok = false;
    try { hasTok = !!localStorage.getItem('agy_session_csrf_token'); } catch(_) {}
    // Wait until document finishes loading main.js before counting down the scrub fallback.
    if (!hasTok && typeof document !== 'undefined' && document.readyState === 'complete') _scrubTries++;
    if (hasTok || _scrubTries >= 60 || _totalTries >= 480) {
      clearInterval(_scrubTimer);
      try {
        var _h = (location.hash || '').replace(/^#/, '');
        if (_h && /(?:^|&)t=/.test(_h)) {
          var _clean = _h.split('&').filter(function(p){ return p && p.indexOf('t=') !== 0; }).join('&');
          history.replaceState(history.state, '', location.pathname + location.search + (_clean ? '#' + _clean : ''));
        }
      } catch(_) {}
    }
  }, 250);
} catch(_) {}`
		}
		remoteFlag := "false"
		if isRemote {
			remoteFlag = "true"
		}
		remoteHelperJS := `
(function(){
  if (typeof document === 'undefined') return;
  if (!` + remoteFlag + ` && (location.hostname === '127.0.0.1' || location.hostname === 'localhost')) return;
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
    box.style.cssText = 'position:fixed;bottom:max(14px,env(safe-area-inset-bottom,14px));left:50%;transform:translateX(-50%);z-index:2147483640;max-width:520px;width:calc(100vw - 24px);box-sizing:border-box;flex-wrap:wrap;padding:10px 14px;border-radius:10px;background:#0f172a;color:#e2e8f0;border:1px solid rgba(56,189,248,0.45);box-shadow:0 12px 30px rgba(0,0,0,0.45);font:12px/1.45 system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:space-between;gap:10px;direction:ltr;';
    var txt = document.createElement('span');
    txt.textContent = 'Remote Server Login: Click "Enter authorization code" or "Copy sign-in link" to complete sign-in.';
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
    var hTid = setInterval(function(){ attempts++; if (mountHelper() || attempts > 40) clearInterval(hTid); }, 1500);
  }
})();`
		extraServerJS := ""
		if isServerSess {
			extraServerJS = buildServerNotificationJS()
		}
		return "<script>(function(){\n'use strict';\nwindow.__AGY_ROUTER_HOST__ = window.location.origin;\nwindow.__AGY_SHARE_GATEWAY_CONFIG__ = " +
			string(gwCfgJSON) + ";" + bootTokJS + buildBrowserPolyfillJS() + buildTitleGuardJS("Antigravity", false) + buildMobileShellJS() + remoteHelperJS + extraServerJS +
			"\n})();</script>\n" + buildSuiteAssetTags(entry, isServerSess)
	}

	cfgJSON, _ := json.Marshal(map[string]any{
		"scope":          "chat",
		"cascadeId":      cid,
		"interactive":    mode == "interactive",
		"title":          title,
		"mode":           mode,
		"allowFiles":     allowFiles,
		"allowFileWrite": allowFileWrite,
		"allowCommands":  allowCommands,
		"allowShare":     false,
		"maxViewers":     maxViewers,
		"oneTime":        oneTime,
	})
	return "<script>(function(){\n'use strict';\n" +
		"window.__APP_CONFIG__ = Object.assign(window.__APP_CONFIG__ || {}, { csrfToken: 'guest-proxy-session' });\n" +
		"var CFG = " + string(cfgJSON) + ";\n" +
		"window.__AGY_SHARE_GUEST__ = CFG;\n" +
		"var TARGET_PATH = '/c/' + encodeURIComponent(CFG.cascadeId || '');\n" +
		buildBrowserPolyfillJS() + buildTitleGuardJS(title, true) + `
function enforceRoute() {
  try {
    if (!CFG.cascadeId) return;
    var p = window.location.pathname || '/';
    if (p !== TARGET_PATH && !p.startsWith(TARGET_PATH + '/')) window.history.replaceState(null, '', TARGET_PATH);
  } catch(_) {}
}
try {
  var origPush = history.pushState.bind(history);
  history.pushState = function(st, ti, url) {
    if (typeof url === 'string' && CFG.cascadeId && !url.includes(CFG.cascadeId)) return;
    return origPush(st, ti, url);
  };
  var origReplace = history.replaceState.bind(history);
  history.replaceState = function(st, ti, url) {
    if (typeof url === 'string' && CFG.cascadeId && url !== '/' && !url.includes(CFG.cascadeId) && !url.startsWith('#')) return;
    return origReplace(st, ti, url);
  };
} catch(_) {}
enforceRoute();
var st = document.createElement('style');
st.id = 'agy-guest-share-style';
var css = [
  '.agy-layout-vars, .agy-portaled-layout-vars, [data-testid="sidebar-split"] { --sidebar-width: 0px !important; }',
  '[data-testid="sidebar-split"] > :first-child, [data-testid="sidebar-split"] > [data-split-sash="true"], [data-testid="sidebar-peek-hot-zone"], [data-testid="sidebar-popover-backdrop"], [data-testid="conversation-list-sidebar"], [data-testid="sidebar-navigation-items"], [data-testid="sidebar-header-logo"], [data-testid="settings-sidebar"], [data-testid="app-logo-menu-trigger"], [data-testid="new-conversation-button"], [data-testid="project-selector-trigger"], aside, #suite-flags-topbar-wrapper, #agy-multi-account-pill, #antigravity-account-pill, #suite-speed-telemetry-pill, #agy-mobile-sidebar-btn { display: none !important; width: 0 !important; min-width: 0 !important; flex: 0 0 0px !important; pointer-events: none !important; }',
  '[data-testid="sidebar-split"] > :last-child { flex: 1 1 100% !important; width: 100% !important; max-width: 100% !important; min-width: 100% !important; left: 0 !important; }',
  'a[href="/"], a[href^="/customizations"], a[href^="/sidecars"], a[href^="/feeds"], button[aria-label*="sidebar" i], button[aria-label*="New chat" i], button[aria-label*="Settings" i] { display: none !important; }',
  'body { padding-top: calc(34px + env(safe-area-inset-top, 0px)) !important; box-sizing: border-box !important; }'
];
if (CFG.mode === 'readonly') css.push('.surface-composer, [data-testid="composer"], [aria-label="Message input"], [data-testid="chat-composer-send-wrapper"] { display: none !important; }');
if (!CFG.allowFiles) css.push('[data-testid="file-tree"], [data-testid="workspace-panel"], [data-testid="files-pane"] { display: none !important; }');
st.textContent = css.join('\n');
(document.head || document.documentElement).appendChild(st);
function mountBanner() {
  if (document.getElementById('agy-guest-share-banner') || !document.body) return;
  var bar = document.createElement('div');
  bar.id = 'agy-guest-share-banner';
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;min-height:30px;z-index:2147483610;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 10px;padding:max(4px,env(safe-area-inset-top,4px)) 12px 4px;box-sizing:border-box;background:#0f172a;color:#e2e8f0;border-bottom:1px solid rgba(148,163,184,0.28);font:500 11.5px/1.25 system-ui,-apple-system,sans-serif;direction:ltr;';
  var left = document.createElement('span');
  left.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
  left.textContent = 'Antigravity Shared Chat · ' + (CFG.mode === 'interactive' ? 'Interactive' : 'Read-Only');
  var right = document.createElement('span');
  right.style.cssText = 'opacity:0.82;display:flex;gap:8px;flex-wrap:wrap;font-size:11px;';
  var perms = ['Files: ' + (CFG.allowFiles ? (CFG.allowFileWrite ? 'Read+Write' : 'Read') : 'Blocked'), 'Cmds: ' + (CFG.allowCommands ? 'Allowed' : 'Blocked')];
  if (CFG.maxViewers === 1) perms.push('1-Device Lock');
  if (CFG.oneTime) perms.push('One-Time');
  right.textContent = perms.join(' · ');
  bar.appendChild(left);
  bar.appendChild(right);
  document.body.appendChild(bar);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountBanner);
else mountBanner();
window.addEventListener('popstate', enforceRoute);
})();</script>` + "\n" + buildSuiteAssetTags(entry, false)
}
