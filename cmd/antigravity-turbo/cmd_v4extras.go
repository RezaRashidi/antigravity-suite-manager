package main

import (
	"fmt"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/instances"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
	"github.com/spf13/cobra"
)

func newInstancesCmd() *cobra.Command {
	var instKind string
	var instYes, instJSON bool
	cmd := &cobra.Command{
		Use:   "instances [list|create|remove|set-history|set-skills|set-accounts] ...",
		Short: "Create, list, isolate, or remove Antigravity App/IDE profile instances",
		RunE: func(cmd *cobra.Command, args []string) error {
			sub := "list"
			if len(args) > 0 {
				sub = strings.ToLower(strings.TrimSpace(args[0]))
			}
			switch sub {
			case "list":
				list, err := instances.List()
				if err != nil {
					return err
				}
				if instJSON {
					printJSON(map[string]any{"ok": true, "instances": list})
					return nil
				}
				if len(list) == 0 {
					fmt.Println("No custom instances found.")
					return nil
				}
				for _, it := range list {
					fmt.Printf("%-12s | %-3s | hist=%-8s | skills=%-8s | accts=%-8s | %s\n",
						it.ID, strings.ToUpper(it.Kind), it.HistoryMode, it.SkillsMode, it.AccountsMode, it.ProfileDir)
				}
				return nil
			case "create":
				if len(args) < 3 {
					return fmt.Errorf("usage: instances create <app|ide> <name> [shared|isolated]")
				}
				histMode := "shared"
				if len(args) >= 4 && strings.TrimSpace(args[3]) != "" {
					histMode = args[3]
				}
				inst, err := instances.Create(args[1], args[2], histMode)
				if err != nil {
					return err
				}
				if instJSON {
					printJSON(map[string]any{"ok": true, "instance": inst})
					return nil
				}
				fmt.Printf("[OK] Created %s instance %s (%s)\n", strings.ToUpper(inst.Kind), inst.ID, inst.ProfileDir)
				return nil
			case "remove":
				if len(args) < 2 {
					return fmt.Errorf("usage: instances remove <id>")
				}
				var err error
				if strings.TrimSpace(instKind) != "" {
					err = instances.RemoveKind(instKind, args[1])
				} else {
					err = instances.Remove(args[1])
				}
				if err != nil {
					return err
				}
				if instJSON {
					printJSON(map[string]any{"ok": true, "removed": args[1]})
					return nil
				}
				fmt.Printf("[OK] Removed instance %s\n", args[1])
				return nil
			case "set-history":
				if len(args) < 3 {
					return fmt.Errorf("usage: instances set-history <id> <shared|isolated>")
				}
				if err := instances.SetHistoryMode(args[1], args[2]); err != nil {
					return err
				}
				if instJSON {
					printJSON(map[string]any{"ok": true, "id": args[1], "historyMode": args[2]})
					return nil
				}
				fmt.Printf("[OK] Set %s history mode to %s\n", args[1], args[2])
				return nil
			case "set-skills":
				if len(args) < 3 {
					return fmt.Errorf("usage: instances set-skills <id> <shared|isolated>")
				}
				if err := instances.SetSkillsMode(args[1], args[2]); err != nil {
					return err
				}
				if instJSON {
					printJSON(map[string]any{"ok": true, "id": args[1], "skillsMode": args[2]})
					return nil
				}
				fmt.Printf("[OK] Set %s skills mode to %s\n", args[1], args[2])
				return nil
			case "set-accounts":
				if len(args) < 3 {
					return fmt.Errorf("usage: instances set-accounts <id> <shared|isolated>")
				}
				if err := instances.SetAccountsMode(args[1], args[2]); err != nil {
					return err
				}
				if instJSON {
					printJSON(map[string]any{"ok": true, "id": args[1], "accountsMode": args[2]})
					return nil
				}
				fmt.Printf("[OK] Set %s accounts mode to %s\n", args[1], args[2])
				return nil
			default:
				return fmt.Errorf("unknown instances subcommand %q", sub)
			}
		},
	}
	cmd.Flags().StringVar(&instKind, "kind", "", "Target instance kind (app|ide) when removing")
	cmd.Flags().BoolVar(&instYes, "yes", false, "Confirm instance removal non-interactively")
	cmd.Flags().BoolVar(&instJSON, "json", false, "Output JSON")
	return cmd
}

func newDetectCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var detectJSON bool
	cmd := &cobra.Command{
		Use:   "detect",
		Short: "Detect installed Antigravity App and IDE paths and versions",
		Run: func(cmd *cobra.Command, args []string) {
			appInfo := paths.DetectApp(*appDirOv)
			ideInfo := paths.DetectIDE(*ideDirOv)
			if detectJSON {
				printJSON(map[string]any{"ok": true, "app": appInfo, "ide": ideInfo})
				return
			}
			fmt.Printf("App: installed=%v version=%s dir=%s exe=%s\n", appInfo.Installed, appInfo.Version, appInfo.Dir, appInfo.Executable)
			fmt.Printf("IDE: installed=%v version=%s dir=%s exe=%s\n", ideInfo.Installed, ideInfo.Version, ideInfo.Dir, ideInfo.Executable)
		},
	}
	cmd.Flags().BoolVar(&detectJSON, "json", false, "Output JSON")
	return cmd
}

func newUsageCmd() *cobra.Command {
	var rng, acc, fromStr, toStr string
	var usageJSON bool
	cmd := &cobra.Command{
		Use:   "usage",
		Short: "Show token usage and cost summary across transcripts and live proxy turns",
		Run: func(cmd *cobra.Command, args []string) {
			st := usage.NewStore()
			dash := st.Dashboard(rng, acc, fromStr, toStr)
			if usageJSON {
				printJSON(dash)
				return
			}
			tot, _ := dash["totals"].(map[string]any)
			fmt.Printf("Usage (%s | account=%s): calls=%v totalTokens=%v costUsd=%v\n",
				rng, acc, tot["calls"], tot["totalTokens"], tot["costUsd"])
		},
	}
	cmd.Flags().StringVar(&rng, "range", "7d", "Range (today|yesterday|48h|7d|30d|all|custom)")
	cmd.Flags().StringVar(&acc, "account", "all", "Filter by account email or 'all'")
	cmd.Flags().StringVar(&fromStr, "from", "", "Start date (YYYY-MM-DD) for custom range")
	cmd.Flags().StringVar(&toStr, "to", "", "End date (YYYY-MM-DD) for custom range")
	cmd.Flags().BoolVar(&usageJSON, "json", false, "Output JSON")
	return cmd
}

func newCleanDataCmd() *cobra.Command {
	var cleanYes, cleanJSON bool
	cmd := &cobra.Command{
		Use:   "clean-data <app|ide|history|cache|all>",
		Short: "Safely clean Antigravity cache, history, or downloaded installer archives",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			scope := strings.ToLower(strings.TrimSpace(args[0]))
			if !cleanYes {
				return fmt.Errorf("pass --yes to confirm cleaning %s data", scope)
			}
			var count int
			var err error
			if scope == "cache" {
				count, err = backups.CleanCache()
			} else {
				count, err = backups.CleanData(scope)
			}
			if err != nil {
				return err
			}
			if cleanJSON {
				printJSON(map[string]any{"ok": true, "scope": scope, "removed": count})
				return nil
			}
			fmt.Printf("[OK] Cleaned %d target(s) for scope %s\n", count, scope)
			return nil
		},
	}
	cmd.Flags().BoolVar(&cleanYes, "yes", false, "Confirm destructive cleanup")
	cmd.Flags().BoolVar(&cleanJSON, "json", false, "Output JSON")
	return cmd
}

func newModelsCmd() *cobra.Command {
	var modelsJSON bool
	cmd := &cobra.Command{
		Use:   "models [list]",
		Short: "List configured accounts and their available/discovered models",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sub := "list"
			if len(args) > 0 {
				sub = strings.ToLower(strings.TrimSpace(args[0]))
			}
			if sub != "list" {
				return fmt.Errorf("unknown models subcommand %q (expected list)", sub)
			}
			snap := accounts.LoadSnapshot()
			type modelAcct struct {
				Email    string   `json:"email"`
				Provider string   `json:"provider"`
				Models   []string `json:"models"`
			}
			var out []modelAcct
			for _, a := range snap.Accounts {
				var mods []string
				seen := map[string]bool{}
				for _, m := range a.AvailableModelIDs {
					if m != "" && !seen[m] {
						seen[m] = true
						mods = append(mods, m)
					}
				}
				for _, m := range a.AvailableModels {
					if m != "" && !seen[m] {
						seen[m] = true
						mods = append(mods, m)
					}
				}
				for _, dm := range a.DiscoveredModels {
					if dm.Enabled && dm.ID != "" && !seen[dm.ID] {
						seen[dm.ID] = true
						mods = append(mods, dm.ID)
					}
				}
				out = append(out, modelAcct{Email: a.Email, Provider: a.Provider, Models: mods})
			}
			if modelsJSON {
				printJSON(map[string]any{"ok": true, "accounts": out})
				return nil
			}
			if len(out) == 0 {
				fmt.Println("No accounts or models configured.")
				return nil
			}
			for _, item := range out {
				fmt.Printf("%s (%s): %d model(s)\n", item.Email, item.Provider, len(item.Models))
				for _, m := range item.Models {
					fmt.Printf("  - %s\n", m)
				}
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&modelsJSON, "json", false, "Output JSON")
	return cmd
}
