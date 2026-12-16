package sharegw

// buildServerNotificationJS registers Web Push sync, zero-refresh SPA notification navigation,
// mobile/background sound suppression, and a quick in-app Bell + Settings popover.
func buildServerNotificationJS() string {
	return `
(function(){
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  var isMobileDev = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  var suppressSoundUntil = Date.now() + 3500;
  var SOUND_LS_KEY = 'agy_suite_server_agent_sound';
  function readLocalSoundAllowed() {
    try {
      var v = localStorage.getItem(SOUND_LS_KEY);
      if (v === '1') return true;
      if (v === '0') return false;
    } catch (_) {}
    return !isMobileDev;
  }
  var inAppSoundAllowed = readLocalSoundAllowed();

  // Guard Antigravity's own agent audio cues (/antigravityCascadeDone.mp3, /antigravityActionRequired.mp3)
  // so background tabs, mobile defaults, and notification opens never blast unexpected chimes.
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      var urlStr = '';
      try { urlStr = typeof input === 'string' ? input : (input && input.url ? String(input.url) : ''); } catch (_) {}
      if (urlStr && /(?:antigravityCascadeDone|antigravityActionRequired)\.mp3(?:\?|$)/i.test(urlStr)) {
        if (!inAppSoundAllowed || document.hidden || Date.now() < suppressSoundUntil) {
          return Promise.resolve(new Response(new Uint8Array(0), { status: 404 }));
        }
      }
      return origFetch(input, init);
    };
  }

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
  var curEndpoint = '';
  var srvSettings = { enabled: true, silentMobile: true, silentDesktop: false, hasDeviceSub: false, deviceMuted: false, deviceSilent: isMobileDev, isMobile: isMobileDev };

  function clearUnreadBadge() {
    try { if (navigator.clearAppBadge) navigator.clearAppBadge().catch(function(){}); } catch (_) {}
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'agy-clear-badge' });
      }
    } catch (_) {}
  }

  function openConversationWithoutReload(cascadeId, targetPath) {
    suppressSoundUntil = Date.now() + 4500;
    clearUnreadBadge();
    if (!targetPath || window.location.pathname === targetPath) return;
    function tryClickRow() {
      if (cascadeId) {
        var sels = [
          'a[href*="' + cascadeId + '"]',
          '[data-conversation-id="' + cascadeId + '"]',
          '[data-cascade-id="' + cascadeId + '"]'
        ];
        for (var i = 0; i < sels.length; i++) {
          var el = document.querySelector(sels[i]);
          if (el && typeof el.click === 'function') { el.click(); return true; }
        }
      }
      return false;
    }
    if (!tryClickRow()) {
      try {
        window.history.pushState(window.history.state, '', targetPath);
        window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
      } catch (_) {}
      setTimeout(tryClickRow, 320);
    }
  }

  navigator.serviceWorker.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'agy-open-conversation') {
      openConversationWithoutReload(d.cascadeId || '', d.url || '/');
    }
  });

  function loadSettings() {
    var q = curEndpoint ? ('?endpoint=' + encodeURIComponent(curEndpoint)) : '';
    return fetch('/api/server/push/settings' + q, { credentials: 'same-origin', cache: 'no-store' })
      .then(function(r){ return r.ok ? r.json() : null; })
      .then(function(d){ if (d && d.ok) { srvSettings = d; renderQuickUI(); } return srvSettings; })
      .catch(function(){ return srvSettings; });
  }

  function postSettings(patch) {
    var body = Object.assign({ endpoint: curEndpoint }, patch || {});
    return fetch('/api/server/push/settings', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function(r){ return r.ok ? r.json() : null; })
      .then(function(d){ if (d && d.ok) { srvSettings = d; renderQuickUI(); } return srvSettings; })
      .catch(function(){ return srvSettings; });
  }

  function syncPushSubscription() {
    if (syncing || !('Notification' in window) || Notification.permission !== 'granted' || !('PushManager' in window)) return Promise.resolve();
    syncing = true;
    return ensureSW().then(function(){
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
      curEndpoint = j.endpoint;
      return fetch('/api/server/push/subscribe', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: j.endpoint, isMobile: isMobileDev, keys: j.keys })
      }).then(function(){ return loadSettings(); });
    }).catch(function(){}).then(function(){ syncing = false; });
  }

  var notifWrap = null;
  var bellBtn = null;
  var popEl = null;

  function isNotifDark() {
    try {
      var bg = window.getComputedStyle(document.body).backgroundColor || '';
      var m = bg.match(/\d+/g);
      if (m && m.length >= 3) return ((Number(m[0])*299 + Number(m[1])*587 + Number(m[2])*114)/1000) < 128;
    } catch (_) {}
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function isPushEffectivelyActive() {
    var permOk = ('Notification' in window) && Notification.permission === 'granted';
    return permOk && srvSettings.enabled !== false && !srvSettings.deviceMuted;
  }

  function closeQuickPop() {
    if (popEl) { popEl.remove(); popEl = null; }
  }

  function renderQuickPop() {
    if (!popEl) return;
    popEl.textContent = '';
    var dark = isNotifDark();
    var bg = dark ? '#18181b' : '#ffffff';
    var fg = dark ? '#f4f4f5' : '#0a0a0c';
    var mut = dark ? '#a1a1aa' : '#65656e';
    var brd = dark ? 'rgba(255,255,255,0.10)' : 'rgba(10,10,12,0.09)';
    var sec = dark ? 'rgba(255,255,255,0.08)' : 'rgba(10,10,12,0.055)';
    var pri = dark ? '#3B82F6' : '#1A73E8';
    popEl.style.cssText = 'position:fixed;z-index:2147483580;width:276px;max-width:calc(100vw - 16px);padding:12px;border-radius:10px;background:' + bg + ';color:' + fg + ';border:1px solid ' + brd + ';box-shadow:' + (dark ? '0 10px 28px rgba(0,0,0,0.48)' : '0 10px 26px rgba(10,10,12,0.12)') + ';font-family:"Google Sans",Inter,system-ui,-apple-system,sans-serif;font-size:12px;direction:ltr;box-sizing:border-box;';

    var hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid ' + brd + ';';
    var hTitle = document.createElement('span');
    hTitle.style.cssText = 'font-weight:600;font-size:12.5px;';
    hTitle.textContent = 'Notifications & Sound';
    var permBadge = document.createElement('span');
    permBadge.style.cssText = 'font-size:10.5px;padding:2px 8px;border-radius:9999px;background:' + sec + ';color:' + mut + ';';
    permBadge.textContent = ('Notification' in window) ? Notification.permission : 'unsupported';
    hdr.appendChild(hTitle);
    hdr.appendChild(permBadge);
    popEl.appendChild(hdr);

    function addToggle(title, desc, checked, onChange) {
      var row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;';
      var lblCol = document.createElement('div');
      lblCol.style.cssText = 'min-width:0;flex:1;';
      var tEl = document.createElement('div');
      tEl.style.cssText = 'font-weight:500;font-size:12px;';
      tEl.textContent = title;
      var dEl = document.createElement('div');
      dEl.style.cssText = 'font-size:10.5px;color:' + mut + ';line-height:1.3;';
      dEl.textContent = desc;
      lblCol.appendChild(tEl);
      lblCol.appendChild(dEl);
      var sw = document.createElement('button');
      sw.type = 'button';
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', checked ? 'true' : 'false');
      sw.style.cssText = 'width:34px;height:19px;border-radius:9999px;border:none;padding:2px;cursor:pointer;flex-shrink:0;display:inline-flex;align-items:center;transition:background 140ms ease;background:' + (checked ? pri : (dark ? 'rgba(255,255,255,0.22)' : 'rgba(10,10,12,0.18)')) + ';';
      var knob = document.createElement('span');
      knob.style.cssText = 'width:15px;height:15px;border-radius:50%;background:#ffffff;box-shadow:0 1px 2px rgba(0,0,0,0.25);transition:transform 140ms ease;transform:' + (checked ? 'translateX(15px)' : 'translateX(0)') + ';';
      sw.appendChild(knob);
      sw.addEventListener('click', function(ev){ ev.stopPropagation(); onChange(!checked); });
      row.appendChild(lblCol);
      row.appendChild(sw);
      popEl.appendChild(row);
    }

    addToggle('Server Push Alerts', 'Send Web Push when agent finishes or asks permission', srvSettings.enabled !== false, function(next){
      void postSettings({ enabled: next });
    });
    if (curEndpoint) {
      addToggle('This Device Active', 'Receive push notifications on this device', !srvSettings.deviceMuted, function(next){
        void postSettings({ deviceMuted: !next });
      });
      addToggle('Silent on This Device', 'Show push banner without notification sound', Boolean(srvSettings.deviceSilent), function(next){
        void postSettings({ deviceSilent: next });
      });
    } else {
      addToggle('Silent on Phone (Default)', 'Keep mobile push notifications silent', srvSettings.silentMobile !== false, function(next){
        void postSettings({ silentMobile: next });
      });
    }
    addToggle('In-App Completion Sound', 'Play chime inside browser when task ends', inAppSoundAllowed, function(next){
      inAppSoundAllowed = next;
      try { localStorage.setItem(SOUND_LS_KEY, next ? '1' : '0'); } catch (_) {}
      renderQuickPop();
    });

    var foot = document.createElement('div');
    foot.style.cssText = 'display:flex;gap:6px;margin-top:10px;padding-top:8px;border-top:1px solid ' + brd + ';';
    if (('Notification' in window) && Notification.permission !== 'granted') {
      var allowBtn = document.createElement('button');
      allowBtn.type = 'button';
      allowBtn.textContent = 'Allow Push';
      allowBtn.style.cssText = 'flex:1;padding:6px 10px;border-radius:8px;border:none;background:' + pri + ';color:#ffffff;font-size:11px;font-weight:500;cursor:pointer;';
      allowBtn.addEventListener('click', function(ev){
        ev.stopPropagation();
        Notification.requestPermission().then(function(p){ if (p === 'granted') return syncPushSubscription(); }).then(renderQuickPop);
      });
      foot.appendChild(allowBtn);
    } else {
      var testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.textContent = 'Test Push';
      testBtn.style.cssText = 'flex:1;padding:6px 10px;border-radius:8px;border:none;background:' + pri + ';color:#ffffff;font-size:11px;font-weight:500;cursor:pointer;';
      testBtn.addEventListener('click', function(ev){
        ev.stopPropagation();
        testBtn.textContent = 'Sending...';
        var prep = curEndpoint ? Promise.resolve() : syncPushSubscription();
        prep.then(function(){
          if (!curEndpoint) throw new Error('missing endpoint');
          return fetch('/api/server/push/test', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: curEndpoint })
          });
        }).then(function(r){
          if (!r || !r.ok) throw new Error('failed');
          testBtn.textContent = 'Sent';
          setTimeout(function(){ if (popEl) renderQuickPop(); }, 1200);
        }).catch(function(){
          testBtn.textContent = 'Failed';
          setTimeout(function(){ if (popEl) renderQuickPop(); }, 1500);
        });
      });
      foot.appendChild(testBtn);
    }
    popEl.appendChild(foot);

    if (bellBtn) {
      var r = bellBtn.getBoundingClientRect();
      var vw = window.innerWidth || 1024;
      var vh = window.innerHeight || 768;
      var popH = popEl.offsetHeight || 220;
      var top = (r.bottom + 8 + popH <= vh - 8) ? (r.bottom + 6) : Math.max(8, r.top - popH - 6);
      popEl.style.top = Math.round(top) + 'px';
      popEl.style.left = Math.round(Math.max(8, Math.min(vw - 284, r.right - 276))) + 'px';
    }
  }

  function makeBellSvg(active) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    var p1 = document.createElementNS(ns, 'path');
    p1.setAttribute('d', 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9');
    var p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M13.73 21a2 2 0 0 1-3.46 0');
    svg.appendChild(p1);
    svg.appendChild(p2);
    if (!active) {
      var slash = document.createElementNS(ns, 'line');
      slash.setAttribute('x1', '2');
      slash.setAttribute('y1', '2');
      slash.setAttribute('x2', '22');
      slash.setAttribute('y2', '22');
      svg.appendChild(slash);
    }
    return svg;
  }

  function findNotifMountPoint() {
    var turboWrap = document.getElementById('suite-turbo-topbar-wrapper');
    if (turboWrap && turboWrap.parentElement) return { host: turboWrap.parentElement, before: turboWrap.nextSibling };
    var shareWrap = document.getElementById('suite-share-topbar-wrapper');
    if (shareWrap && shareWrap.parentElement) return { host: shareWrap.parentElement, before: shareWrap.nextSibling };
    var moreBtn = document.querySelector('[data-testid="titlebar-more-actions"], [data-testid="install-editor"]');
    if (moreBtn && moreBtn.parentElement) return { host: moreBtn.parentElement, before: moreBtn };
    var rtlWrap = document.getElementById('rtl-topbar-wrapper');
    if (rtlWrap && rtlWrap.parentElement) return { host: rtlWrap.parentElement, before: rtlWrap.nextSibling };
    var expWrap = document.getElementById('suite-flags-topbar-wrapper');
    if (expWrap && expWrap.parentElement) return { host: expWrap.parentElement, before: expWrap };
    return null;
  }

  function ensureQuickPlaced() {
    if (!notifWrap) return false;
    var turboWrap = document.getElementById('suite-turbo-topbar-wrapper');
    if (turboWrap && turboWrap.parentElement) {
      if (notifWrap.parentElement === turboWrap.parentElement && turboWrap.nextSibling === notifWrap) return true;
      turboWrap.parentElement.insertBefore(notifWrap, turboWrap.nextSibling);
      return true;
    }
    var place = findNotifMountPoint();
    if (!place || !place.host) return false;
    if (notifWrap.isConnected && place.host === notifWrap.parentElement) return true;
    if (place.before && place.before.parentElement === place.host) {
      place.host.insertBefore(notifWrap, place.before);
    } else {
      place.host.appendChild(notifWrap);
    }
    return true;
  }

  function renderQuickUI() {
    ensureQuickPlaced();
    if (!bellBtn) return;
    var active = isPushEffectivelyActive();
    bellBtn.textContent = '';
    bellBtn.appendChild(makeBellSvg(active));
    bellBtn.style.opacity = active ? '0.74' : '0.42';
    bellBtn.title = active ? 'Notifications & Sound' : 'Notifications Muted';
    if (popEl) renderQuickPop();
  }

  function mountQuickUI() {
    if (!document.body || document.getElementById('agy-notif-topbar-wrapper')) return;
    notifWrap = document.createElement('div');
    notifWrap.id = 'agy-notif-topbar-wrapper';
    notifWrap.style.cssText = 'position:relative;display:inline-flex;align-items:center;app-region:no-drag;-webkit-app-region:no-drag;';
    bellBtn = document.createElement('button');
    bellBtn.type = 'button';
    bellBtn.id = 'agy-notif-bell-btn';
    bellBtn.setAttribute('aria-label', 'Notifications and sound settings');
    bellBtn.className = 'focus-visible:outline-hidden relative inline-flex cursor-pointer items-center justify-center whitespace-nowrap rounded-md px-1.5 py-1 text-xs transition-colors hover:bg-muted/60 text-muted-foreground hover:text-foreground';
    bellBtn.style.cssText = 'app-region:no-drag;-webkit-app-region:no-drag;height:26px;min-width:26px;border:none;background:transparent;color:inherit;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;touch-action:manipulation;';
    bellBtn.addEventListener('click', function(ev) {
      ev.stopPropagation();
      if (popEl) { closeQuickPop(); return; }
      popEl = document.createElement('div');
      popEl.id = 'agy-notif-pop';
      popEl.addEventListener('click', function(e){ e.stopPropagation(); });
      document.body.appendChild(popEl);
      renderQuickPop();
      void loadSettings();
    });
    document.addEventListener('click', function(ev){
      if (popEl && !popEl.contains(ev.target) && (!notifWrap || !notifWrap.contains(ev.target))) closeQuickPop();
    });
    window.addEventListener('resize', function(){ if (popEl) renderQuickPop(); });
    notifWrap.appendChild(bellBtn);
    ensureQuickPlaced();
    if (typeof MutationObserver !== 'undefined') {
      var mountTries = 0;
      var mo = new MutationObserver(function(){
        mountTries++;
        if (ensureQuickPlaced() && document.getElementById('suite-turbo-topbar-wrapper')) {
          mo.disconnect();
        } else if (mountTries > 60) {
          mo.disconnect();
        }
      });
      mo.observe(document.body, { childList: true, subtree: true });
    }
    renderQuickUI();
    void loadSettings();
  }

  ensureSW();
  if ('Notification' in window) {
    var NativeNotif = window.Notification;
    if (typeof NativeNotif.requestPermission === 'function') {
      var origReq = NativeNotif.requestPermission.bind(NativeNotif);
      NativeNotif.requestPermission = function(cb) {
        return Promise.resolve(origReq(cb)).then(function(perm){
          if (perm === 'granted') void syncPushSubscription();
          renderQuickUI();
          return perm;
        });
      };
    }
    var WrappedNotif = function(title, opts) {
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
    if (NativeNotif.permission === 'granted') void syncPushSubscription();
  }
  clearUnreadBadge();
  window.addEventListener('focus', function(){ suppressSoundUntil = Date.now() + 2500; clearUnreadBadge(); });
  document.addEventListener('visibilitychange', function(){
    if (!document.hidden) {
      suppressSoundUntil = Date.now() + 3000;
      clearUnreadBadge();
    }
  });
  if (navigator.permissions && navigator.permissions.query) {
    navigator.permissions.query({ name: 'notifications' }).then(function(st){
      if (st) st.onchange = function(){ if (st.state === 'granted') void syncPushSubscription(); renderQuickUI(); };
    }).catch(function(){});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountQuickUI);
  else mountQuickUI();
  window.__agySyncPushSubscription = syncPushSubscription;
})();`
}
