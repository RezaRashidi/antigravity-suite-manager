package gateway

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/mainjspatch"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

// DevUIService locates the Antigravity Language Server embedded WebView UI ZIP offset
// and streams assets on demand from disk without pinning 40-60MB of unpacked bytes in RAM.
type DevUIService struct {
	mu           sync.Mutex
	patchMu      sync.Mutex
	binPath      string
	checkedSize  int64
	checkedMtime int64
	zipStart     int64
	zipLen       int64
	// Optional in-memory rawMainJS used exclusively by isolated unit tests.
	rawMainJS []byte
}

func openEmbeddedDevUIZip(f *os.File, fileSize int64) (*zip.Reader, int64, int64, error) {
	sig := []byte{0x50, 0x4b, 0x05, 0x06}
	const chunkSz = 256 << 10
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
			zipLen := endAt + 22 - start
			if start < 0 || dirSize < 46 || dirSize > (64<<20) || zipLen <= 22 {
				continue
			}
			zr, zErr := zip.NewReader(io.NewSectionReader(f, start, zipLen), zipLen)
			if zErr != nil || len(zr.File) == 0 {
				continue
			}
			for _, zf := range zr.File {
				clean := strings.TrimPrefix(filepath.ToSlash(zf.Name), "/")
				if clean == "index.html" || clean == "main.js" {
					return zr, start, zipLen, nil
				}
			}
		}
		if off == 0 {
			break
		}
		end = off + 22
	}
	return nil, 0, 0, os.ErrNotExist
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
		hasZip := dv.zipLen > 0
		dv.mu.Unlock()
		if hasZip {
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
	_, zipStart, zipLen, err := openEmbeddedDevUIZip(f, sz)
	if err != nil {
		return err
	}

	dv.mu.Lock()
	dv.binPath = lsBinPath
	dv.checkedSize = sz
	dv.checkedMtime = mt
	dv.zipStart = zipStart
	dv.zipLen = zipLen
	dv.mu.Unlock()
	return nil
}

func buildPatchedMainJSBytes(rawMain []byte, prefs map[string]any, fbCfg usage.PricingFallbackConfig) []byte {
	if len(rawMain) == 0 {
		return nil
	}
	flagsMap, _ := prefs["flags"].(map[string]any)
	flagsBytes, _ := json.Marshal(flagsMap)
	cfgBytes, _ := json.Marshal(prefs["config"])
	preamble := fmt.Sprintf(
		";(function(){try{if(typeof window!=='undefined'){var __enDev=function(g){if(g&&typeof g==='object')g.devMode=true;return g;};if(window.__APP_CONFIG__){__enDev(window.__APP_CONFIG__);}else{try{var __ac;Object.defineProperty(window,'__APP_CONFIG__',{configurable:true,enumerable:true,get:function(){return __ac;},set:function(v){__ac=__enDev(v);}});}catch(_){}}}var s=%s,c=%s,k='jetski.developer.customFlagOverrides',f={};try{f=JSON.parse(localStorage.getItem(k)||'{}')}catch(_){}if(!f||typeof f!=='object'||Array.isArray(f))f={};for(var id in s){if(typeof s[id]==='boolean')f[id]=s[id];}if(s['enable-conversation-forking']!==false){f['enable-fork-provenance']=true;f['enable-fork-with-subagents']=true;}var leg={'enable-developer-mode':false,'enable-git-vcs-ui':false,'enable-jj-vcs-ui':false,'enable-abfs-workspace-ui':false,'google-workspace-mentions':false};for(var lk in leg){if(!(lk in f))f[lk]=leg[lk];}localStorage.setItem(k,JSON.stringify(f));try{localStorage.removeItem('jetski.developer.featureEnvironmentOverride');}catch(_){}if(typeof s['enable-context-usage-indicator']==='boolean'){localStorage.setItem('contextUsageIndicatorEnabled',s['enable-context-usage-indicator']?'true':'false');}globalThis.__SUITE_SIDEBAR_LIMIT=Number(c.sidebarChatLimit||0);globalThis.__SUITE_CONTEXT_TARGET=Number(c.contextTarget||0);}catch(_){}})();\n",
		flagsBytes, cfgBytes,
	)
	s := string(rawMain)
	if enabled, ok := flagsMap["enable-cost-accumulator"].(bool); !ok || enabled {
		models, _ := usage.ExportRates()
		priceTable := make(map[string][3]float64, len(models))
		for k, r := range models {
			priceTable[k] = [3]float64{r.Input, r.Output, r.CacheRead}
		}
		famRules := make([]mainjspatch.CostRepricerFamilyRule, 0, len(fbCfg.FamilyRules))
		for _, ru := range fbCfg.FamilyRules {
			famRules = append(famRules, mainjspatch.CostRepricerFamilyRule{Match: ru.Match, Rate: ru.Rate})
		}
		s, _ = mainjspatch.PatchCostRepricerWithConfig(s, mainjspatch.CostRepricerConfig{
			Models:          priceTable,
			FallbackEnabled: fbCfg.Enabled,
			DefaultRate:     fbCfg.DefaultRate,
			FamilyRules:     famRules,
		})
	}
	s, _ = mainjspatch.ReplaceCostDollarIcon(s)
	s, _ = mainjspatch.PatchSidebarChatLimit(s)
	s, _ = mainjspatch.PatchContextTarget(s)
	s, _ = mainjspatch.PatchDefaultNoProject(s)
	s, _ = mainjspatch.PatchNoGoogleSignIn(s)
	out := make([]byte, len(preamble)+len(s))
	copy(out, preamble)
	copy(out[len(preamble):], s)
	return out
}

func (dv *DevUIService) readZipEntryBytes(rel string, maxBytes int64) ([]byte, error) {
	dv.mu.Lock()
	binPath, zipStart, zipLen := dv.binPath, dv.zipStart, dv.zipLen
	dv.mu.Unlock()
	if binPath == "" || zipLen <= 22 {
		return nil, os.ErrNotExist
	}
	f, err := os.Open(binPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	zr, err := zip.NewReader(io.NewSectionReader(f, zipStart, zipLen), zipLen)
	if err != nil {
		return nil, err
	}
	for _, zf := range zr.File {
		if strings.TrimPrefix(filepath.ToSlash(zf.Name), "/") != rel {
			continue
		}
		rc, err := zf.Open()
		if err != nil {
			return nil, err
		}
		defer rc.Close()
		return io.ReadAll(io.LimitReader(rc, maxBytes))
	}
	return nil, os.ErrNotExist
}

func (dv *DevUIService) getPatchedMainJS() []byte {
	dv.mu.Lock()
	raw := dv.rawMainJS
	dv.mu.Unlock()
	if len(raw) == 0 {
		var err error
		raw, err = dv.readZipEntryBytes("main.js", 32<<20)
		if err != nil || len(raw) == 0 {
			return nil
		}
	}
	prefs := readExperimentsConfigMap()
	fbCfg := usage.LoadPricingFallbackConfig()
	return buildPatchedMainJSBytes(raw, prefs, fbCfg)
}

func devUIMainCacheHash(binPath string, size, mtime int64, prefs map[string]any, fbCfg usage.PricingFallbackConfig) string {
	expBytes, _ := json.Marshal(map[string]any{"flags": prefs["flags"], "config": prefs["config"]})
	fbBytes, _ := json.Marshal(fbCfg)
	rawRates, _ := os.ReadFile(filepath.Join(paths.ConfigDir(), "model_prices.json"))
	h := sha256.New()
	fmt.Fprintf(h, "%s|%d|%d|", binPath, size, mtime)
	_, _ = h.Write(expBytes)
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write(fbBytes)
	_, _ = h.Write([]byte("|"))
	_, _ = h.Write(rawRates)
	return hex.EncodeToString(h.Sum(nil))[:16]
}

func cleanupStaleDevUICache(cacheDir, keepName string) {
	entries, err := os.ReadDir(cacheDir)
	if err != nil {
		return
	}
	for _, ent := range entries {
		name := ent.Name()
		if name != keepName && strings.HasPrefix(name, "devui_main_") && strings.HasSuffix(name, ".js") {
			_ = os.Remove(filepath.Join(cacheDir, name))
		}
	}
}

func (dv *DevUIService) ensurePatchedMainJSCacheFile() (string, error) {
	dv.mu.Lock()
	binPath, sz, mt := dv.binPath, dv.checkedSize, dv.checkedMtime
	dv.mu.Unlock()
	if binPath == "" {
		return "", os.ErrNotExist
	}
	prefs := readExperimentsConfigMap()
	fbCfg := usage.LoadPricingFallbackConfig()
	hashKey := devUIMainCacheHash(binPath, sz, mt, prefs, fbCfg)
	cacheDir := paths.CacheDir()
	cacheName := "devui_main_" + hashKey + ".js"
	cachePath := filepath.Join(cacheDir, cacheName)
	if st, err := os.Stat(cachePath); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		return cachePath, nil
	}

	dv.patchMu.Lock()
	defer dv.patchMu.Unlock()
	if st, err := os.Stat(cachePath); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		return cachePath, nil
	}
	rawMain, err := dv.readZipEntryBytes("main.js", 32<<20)
	if err != nil || len(rawMain) == 0 {
		return "", os.ErrNotExist
	}
	patched := buildPatchedMainJSBytes(rawMain, prefs, fbCfg)
	rawMain = nil
	if len(patched) == 0 {
		return "", os.ErrNotExist
	}
	if err := os.MkdirAll(cacheDir, 0o700); err == nil {
		if wErr := safefs.WriteFileAtomic(cachePath, patched, 0o600); wErr == nil {
			cleanupStaleDevUICache(cacheDir, cacheName)
			patched = nil
			debug.FreeOSMemory()
			return cachePath, nil
		}
	}
	return "", os.ErrNotExist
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

func setDevUIHeaders(w http.ResponseWriter, rel string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if ct := mime.TypeByExtension(filepath.Ext(rel)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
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

	if rel == "main.js" {
		d.devUI.mu.Lock()
		hasInMemRaw := len(d.devUI.rawMainJS) > 0
		d.devUI.mu.Unlock()
		if hasInMemRaw {
			if data := d.devUI.getPatchedMainJS(); len(data) > 0 {
				setDevUIHeaders(w, rel)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(data)
				return
			}
		}
		if cachePath, err := d.devUI.ensurePatchedMainJSCacheFile(); err == nil {
			if f, oErr := os.Open(cachePath); oErr == nil {
				defer f.Close()
				if st, sErr := f.Stat(); sErr == nil {
					setDevUIHeaders(w, rel)
					http.ServeContent(w, r, "main.js", st.ModTime(), f)
					return
				}
			}
		}
		if data := d.devUI.getPatchedMainJS(); len(data) > 0 {
			setDevUIHeaders(w, rel)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			debug.FreeOSMemory()
			return
		}
		http.NotFound(w, r)
		return
	}

	d.devUI.mu.Lock()
	binPath, zipStart, zipLen := d.devUI.binPath, d.devUI.zipStart, d.devUI.zipLen
	d.devUI.mu.Unlock()
	if binPath == "" || zipLen <= 22 {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(binPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	zr, err := zip.NewReader(io.NewSectionReader(f, zipStart, zipLen), zipLen)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	for _, zf := range zr.File {
		if strings.TrimPrefix(filepath.ToSlash(zf.Name), "/") != rel {
			continue
		}
		rc, oErr := zf.Open()
		if oErr != nil {
			http.Error(w, "failed opening asset", http.StatusInternalServerError)
			return
		}
		defer rc.Close()
		setDevUIHeaders(w, rel)
		if zf.UncompressedSize64 > 0 && zf.UncompressedSize64 <= (256<<20) {
			w.Header().Set("Content-Length", fmt.Sprintf("%d", zf.UncompressedSize64))
		}
		w.WriteHeader(http.StatusOK)
		buf := make([]byte, 32*1024)
		_, _ = io.CopyBuffer(w, io.LimitReader(rc, 64<<20), buf)
		return
	}
	http.NotFound(w, r)
}
