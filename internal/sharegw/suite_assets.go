package sharegw

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

type cachedSuiteAsset struct {
	key  string
	etag string
	raw  []byte
	gz   []byte
}

var (
	suiteAssetCacheMu sync.RWMutex
	suiteAssetCache   = map[string]cachedSuiteAsset{}
)

func serveCachedSuiteBytes(w http.ResponseWriter, r *http.Request, cacheName, cacheKey, contentType, cacheControl string, build func() ([]byte, bool)) bool {
	suiteAssetCacheMu.RLock()
	ent, hit := suiteAssetCache[cacheName]
	suiteAssetCacheMu.RUnlock()
	if !hit || ent.key != cacheKey {
		raw, ok := build()
		if !ok {
			return false
		}
		sum := sha256.Sum256(raw)
		etag := `"` + hex.EncodeToString(sum[:12]) + `"`
		var gzBuf bytes.Buffer
		if gw, err := gzip.NewWriterLevel(&gzBuf, gzip.BestSpeed); err == nil {
			_, _ = gw.Write(raw)
			_ = gw.Close()
		}
		ent = cachedSuiteAsset{key: cacheKey, etag: etag, raw: raw, gz: gzBuf.Bytes()}
		suiteAssetCacheMu.Lock()
		suiteAssetCache[cacheName] = ent
		suiteAssetCacheMu.Unlock()
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", cacheControl)
	w.Header().Set("ETag", ent.etag)
	w.Header().Set("Vary", "Accept-Encoding")
	if inm := strings.TrimSpace(r.Header.Get("If-None-Match")); inm != "" && strings.Contains(inm, ent.etag) {
		w.WriteHeader(http.StatusNotModified)
		return true
	}
	if len(ent.gz) > 0 && len(ent.gz) < len(ent.raw) && strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "gzip") {
		w.Header().Set("Content-Encoding", "gzip")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(ent.gz)
		return true
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(ent.raw)
	return true
}

type embeddedBundleWrap struct {
	wrapHeader string
	wrapFooter string
}

var embeddedBundleSpecs = map[string]embeddedBundleWrap{
	"bin/lib/patch/ui/share_parts": {
		wrapHeader: "(function (root) {\n    'use strict';\n",
		wrapFooter: "\n})(typeof window !== 'undefined' ? window : globalThis);\n",
	},
	"bin/lib/patch/ui/multi_account_parts": {
		wrapHeader: "(function initUI() {\nif (window.__antigravityRenderSelector) { window.__antigravityRenderSelector(); return; }\n",
		wrapFooter: "\n})();\n",
	},
	"bin/lib/patch/experiments/suite_features_parts": {
		wrapHeader: "(function (root) {\n    'use strict';\n",
		wrapFooter: "\n})(typeof window !== 'undefined' ? window : globalThis);\n",
	},
	"bin/lib/patch/ui/auto_updater_parts": {
		wrapHeader: "(function initTurboAndUpdaterUi() {\n",
		wrapFooter: "\n})();\n",
	},
	"bin/lib/patch/telemetry/parts": {
		wrapHeader: "(function (root) {\n    'use strict';\n",
		wrapFooter: "\n})(typeof window !== 'undefined' ? window : globalThis);\n",
	},
}

func fileStateKey(fp string) string {
	st, err := os.Stat(fp)
	if err != nil {
		return "none"
	}
	return st.ModTime().UTC().Format("20060102150405.000000000")
}

func readRTLConfigJSON() (map[string]any, string) {
	out := map[string]any{"enabled": true, "font": "Vazirmatn"}
	fp := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	if raw, err := os.ReadFile(fp); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && m != nil {
			for k, v := range m {
				out[k] = v
			}
		}
	}
	return out, fileStateKey(fp)
}

func readExperimentsPayloadJSON() (map[string]any, string) {
	out := map[string]any{"flags": map[string]any{}, "config": map[string]any{}}
	fp := filepath.Join(paths.ConfigDir(), "experiments.json")
	if raw, err := os.ReadFile(fp); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && m != nil {
			for k, v := range m {
				out[k] = v
			}
		}
	}
	return out, fileStateKey(fp)
}

func readEmbeddedJoinedParts(embedDir string, order []string) string {
	entries, err := suiteassets.PatchFS.ReadDir(embedDir)
	if err != nil {
		return ""
	}
	present := map[string]bool{}
	var all []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".js") && !strings.HasPrefix(e.Name(), ".") {
			present[e.Name()] = true
			all = append(all, e.Name())
		}
	}
	sort.Strings(all)
	var chosen []string
	used := map[string]bool{}
	for _, n := range order {
		if present[n] {
			chosen = append(chosen, n)
			used[n] = true
		}
	}
	for _, n := range all {
		if !used[n] {
			chosen = append(chosen, n)
		}
	}
	if len(chosen) == 0 {
		return ""
	}
	var sb strings.Builder
	if core, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/runtime_core.bundle.js"); err == nil && len(core) > 0 {
		sb.Write(core)
		sb.WriteString("\n")
	}
	spec := embeddedBundleSpecs[embedDir]
	sb.WriteString(spec.wrapHeader)
	wrote := 0
	for _, n := range chosen {
		if b, rErr := suiteassets.PatchFS.ReadFile(embedDir + "/" + n); rErr == nil {
			if wrote > 0 {
				sb.WriteString("\n\n")
			}
			sb.Write(b)
			wrote++
		}
	}
	sb.WriteString(spec.wrapFooter)
	if wrote == 0 {
		return ""
	}
	return sb.String()
}

// ServeSuiteAsset serves /_suite/* browser runtime bundles directly from embedded PatchFS.
func (s *Server) ServeSuiteAsset(w http.ResponseWriter, r *http.Request, entry ShareEntry, isServer bool) bool {
	_, _, p, _, _ := parseSharePath(r.URL.Path)
	switch p {
	case "/_suite/mobile.css":
		return serveCachedSuiteBytes(w, r, p, "static", "text/css; charset=utf-8", "no-cache", func() ([]byte, bool) {
			css, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/mobile_server.css")
			return css, err == nil
		})

	case "/_suite/Vazirmatn-Variable.woff2":
		if !serveCachedSuiteBytes(w, r, p, "static", "font/woff2", "public, max-age=86400", func() ([]byte, bool) {
			raw, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/Vazirmatn-Variable.woff2")
			return raw, err == nil
		}) {
			http.Error(w, "font not found", http.StatusNotFound)
		}
		return true

	case "/_suite/rtl.js":
		isGuest := "true"
		if isServer || entry.Scope == "full" {
			isGuest = "false"
		}
		cfgMap, mtimeKey := readRTLConfigJSON()
		cacheName := p + ":" + isGuest
		return serveCachedSuiteBytes(w, r, cacheName, mtimeKey, "text/javascript; charset=utf-8", "no-cache", func() ([]byte, bool) {
			var parts []string
			for _, f := range []string{"rtl_engine.js", "rtl_styles.js", "rtl_ui_app.js"} {
				if raw, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/" + f); err == nil {
					parts = append(parts, string(raw))
				}
			}
			if len(parts) == 0 {
				return []byte("// RTL bundle absent"), true
			}
			fontB64 := ""
			if fBuf, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/Vazirmatn-Variable.woff2"); err == nil {
				fontB64 = base64.StdEncoding.EncodeToString(fBuf)
			}
			sysFonts, _ := json.Marshal(map[string]any{"all": []string{"Vazirmatn"}, "fa": []string{"Vazirmatn"}, "en": []string{}, "code": []string{}, "weights": map[string]any{}})
			cfgJSON, _ := json.Marshal(cfgMap)
			fJSON, _ := json.Marshal(fontB64)
			boot := strings.Join(parts, "\n;\n") + "\n;\n" +
				"window.__AGY_RTL_FONTS__ = " + string(sysFonts) + ";\n" +
				"if (window.__antigravityMountAppRtl) { window.__antigravityMountAppRtl(" + string(fJSON) + ", " + string(cfgJSON) + ", " + string(sysFonts) + ", " + isGuest + ", \"\"); }\n"
			return []byte(boot), true
		})
	}

	if !isServer && entry.Scope != "full" {
		http.Error(w, `{"error":"Forbidden in single-chat guest session"}`, http.StatusForbidden)
		return true
	}

	switch p {
	case "/_suite/manifest.webmanifest":
		if !isServer {
			http.Error(w, `{"error":"Forbidden outside server mode"}`, http.StatusForbidden)
			return true
		}
		s.serveWebManifest(w, r)
		return true

	case "/_suite/icon-192.png":
		if !isServer {
			http.Error(w, `{"error":"Forbidden outside server mode"}`, http.StatusForbidden)
			return true
		}
		s.servePWAIcon(w, r, 192)
		return true

	case "/_suite/icon-512.png":
		if !isServer {
			http.Error(w, `{"error":"Forbidden outside server mode"}`, http.StatusForbidden)
			return true
		}
		s.servePWAIcon(w, r, 512)
		return true

	case "/_suite/badge-96.png":
		if !isServer {
			http.Error(w, `{"error":"Forbidden outside server mode"}`, http.StatusForbidden)
			return true
		}
		s.servePWABadge(w, r, 96)
		return true

	case "/_suite/favicon.png":
		if !isServer {
			http.Error(w, `{"error":"Forbidden outside server mode"}`, http.StatusForbidden)
			return true
		}
		s.servePWAFavicon(w, r, 192)
		return true

	case "/_suite/multi_account.css":
		return serveCachedSuiteBytes(w, r, p, "static", "text/css; charset=utf-8", "no-cache", func() ([]byte, bool) {
			css, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/styles.css")
			return css, true
		})

	case "/_suite/multi_account.js":
		return serveCachedSuiteBytes(w, r, p, "static", "text/javascript; charset=utf-8", "no-cache", func() ([]byte, bool) {
			var sb strings.Builder
			sb.WriteString(`(function(){ var B=window.location.origin; window.__AGY_ROUTER_HOST__=B; if(!window.antigravityMultiAccount){ window.antigravityMultiAccount={ getState:function(){ return fetch(B+'/api/multi-account/state').then(function(r){ return r.json(); }); }, bindCascade:function(cid,em,mod){ return fetch(B+'/api/multi-account/bind',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cascadeId:cid,email:em,model:mod||''})}).then(function(r){ return r.json(); }); }, setActiveAccount:function(em){ return fetch(B+'/api/multi-account/set-active',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:em})}).then(function(r){ return r.json(); }); } }; } })();` + "\n;\n")
			for _, f := range []string{"flyout.js", "mount.js", "vpn_banner.js"} {
				if raw, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/" + f); err == nil {
					sb.Write(raw)
					sb.WriteString("\n;\n")
				}
			}
			sb.WriteString(readEmbeddedJoinedParts("bin/lib/patch/ui/multi_account_parts", []string{"01_state_and_widgets.js", "02_selector_render.js", "03_events_and_lifecycle.js"}))
			if rawShare, ok := s.ReadShareUIJS(); ok {
				sb.WriteString("\n;\n" + rawShare)
			}
			return []byte(sb.String()), true
		})

	case "/_suite/auto_updater.js":
		if !isServer {
			http.Error(w, `{"error":"Forbidden: Turbo panel requires Server Mode"}`, http.StatusForbidden)
			return true
		}
		return serveCachedSuiteBytes(w, r, p, "static", "text/javascript; charset=utf-8", "no-cache", func() ([]byte, bool) {
			rawUI := readEmbeddedJoinedParts("bin/lib/patch/ui/auto_updater_parts", []string{
				"01_core_theme_and_api.js",
				"02_control_tab.js",
				"03_accounts_and_guards.js",
				"04_custom_models_tab.js",
				"05_providers_and_patches_tabs.js",
				"06_system_tabs_and_modal.js",
			})
			return []byte(rawUI), true
		})

	case "/_suite/experiments.js":
		expPayload, expKey := readExperimentsPayloadJSON()
		cacheName := p + ":server"
		if !isServer {
			cacheName = p + ":full"
		}
		return serveCachedSuiteBytes(w, r, cacheName, expKey, "text/javascript; charset=utf-8", "no-cache", func() ([]byte, bool) {
			flagsJSON, _ := json.Marshal(expPayload["flags"])
			payloadJSON, _ := json.Marshal(expPayload)
			var sb strings.Builder
			sb.WriteString("try { window.__ANTIGRAVITY_EXP_FLAGS__ = " + string(flagsJSON) + "; } catch(_) {}\n;\n")
			if cat, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/experiments_catalog.js"); err == nil {
				sb.WriteString("(function(){\nvar module = { exports: {} }, exports = module.exports;\n")
				sb.Write(cat)
				sb.WriteString("\nwindow.__ANTIGRAVITY_EXPERIMENT_CATALOG__ = (module.exports && module.exports.EXPERIMENT_CATALOG) || [];\nwindow.__ANTIGRAVITY_SANITIZE_EXP__ = module.exports && module.exports.sanitizeExperimentsPayload;\n})();\n;\n")
			}
			if commonJS, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/suite_ui_common.js"); err == nil {
				sb.Write(commonJS)
				sb.WriteString("\n;\n")
			}
			for _, f := range []string{
				"bin/lib/patch/experiments/experiments_ui_app.js",
				"bin/lib/patch/chat_tools/chat_tools_ui.js",
				"bin/lib/patch/context_cost/response_cost_ui.js",
				"bin/lib/patch/stall_guard/stall_guard_ui.js",
				"bin/lib/patch/response_export/response_export_ui.js",
			} {
				if raw, err := suiteassets.PatchFS.ReadFile(f); err == nil {
					sb.Write(raw)
					sb.WriteString("\n;\n")
				}
			}
			if telJS := readEmbeddedJoinedParts("bin/lib/patch/telemetry/parts", []string{"01_daily_svg_chart.js", "02_usage_dashboard_modal.js", "03_speed_telemetry.js", "04_boot.js"}); telJS != "" {
				sb.WriteString(telJS)
				sb.WriteString("\n;\n")
			}
			if isServer {
				sb.WriteString(`(function(){
  var cat = (typeof window !== 'undefined' && window.__ANTIGRAVITY_EXPERIMENT_CATALOG__) || [];
  var rawCfg = ` + string(payloadJSON) + `;
  var san = (typeof window !== 'undefined' && window.__ANTIGRAVITY_SANITIZE_EXP__) || null;
  var cfg = (typeof san === 'function') ? san(rawCfg) : rawCfg;
  var flags = (cfg && cfg.flags) || {};
  try { if (window.__antigravityMountAppExperiments) window.__antigravityMountAppExperiments(cat, cfg, flags, false, ''); } catch(_) {}
  try { if (window.__antigravityMountChatTools) window.__antigravityMountChatTools(cfg); } catch(_) {}
  try { if (window.__antigravityMountContextCost) window.__antigravityMountContextCost(cfg, { isIde: false }); } catch(_) {}
  try { if (window.__antigravityMountTelemetry) window.__antigravityMountTelemetry(cfg); } catch(_) {}
  try { if (window.__antigravityMountStallGuard) window.__antigravityMountStallGuard(cfg); } catch(_) {}
  try {
    if (window.__antigravityMountResponseExport) {
      window.__antigravityMountResponseExport(cfg, function(exp){
        try {
          var md = String((exp && exp.markdown) || '');
          var name = String((exp && exp.title) || 'response').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'response';
          var blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
          var a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = name + '.md';
          document.body.appendChild(a);
          a.click();
          setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 500);
        } catch(_) {}
      });
    }
  } catch(_) {}
})();` + "\n")
			}
			return []byte(sb.String()), true
		})
	}
	return false
}

// ReadShareUIJS joins the embedded Share UI parts cleanly inside its IIFE wrapper.
func (s *Server) ReadShareUIJS() (string, bool) {
	out := readEmbeddedJoinedParts("bin/lib/patch/ui/share_parts", []string{"00_qr_svg.js", "01_core_utils.js", "02_modal_lists_history.js", "03_modal_form.js", "04_modal_shell.js"})
	return out, out != ""
}

var (
	suiteAssetVerOnce sync.Once
	suiteAssetVerVal  string
)

func suiteAssetBundleVersion() string {
	suiteAssetVerOnce.Do(func() {
		h := sha256.New()
		for _, p := range []string{"bin/lib/patch/ui/styles.css", "bin/lib/patch/ui/mobile_server.css", "bin/lib/patch/patch_versions.json"} {
			if raw, err := suiteassets.PatchFS.ReadFile(p); err == nil {
				_, _ = h.Write(raw)
			}
		}
		suiteAssetVerVal = hex.EncodeToString(h.Sum(nil)[:4])
	})
	return suiteAssetVerVal
}
