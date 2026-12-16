package sharegw

// buildBootSplashJS injects a lightweight official Antigravity icon overlay while #root hydrates cleanly.
func buildBootSplashJS() string {
	ver := pwaIconVersion()
	return `
(function(){
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  function mountSplash() {
    var root = document.getElementById('root');
    if (root && root.childElementCount > 0) return;
    if (document.getElementById('agy-boot-splash') || !document.body) return;
    var ov = document.createElement('div');
    ov.id = 'agy-boot-splash';
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:#121317;transition:opacity 180ms ease;pointer-events:none;';
    var img = document.createElement('img');
    img.src = '/_suite/favicon.png?v=` + ver + `';
    img.alt = 'Antigravity';
    img.width = 64;
    img.height = 64;
    img.style.cssText = 'width:64px;height:64px;object-fit:contain;border-radius:14px;';
    ov.appendChild(img);
    document.body.appendChild(ov);
    var cleared = false;
    function done() {
      if (cleared) return;
      cleared = true;
      ov.style.opacity = '0';
      setTimeout(function(){ try { ov.remove(); } catch(_) {} }, 200);
    }
    if (root && typeof MutationObserver !== 'undefined') {
      var obs = new MutationObserver(function(){
        if (root.childElementCount > 0) { obs.disconnect(); done(); }
      });
      obs.observe(root, { childList: true });
    }
    setTimeout(done, 7000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountSplash);
  else mountSplash();
})();`
}

func buildNotifClientHelpersJS() string {
	return `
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
  }`
}
