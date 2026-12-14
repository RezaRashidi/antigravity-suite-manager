package gateway

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

// DevUIService extracts and serves the Antigravity Language Server embedded WebView UI ZIP
// with main.js patched cleanly in memory via internal/patcher helpers + experiments flags.
type DevUIService struct {
	mu           sync.Mutex
	binPath      string
	checkedSize  int64
	checkedMtime int64
	files        map[string][]byte
	rawMainJS    []byte
	patchedMain  []byte
	patchedStamp string
}

func openEmbeddedDevUIZip(f *os.File, fileSize int64) (*zip.Reader, error) {
	sig := []byte{0x50, 0x4b, 0x05, 0x06}
	const chunkSz = 4 << 20
	buf := make([]byte, chunkSz+24)
	for end := fileSize; end > 0; {
		off := end - chunkSz
		if off < 0 {
			off = 0
		}
		readLen := int(end - off + 22)
		if off+int64(readLen) > fileSize {
			readLen = int(fileSize - off)
		}
		n, err := f.ReadAt(buf[:readLen], off)
		if err != nil && err != io.EOF && n < 22 {
			break
		}
		slice := buf[:n]
		for searchEnd := len(slice); searchEnd > 0; {
			idx := bytes.LastIndex(slice[:searchEnd], sig)
			if idx < 0 {
				break
			}
			searchEnd = idx
			endAt := off + int64(idx)
			if endAt+22 > fileSize {
				continue
			}
			var eocd [22]byte
			if _, rErr := f.ReadAt(eocd[:], endAt); rErr != nil {
				continue
			}
			dirSize := int64(eocd[12]) | int64(eocd[13])<<8 | int64(eocd[14])<<16 | int64(eocd[15])<<24
			dirOff := int64(eocd[16]) | int64(eocd[17])<<8 | int64(eocd[18])<<16 | int64(eocd[19])<<24
			start := endAt - dirSize - dirOff
			if start < 0 || dirSize < 46 || dirSize > (64<<20) {
				continue
			}
			zr, zErr := zip.NewReader(io.NewSectionReader(f, start, endAt+22-start), endAt+22-start)
			if zErr != nil || len(zr.File) == 0 {
				continue
			}
			for _, zf := range zr.File {
				clean := strings.TrimPrefix(filepath.ToSlash(zf.Name), "/")
				if clean == "index.html" || clean == "main.js" {
					return zr, nil
				}
			}
		}
		if off == 0 {
			break
		}
		end = off + 22
	}
	return nil, os.ErrNotExist
}

func (dv *DevUIService) load(lsBinPath string) error {
	if lsBinPath == "" {
		return os.ErrNotExist
	}
	st, err := os.Stat(lsBinPath)
	if err != nil {
		return err
	}
	sz := st.Size()
	mt := st.ModTime().UnixNano()

	dv.mu.Lock()
	if dv.binPath == lsBinPath && dv.checkedSize == sz && dv.checkedMtime == mt {
		hasFiles := dv.files != nil
		dv.mu.Unlock()
		if hasFiles {
			return nil
		}
		return os.ErrNotExist
	}
	dv.mu.Unlock()

	f, err := os.Open(lsBinPath)
	if err != nil {
		return err
	}
	defer f.Close()
	zr, err := openEmbeddedDevUIZip(f, sz)
	if err != nil {
		return err
	}
	files := make(map[string][]byte, len(zr.File))
	var rawMain []byte
	for _, zf := range zr.File {
		rc, err := zf.Open()
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(rc, 16<<20))
		_ = rc.Close()
		if err != nil {
			continue
		}
		clean := strings.TrimPrefix(filepath.ToSlash(zf.Name), "/")
		if clean == "main.js" {
			rawMain = data
		}
		files[clean] = data
	}

	dv.mu.Lock()
	dv.binPath = lsBinPath
	dv.checkedSize = sz
	dv.checkedMtime = mt
	dv.patchedStamp = ""
	dv.rawMainJS = rawMain
	dv.files = files
	dv.mu.Unlock()
	return nil
}

func (dv *DevUIService) getPatchedMainJS() []byte {
	dv.mu.Lock()
	defer dv.mu.Unlock()
	if len(dv.rawMainJS) == 0 {
		return nil
	}
	prefs := readExperimentsConfigMap()
	fbCfg := usage.LoadPricingFallbackConfig()
	expBytes, _ := json.Marshal(prefs)
	fbBytes, _ := json.Marshal(fbCfg)
	stamp := fmt.Sprintf("%s|%d|%s|%s", dv.binPath, dv.checkedMtime, string(expBytes), string(fbBytes))
	if dv.patchedStamp == stamp && len(dv.patchedMain) > 0 {
		return dv.patchedMain
	}
	flagsMap, _ := prefs["flags"].(map[string]any)
	flagsBytes, _ := json.Marshal(flagsMap)
	cfgBytes, _ := json.Marshal(prefs["config"])
	preamble := fmt.Sprintf(
		";(function(){try{if(typeof window!=='undefined'){var __enDev=function(g){if(g&&typeof g==='object')g.devMode=true;return g;};if(window.__APP_CONFIG__){__enDev(window.__APP_CONFIG__);}else{try{var __ac;Object.defineProperty(window,'__APP_CONFIG__',{configurable:true,enumerable:true,get:function(){return __ac;},set:function(v){__ac=__enDev(v);}});}catch(_){}}}var s=%s,c=%s,k='jetski.developer.customFlagOverrides',f={};try{f=JSON.parse(localStorage.getItem(k)||'{}')}catch(_){}if(!f||typeof f!=='object'||Array.isArray(f))f={};for(var id in s){if(typeof s[id]==='boolean')f[id]=s[id];}if(s['enable-conversation-forking']!==false){f['enable-fork-provenance']=true;f['enable-fork-with-subagents']=true;}var leg={'enable-developer-mode':false,'enable-git-vcs-ui':false,'enable-jj-vcs-ui':false,'enable-abfs-workspace-ui':false,'google-workspace-mentions':false};for(var lk in leg){if(!(lk in f))f[lk]=leg[lk];}localStorage.setItem(k,JSON.stringify(f));try{localStorage.removeItem('jetski.developer.featureEnvironmentOverride');}catch(_){}if(typeof s['enable-context-usage-indicator']==='boolean'){localStorage.setItem('contextUsageIndicatorEnabled',s['enable-context-usage-indicator']?'true':'false');}globalThis.__SUITE_SIDEBAR_LIMIT=Number(c.sidebarChatLimit||0);globalThis.__SUITE_CONTEXT_TARGET=Number(c.contextTarget||0);}catch(_){}})();\n",
		flagsBytes, cfgBytes,
	)
	s := string(dv.rawMainJS)
	if enabled, ok := flagsMap["enable-cost-accumulator"].(bool); !ok || enabled {
		models, _ := usage.ExportRates()
		priceTable := make(map[string][3]float64, len(models))
		for k, r := range models {
			priceTable[k] = [3]float64{r.Input, r.Output, r.CacheRead}
		}
		famRules := make([]patcher.CostRepricerFamilyRule, 0, len(fbCfg.FamilyRules))
		for _, ru := range fbCfg.FamilyRules {
			famRules = append(famRules, patcher.CostRepricerFamilyRule{Match: ru.Match, Rate: ru.Rate})
		}
		s, _ = patcher.PatchCostRepricerWithConfig(s, patcher.CostRepricerConfig{
			Models:          priceTable,
			FallbackEnabled: fbCfg.Enabled,
			DefaultRate:     fbCfg.DefaultRate,
			FamilyRules:     famRules,
		})
	}
	s, _ = patcher.ReplaceCostDollarIcon(s)
	s, _ = patcher.PatchSidebarChatLimit(s)
	s, _ = patcher.PatchContextTarget(s)
	s, _ = patcher.PatchDefaultNoProject(s)
	s, _ = patcher.PatchNoGoogleSignIn(s)
	out := []byte(preamble + s)
	dv.patchedMain = out
	dv.patchedStamp = stamp
	return out
}

type experimentsConfigCache struct {
	mu     sync.Mutex
	path   string
	exists bool
	mtime  int64
	size   int64
	flags  map[string]any
	cfg    map[string]any
}

var cachedExperimentsCfg experimentsConfigCache

func invalidateExperimentsConfigCache() {
	cachedExperimentsCfg.mu.Lock()
	cachedExperimentsCfg.path = ""
	cachedExperimentsCfg.mtime = 0
	cachedExperimentsCfg.size = -1
	cachedExperimentsCfg.mu.Unlock()
}

func cloneShallowMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func readExperimentsConfigMap() map[string]any {
	fp := filepath.Join(paths.ConfigDir(), "experiments.json")
	fi, statErr := os.Stat(fp)
	var mtime, size int64
	exists := statErr == nil
	if exists {
		mtime = fi.ModTime().UnixNano()
		size = fi.Size()
	}

	cachedExperimentsCfg.mu.Lock()
	if cachedExperimentsCfg.path == fp && cachedExperimentsCfg.exists == exists &&
		cachedExperimentsCfg.mtime == mtime && cachedExperimentsCfg.size == size &&
		cachedExperimentsCfg.flags != nil && cachedExperimentsCfg.cfg != nil {
		fCopy := cloneShallowMap(cachedExperimentsCfg.flags)
		cCopy := cloneShallowMap(cachedExperimentsCfg.cfg)
		cachedExperimentsCfg.mu.Unlock()
		return map[string]any{"flags": fCopy, "config": cCopy, "catalog": features.Catalog()}
	}
	cachedExperimentsCfg.mu.Unlock()

	flags := map[string]any{
		"enable-input-draft-persistence":      true,
		"configure-artifact-width":            true,
		"enable-enhanced-file-viewer":         true,
		"enable-open-with":                    true,
		"enable-conversation-groups":          true,
		"enable-open-in-ide-button":           true,
		"enable-fulltext-search":              true,
		"enable-file-context-menu":            true,
		"enable-clean-copy-and-save":          true,
		"enable-lan-chat-share":               true,
		"enable-conversation-forking":         true,
		"enable-fork-in-new-worktree":         true,
		"enable-fork-at-historical-step":      true,
		"conversationForking":                 true,
		"enable-context-usage-indicator":      true,
		"enable-cost-accumulator":             true,
		"enable-pricing-fallback":             true,
		"enable-resource-manager":             true,
		"enable-speed-telemetry":              true,
		"enable-orchestrator-model-selection": true,
		"enable-thinking-stall-watchdog":      true,
		"enable-auto-recover-stall":           true,
	}
	cfg := map[string]any{
		"artifactWidth":    "default",
		"sidebarChatLimit": 0,
		"contextTarget":    0,
		"defaultModelPricing": map[string]float64{
			"input":     2.0,
			"output":    12.0,
			"cacheRead": 0.2,
		},
	}
	if exists {
		if raw, err := os.ReadFile(fp); err == nil {
			var parsed map[string]any
			if json.Unmarshal(raw, &parsed) == nil {
				if fMap, ok := parsed["flags"].(map[string]any); ok {
					for k, v := range fMap {
						if b, ok := v.(bool); ok {
							flags[k] = b
						}
					}
				}
				if cMap, ok := parsed["config"].(map[string]any); ok {
					for k, v := range cMap {
						cfg[k] = v
					}
				}
			}
		}
	}

	cachedExperimentsCfg.mu.Lock()
	cachedExperimentsCfg.path = fp
	cachedExperimentsCfg.exists = exists
	cachedExperimentsCfg.mtime = mtime
	cachedExperimentsCfg.size = size
	cachedExperimentsCfg.flags = cloneShallowMap(flags)
	cachedExperimentsCfg.cfg = cloneShallowMap(cfg)
	cachedExperimentsCfg.mu.Unlock()
	return map[string]any{"flags": flags, "config": cfg, "catalog": features.Catalog()}
}

func discoverDefaultLSBinary() string {
	for _, p := range []string{
		os.Getenv("ANTIGRAVITY_LS_BINARY"),
		"/opt/Antigravity-x64/resources/bin/language_server",
		"/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64.bin",
		"/opt/antigravity-ide/resources/app/extensions/antigravity/bin/language_server_linux_x64",
	} {
		if p != "" {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return p
			}
		}
	}
	return ""
}

func (d *DaemonServer) handleDevUI(w http.ResponseWriter, r *http.Request) {
	lsBin := discoverDefaultLSBinary()
	if binParam := strings.TrimSpace(r.URL.Query().Get("bin")); binParam != "" {
		if !d.isAuthorizedLocal(r) {
			http.Error(w, "forbidden: ?bin override requires admin token", http.StatusForbidden)
			return
		}
		lsBin = binParam
	}
	if d.devUI == nil {
		http.NotFound(w, r)
		return
	}
	if lsBin != "" {
		_ = d.devUI.load(lsBin)
	}
	rel := r.URL.Path
	if strings.HasPrefix(rel, "/devui") {
		rel = strings.TrimPrefix(rel, "/devui")
	}
	rel = strings.TrimLeft(rel, "/")
	if rel == "" {
		rel = "index.html"
	}
	if strings.Contains(rel, "..") || strings.ContainsRune(rel, '\x00') {
		http.NotFound(w, r)
		return
	}
	var data []byte
	var ok bool
	if rel == "main.js" {
		data = d.devUI.getPatchedMainJS()
		ok = len(data) > 0
	}
	if !ok {
		d.devUI.mu.Lock()
		data, ok = d.devUI.files[rel]
		d.devUI.mu.Unlock()
	}
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ct := mime.TypeByExtension(filepath.Ext(rel)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}
