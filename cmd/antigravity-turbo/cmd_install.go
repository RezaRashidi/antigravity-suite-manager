package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/spf13/cobra"
)

var reValidCLIInstallVersion = regexp.MustCompile(`^(latest|prev|previous|prior|downgrade|v?[0-9]+\.[0-9]+(?:\.[0-9]+)*(?:-[0-9A-Za-z.-]+)?)$`)

func validateCLIInstallVersion(raw string) error {
	v := strings.TrimSpace(raw)
	if v == "" {
		return nil
	}
	if strings.HasPrefix(v, "-") || strings.Contains(v, "://") || !reValidCLIInstallVersion.MatchString(v) {
		return fmt.Errorf("invalid version %q", raw)
	}
	return nil
}

func newInstallCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var instVer, instURL string
	var instForce, instSkipPatch bool
	cmd := &cobra.Command{
		Use:   "install [all|app|ide|downgrade]",
		Short: "Download, install/downgrade, shortcut, and patch Antigravity App/IDE",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "all"
			if len(args) > 0 {
				target = strings.ToLower(strings.TrimSpace(args[0]))
			}
			wasDowngrade := target == "downgrade"
			if wasDowngrade {
				target = "all"
				if strings.TrimSpace(instVer) == "" || strings.EqualFold(strings.TrimSpace(instVer), "latest") {
					instVer = "downgrade"
				}
			}
			if target != "all" && target != "app" && target != "ide" {
				return fmt.Errorf("unknown install target %q (expected all, app, ide, or downgrade)", target)
			}
			if strings.TrimSpace(instURL) == "" {
				if err := validateCLIInstallVersion(instVer); err != nil {
					return err
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
			defer cancel()
			runOne := func(t, dir string) error {
				v := instURL
				if v == "" {
					v = instVer
				}
				cur := paths.ReadInstalledVersion(t, dir)
				rel, err := installer.ResolveTarget(ctx, t, v, cur)
				if err != nil {
					return err
				}
				fmt.Printf("Installing %s v%s -> %s\n", strings.ToUpper(t), rel.Version, dir)
				arch, err := installer.Download(ctx, rel, instForce, func(ph string, pct int, msg string) {
					fmt.Printf("  [%s %3d%%] %s\n", ph, pct, msg)
				})
				if err != nil {
					return err
				}
				if err := installer.InstallPackage(ctx, t, arch, dir, nil); err != nil {
					return err
				}
				if !instSkipPatch {
					if t == "ide" {
						_, err = patcher.PatchIDE(dir, nil, true)
					} else {
						_, err = patcher.PatchApp(dir, nil, true)
					}
					if err != nil {
						return err
					}
				}
				return nil
			}
			if wasDowngrade {
				appInfo := paths.DetectApp(*appDirOv)
				ideInfo := paths.DetectIDE(*ideDirOv)
				if !appInfo.Installed && !ideInfo.Installed {
					return fmt.Errorf("no installed Antigravity App or IDE found to downgrade")
				}
				if appInfo.Installed {
					if err := runOne("app", appInfo.Dir); err != nil {
						return err
					}
				}
				if ideInfo.Installed {
					if err := runOne("ide", ideInfo.Dir); err != nil {
						return err
					}
				}
			} else {
				if target == "app" || target == "all" {
					if err := runOne("app", paths.DetectApp(*appDirOv).Dir); err != nil {
						return err
					}
				}
				if target == "ide" || target == "all" {
					if err := runOne("ide", paths.DetectIDE(*ideDirOv).Dir); err != nil {
						return err
					}
				}
			}
			if _, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, AppDir: *appDirOv, IDEDir: *ideDirOv}); err != nil {
				fmt.Fprintf(os.Stderr, "warning: shortcut update failed: %v\n", err)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&instVer, "version", "latest", "Target version (latest, prev, or X.Y.Z)")
	cmd.Flags().StringVar(&instURL, "url", "", "Direct download URL override")
	cmd.Flags().BoolVarP(&instForce, "force", "f", false, "Force re-download")
	cmd.Flags().BoolVar(&instSkipPatch, "skip-patch", false, "Install without applying patches")
	return cmd
}

func newReleasesCmd() *cobra.Command {
	var relJSON bool
	cmd := &cobra.Command{
		Use:   "releases [app|ide]",
		Short: "List upstream Antigravity releases and local cache hits",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			t := "app"
			if len(args) > 0 {
				t = strings.ToLower(strings.TrimSpace(args[0]))
			}
			if t != "app" && t != "ide" {
				return fmt.Errorf("unknown releases target %q (expected app or ide)", t)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			rels, err := installer.FetchReleases(ctx, t)
			if err != nil {
				return err
			}
			if relJSON {
				printJSON(rels)
				return nil
			}
			for _, r := range rels {
				tag := ""
				if r.Cached {
					tag = " [cached]"
				}
				fmt.Printf("v%-10s%s  %s\n", r.Version, tag, r.URL)
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&relJSON, "json", false, "Output JSON")
	return cmd
}

func newSelfUpdateCmd() *cobra.Command {
	var suCheck, suJSON bool
	cmd := &cobra.Command{
		Use:   "self-update",
		Short: "Check or apply Antigravity Turbo binary updates via GitHub Releases",
		RunE: func(cmd *cobra.Command, args []string) error {
			if suCheck {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				res := updater.CheckSelf(ctx)
				if suJSON {
					printJSON(res)
					return nil
				}
				fmt.Printf("Current: v%s | Latest: v%s | Update: %v\n", res.CurrentVersion, res.LatestVersion, res.UpdateAvailable)
				return nil
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()
			res, err := updater.ApplySelf(ctx)
			if err != nil {
				return err
			}
			if suJSON {
				printJSON(res)
				return nil
			}
			fmt.Printf("[OK] Updated Antigravity Turbo to v%s\n", res.LatestVersion)
			return nil
		},
	}
	cmd.Flags().BoolVar(&suCheck, "check", false, "Check only")
	cmd.Flags().BoolVar(&suJSON, "json", false, "Output JSON")
	return cmd
}

func newShortcutCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var scDesktop, scMenu, scRemove bool
	var scExportICO string
	cmd := &cobra.Command{
		Use:   "shortcut",
		Short: "Create or remove Desktop and Start Menu shortcuts",
		RunE: func(cmd *cobra.Command, args []string) error {
			if scExportICO != "" {
				return shortcut.EnsureTurboICO(scExportICO, true)
			}
			changed, err := shortcut.Apply(shortcut.Options{
				Desktop: scDesktop,
				Menu:    scMenu,
				Remove:  scRemove,
				AppDir:  *appDirOv,
				IDEDir:  *ideDirOv,
			})
			if err != nil {
				return err
			}
			for _, p := range changed {
				fmt.Println(p)
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&scDesktop, "desktop", true, "Manage Desktop shortcut")
	cmd.Flags().BoolVar(&scMenu, "menu", true, "Manage Start Menu / Applications shortcut")
	cmd.Flags().BoolVar(&scRemove, "remove", false, "Remove shortcuts instead of creating")
	cmd.Flags().StringVar(&scExportICO, "export-ico", "", "Export embedded Antigravity Turbo .ico icon to path")
	return cmd
}

func appendRelaunchLog(msg string) {
	p := filepath.Join(paths.ConfigDir(), "logs", "daemon.log")
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer f.Close()
	_, _ = fmt.Fprintf(f, "%s [relaunch] %s\n", time.Now().Format("2006/01/02 15:04:05"), msg)
}

func newRelaunchCmd() *cobra.Command {
	var rlPid int
	var rlExec, rlTarget, rlDir string
	cmd := &cobra.Command{
		Use:   "relaunch [--pid N --exec PATH -- [args...]] | [--target app|ide --dir PATH]",
		Short: "Wait for exiting process PID or stop target, then cleanly launch replacement instance",
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(rlTarget) != "" {
				t := "app"
				if strings.EqualFold(strings.TrimSpace(rlTarget), "ide") {
					t = "ide"
				}
				time.Sleep(150 * time.Millisecond)
				if err := proc.RestartTarget(t, rlDir, args); err != nil {
					appendRelaunchLog(fmt.Sprintf("RestartTarget(%s, %s) failed: %v", t, rlDir, err))
					return err
				}
				appendRelaunchLog(fmt.Sprintf("RestartTarget(%s, %s) launched replacement", t, rlDir))
				return nil
			}
			if err := proc.Relaunch(int32(rlPid), rlExec, args); err != nil {
				appendRelaunchLog(fmt.Sprintf("Relaunch(pid=%d, exec=%s) failed: %v", rlPid, rlExec, err))
				return err
			}
			appendRelaunchLog(fmt.Sprintf("Relaunch(pid=%d, exec=%s) launched replacement", rlPid, rlExec))
			return nil
		},
	}
	cmd.Flags().IntVar(&rlPid, "pid", 0, "PID to wait on before spawning")
	cmd.Flags().StringVar(&rlExec, "exec", "", "Executable path to launch")
	cmd.Flags().StringVar(&rlTarget, "target", "", "Target to stop and relaunch in detached mode (app or ide)")
	cmd.Flags().StringVar(&rlDir, "dir", "", "Optional install directory for --target")
	return cmd
}

func newDetachedUpdateCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var duTarget, duMode, duDir, duVer, duURL, duExec string
	var duPid int
	var duForce bool
	cmd := &cobra.Command{
		Use:   "detached-update",
		Short: "Run background self/target update + re-patch after Electron process exits",
		RunE: func(cmd *cobra.Command, args []string) error {
			t := "app"
			if duTarget == "ide" {
				t = "ide"
			}
			if duDir == "" {
				if t == "ide" {
					duDir = paths.DetectIDE(*ideDirOv).Dir
				} else {
					duDir = paths.DetectApp(*appDirOv).Dir
				}
			}
			statusFile := filepath.Join(paths.CacheDir(), fmt.Sprintf("updater_status_%s.json", t))
			writeStatus := func(updating bool, stage, msg, errMsg string, pct int, restartRequired bool) {
				if mkErr := os.MkdirAll(filepath.Dir(statusFile), 0o700); mkErr != nil {
					fmt.Fprintf(os.Stderr, "warning: create status dir: %v\n", mkErr)
					return
				}
				raw, mErr := json.MarshalIndent(map[string]any{
					"updating":        updating,
					"stage":           stage,
					"message":         msg,
					"progress":        pct,
					"error":           errMsg,
					"restartRequired": restartRequired,
					"updatedAt":       time.Now().UTC().Format(time.RFC3339),
				}, "", "  ")
				if mErr != nil {
					return
				}
				if wErr := safefs.WriteFileAtomic(statusFile, append(raw, '\n'), 0o600); wErr != nil {
					fmt.Fprintf(os.Stderr, "warning: write status file: %v\n", wErr)
				}
			}
			waitedPid := false
			waitHostIfNeeded := func() {
				if duPid > 0 && !waitedPid {
					waitedPid = true
					writeStatus(true, "waiting", "Waiting for running "+strings.ToUpper(t)+" process to close...", "", 70, false)
					if !proc.WaitExit(int32(duPid), 20*time.Second) {
						fmt.Fprintf(os.Stderr, "warning: process %d still running after 20s wait\n", duPid)
					}
				}
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
			defer cancel()

			if duMode != "patches" {
				writeStatus(true, "downloading", "Resolving "+strings.ToUpper(t)+" release...", "", 15, false)
				targetArg := duURL
				if targetArg == "" {
					if err := validateCLIInstallVersion(duVer); err != nil {
						writeStatus(false, "error", "", err.Error(), 0, false)
						return err
					}
					targetArg = duVer
				}
				rel, err := installer.ResolveTarget(ctx, t, targetArg, paths.ReadInstalledVersion(t, duDir))
				if err != nil {
					writeStatus(false, "error", "", err.Error(), 0, false)
					return err
				}
				arch, err := installer.Download(ctx, rel, true, func(ph string, pct int, msg string) {
					scaled := 15 + (pct * 55 / 100)
					writeStatus(true, ph, msg, "", scaled, false)
				})
				if err != nil {
					writeStatus(false, "error", "", err.Error(), 0, false)
					return err
				}
				waitHostIfNeeded()
				writeStatus(true, "installing", "Extracting/installing "+rel.Version+"...", "", 72, false)
				if err := installer.InstallPackage(ctx, t, arch, duDir, func(ph string, pct int, msg string) {
					scaled := 72 + (pct * 13 / 100)
					writeStatus(true, ph, msg, "", scaled, false)
				}); err != nil {
					writeStatus(false, "error", "", err.Error(), 0, false)
					return err
				}
			}

			if duMode == "patches" && !duForce {
				writeStatus(true, "checking", "Checking installed "+strings.ToUpper(t)+" patches...", "", 25, false)
				remReg, regErr := updater.FetchRemotePatchRegistry(ctx)
				if regErr != nil {
					fmt.Fprintf(os.Stderr, "warning: fetch remote patch registry: %v\n", regErr)
				}
				_, patched, out, miss, _, _ := patcher.SummarizeTargetPatches(patcher.InspectTargetWithRemote(t, duDir, remReg))
				if patched > 0 && out == 0 && miss == 0 {
					writeStatus(false, "done", fmt.Sprintf("All %s patches are already applied & up to date", strings.ToUpper(t)), "", 100, false)
					if duExec != "" {
						if rErr := proc.Relaunch(0, duExec, nil); rErr != nil {
							writeStatus(false, "error", "", fmt.Sprintf("relaunch failed: %v", rErr), 100, false)
							return rErr
						}
					}
					return nil
				}
			}

			waitHostIfNeeded()
			writeStatus(true, "patching", "Applying Antigravity Turbo patches...", "", 85, false)
			var pErr error
			if t == "ide" {
				_, pErr = patcher.PatchIDE(duDir, nil, true)
			} else {
				_, pErr = patcher.PatchApp(duDir, nil, true)
			}
			if pErr != nil {
				writeStatus(false, "error", "", pErr.Error(), 0, false)
				return pErr
			}
			writeStatus(false, "done", "Update and patches complete — restart "+strings.ToUpper(t)+" to load changes", "", 100, duExec == "")
			if duExec != "" {
				if rErr := proc.Relaunch(0, duExec, nil); rErr != nil {
					writeStatus(false, "error", "", fmt.Sprintf("relaunch failed: %v", rErr), 100, false)
					return rErr
				}
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&duTarget, "target", "app", "app or ide")
	cmd.Flags().StringVar(&duMode, "mode", "full", "full or patches")
	cmd.Flags().StringVar(&duDir, "dir", "", "Install directory")
	cmd.Flags().StringVar(&duVer, "version", "latest", "Target version")
	cmd.Flags().StringVar(&duURL, "url", "", "Custom download URL")
	cmd.Flags().StringVar(&duExec, "exec", "", "Executable to relaunch after update")
	cmd.Flags().IntVar(&duPid, "pid", 0, "PID to wait on")
	cmd.Flags().BoolVar(&duForce, "force", false, "Force re-apply all patches even when up to date")
	return cmd
}
