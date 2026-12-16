package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	"github.com/spf13/cobra"
)

func newDetachedSelfUpdateCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var force, patchInstalled, dryRun bool
	cmd := &cobra.Command{
		Use:    "detached-self-update",
		Short:  "Run background Antigravity Turbo self-update and re-sync installed patches",
		Hidden: true,
		RunE: func(_ *cobra.Command, _ []string) error {
			curVer := version.Current()
			statusFile := filepath.Join(paths.CacheDir(), "self_update_status.json")
			writeStatus := func(updating bool, stage, msg, errMsg string, pct int, targetVer string, patchedApp, patchedIDE bool) {
				if mkErr := os.MkdirAll(filepath.Dir(statusFile), 0o700); mkErr != nil {
					fmt.Fprintf(os.Stderr, "warning: create self-update status dir: %v\n", mkErr)
					return
				}
				raw, mErr := json.MarshalIndent(map[string]any{
					"updating":       updating,
					"stage":          stage,
					"message":        msg,
					"progress":       pct,
					"currentVersion": curVer,
					"targetVersion":  targetVer,
					"patchedApp":     patchedApp,
					"patchedIde":     patchedIDE,
					"error":          errMsg,
					"updatedAt":      time.Now().UTC().Format(time.RFC3339),
				}, "", "  ")
				if mErr != nil {
					return
				}
				if wErr := safefs.WriteFileAtomic(statusFile, append(raw, '\n'), 0o600); wErr != nil {
					fmt.Fprintf(os.Stderr, "warning: write self-update status: %v\n", wErr)
				}
			}

			if dryRun || os.Getenv("ANTIGRAVITY_TEST") == "1" {
				writeStatus(false, "up_to_date", fmt.Sprintf("Dry run complete (v%s)", curVer), "", 100, curVer, false, false)
				return nil
			}

			writeStatus(true, "checking", "Checking latest Antigravity Turbo release...", "", 6, "", false, false)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
			defer cancel()

			res, err := updater.ApplySelfWithProgress(ctx, func(pct int, stage string) {
				scaled := 8 + (pct * 72 / 100)
				if scaled > 80 {
					scaled = 80
				}
				ph := "updating"
				low := strings.ToLower(stage)
				switch {
				case strings.Contains(low, "download"):
					ph = "downloading"
				case strings.Contains(low, "build"):
					ph = "building"
				case strings.Contains(low, "replac") || strings.Contains(low, "extract") || strings.Contains(low, "sync"):
					ph = "extracting"
				case strings.Contains(low, "check"):
					ph = "checking"
				}
				writeStatus(true, ph, stage, "", scaled, "", false, false)
			})
			if err != nil {
				writeStatus(false, "error", "", err.Error(), 0, "", false, false)
				return err
			}

			targetVer := curVer
			alreadyUpToDate := false
			if res != nil {
				if strings.TrimSpace(res.LatestVersion) != "" {
					targetVer = strings.TrimSpace(res.LatestVersion)
				} else if strings.TrimSpace(res.RepoVersion) != "" {
					targetVer = strings.TrimSpace(res.RepoVersion)
				}
				alreadyUpToDate = strings.EqualFold(strings.TrimSpace(res.Reason), "Already up to date")
			}

			patchedApp, patchedIDE := false, false
			if patchInstalled {
				newExe := updater.ResolveExecutablePath()
				if newExe == "" {
					newExe, _ = os.Executable()
				}
				if newExe != "" {
					appDir := paths.DetectApp(*appDirOv).Dir
					if appDir != "" {
						_, appPatched, appOut, _, _, _ := patcher.SummarizeTargetPatches(patcher.InspectTarget("app", appDir))
						if appPatched > 0 && (!alreadyUpToDate || appOut > 0 || force) {
							writeStatus(true, "patching", "Syncing App patches with updated engine...", "", 84, targetVer, false, false)
							c := exec.CommandContext(ctx, newExe, buildSelfUpdatePatchArgs("app", appDir)...)
							if out, pErr := c.CombinedOutput(); pErr != nil {
								msg := fmt.Sprintf("App patch sync failed: %v (%s)", pErr, strings.TrimSpace(string(out)))
								writeStatus(false, "error", "", msg, 84, targetVer, false, false)
								return fmt.Errorf("%s", msg)
							}
							patchedApp = true
						}
					}
					ideDir := paths.DetectIDE(*ideDirOv).Dir
					if ideDir != "" {
						_, idePatched, ideOut, _, _, _ := patcher.SummarizeTargetPatches(patcher.InspectTarget("ide", ideDir))
						if idePatched > 0 && (!alreadyUpToDate || ideOut > 0 || force) {
							writeStatus(true, "patching", "Syncing IDE patches with updated engine...", "", 92, targetVer, patchedApp, false)
							c := exec.CommandContext(ctx, newExe, buildSelfUpdatePatchArgs("ide", ideDir)...)
							if out, pErr := c.CombinedOutput(); pErr != nil {
								msg := fmt.Sprintf("IDE patch sync failed: %v (%s)", pErr, strings.TrimSpace(string(out)))
								writeStatus(false, "error", "", msg, 92, targetVer, patchedApp, false)
								return fmt.Errorf("%s", msg)
							}
							patchedIDE = true
						}
					}
				}
			}

			if alreadyUpToDate && !force && !patchedApp && !patchedIDE {
				writeStatus(false, "up_to_date", fmt.Sprintf("Turbo Engine is already up to date (v%s)", targetVer), "", 100, targetVer, false, false)
				return nil
			}
			writeStatus(false, "done", fmt.Sprintf("Updated Turbo Engine to v%s", targetVer), "", 100, targetVer, patchedApp, patchedIDE)
			return nil
		},
	}
	cmd.Flags().BoolVar(&force, "force", false, "Force rebuild/re-sync even when already up to date")
	cmd.Flags().BoolVar(&patchInstalled, "patch-installed", true, "Re-sync already-patched App/IDE installations using updated engine")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "Write dry status without downloading or modifying binaries")
	return cmd
}

func buildSelfUpdatePatchArgs(target, dir string) []string {
	t := "app"
	dirFlag := "--app-dir"
	if target == "ide" {
		t = "ide"
		dirFlag = "--ide-dir"
	}
	if strings.TrimSpace(dir) == "" {
		return []string{"patch", t}
	}
	return []string{"patch", t, dirFlag, dir}
}
