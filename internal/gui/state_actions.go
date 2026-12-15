package gui

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// UpdateTargetPatches checks for remote updates and applies/updates patches only when missing, outdated, or stale.
func (s *AppState) UpdateTargetPatches(scope string) {
	s.UpdateTargetPatchesWithForce(scope, false)
}

func (s *AppState) syncOrApplyPatches(scope string, force bool) (string, error) {
	embeddedReg, _ := version.LoadPatchRegistry()
	if s.checkSelfFn != nil {
		ctxCheck, cancelCheck := context.WithTimeout(context.Background(), 5*time.Second)
		sc := s.checkSelfFn(ctxCheck)
		cancelCheck()
		s.mu.Lock()
		s.selfCheck = sc
		s.publishSnapshotLocked()
		s.mu.Unlock()
	} else if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		ctxCheck, cancelCheck := context.WithTimeout(context.Background(), 10*time.Second)
		sc := updater.CheckSelf(ctxCheck)
		remReg, _ := updater.FetchRemotePatchRegistry(ctxCheck)
		cancelCheck()
		s.mu.Lock()
		s.selfCheck = sc
		if len(remReg) > 0 {
			s.remotePatches = remReg
		}
		s.publishSnapshotLocked()
		s.mu.Unlock()
	}
	s.mu.Lock()
	remoteMap := s.remotePatches
	hasNewBinary := s.selfCheck.UpdateAvailable
	appOv, ideOv := s.appOv, s.ideOv
	s.mu.Unlock()

	remoteAhead := false
	for id, rm := range remoteMap {
		em, ok := embeddedReg[id]
		if !ok || patcher.CompareVersions(rm.Version, em.Version) > 0 {
			remoteAhead = true
			break
		}
	}

	appInfo := paths.DetectApp(appOv)
	ideInfo := paths.DetectIDE(ideOv)
	appTot, appPatched, appOut, appMiss, appMissIDs, _ := patcher.SummarizeTargetPatches(patcher.InspectTargetWithRemote("app", appInfo.Dir, remoteMap))
	ideTot, idePatched, ideOut, ideMiss, ideMissIDs, _ := patcher.SummarizeTargetPatches(patcher.InspectTargetWithRemote("ide", ideInfo.Dir, remoteMap))

	wantApp := (scope == "all" || scope == "app") && appInfo.Dir != ""
	wantIde := (scope == "all" || scope == "ide") && ideInfo.Dir != ""
	if !wantApp && !wantIde {
		return "No installed App/IDE target found to patch", nil
	}

	anyNeeded := force || hasNewBinary || remoteAhead ||
		(wantApp && (appMiss > 0 || appOut > 0)) ||
		(wantIde && (ideMiss > 0 || ideOut > 0))
	if !anyNeeded {
		var okParts []string
		if wantApp {
			okParts = append(okParts, fmt.Sprintf("App (%d/%d up to date)", appPatched, appTot))
		}
		if wantIde {
			okParts = append(okParts, fmt.Sprintf("IDE (%d/%d up to date)", idePatched, ideTot))
		}
		return "Already up to date: " + strings.Join(okParts, " | ") + ". Use 'Force Re-Patch' in Patches tab to re-apply.", nil
	}

	if (remoteAhead || hasNewBinary) && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		_, applyErr := updater.ApplySelf(ctx)
		cancel()
		if applyErr != nil {
			return "", fmt.Errorf("self-update failed before patching: %w", applyErr)
		}

		if runtime.GOOS != "windows" {
			repoDir := updater.FindSuiteRepoDir()
			if repoDir == "" {
				repoDir = filepath.Join(paths.HomeDir(), ".antigravity-suite-manager")
			}
			if st, err := os.Stat(filepath.Join(repoDir, ".git")); err == nil && st.IsDir() {
				gitCtx, cancelGit := context.WithTimeout(context.Background(), 30*time.Second)
				_ = exec.CommandContext(gitCtx, "git", "-C", repoDir, "-c", "core.fileMode=false", "pull", "--ff-only", "--quiet", "origin", "main").Run()
				cancelGit()
			}
		}
	}

	var msgs []string
	var upToDate []string
	if wantApp {
		needApp := force || hasNewBinary || remoteAhead || appMiss > 0 || appOut > 0
		if !needApp {
			upToDate = append(upToDate, fmt.Sprintf("App (%d/%d up to date)", appPatched, appTot))
		} else {
			var onlyApp []string
			forceApp := true
			if !force && appPatched > 0 && appOut == 0 && !remoteAhead && !hasNewBinary && appMiss > 0 {
				onlyApp = appMissIDs
				forceApp = false
			}
			applied, err := patcher.PatchApp(appInfo.Dir, onlyApp, forceApp)
			if err != nil {
				return "", fmt.Errorf("App patch failed: %w", err)
			}
			if len(applied) > 0 {
				s.setTargetRestartPending("app", fmt.Sprintf("App updated (%d patches) — restart Antigravity App to load changes.", len(applied)))
			}
			msgs = append(msgs, fmt.Sprintf("App (%d patches)", len(applied)))
		}
	}
	if wantIde {
		needIde := force || hasNewBinary || remoteAhead || ideMiss > 0 || ideOut > 0
		if !needIde {
			upToDate = append(upToDate, fmt.Sprintf("IDE (%d/%d up to date)", idePatched, ideTot))
		} else {
			var onlyIde []string
			forceIde := true
			if !force && idePatched > 0 && ideOut == 0 && !remoteAhead && !hasNewBinary && ideMiss > 0 {
				onlyIde = ideMissIDs
				forceIde = false
			}
			applied, err := patcher.PatchIDE(ideInfo.Dir, onlyIde, forceIde)
			if err != nil {
				return "", fmt.Errorf("IDE patch failed: %w", err)
			}
			u, tot, csErr := checksums.Sync(ideInfo.Dir, false)
			if csErr != nil && !errors.Is(csErr, os.ErrNotExist) {
				return "", fmt.Errorf("IDE checksum sync failed: %w", csErr)
			}
			msgs = append(msgs, fmt.Sprintf("IDE (%d patches, %s)", len(applied), checksums.FormatSyncSummary(u, tot)))
			if len(applied) > 0 {
				s.setTargetRestartPending("ide", fmt.Sprintf("IDE updated (%d patches) — restart Antigravity IDE to load changes.", len(applied)))
			}
		}
	}
	if len(msgs) == 0 && len(upToDate) > 0 {
		return "Already up to date: " + strings.Join(upToDate, " | "), nil
	}
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		if _, sErr := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: appOv, IDEDir: ideOv}); sErr != nil {
			return "", fmt.Errorf("shortcut apply failed: %w", sErr)
		}
	}
	if len(msgs) == 0 {
		return "No installed App/IDE target found to patch", nil
	}
	verb := "Updated patches: "
	if force {
		verb = "Force re-patched: "
	} else if (wantApp && appPatched == 0) || (wantIde && idePatched == 0) {
		verb = "Applied patches: "
	}
	return verb + strings.Join(msgs, " | "), nil
}

// UpdateTargetPatchesWithForce checks remote registry & applies/updates patches (forcing unconditional re-apply only when force=true).
func (s *AppState) UpdateTargetPatchesWithForce(scope string, force bool) {
	label := "Checking & updating " + strings.ToUpper(scope) + " patches"
	if force {
		label = "Force re-patching " + strings.ToUpper(scope) + " patches"
	} else if scope == "all" {
		label = "Checking & updating App + IDE patches"
	}
	s.runAsync(label, func() (string, error) {
		return s.syncOrApplyPatches(scope, force)
	})
}

// ApplyPatchToggle enables or disables a single patch module asynchronously (keeping saved data by default).
func (s *AppState) ApplyPatchToggle(target, patchID string, enable bool) {
	s.ApplyPatchToggleWithData(target, patchID, enable, false)
}

// ApplyPatchToggleWithData enables or disables a single patch module, optionally purging saved user/config data on unpatch.
func (s *AppState) ApplyPatchToggleWithData(target, patchID string, enable, purgeData bool) {
	act := "Unpatching"
	if enable {
		act = "Patching"
	} else if purgeData {
		act = "Unpatching + deleting data for"
	}
	s.runAsync(fmt.Sprintf("%s %s/%s", act, target, patchID), func() (string, error) {
		appDir, ideDir, _, _ := s.getInstallDirs()
		dir := ideDir
		if target == "app" {
			dir = appDir
		}
		if strings.TrimSpace(dir) == "" {
			return "", fmt.Errorf("%s is not installed — install it first or set its path in Control Center", strings.ToUpper(target))
		}
		if enable {
			var err error
			if target == "app" {
				_, err = patcher.PatchApp(dir, []string{patchID}, false)
			} else {
				_, err = patcher.PatchIDE(dir, []string{patchID}, false)
			}
			return fmt.Sprintf("Applied %s on %s", patchID, strings.ToUpper(target)), err
		}
		var purgeIDs []string
		if purgeData {
			purgeIDs = patcher.ResolveUnpatchPurgeIDs(target, dir, []string{patchID})
		}
		var err error
		if target == "app" {
			err = patcher.UnpatchAppOnly(dir, []string{patchID})
		} else {
			err = patcher.UnpatchIDEOnly(dir, []string{patchID})
		}
		if err != nil {
			return "", err
		}
		if purgeData && len(purgeIDs) > 0 {
			sibApp, sibIDE := "", ""
			if target == "app" {
				sibIDE = ideDir
			} else if target == "ide" {
				sibApp = appDir
			}
			purgeIDs = patcher.FilterPurgeIDsForRemainingTargets(purgeIDs, sibApp, sibIDE)
			if len(purgeIDs) > 0 {
				n, _ := patcher.PurgePatchData(purgeIDs)
				return fmt.Sprintf("Unpatched %s on %s and deleted %d saved data item(s)", patchID, strings.ToUpper(target), n), nil
			}
		}
		return fmt.Sprintf("Unpatched %s on %s (saved data kept)", patchID, strings.ToUpper(target)), nil
	})
}

// UpdateSinglePatch updates one installed/selected patch (syncing repo/binary first if remote is newer) without affecting other patches.
func (s *AppState) UpdateSinglePatch(target, patchID string) {
	s.runAsync(fmt.Sprintf("Updating %s patch: %s", strings.ToUpper(target), patchID), func() (string, error) {
		embeddedReg, _ := version.LoadPatchRegistry()
		s.mu.Lock()
		remoteMap := s.remotePatches
		hasNewBinary := s.selfCheck.UpdateAvailable
		s.mu.Unlock()

		rm, hasRem := remoteMap[patchID]
		em, hasEmb := embeddedReg[patchID]
		remoteAhead := hasRem && (!hasEmb || patcher.CompareVersions(rm.Version, em.Version) > 0)

		appDir, ideDir, appOv, ideOv := s.getInstallDirs()
		dir := ideDir
		if target == "app" {
			dir = appDir
		}
		if strings.TrimSpace(dir) == "" {
			return "", fmt.Errorf("%s is not installed — install it first or set its path in Control Center", strings.ToUpper(target))
		}
		if remoteAhead || hasNewBinary {
			exe := updater.ResolveExecutablePath()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			_, applyErr := updater.ApplySelfWithProgress(ctx, func(pct int, stage string) {
				s.setBanner(fmt.Sprintf("[%d%%] %s", pct, stage), "", true)
			})
			cancel()
			if applyErr != nil && os.Getenv("ANTIGRAVITY_TEST") != "1" {
				return "", fmt.Errorf("self-update failed: %w", applyErr)
			}

			if exe != "" && !strings.HasSuffix(exe, " (deleted)") && os.Getenv("ANTIGRAVITY_TEST") != "1" {
				patchCtx, cancelPatch := context.WithTimeout(context.Background(), 2*time.Minute)
				pArgs := []string{"patch", target, "--only", patchID}
				if strings.TrimSpace(appOv) != "" {
					pArgs = append(pArgs, "--app-dir", appOv)
				}
				if strings.TrimSpace(ideOv) != "" {
					pArgs = append(pArgs, "--ide-dir", ideOv)
				}
				pCmd := exec.CommandContext(patchCtx, exe, pArgs...)
				hideCommandWindow(pCmd)
				_, pErr := pCmd.CombinedOutput()
				cancelPatch()
				if pErr == nil {
					return fmt.Sprintf("Updated %s on %s cleanly", patchID, strings.ToUpper(target)), nil
				}
			}
		}

		if target == "ide" {
			_, err := patcher.PatchIDE(ideDir, []string{patchID}, false)
			if err != nil {
				return "", err
			}
			if _, _, csErr := checksums.Sync(ideDir, false); csErr != nil && !errors.Is(csErr, os.ErrNotExist) {
				return "", csErr
			}
			return fmt.Sprintf("Updated %s on IDE cleanly", patchID), nil
		}
		_, err := patcher.PatchApp(appDir, []string{patchID}, false)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("Updated %s on App cleanly", patchID), nil
	})
}

// InstallTargetVersion downloads, installs, and re-patches Antigravity App or IDE asynchronously.
func (s *AppState) InstallTargetVersion(target, verOrURL string, forceDownload bool) {
	s.runAsync(fmt.Sprintf("Installing %s (%s)", strings.ToUpper(target), verOrURL), func() (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
		defer cancel()
		appDir, ideDir, appOv, ideOv := s.getInstallDirs()
		dir := appDir
		if target == "ide" {
			dir = ideDir
		}
		if strings.TrimSpace(dir) == "" {
			dir = paths.DefaultInstallDir(target)
		}
		cur := paths.ReadInstalledVersion(target, dir)
		rel, err := installer.ResolveTarget(ctx, target, verOrURL, cur)
		if err != nil {
			return "", err
		}
		arch, err := installer.Download(ctx, rel, forceDownload, func(ph string, pct int, msg string) {
			s.setBanner(fmt.Sprintf("[%s %d%%] %s", ph, pct, msg), "", true)
		})
		if err != nil {
			return "", err
		}
		if err := installer.InstallPackage(ctx, target, arch, dir, func(ph string, pct int, msg string) {
			s.setBanner(fmt.Sprintf("[%s %d%%] %s", ph, pct, msg), "", true)
		}); err != nil {
			return "", err
		}
		if target == "ide" {
			_, err = patcher.PatchIDE(dir, nil, true)
		} else {
			_, err = patcher.PatchApp(dir, nil, true)
		}
		if err != nil {
			return "", err
		}
		if _, sErr := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: appOv, IDEDir: ideOv}); sErr != nil {
			return "", fmt.Errorf("installed %s v%s, but shortcut failed: %w", strings.ToUpper(target), rel.Version, sErr)
		}
		doneMsg := fmt.Sprintf("Installed & patched %s v%s", strings.ToUpper(target), rel.Version)
		s.setTargetRestartPending(target, doneMsg+" — restart to use the updated version.")
		return doneMsg, nil
	})
}

func (s *AppState) setTargetRestartPending(target, msg string) {
	s.mu.Lock()
	if strings.EqualFold(target, "ide") {
		s.restartIdePending = true
		s.restartIdeMsg = msg
	} else {
		s.restartAppPending = true
		s.restartAppMsg = msg
	}
	s.mu.Unlock()
	s.invalidate()
}

func (s *AppState) clearTargetRestartPending(target string) {
	s.mu.Lock()
	if strings.EqualFold(target, "ide") {
		s.restartIdePending = false
		s.restartIdeMsg = ""
	} else {
		s.restartAppPending = false
		s.restartAppMsg = ""
	}
	s.mu.Unlock()
	s.invalidate()
}

func (s *AppState) hasTargetRestartPending() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.restartAppPending || s.restartIdePending
}

// RestartTargetAppOrIDE closes any running Antigravity App or IDE instance and launches the updated binary.
func (s *AppState) RestartTargetAppOrIDE(target string) {
	t := "app"
	if strings.EqualFold(target, "ide") {
		t = "ide"
	}
	s.clearTargetRestartPending(t)
	s.runAsync("Restarting Antigravity "+strings.ToUpper(t), func() (string, error) {
		_, _, appOv, ideOv := s.getInstallDirs()
		ov := appOv
		if t == "ide" {
			ov = ideOv
		}
		if err := proc.RestartTarget(t, ov, nil); err != nil {
			return "", err
		}
		return "Restarted Antigravity " + strings.ToUpper(t), nil
	})
}
