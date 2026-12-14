package sharegw

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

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
}

func readRTLConfigJSON() map[string]any {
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
	return out
}

func readExperimentsFlagsJSON() map[string]any {
	fp := filepath.Join(paths.ConfigDir(), "experiments.json")
	if raw, err := os.ReadFile(fp); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil && m != nil {
			if fl, ok := m["flags"].(map[string]any); ok {
				return fl
			}
		}
	}
	return map[string]any{}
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
	case "/_suite/Vazirmatn-Variable.woff2":
		raw, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/Vazirmatn-Variable.woff2")
		if err != nil {
			http.Error(w, "font not found", http.StatusNotFound)
			return true
		}
		w.Header().Set("Content-Type", "font/woff2")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
		return true

	case "/_suite/rtl.js":
		var parts []string
		for _, f := range []string{"rtl_engine.js", "rtl_styles.js", "rtl_ui_app.js"} {
			if raw, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/" + f); err == nil {
				parts = append(parts, string(raw))
			}
		}
		if len(parts) == 0 {
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("// RTL bundle absent"))
			return true
		}
		fontB64 := ""
		if fBuf, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/Vazirmatn-Variable.woff2"); err == nil {
			fontB64 = base64.StdEncoding.EncodeToString(fBuf)
		}
		sysFonts, _ := json.Marshal(map[string]any{"all": []string{"Vazirmatn"}, "fa": []string{"Vazirmatn"}, "en": []string{}, "code": []string{}, "weights": map[string]any{}})
		cfgJSON, _ := json.Marshal(readRTLConfigJSON())
		fJSON, _ := json.Marshal(fontB64)
		isGuest := "true"
		if isServer || entry.Scope == "full" {
			isGuest = "false"
		}
		boot := strings.Join(parts, "\n;\n") + "\n;\n" +
			"window.__AGY_RTL_FONTS__ = " + string(sysFonts) + ";\n" +
			"if (window.__antigravityMountAppRtl) { window.__antigravityMountAppRtl(" + string(fJSON) + ", " + string(cfgJSON) + ", " + string(sysFonts) + ", " + isGuest + ", \"\"); }\n"
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(boot))
		return true
	}

	if !isServer && entry.Scope != "full" {
		http.Error(w, `{"error":"Forbidden in single-chat guest session"}`, http.StatusForbidden)
		return true
	}

	switch p {
	case "/_suite/multi_account.css":
		css, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/styles.css")
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(css)
		return true

	case "/_suite/multi_account.js":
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
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(sb.String()))
		return true

	case "/_suite/experiments.js":
		flagsJSON, _ := json.Marshal(readExperimentsFlagsJSON())
		var sb strings.Builder
		sb.WriteString("try { window.__ANTIGRAVITY_EXP_FLAGS__ = " + string(flagsJSON) + "; } catch(_) {}\n;\n")
		if cat, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/experiments_catalog.js"); err == nil {
			sb.Write(cat)
			sb.WriteString("\n;\n")
		}
		if commonJS, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/suite_ui_common.js"); err == nil {
			sb.Write(commonJS)
			sb.WriteString("\n;\n")
		}
		for _, f := range []string{
			"bin/lib/patch/experiments/experiments_ui_app.js",
			"bin/lib/patch/chat_tools/chat_tools_ui.js",
			"bin/lib/patch/context_cost/response_cost_ui.js",
		} {
			if raw, err := suiteassets.PatchFS.ReadFile(f); err == nil {
				sb.Write(raw)
				sb.WriteString("\n;\n")
			}
		}
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(sb.String()))
		return true
	}
	return false
}

// ReadShareUIJS joins the embedded Share UI parts cleanly inside its IIFE wrapper.
func (s *Server) ReadShareUIJS() (string, bool) {
	out := readEmbeddedJoinedParts("bin/lib/patch/ui/share_parts", []string{"01_core_utils.js", "02_modal_lists_history.js", "03_modal_form.js", "04_modal_shell.js"})
	return out, out != ""
}
