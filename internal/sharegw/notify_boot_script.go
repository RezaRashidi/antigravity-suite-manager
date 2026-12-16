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
    ov.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:#0f172a;transition:opacity 180ms ease;pointer-events:none;';
    var img = document.createElement('img');
    img.src = '/_suite/favicon.png?v=` + ver + `';
    img.alt = 'Antigravity';
    img.width = 52;
    img.height = 52;
    img.style.cssText = 'width:52px;height:52px;object-fit:contain;';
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
