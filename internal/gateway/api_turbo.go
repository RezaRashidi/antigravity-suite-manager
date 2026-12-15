package gateway

import (
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/diagbundle"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patchstatus"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func (d *DaemonServer) registerTurboRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/turbo/state", d.handleTurboState)
	mux.HandleFunc("/api/turbo/rtl", d.handleTurboRTL)
	mux.HandleFunc("/api/turbo/rtl-fonts", d.handleTurboRTLFonts)
	mux.HandleFunc("/api/turbo/failover-policy", d.handleTurboFailoverPolicy)
	mux.HandleFunc("/api/turbo/releases", d.handleTurboReleases)
	mux.HandleFunc("/api/turbo/self-update", d.handleTurboSelfUpdate)
	mux.HandleFunc("/api/turbo/apply", d.handleTurboApply)
	mux.HandleFunc("/api/turbo/checksums", d.handleTurboChecksums)
	mux.HandleFunc("/api/turbo/shortcut", d.handleTurboShortcut)
	mux.HandleFunc("/api/turbo/proxy", d.handleTurboProxy)
	mux.HandleFunc("/api/turbo/open-url", d.handleTurboOpenURL)
	mux.HandleFunc("/api/turbo/open-gui", d.handleTurboOpenGUI)
	mux.HandleFunc("/api/turbo/relaunch", d.handleTurboRelaunch)
	mux.HandleFunc("/api/turbo/logs", d.handleTurboLogs)
	mux.HandleFunc("/api/turbo/errors", d.handleTurboErrors)
	mux.HandleFunc("/api/turbo/diagnostics-bundle", d.handleTurboDiagnosticsBundle)
	mux.HandleFunc("/api/turbo/patch-single", d.handleTurboPatchSingle)
	mux.HandleFunc("/api/turbo/cli-action", d.handleTurboCLIAction)
	mux.HandleFunc("/api/turbo/patch", d.handleTurboPatch)
	mux.HandleFunc("/api/turbo/unpatch", d.handleTurboUnpatch)
	mux.HandleFunc("/api/turbo/backups", d.handleTurboBackupsList)
	mux.HandleFunc("/api/turbo/backups/create", d.handleTurboBackupCreate)
	mux.HandleFunc("/api/turbo/backups/restore", d.handleTurboBackupRestore)
	mux.HandleFunc("/api/turbo/net-probe", d.handleProxyScan)
	mux.HandleFunc("/api/turbo/host-exit", d.handleTurboHostExit)
}

func readRTLConfigJSON() map[string]any {
	out := map[string]any{}
	fp := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	if raw, err := os.ReadFile(fp); err == nil {
		_ = json.Unmarshal(raw, &out)
	}
	return out
}

func (d *DaemonServer) handleTurboState(w http.ResponseWriter, r *http.Request) {
	target := "app"
	if r.URL.Query().Get("target") == "ide" {
		target = "ide"
	}
	force := r.URL.Query().Get("force") == "1"
	appInfo := paths.DetectApp("")
	ideInfo := paths.DetectIDE("")
	appPatches := patchstatus.InspectTarget("app", appInfo.Dir)
	idePatches := patchstatus.InspectTarget("ide", ideInfo.Dir)

	rep := netprobe.Discover()
	for i := range rep.Candidates {
		rep.Candidates[i].URL = redact.ProxyURL(rep.Candidates[i].URL)
	}
	appUpd := d.buildTargetUpdateCheckWithData(r.Context(), "app", appInfo, appPatches, force)
	ideUpd := d.buildTargetUpdateCheckWithData(r.Context(), "ide", ideInfo, idePatches, force)
	updaterSel := appUpd
	if target == "ide" {
		updaterSel = ideUpd
	}
	var usage7d, todayUsage map[string]any
	if d.usageStore != nil {
		usage7d = d.usageStore.Dashboard("7d", "all", "", "")
		todayUsage = d.usageStore.Dashboard("today", "all", "", "")
	}
	exe := d.admin().TurboExecutable()
	bkManifest, _ := d.admin().BackupCategories()
	if bkManifest == nil {
		bkManifest = []any{}
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":              true,
		"target":          target,
		"version":         version.Current(),
		"turboAvailable":  exe != "",
		"turboBin":        exe,
		"turbo":           map[string]any{"version": version.Current(), "installed": exe != "", "os": runtime.GOOS},
		"app":             appInfo,
		"ide":             ideInfo,
		"patches":         map[string]any{"app": appPatches, "ide": idePatches},
		"net":             rep,
		"updater":         updaterSel,
		"updaters":        map[string]any{"app": appUpd, "ide": ideUpd},
		"proxyConfig":     readSanitizedProxyMap(),
		"proxyCandidates": rep.Candidates,
		"failoverPolicy":  accounts.ReadRouterPolicy().FailoverPolicy,
		"rtlConfig":       readRTLConfigJSON(),
		"usageSummary":    usage7d,
		"todayUsage":      todayUsage,
		"backupManifest":  bkManifest,
		"daemonLogLevel":  dlog.GetLevel(),
		"daemonLogFile":   dlog.ActiveFilePath(),
	})
}

func (d *DaemonServer) handleTurboRTL(w http.ResponseWriter, r *http.Request) {
	fp := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	if r.Method == http.MethodGet {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "config": readRTLConfigJSON()})
		return
	}
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	cur := readRTLConfigJSON()
	for k, v := range m {
		cur[k] = v
	}
	raw, _ := json.MarshalIndent(cur, "", "  ")
	if err := safefs.WriteFileAtomic(fp, append(raw, '\n'), 0o600); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "config": cur})
}

func (d *DaemonServer) handleTurboRTLFonts(w http.ResponseWriter, _ *http.Request) {
	res, err := d.admin().ListFonts()
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "fonts": res})
}

func (d *DaemonServer) handleTurboFailoverPolicy(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	pol := accounts.ReadRouterPolicy()
	if p := strField(m, "policy"); p != "" {
		pol.FailoverPolicy = p
	}
	if err := accounts.WriteRouterPolicy(pol); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "failoverPolicy": accounts.ReadRouterPolicy().FailoverPolicy})
}

func (d *DaemonServer) handleTurboReleases(w http.ResponseWriter, r *http.Request) {
	tgt := "app"
	if r.URL.Query().Get("target") == "ide" {
		tgt = "ide"
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "target": tgt, "releases": []any{}})
		return
	}
	rels, err := d.admin().FetchReleases(r.Context(), tgt)
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "target": tgt, "releases": rels})
}

func (d *DaemonServer) handleTurboSelfUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		res, err := d.admin().CheckSelfUpdate(r.Context())
		if err != nil {
			writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		out := map[string]any{"ok": true, "check": res}
		if b, mErr := json.Marshal(res); mErr == nil {
			var parsed map[string]any
			if json.Unmarshal(b, &parsed) == nil {
				out["updateAvailable"] = parsed["updateAvailable"]
				out["latestVersion"] = parsed["latestVersion"]
				out["currentVersion"] = parsed["currentVersion"]
			}
		}
		writeJSONDaemon(w, http.StatusOK, out)
		return
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "dryTest": true})
		return
	}
	res, err := d.admin().ApplySelfUpdate(r.Context())
	if err != nil {
		_, _ = errlog.Log(errlog.Record{
			Source:   "go_daemon",
			Category: "updater_error",
			Phase:    "updater",
			CorrID:   CorrelationIDFromContext(r.Context()),
			Path:     r.URL.Path,
			Error:    err.Error(),
		}, errlog.Options{})
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "result": res})
}

func (d *DaemonServer) handleTurboApply(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	target := "app"
	if strField(m, "target") == "ide" {
		target = "ide"
	}
	mode := "full"
	if strField(m, "mode") == "patches" {
		mode = "patches"
	}
	force, _ := boolField(m, "force")
	code, out := d.triggerTurboDetachedUpdate(target, mode, strField(m, "installDir"), strField(m, "version"), strField(m, "url"), force)
	writeJSONDaemon(w, code, out)
}

func (d *DaemonServer) handleTurboChecksums(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	exe := d.admin().TurboExecutable()
	if exe == "" || os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "dryTest": true})
		return
	}
	args := []string{"checksums", "--json"}
	if dir := strField(m, "dir"); dir != "" && !strings.HasPrefix(dir, "-") {
		args = append(args, "--", dir)
	}
	out, err := exec.CommandContext(r.Context(), exe, args...).CombinedOutput()
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error(), "output": string(out)})
		return
	}
	var parsed map[string]any
	if json.Unmarshal(out, &parsed) == nil {
		parsed["ok"] = true
		writeJSONDaemon(w, http.StatusOK, parsed)
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "output": string(out)})
}

func (d *DaemonServer) handleTurboShortcut(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "dryTest": true})
		return
	}
	exe := d.admin().TurboExecutable()
	if exe == "" {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": "antigravity-turbo binary not installed"})
		return
	}
	args := []string{"shortcut", "--desktop", "--menu"}
	if rm, _ := boolField(m, "remove"); rm {
		args = append(args, "--remove")
	}
	out, err := exec.CommandContext(r.Context(), exe, args...).CombinedOutput()
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error(), "output": string(out)})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "output": string(out)})
}

func (d *DaemonServer) handleTurboProxy(w http.ResponseWriter, r *http.Request) {
	d.handleProxyConfig(w, r)
}

func validateBrowserOpenURL(raw string) (string, bool) {
	safeURL, err := paths.ValidateExternalHTTPURL(raw)
	return safeURL, err == nil
}

func (d *DaemonServer) handleTurboOpenURL(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	rawURL := strField(m, "url")
	if rawURL == "" {
		rawURL = version.RepoURL
	}
	safeURL, valid := validateBrowserOpenURL(rawURL)
	if !valid {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "valid http/https URL required"})
		return
	}
	if err := paths.OpenExternalURL(safeURL); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "url": safeURL})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true})
}

func (d *DaemonServer) handleTurboOpenGUI(w http.ResponseWriter, _ *http.Request) {
	exe := d.admin().TurboExecutable()
	if exe == "" {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": "antigravity-turbo binary not installed"})
		return
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "dryTest": true})
		return
	}
	cmd := exec.Command(exe, "gui")
	if err := cmd.Start(); err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	go func() { _ = cmd.Wait() }()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true})
}

func (d *DaemonServer) handleTurboRelaunch(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	target := "app"
	if strings.EqualFold(strField(m, "target"), "ide") {
		target = "ide"
	}
	installDir := strField(m, "installDir")
	statusPath := filepath.Join(paths.CacheDir(), "updater_status_"+target+".json")
	if raw, err := os.ReadFile(statusPath); err == nil {
		var st map[string]any
		if json.Unmarshal(raw, &st) == nil && st != nil {
			st["restartRequired"] = false
			if nextRaw, mErr := json.MarshalIndent(st, "", "  "); mErr == nil {
				_ = safefs.WriteFileAtomic(statusPath, append(nextRaw, '\n'), 0o600)
			}
		}
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "target": target, "dryTest": true})
		return
	}
	exe := paths.DetectApp(installDir).Executable
	if target == "ide" {
		exe = paths.DetectIDE(installDir).Executable
	}
	if strings.TrimSpace(exe) == "" {
		writeJSONDaemon(w, http.StatusNotFound, map[string]any{"ok": false, "error": strings.ToUpper(target) + " executable not found"})
		return
	}
	go func() {
		time.Sleep(150 * time.Millisecond)
		_ = proc.RestartTarget(target, installDir, nil)
	}()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "target": target, "restarting": true})
}

func (d *DaemonServer) handleTurboLogs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if q == "" {
		q = r.URL.Query().Get("search")
	}
	if q == "" {
		q = r.URL.Query().Get("filter")
	}
	target := r.URL.Query().Get("target")
	lines := errlog.ReadTailAppLogs(target, q, 60)
	text := strings.Join(lines, "\n\n")
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "lines": lines, "text": text})
}

func (d *DaemonServer) handleTurboErrors(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	idQ := q.Get("id")
	if idQ == "" {
		idQ = q.Get("errorId")
	}
	searchQ := q.Get("search")
	if searchQ == "" {
		searchQ = q.Get("q")
	}
	catQ := strings.TrimSpace(q.Get("category"))
	casQ := strings.TrimSpace(q.Get("cascadeId"))
	corrQ := strings.TrimSpace(q.Get("corrId"))
	var exclCats []string
	if rawExcl := strings.TrimSpace(q.Get("excludeCategory")); rawExcl != "" {
		for _, part := range strings.Split(rawExcl, ",") {
			if p := strings.TrimSpace(part); p != "" {
				exclCats = append(exclCats, p)
			}
		}
	}
	recs := errlog.ReadRecentFiltered(errlog.QueryOptions{
		ErrorID:           idQ,
		CascadeID:         casQ,
		CorrID:            corrQ,
		Search:            searchQ,
		Model:             strings.TrimSpace(q.Get("model")),
		Category:          catQ,
		ExcludeCategories: exclCats,
		Limit:             50,
	})
	var logText string
	if idQ != "" {
		logText = strings.Join(errlog.ReadTailAppLogs("all", idQ, 40), "\n\n")
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "errors": recs, "logText": logText})
}

func (d *DaemonServer) handleTurboDiagnosticsBundle(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "POST required"})
		return
	}
	var body struct {
		OutPath string `json:"outPath"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024)).Decode(&body)
	}
	outPath := strings.TrimSpace(body.OutPath)
	if outPath != "" {
		validPath, vErr := diagbundle.ValidateAPIDestination(outPath)
		if vErr != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": vErr.Error()})
			return
		}
		outPath = validPath
	}
	proxyCfg := readSanitizedProxyMap()
	mode, _ := proxyCfg["mode"].(string)
	pURL, _ := proxyCfg["url"].(string)
	res, err := diagbundle.Create(diagbundle.Options{
		OutPath:   outPath,
		ProxyMode: mode,
		ProxyURL:  pURL,
	})
	if err != nil {
		writeJSONDaemon(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok":         true,
		"path":       res.Path,
		"sizeBytes":  res.SizeBytes,
		"files":      res.Files,
		"errorCount": res.ErrorCount,
		"createdAt":  res.CreatedAt,
		"bundle":     res,
	})
}
