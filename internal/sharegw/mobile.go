package sharegw

const mobileViewportMetaTag = `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />`

func buildMobileShellJS() string {
	return `
(function(){
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  function setupDrawer() {
    if (!document.body) return;
    var split = document.querySelector('[data-testid="sidebar-split"]');
    if (!split || split.children.length < 2) return;
    if (!document.getElementById('agy-mobile-sb-backdrop')) {
      var bd = document.createElement('div');
      bd.id = 'agy-mobile-sb-backdrop';
      bd.addEventListener('click', function(){
        document.documentElement.removeAttribute('data-agy-mobile-sidebar');
      });
      document.body.appendChild(bd);
    }
    if (!document.getElementById('agy-mobile-sidebar-btn')) {
      var btn = document.createElement('button');
      btn.id = 'agy-mobile-sidebar-btn';
      btn.type = 'button';
      btn.setAttribute('aria-label', 'Toggle navigation sidebar');
      btn.textContent = '\u2630 Chats';
      btn.addEventListener('click', function(ev){
        ev.stopPropagation();
        if (document.documentElement.getAttribute('data-agy-mobile-sidebar') === 'open') {
          document.documentElement.removeAttribute('data-agy-mobile-sidebar');
        } else {
          document.documentElement.setAttribute('data-agy-mobile-sidebar', 'open');
        }
      });
      document.body.appendChild(btn);
    }
    var sb = split.firstElementChild;
    if (sb && !sb.__agyMobileClickBound) {
      sb.__agyMobileClickBound = true;
      sb.addEventListener('click', function(ev){
        var tgt = ev.target && ev.target.closest ? ev.target.closest('a, [data-testid="conversation-row-sidebar"], button[data-testid="new-conversation-button"]') : null;
        if (tgt && window.innerWidth <= 768) {
          setTimeout(function(){ document.documentElement.removeAttribute('data-agy-mobile-sidebar'); }, 120);
        }
      });
    }
  }
  function showReconnectBar(msg, authExpired) {
    if (!document.body) return;
    var existing = document.getElementById('agy-mobile-reconnect-bar');
    if (!existing) {
      existing = document.createElement('div');
      existing.id = 'agy-mobile-reconnect-bar';
      document.body.appendChild(existing);
    }
    existing.textContent = '';
    var span = document.createElement('span');
    span.textContent = msg;
    existing.appendChild(span);
    var act = document.createElement('button');
    act.type = 'button';
    act.textContent = authExpired ? 'Sign In' : 'Reload';
    act.style.cssText = 'min-height:36px;padding:6px 14px;border-radius:7px;border:0;background:#2563eb;color:#fff;font-size:12.5px;font-weight:600;cursor:pointer;';
    act.addEventListener('click', function(){ window.location.reload(); });
    existing.appendChild(act);
    var dis = document.createElement('button');
    dis.type = 'button';
    dis.textContent = '\u2715';
    dis.setAttribute('aria-label', 'Dismiss');
    dis.style.cssText = 'min-width:34px;min-height:34px;border-radius:7px;border:1px solid rgba(148,163,184,0.35);background:transparent;color:#cbd5e1;font-size:13px;cursor:pointer;';
    dis.addEventListener('click', function(){ existing.remove(); });
    existing.appendChild(dis);
  }
  var hiddenAt = 0;
  document.addEventListener('visibilitychange', function(){
    if (document.hidden) {
      hiddenAt = Date.now();
      return;
    }
    if (hiddenAt && Date.now() - hiddenAt > 25000) {
      hiddenAt = 0;
      fetch('/api/multi-account/state', { credentials: 'same-origin', cache: 'no-store' }).then(function(r){
        if (r.status === 401 || r.status === 403) {
          showReconnectBar('Session expired while screen was locked. Sign in to reconnect.', true);
          return;
        }
        var old = document.getElementById('agy-mobile-reconnect-bar');
        if (old) old.remove();
        try { window.dispatchEvent(new Event('online')); } catch(_) {}
      }).catch(function(){
        showReconnectBar('Connection interrupted while asleep. Tap Reload to reconnect.', false);
      });
    }
  });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupDrawer);
  } else {
    setupDrawer();
  }
  var tries = 0;
  var tid = setInterval(function(){
    tries++;
    setupDrawer();
    if ((document.getElementById('agy-mobile-sidebar-btn') && tries > 4) || tries > 30) clearInterval(tid);
  }, 1000);
})();`
}
