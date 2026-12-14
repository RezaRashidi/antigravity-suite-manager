package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
)

var (
	patchStatusCacheMu sync.Mutex
	patchStatusLoadMu  sync.Mutex
	patchStatusCached  map[string]bool
	patchStatusCacheAt time.Time

	reValidApplyVersion = regexp.MustCompile(`^(latest|prev|prior|v?[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?)$`)
)

func cachedInstalledPatches() map[string]bool {
	patchStatusCacheMu.Lock()
	if patchStatusCached != nil && time.Since(patchStatusCacheAt) < 10*time.Second {
		cp := make(map[string]bool, len(patchStatusCached))
		for k, v := range patchStatusCached {
			cp[k] = v
		}
		patchStatusCacheMu.Unlock()
		return cp
	}
	patchStatusCacheMu.Unlock()

	patchStatusLoadMu.Lock()
	defer patchStatusLoadMu.Unlock()

	patchStatusCacheMu.Lock()
	if patchStatusCached != nil && time.Since(patchStatusCacheAt) < 10*time.Second {
		cp := make(map[string]bool, len(patchStatusCached))
		for k, v := range patchStatusCached {
			cp[k] = v
		}
		patchStatusCacheMu.Unlock()
		return cp
	}
	patchStatusCacheMu.Unlock()

	appDir, ideDir := paths.DetectApp("").Dir, paths.DetectIDE("").Dir
	patches := map[string]bool{}
	for _, st := range patcher.InspectTarget("app", appDir) {
		patches[st.ID] = st.Installed
	}
	for _, st := range patcher.InspectTarget("ide", ideDir) {
		if st.Installed {
			patches[st.ID] = true
		}
	}

	patchStatusCacheMu.Lock()
	patchStatusCached = patches
	patchStatusCacheAt = time.Now()
	cp := make(map[string]bool, len(patches))
	for k, v := range patches {
		cp[k] = v
	}
	patchStatusCacheMu.Unlock()
	return cp
}

func invalidateInstalledPatchCache() {
	patchStatusCacheMu.Lock()
	patchStatusCached = nil
	patchStatusCacheAt = time.Time{}
	patchStatusCacheMu.Unlock()
}

func readUpdaterStatusFile(target string) map[string]any {
	t := "app"
	if target == "ide" {
		t = "ide"
	}
	out := map[string]any{"updating": false, "stage": "idle", "message": "", "progress": 0, "error": "", "updatedAt": nil}
	fp := filepath.Join(paths.CacheDir(), "updater_status_"+t+".json")
	if raw, err := os.ReadFile(fp); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil {
			for k, v := range m {
				out[k] = v
			}
		}
	}
	return out
}

func buildTargetUpdateCheck(ctx context.Context, target string, force bool) map[string]any {
	t := "app"
	info := paths.DetectApp("")
	if target == "ide" {
		t = "ide"
		info = paths.DetectIDE("")
	}
	statuses := patcher.InspectTarget(t, info.Dir)
	return buildTargetUpdateCheckWithData(ctx, t, info, statuses, force)
}

func buildTargetUpdateCheckWithData(ctx context.Context, t string, info paths.InstallInfo, statuses []patcher.TargetPatchStatus, force bool) map[string]any {
	if t != "ide" {
		t = "app"
	}
	curVer := info.Version
	if curVer == "" {
		curVer = "Unknown"
	}
	latestVer := curVer
	dlURL := ""
	updateAvail := false
	var relErr string
	if force && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		rels, err := installer.FetchReleases(ctx, t)
		if err != nil {
			relErr = err.Error()
		} else if len(rels) > 0 {
			latestVer = rels[0].Version
			dlURL = rels[0].URL
			if cv, e1 := semver.NewVersion(curVer); e1 == nil {
				if lv, e2 := semver.NewVersion(latestVer); e2 == nil && lv.GreaterThan(cv) {
					updateAvail = true
				}
			}
		}
	}
	patchedCount, totalSupported := 0, 0
	var outdatedPatches []map[string]any
	var missingPatches []map[string]any
	for _, st := range statuses {
		if !st.SupportedOnCurrentOS {
			continue
		}
		totalSupported++
		if !st.Installed {
			missingPatches = append(missingPatches, map[string]any{"id": st.ID, "label": st.Label, "latestVersion": st.LatestVersion})
			continue
		}
		patchedCount++
		if st.Outdated {
			outdatedPatches = append(outdatedPatches, map[string]any{
				"id": st.ID, "label": st.Label, "installedVersion": st.InstalledVersion, "latestVersion": st.LatestVersion, "remoteNewer": false,
			})
		}
	}
	if outdatedPatches == nil {
		outdatedPatches = []map[string]any{}
	}
	if missingPatches == nil {
		missingPatches = []map[string]any{}
	}
	return map[string]any{
		"ok":                   true,
		"target":               t,
		"installDir":           info.Dir,
		"currentVersion":       curVer,
		"latestVersion":        latestVer,
		"downloadUrl":          dlURL,
		"updateAvailable":      updateAvail,
		"patchedCount":         patchedCount,
		"totalSupported":       totalSupported,
		"missingPatches":       missingPatches,
		"patchUpdateAvailable": len(outdatedPatches) > 0,
		"outdatedPatches":      outdatedPatches,
		"discoveryError":       relErr,
		"status":               readUpdaterStatusFile(t),
	}
}

var allowedDetachedUpdateHosts = map[string]bool{
	"github.com":                            true,
	"api.github.com":                        true,
	"raw.githubusercontent.com":             true,
	"objects.githubusercontent.com":         true,
	"release-assets.githubusercontent.com":  true,
	"github-releases.githubusercontent.com": true,
	"edgedl.me.gvt1.com":                    true,
	"redirector.gvt1.com":                   true,
	"dl.google.com":                         true,
	"storage.googleapis.com":                true,
}

func validateDetachedUpdateURL(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if err := netprobe.ValidatePublicHTTPSURL(context.Background(), s); err != nil {
		return "", err
	}
	u, err := url.Parse(s)
	if err != nil || u.User != nil || !strings.EqualFold(u.Scheme, "https") {
		return "", http.ErrAbortHandler
	}
	host := strings.Trim(strings.ToLower(u.Hostname()), "[]")
	if !allowedDetachedUpdateHosts[host] {
		return "", http.ErrAbortHandler
	}
	return u.String(), nil
}

func isValidApplyVersion(ver string) bool {
	v := strings.TrimSpace(ver)
	if v == "" {
		return true
	}
	if strings.HasPrefix(v, "-") || strings.Contains(v, "://") || strings.ContainsAny(v, "/\\") {
		return false
	}
	return reValidApplyVersion.MatchString(v)
}

func triggerTurboDetachedUpdate(target, mode, installDir, ver, dlURL string, force bool) (int, map[string]any) {
	ver = strings.TrimSpace(ver)
	if !isValidApplyVersion(ver) {
		return http.StatusBadRequest, map[string]any{"ok": false, "error": "invalid version parameter"}
	}
	if strings.TrimSpace(dlURL) != "" {
		cleanURL, err := validateDetachedUpdateURL(dlURL)
		if err != nil {
			return http.StatusBadRequest, map[string]any{"ok": false, "error": "disallowed update download URL"}
		}
		dlURL = cleanURL
	}
	t := "app"
	info := paths.DetectApp(installDir)
	if target == "ide" {
		t = "ide"
		info = paths.DetectIDE(installDir)
	}
	if mode == "patches" && !force && info.Dir != "" {
		chk := buildTargetUpdateCheck(context.Background(), t, false)
		if patched, _ := chk["patchedCount"].(int); patched > 0 {
			outdated, _ := chk["outdatedPatches"].([]map[string]any)
			missing, _ := chk["missingPatches"].([]map[string]any)
			if len(outdated) == 0 && len(missing) == 0 {
				return http.StatusOK, map[string]any{
					"ok": true, "alreadyUpToDate": true, "target": t, "mode": mode, "installDir": info.Dir,
					"message": "Already up to date (" + strings.ToUpper(t) + "). Use Force Re-Patch in Patches tab to re-apply.",
					"status":  chk["status"],
				}
			}
		}
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return http.StatusOK, map[string]any{"ok": true, "target": t, "mode": mode, "installDir": info.Dir, "dryTest": true, "status": readUpdaterStatusFile(t)}
	}
	exe := updater.ResolveExecutablePath()
	if exe == "" {
		return http.StatusNotFound, map[string]any{"ok": false, "error": "antigravity-turbo executable not found"}
	}
	statusPath := filepath.Join(paths.CacheDir(), "updater_status_"+t+".json")
	initStatus, _ := json.MarshalIndent(map[string]any{
		"updating": true, "stage": "starting", "message": "Starting " + mode + " update for " + strings.ToUpper(t) + "...",
		"progress": 5, "error": "", "updatedAt": time.Now().UTC().Format(time.RFC3339),
	}, "", "  ")
	_ = safefs.WriteFileAtomic(statusPath, append(initStatus, '\n'), 0o600)
	args := []string{"detached-update", "--target", t, "--mode", mode, "--dir", info.Dir}
	if ver != "" {
		args = append(args, "--version", ver)
	}
	if dlURL != "" {
		args = append(args, "--url", dlURL)
	}
	if force {
		args = append(args, "--force")
	}
	cmd := exec.Command(exe, args...)
	if err := cmd.Start(); err != nil {
		return http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()}
	}
	go func() { _ = cmd.Wait() }()
	return http.StatusOK, map[string]any{"ok": true, "target": t, "mode": mode, "installDir": info.Dir, "via": "turbo", "status": readUpdaterStatusFile(t)}
}
