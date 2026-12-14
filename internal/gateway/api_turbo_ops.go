package gateway

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/bench"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/instances"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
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
	reg, _ := version.LoadPatchRegistry()
	dir := paths.DetectApp("").Dir
	if tgt == "ide" {
		dir = paths.DetectIDE("").Dir
	}
	before := patcher.InspectTarget(tgt, dir)
	var installed []string
	for _, st := range before {
		if st.Installed {
			installed = append(installed, st.ID)
		}
	}
	if act == "unpatch" {
		ordered, cascaded := patcher.ResolveUnpatchPlan(reg, installed, []string{patchID})
		var err error
		if tgt == "ide" {
			err = patcher.UnpatchIDEOnly(dir, []string{patchID})
		} else {
			err = patcher.UnpatchAppOnly(dir, []string{patchID})
		}
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		purged, _ := boolField(m, "purgeData")
		if purged {
			cands := patcher.ResolveUnpatchPurgeIDs(tgt, dir, []string{patchID})
			cands = patcher.FilterPurgeIDsForRemainingTargets(cands, paths.DetectApp("").Dir, paths.DetectIDE("").Dir)
			_, _ = patcher.PurgePatchData(cands)
		}
		invalidateInstalledPatchCache()
		patchesPayload := map[string]any{
			"app": patcher.InspectTarget("app", paths.DetectApp("").Dir),
			"ide": patcher.InspectTarget("ide", paths.DetectIDE("").Dir),
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{
			"ok": true, "target": tgt, "patchId": patchID, "action": act,
			"purgedData": purged, "appliedIds": ordered, "cascadeRemoved": cascaded,
			"patches": patchesPayload,
		})
		return
	}
	ordered, autoAdded, err := patcher.ResolveApplyPlan(reg, tgt, installed, []string{patchID})
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	force := act == "update" || act == "patch"
	if tgt == "ide" {
		_, err = patcher.PatchIDE(dir, []string{patchID}, force)
	} else {
		_, err = patcher.PatchApp(dir, []string{patchID}, force)
	}
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	invalidateInstalledPatchCache()
	patchesPayload := map[string]any{
		"app": patcher.InspectTarget("app", paths.DetectApp("").Dir),
		"ide": patcher.InspectTarget("ide", paths.DetectIDE("").Dir),
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{
		"ok": true, "target": tgt, "patchId": patchID, "action": act,
		"appliedIds": ordered, "autoAddedPrereqs": autoAdded,
		"patches": patchesPayload,
	})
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
		n, _ := backups.CleanCache()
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
			n, err = backups.CleanCache()
		} else {
			n, err = backups.CleanData(scope)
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
		for _, m := range results {
			tlsStr := "fail"
			if m.TLSHandshakeMs != nil {
				tlsStr = fmt.Sprintf("%.1fms (%s)", *m.TLSHandshakeMs, m.NegotiatedALPN)
			} else if m.TLSError != "" {
				tlsStr = m.TLSError
			}
			lines = append(lines, fmt.Sprintf("%s | IP=%s | TLS=%s | FakeIP=%v", m.Host, m.ResolvedIP, tlsStr, m.FakeIPDetected))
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
			"ok":       true,
			"action":   action,
			"instance": inst,
			"output":   fmt.Sprintf("Created %s instance %q (%s)", inst.Kind, inst.ID, inst.LauncherPath),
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
		bks, _ := backups.List()
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "backups": bks})
	case "backups-create":
		cat := strField(opt, "category")
		if cat == "" {
			cat = "all"
		}
		entry, err := backups.Create(cat, strField(opt, "label"))
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "action": action, "data": entry, "output": "Created " + entry.Name})
	case "backups-restore":
		resolved, err := resolveSafeBackupPath(strField(opt, "file"))
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		n, err := backups.Restore(resolved)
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
			"ok":     bErr == nil,
			"action": action,
			"ms":     ms,
			"output": fmt.Sprintf("Mode: %v | Configured Proxy: %v | Probe: %s (%dms)", cfg["mode"], cfg["url"], status, ms),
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
	res := map[string]any{"ok": true}
	if target == "app" || target == "all" {
		applied, err := patcher.PatchApp(paths.DetectApp("").Dir, only, force)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		res["app"] = applied
	}
	if target == "ide" || target == "all" {
		applied, err := patcher.PatchIDE(paths.DetectIDE("").Dir, only, force)
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		res["ide"] = applied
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
	if target == "app" || target == "all" {
		var err error
		if len(only) > 0 {
			err = patcher.UnpatchAppOnly(paths.DetectApp("").Dir, only)
		} else {
			err = patcher.UnpatchApp(paths.DetectApp("").Dir)
		}
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	if target == "ide" || target == "all" {
		var err error
		if len(only) > 0 {
			err = patcher.UnpatchIDEOnly(paths.DetectIDE("").Dir, only)
		} else {
			err = patcher.UnpatchIDE(paths.DetectIDE("").Dir)
		}
		if err != nil {
			writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
			return
		}
	}
	if purge, _ := boolField(m, "purgeData"); purge {
		var purgeIDs []string
		if target == "app" || target == "all" {
			purgeIDs = append(purgeIDs, patcher.ResolveUnpatchPurgeIDs("app", paths.DetectApp("").Dir, only)...)
		}
		if target == "ide" || target == "all" {
			purgeIDs = append(purgeIDs, patcher.ResolveUnpatchPurgeIDs("ide", paths.DetectIDE("").Dir, only)...)
		}
		_, _ = patcher.PurgePatchData(purgeIDs)
	}
	invalidateInstalledPatchCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true})
}

func (d *DaemonServer) handleTurboBackupsList(w http.ResponseWriter, _ *http.Request) {
	bks, _ := backups.List()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "backups": bks, "categories": backups.CategoryManifest()})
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
	entry, err := backups.Create(cat, strField(m, "label"))
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	bks, _ := backups.List()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "entry": entry, "backups": bks})
}

func resolveSafeBackupPath(rawFile string) (string, error) {
	trimmed := strings.TrimSpace(rawFile)
	base := filepath.Base(trimmed)
	if base == "" || base == "." || base == ".." {
		return "", fmt.Errorf("backup filename required")
	}
	roots := []string{filepath.Clean(backups.RootDir()), filepath.Clean(backups.LegacyRootDir())}
	isUnderRoot := func(p string) bool {
		abs, err := filepath.Abs(p)
		if err != nil {
			return false
		}
		for _, r := range roots {
			rAbs, _ := filepath.Abs(r)
			if rAbs != "" && strings.HasPrefix(abs, rAbs+string(os.PathSeparator)) {
				return true
			}
		}
		return false
	}
	checkReg := func(p string) bool {
		if !isUnderRoot(p) {
			return false
		}
		fi, err := os.Lstat(p)
		return err == nil && fi.Mode().IsRegular()
	}
	if bks, err := backups.List(); err == nil {
		for _, bk := range bks {
			if (bk.Path == trimmed || bk.Name == base) && checkReg(bk.Path) {
				return bk.Path, nil
			}
		}
	}
	for _, r := range roots {
		cand := filepath.Join(r, base)
		if checkReg(cand) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("backup file not found: %s", base)
}

func (d *DaemonServer) handleTurboBackupRestore(w http.ResponseWriter, r *http.Request) {
	m, ok := decodeBodyMap(w, r)
	if !ok {
		return
	}
	resolved, err := resolveSafeBackupPath(strField(m, "file"))
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	n, err := backups.Restore(resolved)
	if err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	accounts.InvalidateCache()
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "restored": n})
}
