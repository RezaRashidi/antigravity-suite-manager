package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/fonts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gui"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	"github.com/spf13/cobra"
)

func main() {
	base := strings.ToLower(filepath.Base(os.Args[0]))
	if strings.HasPrefix(base, "go_egress") {
		os.Exit(egress.RunMain(os.Args[1:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "egress" {
		os.Exit(egress.RunMain(os.Args[2:]))
	}
	if len(os.Args) <= 1 || os.Args[1] == "gui" {
		gui.LogEarlyBoot(os.Args)
	}

	// Disable Cobra's Windows explorer.exe mousetrap so double-clicking .exe/.lnk in File Explorer launches the GUI normally.
	cobra.MousetrapHelpText = ""
	cobra.MousetrapDisplayDuration = 0

	root := buildRootCmd()
	if len(os.Args) == 1 {
		os.Args = append(os.Args, "gui")
	}
	if err := root.Execute(); err != nil {
		if len(os.Args) >= 2 && os.Args[1] == "gui" {
			gui.ReportStartupError("Antigravity Turbo Startup Error", err)
		} else {
			fmt.Fprintln(os.Stderr, err)
		}
		os.Exit(1)
	}
}

func printJSON(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func buildRootCmd() *cobra.Command {
	cobra.MousetrapHelpText = ""
	cobra.MousetrapDisplayDuration = 0
	var appDirOv, ideDirOv string
	root := &cobra.Command{
		Use:   "antigravity-turbo",
		Short: "Antigravity Turbo standalone GUI & CLI manager",
	}
	root.PersistentFlags().StringVar(&appDirOv, "app-dir", "", "Override Antigravity App directory")
	root.PersistentFlags().StringVar(&ideDirOv, "ide-dir", "", "Override Antigravity IDE directory")

	// version
	root.AddCommand(&cobra.Command{
		Use:   "version",
		Short: "Show Antigravity Turbo version and embedded patch registry",
		Run: func(cmd *cobra.Command, args []string) {
			jsonOut, _ := cmd.Flags().GetBool("json")
			snap := version.Snapshot()
			if jsonOut {
				printJSON(snap)
				return
			}
			fmt.Printf("Antigravity Turbo v%s (%s %s/%s)\n", snap.Version, snap.GoVersion, snap.OS, snap.Arch)
			for id, p := range snap.Patches {
				fmt.Printf("  %-14s v%s  (%s)\n", id, p.Version, p.Label)
			}
		},
	})
	root.Commands()[len(root.Commands())-1].Flags().Bool("json", false, "Output JSON")

	// gui
	var guiPort int
	var guiNoWindow bool
	guiCmd := &cobra.Command{
		Use:   "gui",
		Short: "Launch standalone Antigravity Turbo native Gio GUI window",
		RunE: func(cmd *cobra.Command, args []string) error {
			if guiNoWindow {
				srv := gui.NewServer(appDirOv, ideDirOv)
				url, httpSrv, err := srv.Start(guiPort)
				if err != nil {
					return err
				}
				defer func() {
					ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
					defer cancel()
					_ = httpSrv.Shutdown(ctx)
				}()
				fmt.Println(url)
				sig := make(chan os.Signal, 1)
				signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
				<-sig
				return nil
			}
			return gui.RunNativeWindow(appDirOv, ideDirOv)
		},
	}
	guiCmd.Flags().IntVar(&guiPort, "port", 0, "Bind port (with --no-window)")
	guiCmd.Flags().BoolVar(&guiNoWindow, "no-window", false, "Serve local JSON HTTP API without GUI window")
	root.AddCommand(guiCmd)

	// status
	var statusJSON bool
	statusCmd := &cobra.Command{
		Use:   "status",
		Short: "Inspect installed Antigravity App/IDE versions, patches, and network state",
		Run: func(cmd *cobra.Command, args []string) {
			appInfo := paths.DetectApp(appDirOv)
			ideInfo := paths.DetectIDE(ideDirOv)
			out := map[string]any{
				"turbo":   version.Snapshot(),
				"app":     appInfo,
				"ide":     ideInfo,
				"patches": map[string]any{"app": patcher.InspectTarget("app", appInfo.Dir), "ide": patcher.InspectTarget("ide", ideInfo.Dir)},
				"net":     netprobe.Discover(),
			}
			if statusJSON {
				printJSON(out)
				return
			}
			fmt.Printf("Turbo: v%s (%s/%s)\n", version.Current(), out["turbo"].(version.Info).OS, out["turbo"].(version.Info).Arch)
			fmt.Printf("App:   installed=%v ver=%s dir=%s\n", appInfo.Installed, appInfo.Version, appInfo.Dir)
			fmt.Printf("IDE:   installed=%v ver=%s dir=%s\n", ideInfo.Installed, ideInfo.Version, ideInfo.Dir)
		},
	}
	statusCmd.Flags().BoolVar(&statusJSON, "json", false, "Output JSON")
	root.AddCommand(statusCmd)

	// patch
	var patchForce bool
	var patchOnly []string
	patchCmd := &cobra.Command{
		Use:   "patch [all|app|ide]",
		Short: "Apply Turbo patches to Antigravity App and/or IDE (uses golift.io/asar)",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "all"
			if len(args) > 0 {
				target = strings.ToLower(args[0])
			}
			if target == "app" || target == "all" {
				appInfo := paths.DetectApp(appDirOv)
				if appInfo.Installed {
					applied, err := patcher.PatchApp(appInfo.Dir, patchOnly, patchForce)
					if err != nil {
						return err
					}
					fmt.Printf("[OK] App patched (%s): %s\n", appInfo.Dir, strings.Join(applied, ", "))
				} else if target == "app" {
					return fmt.Errorf("Antigravity App not found (checked %s)", appInfo.Dir)
				}
			}
			if target == "ide" || target == "all" {
				ideInfo := paths.DetectIDE(ideDirOv)
				if ideInfo.Installed {
					applied, err := patcher.PatchIDE(ideInfo.Dir, patchOnly, patchForce)
					if err != nil {
						return err
					}
					fmt.Printf("[OK] IDE patched (%s): %s\n", ideInfo.Dir, strings.Join(applied, ", "))
				} else if target == "ide" {
					return fmt.Errorf("Antigravity IDE not found (checked %s)", ideInfo.Dir)
				}
			}
			return nil
		},
	}
	patchCmd.Flags().BoolVarP(&patchForce, "force", "f", false, "Force clean re-patch from .orig backup")
	patchCmd.Flags().StringSliceVar(&patchOnly, "only", nil, "Comma-separated patch IDs")
	root.AddCommand(patchCmd)

	// unpatch
	var unpatchOnly []string
	unpatchCmd := &cobra.Command{
		Use:   "unpatch [all|app|ide]",
		Short: "Restore original Antigravity App/IDE files (all or specific --only patch IDs)",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "all"
			if len(args) > 0 {
				target = strings.ToLower(args[0])
			}
			if target == "app" || target == "all" {
				if info := paths.DetectApp(appDirOv); info.Installed {
					if err := patcher.UnpatchAppOnly(info.Dir, unpatchOnly); err != nil {
						return err
					}
					fmt.Println("[OK] App unpatched:", info.Dir)
				}
			}
			if target == "ide" || target == "all" {
				if info := paths.DetectIDE(ideDirOv); info.Installed {
					if err := patcher.UnpatchIDEOnly(info.Dir, unpatchOnly); err != nil {
						return err
					}
					fmt.Println("[OK] IDE unpatched:", info.Dir)
				}
			}
			return nil
		},
	}
	unpatchCmd.Flags().StringSliceVar(&unpatchOnly, "only", nil, "Comma-separated patch IDs to unpatch")
	root.AddCommand(unpatchCmd)

	// install
	var instVer, instURL string
	var instForce, instSkipPatch bool
	instCmd := &cobra.Command{
		Use:   "install [all|app|ide]",
		Short: "Download, install/downgrade, shortcut, and patch Antigravity App/IDE",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "all"
			if len(args) > 0 {
				target = strings.ToLower(args[0])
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
			if target == "app" || target == "all" {
				if err := runOne("app", paths.DetectApp(appDirOv).Dir); err != nil {
					return err
				}
			}
			if target == "ide" || target == "all" {
				if err := runOne("ide", paths.DetectIDE(ideDirOv).Dir); err != nil {
					return err
				}
			}
			_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, AppDir: appDirOv, IDEDir: ideDirOv})
			return nil
		},
	}
	instCmd.Flags().StringVar(&instVer, "version", "latest", "Target version (latest, prev, or X.Y.Z)")
	instCmd.Flags().StringVar(&instURL, "url", "", "Direct download URL override")
	instCmd.Flags().BoolVarP(&instForce, "force", "f", false, "Force re-download")
	instCmd.Flags().BoolVar(&instSkipPatch, "skip-patch", false, "Install without applying patches")
	root.AddCommand(instCmd)

	// releases
	var relJSON bool
	relCmd := &cobra.Command{
		Use:   "releases [app|ide]",
		Short: "List upstream Antigravity releases and local cache hits",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			t := "app"
			if len(args) > 0 {
				t = args[0]
			}
			rels, err := installer.FetchReleases(context.Background(), t)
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
	relCmd.Flags().BoolVar(&relJSON, "json", false, "Output JSON")
	root.AddCommand(relCmd)

	// checksums
	var csVerify, csJSON bool
	csCmd := &cobra.Command{
		Use:   "checksums [ide-dir]",
		Short: "Verify or sync Antigravity IDE product.json SHA-256 checksums",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			dir := paths.DetectIDE(ideDirOv).Dir
			if len(args) > 0 {
				dir = args[0]
			}
			if csVerify {
				res, err := checksums.Verify(dir)
				if err != nil {
					return err
				}
				bad := 0
				for _, r := range res {
					if !r.Match {
						bad++
						if !csJSON {
							fmt.Printf("[MISMATCH] %s\n", r.File)
						}
					}
				}
				if csJSON {
					printJSON(map[string]any{"ok": bad == 0, "total": len(res), "mismatched": bad, "results": res})
					return nil
				}
				if bad > 0 {
					return fmt.Errorf("%d checksum mismatches", bad)
				}
				fmt.Printf("[OK] All %d/%d checksums valid.\n", len(res), len(res))
				return nil
			}
			u, tot, err := checksums.Sync(dir, false)
			if err != nil {
				return err
			}
			summary := checksums.FormatSyncSummary(u, tot)
			if csJSON {
				printJSON(map[string]any{"ok": true, "updated": u, "total": tot, "summary": summary, "dir": dir})
				return nil
			}
			fmt.Printf("[OK] %s (%s)\n", summary, dir)
			return nil
		},
	}
	csCmd.Flags().BoolVar(&csVerify, "verify", false, "Verify only without modifying product.json")
	csCmd.Flags().BoolVar(&csJSON, "json", false, "Output JSON")
	root.AddCommand(csCmd)

	// self-update
	var suCheck, suJSON bool
	suCmd := &cobra.Command{
		Use:   "self-update",
		Short: "Check or apply Antigravity Turbo binary updates via GitHub Releases",
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := context.Background()
			if suCheck {
				res := updater.CheckSelf(ctx)
				if suJSON {
					printJSON(res)
					return nil
				}
				fmt.Printf("Current: v%s | Latest: v%s | Update: %v\n", res.CurrentVersion, res.LatestVersion, res.UpdateAvailable)
				return nil
			}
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
	suCmd.Flags().BoolVar(&suCheck, "check", false, "Check only")
	suCmd.Flags().BoolVar(&suJSON, "json", false, "Output JSON")
	root.AddCommand(suCmd)

	// shortcut
	var scDesktop, scMenu, scRemove bool
	var scExportICO string
	scCmd := &cobra.Command{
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
				AppDir:  appDirOv,
				IDEDir:  ideDirOv,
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
	scCmd.Flags().BoolVar(&scDesktop, "desktop", true, "Manage Desktop shortcut")
	scCmd.Flags().BoolVar(&scMenu, "menu", true, "Manage Start Menu / Applications shortcut")
	scCmd.Flags().BoolVar(&scRemove, "remove", false, "Remove shortcuts instead of creating")
	scCmd.Flags().StringVar(&scExportICO, "export-ico", "", "Export embedded Antigravity Turbo .ico icon to path")
	root.AddCommand(scCmd)

	// fonts
	var fontsJSON bool
	fontsCmd := &cobra.Command{
		Use:   "fonts",
		Short: "Enumerate system fonts (Windows Registry / Linux fontconfig)",
		Run: func(cmd *cobra.Command, args []string) {
			res := fonts.List()
			if fontsJSON {
				printJSON(res)
				return
			}
			fmt.Printf("All=%d FA=%d EN=%d Code=%d\n", len(res.All), len(res.FA), len(res.EN), len(res.Code))
		},
	}
	fontsCmd.Flags().BoolVar(&fontsJSON, "json", false, "Output JSON")
	root.AddCommand(fontsCmd)

	// net-probe
	var npJSON bool
	npCmd := &cobra.Command{
		Use:   "net-probe",
		Short: "Detect OS proxy settings, local proxy ports, and active TUN interfaces",
		Run: func(cmd *cobra.Command, args []string) {
			rep := netprobe.Discover()
			if npJSON {
				printJSON(rep)
				return
			}
			fmt.Printf("TUN=%v %v | Candidates=%d\n", rep.TunActive, rep.TunNames, len(rep.Candidates))
			for _, c := range rep.Candidates {
				fmt.Printf("  %s -> %s (%s)\n", c.Label, c.URL, c.Source)
			}
		},
	}
	npCmd.Flags().BoolVar(&npJSON, "json", false, "Output JSON")
	root.AddCommand(npCmd)

	// relaunch
	var rlPid int
	var rlExec string
	rlCmd := &cobra.Command{
		Use:   "relaunch --pid N --exec PATH -- [args...]",
		Short: "Wait for exiting process PID and cleanly launch replacement instance",
		RunE: func(cmd *cobra.Command, args []string) error {
			return proc.Relaunch(int32(rlPid), rlExec, args)
		},
	}
	rlCmd.Flags().IntVar(&rlPid, "pid", 0, "PID to wait on before spawning")
	rlCmd.Flags().StringVar(&rlExec, "exec", "", "Executable path to launch")
	root.AddCommand(rlCmd)

	// detached-update
	var duTarget, duMode, duDir, duVer, duURL, duExec string
	var duPid int
	var duForce bool
	duCmd := &cobra.Command{
		Use:   "detached-update",
		Short: "Run background self/target update + re-patch after Electron process exits",
		RunE: func(cmd *cobra.Command, args []string) error {
			t := "app"
			if duTarget == "ide" {
				t = "ide"
			}
			if duPid > 0 {
				proc.WaitExit(int32(duPid), 20*time.Second)
			}
			if duDir == "" {
				if t == "ide" {
					duDir = paths.DetectIDE(ideDirOv).Dir
				} else {
					duDir = paths.DetectApp(appDirOv).Dir
				}
			}
			statusFile := filepath.Join(paths.CacheDir(), fmt.Sprintf("updater_status_%s.json", t))
			writeStatus := func(updating bool, stage, msg, errMsg string, pct int) {
				_ = os.MkdirAll(filepath.Dir(statusFile), 0o755)
				raw, _ := json.MarshalIndent(map[string]any{
					"updating":  updating,
					"stage":     stage,
					"message":   msg,
					"progress":  pct,
					"error":     errMsg,
					"updatedAt": time.Now().UTC().Format(time.RFC3339),
				}, "", "  ")
				_ = os.WriteFile(statusFile, raw, 0o644)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
			defer cancel()

			if duMode != "patches" {
				writeStatus(true, "downloading", "Resolving "+strings.ToUpper(t)+" release...", "", 15)
				targetArg := duURL
				if targetArg == "" {
					targetArg = duVer
				}
				rel, err := installer.ResolveTarget(ctx, t, targetArg, paths.ReadInstalledVersion(t, duDir))
				if err != nil {
					writeStatus(false, "error", "", err.Error(), 0)
					return err
				}
				arch, err := installer.Download(ctx, rel, true, func(ph string, pct int, msg string) {
					scaled := 15 + (pct * 55 / 100)
					writeStatus(true, ph, msg, "", scaled)
				})
				if err != nil {
					writeStatus(false, "error", "", err.Error(), 0)
					return err
				}
				writeStatus(true, "installing", "Extracting/installing "+rel.Version+"...", "", 72)
				if err := installer.InstallPackage(ctx, t, arch, duDir, func(ph string, pct int, msg string) {
					scaled := 72 + (pct * 13 / 100)
					writeStatus(true, ph, msg, "", scaled)
				}); err != nil {
					writeStatus(false, "error", "", err.Error(), 0)
					return err
				}
			}

			if duMode == "patches" && !duForce {
				writeStatus(true, "checking", "Checking installed "+strings.ToUpper(t)+" patches...", "", 25)
				remReg, _ := updater.FetchRemotePatchRegistry(ctx)
				_, patched, out, miss, _, _ := patcher.SummarizeTargetPatches(patcher.InspectTargetWithRemote(t, duDir, remReg))
				if patched > 0 && out == 0 && miss == 0 {
					writeStatus(false, "done", fmt.Sprintf("All %s patches are already applied & up to date", strings.ToUpper(t)), "", 100)
					if duExec != "" {
						_ = proc.Relaunch(0, duExec, nil)
					}
					return nil
				}
			}

			writeStatus(true, "patching", "Applying Antigravity Turbo patches...", "", 85)
			var pErr error
			if t == "ide" {
				_, pErr = patcher.PatchIDE(duDir, nil, true)
			} else {
				_, pErr = patcher.PatchApp(duDir, nil, true)
			}
			if pErr != nil {
				writeStatus(false, "error", "", pErr.Error(), 0)
				return pErr
			}
			writeStatus(false, "done", "Update and patches complete", "", 100)
			if duExec != "" {
				_ = proc.Relaunch(0, duExec, nil)
			}
			return nil
		},
	}
	duCmd.Flags().StringVar(&duTarget, "target", "app", "app or ide")
	duCmd.Flags().StringVar(&duMode, "mode", "full", "full or patches")
	duCmd.Flags().StringVar(&duDir, "dir", "", "Install directory")
	duCmd.Flags().StringVar(&duVer, "version", "latest", "Target version")
	duCmd.Flags().StringVar(&duURL, "url", "", "Custom download URL")
	duCmd.Flags().StringVar(&duExec, "exec", "", "Executable to relaunch after update")
	duCmd.Flags().IntVar(&duPid, "pid", 0, "PID to wait on")
	duCmd.Flags().BoolVar(&duForce, "force", false, "Force re-apply all patches even when up to date")
	root.AddCommand(duCmd)

	// logs
	var logErrID string
	var logLimit int
	var logJSON bool
	logsCmd := &cobra.Command{
		Use:   "logs",
		Short: "Query Error IDs and structured error/traffic logs",
		Run: func(cmd *cobra.Command, args []string) {
			recs := gui.QueryErrorRecords(logErrID, logLimit)
			if logJSON {
				printJSON(recs)
				return
			}
			if len(recs) == 0 {
				fmt.Println("No matching error records found.")
				return
			}
			for _, r := range recs {
				acct := r.Account
				if r.RequestedAccount != "" && r.ActualAccount != "" && r.RequestedAccount != r.ActualAccount {
					acct = r.RequestedAccount + " -> " + r.ActualAccount
				}
				fmt.Printf("%s | HTTP %d | %s | [%s] | %s\n", r.ErrorID, r.StatusCode, r.Model, acct, r.Error)
			}
		},
	}
	logsCmd.Flags().StringVar(&logErrID, "error-id", "", "Filter by Error ID (ERR-YYYYMMDD-XXXXXX) or search term")
	logsCmd.Flags().IntVar(&logLimit, "limit", 30, "Maximum entries to display")
	logsCmd.Flags().BoolVar(&logJSON, "json", false, "Output JSON")
	root.AddCommand(logsCmd)

	// features
	var featJSON bool
	featCmd := &cobra.Command{
		Use:   "features",
		Short: "List all CLI/Control-Center settings with OS platform compatibility",
		Run: func(cmd *cobra.Command, args []string) {
			list := features.Catalog()
			if featJSON {
				printJSON(list)
				return
			}
			for _, f := range list {
				fmt.Printf("%-20s | %-18s | supported=%v | %s\n", f.ID, features.FormatPlatforms(f.Platforms), f.SupportedOnCurrentOS, f.Label)
			}
		},
	}
	featCmd.Flags().BoolVar(&featJSON, "json", false, "Output JSON")
	root.AddCommand(featCmd)

	// backups
	var bkCat, bkLabel string
	var bkJSON bool
	bkCmd := &cobra.Command{
		Use:   "backups [list|create|restore] [path]",
		Short: "Manage backups cleanly in Pure Go (all, app, ide, history, suite)",
		RunE: func(cmd *cobra.Command, args []string) error {
			sub := "list"
			if len(args) > 0 {
				sub = strings.ToLower(args[0])
			}
			switch sub {
			case "list":
				items, err := backups.List()
				if err != nil {
					return err
				}
				if bkJSON {
					printJSON(map[string]any{"ok": true, "backups": items})
					return nil
				}
				if len(items) == 0 {
					fmt.Printf("No backups found in %s\n", backups.RootDir())
					return nil
				}
				for _, it := range items {
					fmt.Printf("[%s] %-42s %8d bytes  %s\n", it.Category, it.Name, it.Size, it.ModTime)
				}
				return nil
			case "create":
				entry, err := backups.Create(bkCat, bkLabel)
				if err != nil {
					return err
				}
				if bkJSON {
					printJSON(map[string]any{"ok": true, "backup": entry})
					return nil
				}
				fmt.Printf("[OK] Created backup: %s\n", entry.Path)
				return nil
			case "restore":
				if len(args) < 2 {
					return fmt.Errorf("backup archive path required")
				}
				n, err := backups.Restore(args[1])
				if err != nil {
					return err
				}
				if bkJSON {
					printJSON(map[string]any{"ok": true, "restored": n, "path": args[1]})
					return nil
				}
				fmt.Printf("[OK] Restored %d file(s) from %s\n", n, args[1])
				return nil
			default:
				return fmt.Errorf("unknown backups subcommand: %s", sub)
			}
		},
	}
	bkCmd.Flags().StringVar(&bkCat, "category", "all", "Backup category (all|app|ide|history|suite)")
	bkCmd.Flags().StringVar(&bkLabel, "label", "manual", "Backup label")
	bkCmd.Flags().BoolVar(&bkJSON, "json", false, "Output JSON")
	root.AddCommand(bkCmd)

	// accounts
	var accJSON bool
	accCmd := &cobra.Command{
		Use:   "accounts [list|set-primary|set-active|remove] [email]",
		Short: "Inspect and configure multi-account quotas, primary, and active bindings",
		RunE: func(cmd *cobra.Command, args []string) error {
			sub := "list"
			if len(args) > 0 {
				sub = strings.ToLower(args[0])
			}
			switch sub {
			case "list":
				snap := accounts.LoadSnapshot()
				if accJSON {
					printJSON(snap)
					return nil
				}
				fmt.Printf("Active Default: %s (router_online=%v)\n", snap.ActiveDefault, snap.RouterOnline)
				for _, a := range snap.Accounts {
					fmt.Printf("  %s | primary=%v | status=%s | models=%d\n", a.Email, a.IsPrimary, a.LicenseStatus, a.ModelCount)
				}
				return nil
			case "set-primary":
				if len(args) < 2 {
					return fmt.Errorf("email required")
				}
				return accounts.SetPrimary(args[1])
			case "set-active":
				if len(args) < 2 {
					return fmt.Errorf("email required")
				}
				return accounts.SetActive(args[1])
			case "remove":
				if len(args) < 2 {
					return fmt.Errorf("email required")
				}
				return accounts.Remove(args[1])
			default:
				return fmt.Errorf("unknown accounts subcommand: %s", sub)
			}
		},
	}
	accCmd.Flags().BoolVar(&accJSON, "json", false, "Output JSON")
	root.AddCommand(accCmd)
	_ = strconv.IntSize

	return root
}
