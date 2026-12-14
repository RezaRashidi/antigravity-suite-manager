package main

import (
	"fmt"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	"github.com/spf13/cobra"
)

func newVersionCmd() *cobra.Command {
	var jsonOut bool
	cmd := &cobra.Command{
		Use:   "version",
		Short: "Show Antigravity Turbo version and embedded patch registry",
		Run: func(cmd *cobra.Command, args []string) {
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
	}
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Output JSON")
	return cmd
}

func newStatusCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var statusJSON bool
	cmd := &cobra.Command{
		Use:   "status",
		Short: "Inspect installed Antigravity App/IDE versions, patches, and network state",
		Run: func(cmd *cobra.Command, args []string) {
			appInfo := paths.DetectApp(*appDirOv)
			ideInfo := paths.DetectIDE(*ideDirOv)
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
	cmd.Flags().BoolVar(&statusJSON, "json", false, "Output JSON")
	return cmd
}

func newPatchCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var patchForce bool
	var patchOnly []string
	cmd := &cobra.Command{
		Use:   "patch [all|app|ide]",
		Short: "Apply Turbo patches to Antigravity App and/or IDE (uses golift.io/asar)",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "all"
			if len(args) > 0 {
				target = strings.ToLower(strings.TrimSpace(args[0]))
			}
			if target != "all" && target != "app" && target != "ide" {
				return fmt.Errorf("unknown patch target %q (expected all, app, or ide)", target)
			}
			updater.EnsureEmbeddedDaemon(paths.ResolveTurboExecutablePath())
			if target == "app" || target == "all" {
				appInfo := paths.DetectApp(*appDirOv)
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
				ideInfo := paths.DetectIDE(*ideDirOv)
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
	cmd.Flags().BoolVarP(&patchForce, "force", "f", false, "Force clean re-patch from .orig backup")
	cmd.Flags().StringSliceVar(&patchOnly, "only", nil, "Comma-separated patch IDs")
	return cmd
}

func newUnpatchCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var unpatchOnly []string
	var purgeData bool
	cmd := &cobra.Command{
		Use:   "unpatch [all|app|ide]",
		Short: "Restore original Antigravity App/IDE files (keeps user data by default; pass --purge-data to delete)",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			target := "all"
			if len(args) > 0 {
				target = strings.ToLower(strings.TrimSpace(args[0]))
			}
			if target != "all" && target != "app" && target != "ide" {
				return fmt.Errorf("unknown unpatch target %q (expected all, app, or ide)", target)
			}
			var purgeSet map[string]bool
			if purgeData {
				purgeSet = map[string]bool{}
			}
			if target == "app" || target == "all" {
				if info := paths.DetectApp(*appDirOv); info.Installed {
					if purgeData {
						for _, id := range patcher.ResolveUnpatchPurgeIDs("app", info.Dir, unpatchOnly) {
							purgeSet[id] = true
						}
					}
					if err := patcher.UnpatchAppOnly(info.Dir, unpatchOnly); err != nil {
						return err
					}
					fmt.Println("[OK] App unpatched:", info.Dir)
				}
			}
			if target == "ide" || target == "all" {
				if info := paths.DetectIDE(*ideDirOv); info.Installed {
					if purgeData {
						for _, id := range patcher.ResolveUnpatchPurgeIDs("ide", info.Dir, unpatchOnly) {
							purgeSet[id] = true
						}
					}
					if err := patcher.UnpatchIDEOnly(info.Dir, unpatchOnly); err != nil {
						return err
					}
					fmt.Println("[OK] IDE unpatched:", info.Dir)
				}
			}
			if purgeData && len(purgeSet) > 0 {
				ids := make([]string, 0, len(purgeSet))
				for id := range purgeSet {
					ids = append(ids, id)
				}
				remApp, remIDE := "", ""
				if target != "all" {
					if target != "app" {
						if appInfo := paths.DetectApp(*appDirOv); appInfo.Installed {
							remApp = appInfo.Dir
						}
					}
					if target != "ide" {
						if ideInfo := paths.DetectIDE(*ideDirOv); ideInfo.Installed {
							remIDE = ideInfo.Dir
						}
					}
				}
				ids = patcher.FilterPurgeIDsForRemainingTargets(ids, remApp, remIDE)
				if len(ids) > 0 {
					n, err := patcher.PurgePatchData(ids)
					if err != nil {
						return err
					}
					fmt.Printf("[OK] Purged %d saved data item(s) for: %s\n", n, strings.Join(ids, ", "))
				}
			}
			return nil
		},
	}
	cmd.Flags().StringSliceVar(&unpatchOnly, "only", nil, "Comma-separated patch IDs to unpatch")
	cmd.Flags().BoolVar(&purgeData, "purge-data", false, "Also delete saved user accounts, keys, and config files owned by unpatched module(s)")
	return cmd
}

func newChecksumsCmd(ideDirOv *string) *cobra.Command {
	var csVerify, csFix, csJSON bool
	cmd := &cobra.Command{
		Use:   "checksums [ide-dir]",
		Short: "Verify or sync Antigravity IDE product.json SHA-256 checksums",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if csVerify && csFix {
				return fmt.Errorf("cannot combine --verify and --fix")
			}
			dir := paths.DetectIDE(*ideDirOv).Dir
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
					if bad > 0 {
						return fmt.Errorf("%d checksum mismatches", bad)
					}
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
	cmd.Flags().BoolVar(&csVerify, "verify", false, "Verify only without modifying product.json")
	cmd.Flags().BoolVar(&csFix, "fix", false, "Fix/sync product.json checksums")
	cmd.Flags().BoolVar(&csJSON, "json", false, "Output JSON")
	return cmd
}
