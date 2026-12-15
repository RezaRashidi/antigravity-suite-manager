package gateway

import (
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/bench"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/instances"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

func (d *DaemonServer) handleTurboPatchSingle(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	tgt := "app"
	if strField(m, "target") == "ide" {
		tgt = "ide"
	}
	patchID := strField(m, "patchId")
	if patchID == "" {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "patchId required"})
		return
	}
	act := strings.ToLower(strField(m, "action"))
	purged, _ := boolField(m, "purgeData")
	res, err := d.admin().PatchSingle(tgt, patchID, act, purged)
	if err != nil {
		_, _ = errlog.Log(errlog.Record{
			Source:   "go_daemon",
			Category: "patch_error",
			Phase:    "patcher",
			CorrID:   CorrelationIDFromContext(r.Context()),
			Path:     r.URL.Path,
			Reason:   patchID + ":" + act,
			Error:    err.Error(),
		}, errlog.Options{})
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	invalidateInstalledPatchCache()
	writeJSONDaemon(w, http.StatusOK, res)
}

func (d *DaemonServer) handleTurboCLIAction(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	action := strField(m, "action")
	opt, _ := m["args"].(map[string]any)
	switch action {
	case "net-probe":
		rep := netprobe.Discover()
		for i := range rep.Candidates {
			rep.Candidates[i].URL = redact.ProxyURL(rep.Candidates[i].URL)
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "data": rep})
	case "accounts":
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "data": d.accountsLoad()})
	case "set-shared":
		sh, _ := boolField(opt, "shared")
		_ = accounts.SetSharedAppIde(sh)
		accounts.InvalidateCache()
		snap := d.accountsLoad()
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "shared_app_ide": snap.SharedAppIde, "active_default": snap.ActiveDefault, "active_app": snap.ActiveApp, "active_ide": snap.ActiveIde})
	case "usage":
		rng := strField(opt, "range")
		if rng == "" {
			rng = "7d"
		}
		acc := strField(opt, "account")
		if acc == "" {
			acc = "all"
		}
		var dash map[string]any
		if d.usageStore != nil {
			dash = d.usageStore.Dashboard(rng, acc, "", "")
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "data": dash})
	case "clean-cache":
		n, err := d.admin().BackupCleanCache()
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "output": fmt.Sprintf("Cleaned %d cached file(s).", n)})
	case "clean-data":
		if confirm, has := boolField(opt, "confirm"); has && !confirm {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "confirmation required"})
			return
		}
		scope := strings.ToLower(strField(opt, "scope"))
		if scope == "" {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "clean-data scope required"})
			return
		}
		var n int
		var err error
		if scope == "cache" {
			n, err = d.admin().BackupCleanCache()
		} else {
			n, err = d.admin().BackupCleanData(scope)
		}
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "scope": scope, "cleaned": n, "output": fmt.Sprintf("Cleaned %d item(s) for scope %q.", n, scope)})
	case "benchmark":
		if os.Getenv("ANTIGRAVITY_TEST") == "1" {
			writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "dryTest": true, "results": []bench.NetworkMetric{}, "output": "Benchmark skipped in test mode."})
			return
		}
		results := bench.RunNetworkBenchmark(r.Context(), bench.DefaultHosts)
		var lines []string
		for _, bm := range results {
			tlsStr := "fail"
			if bm.TLSHandshakeMs != nil {
				tlsStr = fmt.Sprintf("%.1fms (%s)", *bm.TLSHandshakeMs, bm.NegotiatedALPN)
			} else if bm.TLSError != "" {
				tlsStr = bm.TLSError
			}
			lines = append(lines, fmt.Sprintf("%s | IP=%s | TLS=%s | FakeIP=%v", bm.Host, bm.ResolvedIP, tlsStr, bm.FakeIPDetected))
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "results": results, "output": strings.Join(lines, "\n")})
	case "create-instance":
		name := strField(opt, "name")
		typ := strField(opt, "type")
		if typ == "" {
			typ = "app"
		}
		hist := strField(opt, "history")
		if hist == "" {
			hist = "shared"
		}
		inst, err := instances.Create(typ, name, hist)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok": true, "action": action, "instance": inst,
			"output": fmt.Sprintf("Created %s instance %q (%s)", inst.Kind, inst.ID, inst.LauncherPath),
		})
	case "list-instances":
		list, err := instances.List()
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		var lines []string
		for _, inst := range list {
			lines = append(lines, fmt.Sprintf("%s [%s] history=%s skills=%s routerPort=%d", inst.ID, inst.Kind, inst.HistoryMode, inst.SkillsMode, inst.RouterPort))
		}
		outTxt := "No custom instances found."
		if len(lines) > 0 {
			outTxt = strings.Join(lines, "\n")
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "instances": list, "output": outTxt})
	case "backups-list":
		res, err := d.admin().BackupsList()
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		bks := res
		if mRes, ok := res.(map[string]any); ok {
			bks = mRes["backups"]
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "backups": bks})
	case "backups-create":
		cat := strField(opt, "category")
		if cat == "" {
			cat = "all"
		}
		entry, err := d.admin().BackupCreate(cat, strField(opt, "label"))
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "data": entry, "output": "Backup created."})
	case "backups-restore":
		n, err := d.admin().BackupRestore(strField(opt, "file"))
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		accounts.InvalidateCache()
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "output": fmt.Sprintf("Restored %d item(s).", n)})
	case "latency-bench":
		cfg := readSanitizedProxyMap()
		t0 := time.Now()
		client := d.upstreamHTTPClient(d.getUpstreamOrigin(), false)
		req, _ := http.NewRequestWithContext(r.Context(), http.MethodHead, d.getUpstreamOrigin()+"/v1internal", nil)
		resp, bErr := client.Do(req)
		ms := time.Since(t0).Milliseconds()
		status := "unreachable"
		if bErr == nil {
			status = fmt.Sprintf("HTTP %d", resp.StatusCode)
			_ = resp.Body.Close()
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok": bErr == nil, "action": action, "ms": ms,
			"output": fmt.Sprintf("Mode: %v | Configured Proxy: %v | Probe: %s (%dms)", cfg["mode"], cfg["url"], status, ms),
		})
	case "verbose-log":
		lvl := strField(opt, "level")
		if lvl == "" {
			if dlog.IsDebug() {
				lvl = "info"
			} else {
				lvl = "debug"
			}
		}
		norm := dlog.SetLevel(lvl)
		dlog.Infof("runtime daemon log level switched to %s", norm)
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok":     true,
			"action": action,
			"level":  norm,
			"file":   dlog.ActiveFilePath(),
			"output": fmt.Sprintf("Daemon log verbosity set to %s (%s)", norm, dlog.ActiveFilePath()),
		})
	default:
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "Unsupported CLI action: " + action})
	}
}

func (d *DaemonServer) handleTurboPatch(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	target := strings.ToLower(strField(m, "target"))
	if target == "" {
		target = "all"
	}
	var only []string
	if arr, ok := m["only"].([]any); ok {
		for _, v := range arr {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				only = append(only, strings.TrimSpace(s))
			}
		}
	}
	force, _ := boolField(m, "force")
	res, err := d.admin().PatchBulk(target, only, force)
	if err != nil {
		_, _ = errlog.Log(errlog.Record{
			Source:   "go_daemon",
			Category: "patch_error",
			Phase:    "patcher",
			CorrID:   CorrelationIDFromContext(r.Context()),
			Path:     r.URL.Path,
			Reason:   "patch_bulk:" + target,
			Error:    err.Error(),
		}, errlog.Options{})
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	invalidateInstalledPatchCache()
	writeJSONDaemon(w, http.StatusOK, res)
}

func (d *DaemonServer) handleTurboUnpatch(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	target := strings.ToLower(strField(m, "target"))
	if target == "" {
		target = "all"
	}
	var only []string
	if arr, ok := m["only"].([]any); ok {
		for _, v := range arr {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				only = append(only, strings.TrimSpace(s))
			}
		}
	}
	purge, _ := boolField(m, "purgeData")
	if err := d.admin().UnpatchBulk(target, only, purge); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	invalidateInstalledPatchCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true})
}

func (d *DaemonServer) handleTurboBackupsList(w http.ResponseWriter, _ *http.Request) {
	res, err := d.admin().BackupsList()
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	if mRes, ok := res.(map[string]any); ok {
		mRes["ok"] = true
		writeJSONDaemon(w, http.StatusOK, mRes)
		return
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "backups": res})
}

func (d *DaemonServer) handleTurboBackupCreate(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	cat := strField(m, "category")
	if cat == "" {
		cat = "all"
	}
	entry, err := d.admin().BackupCreate(cat, strField(m, "label"))
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	res, _ := d.admin().BackupsList()
	var bks any
	if mRes, ok := res.(map[string]any); ok {
		bks = mRes["backups"]
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "entry": entry, "backups": bks})
}

func (d *DaemonServer) handleTurboBackupRestore(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	n, err := d.admin().BackupRestore(strField(m, "file"))
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "restored": n})
}
