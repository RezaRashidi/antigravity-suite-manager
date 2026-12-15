package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/fonts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gui"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/spf13/cobra"
)

func newGuiCmd(appDirOv, ideDirOv *string) *cobra.Command {
	var guiPort int
	var guiNoWindow bool
	cmd := &cobra.Command{
		Use:   "gui",
		Short: "Launch standalone Antigravity Turbo native Gio GUI window",
		RunE: func(cmd *cobra.Command, args []string) error {
			if guiNoWindow {
				srv := gui.NewServer(*appDirOv, *ideDirOv)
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
			return gui.RunNativeWindow(*appDirOv, *ideDirOv)
		},
	}
	cmd.Flags().IntVar(&guiPort, "port", 0, "Bind port (with --no-window)")
	cmd.Flags().BoolVar(&guiNoWindow, "no-window", false, "Serve local JSON HTTP API without GUI window")
	return cmd
}

func newFontsCmd() *cobra.Command {
	var fontsJSON bool
	cmd := &cobra.Command{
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
	cmd.Flags().BoolVar(&fontsJSON, "json", false, "Output JSON")
	return cmd
}

func newNetProbeCmd() *cobra.Command {
	var npJSON bool
	cmd := &cobra.Command{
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
	cmd.Flags().BoolVar(&npJSON, "json", false, "Output JSON")
	return cmd
}

func newLogsCmd() *cobra.Command {
	var logErrID, logTarget, logCat string
	var logLimit int
	var logJSON, logLS, logDaemon bool
	cmd := &cobra.Command{
		Use:   "logs",
		Short: "Query Error IDs, structured errors (200MB/7d), daemon log, and App/IDE language_server logs",
		Run: func(cmd *cobra.Command, args []string) {
			if logDaemon || logLS || logTarget != "" {
				tgt := logTarget
				if logDaemon {
					tgt = "daemon"
				}
				lines := errlog.ReadTailAppLogs(tgt, logErrID, logLimit)
				if logJSON {
					printJSON(lines)
					return
				}
				if len(lines) == 0 {
					fmt.Println("No matching log entries found.")
					return
				}
				for _, sec := range lines {
					fmt.Println(sec)
				}
				return
			}
			recs := errlog.ReadRecentFiltered(errlog.QueryOptions{
				Search:   logErrID,
				Category: logCat,
				Limit:    logLimit,
			})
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
				fmt.Printf("%s | %s | HTTP %d | %s | [%s] | %s\n", r.ErrorID, r.Category, r.StatusCode, r.Model, acct, r.Error)
			}
		},
	}
	cmd.Flags().StringVar(&logErrID, "error-id", "", "Filter by Error ID (ERR-YYYYMMDD-XXXXXX) or search term")
	cmd.Flags().StringVar(&logCat, "category", "", "Filter by structured category (e.g. routing_decision, oauth_flow, stall, http_error)")
	cmd.Flags().IntVar(&logLimit, "limit", 30, "Maximum entries or lines to display")
	cmd.Flags().BoolVar(&logJSON, "json", false, "Output JSON")
	cmd.Flags().BoolVar(&logLS, "ls", false, "Include App/IDE language_server.log and main.log")
	cmd.Flags().BoolVar(&logDaemon, "daemon", false, "Read Turbo daemon rotating daemon.log tail")
	cmd.Flags().StringVar(&logTarget, "target", "", "Filter App/IDE logs by target (app|ide|daemon)")
	return cmd
}

func newFeaturesCmd() *cobra.Command {
	var featJSON bool
	cmd := &cobra.Command{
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
	cmd.Flags().BoolVar(&featJSON, "json", false, "Output JSON")
	return cmd
}

func newBackupsCmd() *cobra.Command {
	var bkCat, bkLabel string
	var bkJSON bool
	cmd := &cobra.Command{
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
	cmd.Flags().StringVar(&bkCat, "category", "all", "Backup category (all|app|ide|history|suite)")
	cmd.Flags().StringVar(&bkLabel, "label", "manual", "Backup label")
	cmd.Flags().BoolVar(&bkJSON, "json", false, "Output JSON")
	return cmd
}

func newAccountsCmd() *cobra.Command {
	var accJSON, accPaid bool
	var accLabel, accBaseURL string
	cmd := &cobra.Command{
		Use:   "accounts [list|set-primary|set-active|remove|add-gemini-key|add-openai-key|login-codex|import-codex] [arg]",
		Short: "Inspect and configure multi-account quotas, providers, primary, and active bindings",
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
					fmt.Printf("  %s | provider=%s | primary=%v | status=%s | models=%d\n", a.Email, a.Provider, a.IsPrimary, a.LicenseStatus, a.ModelCount)
				}
				return nil
			case "set-primary":
				if len(args) < 2 {
					return fmt.Errorf("email or account ID required")
				}
				if err := accounts.SetPrimary(args[1]); err != nil {
					return err
				}
				if accJSON {
					printJSON(map[string]any{"ok": true, "primary": args[1]})
					return nil
				}
				fmt.Printf("[OK] Primary account set to %s\n", args[1])
				return nil
			case "set-active":
				if len(args) < 2 {
					return fmt.Errorf("email or account ID required")
				}
				if err := accounts.SetActive(args[1]); err != nil {
					return err
				}
				if accJSON {
					printJSON(map[string]any{"ok": true, "active": args[1]})
					return nil
				}
				fmt.Printf("[OK] Active account set to %s\n", args[1])
				return nil
			case "remove":
				if len(args) < 2 {
					return fmt.Errorf("email or account ID required")
				}
				if err := accounts.Remove(args[1]); err != nil {
					return err
				}
				if accJSON {
					printJSON(map[string]any{"ok": true, "removed": args[1]})
					return nil
				}
				fmt.Printf("[OK] Removed account %s\n", args[1])
				return nil
			case "add-gemini-key", "add-openai-key":
				if len(args) < 2 {
					return fmt.Errorf("API key required")
				}
				prov := "gemini_api_key"
				if sub == "add-openai-key" {
					prov = "openai_api_key"
				}
				saved, err := accounts.SaveProviderAccount(prov, accLabel, args[1], accBaseURL, accPaid)
				if err != nil {
					return err
				}
				if accJSON {
					printJSON(map[string]any{"ok": true, "account": saved})
					return nil
				}
				fmt.Printf("[OK] Saved %s as %s\n", prov, saved.Email)
				return nil
			case "login-codex":
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
				defer cancel()
				saved, err := accounts.StartCodexOAuthLogin(ctx, accounts.CodexOAuthOptions{
					Label:    accLabel,
					Timeout:  5 * time.Minute,
					Activate: true,
				})
				if err != nil {
					return err
				}
				if accJSON {
					printJSON(map[string]any{"ok": true, "account": saved})
					return nil
				}
				fmt.Printf("[OK] Signed in Codex account: %s\n", saved.Email)
				return nil
			case "import-codex":
				saved, err := accounts.ImportCodexCLIAuth()
				if err != nil {
					return err
				}
				if accJSON {
					printJSON(map[string]any{"ok": true, "account": saved})
					return nil
				}
				fmt.Printf("[OK] Imported Codex account: %s\n", saved.Email)
				return nil
			default:
				return fmt.Errorf("unknown accounts subcommand: %s", sub)
			}
		},
	}
	cmd.Flags().BoolVar(&accJSON, "json", false, "Output JSON")
	cmd.Flags().BoolVar(&accPaid, "paid", false, "Mark key as metered/paid (excluded from free failover)")
	cmd.Flags().StringVar(&accLabel, "label", "", "Account label")
	cmd.Flags().StringVar(&accBaseURL, "base-url", "", "Optional custom base URL")
	return cmd
}

func newApiKeyCmd() *cobra.Command {
	var apiKeyJSON bool
	cmd := &cobra.Command{
		Use:   "api-key [status|set|clear] [key]",
		Short: "Inspect or configure Native Antigravity Language Server Gemini BYOK key",
		RunE: func(cmd *cobra.Command, args []string) error {
			sub := "status"
			if len(args) > 0 {
				sub = strings.ToLower(args[0])
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			switch sub {
			case "status":
				st, err := accounts.GetNativeGeminiApiKeyStatus(ctx)
				if err != nil {
					return err
				}
				if apiKeyJSON {
					printJSON(st)
					return nil
				}
				fmt.Printf("Supported=%v HasSavedKey=%v Active=%v Suffix=%s\n", st.Supported, st.HasSavedKey, st.Active, st.SavedKeySuffix)
				return nil
			case "set":
				if len(args) < 2 {
					return fmt.Errorf("Gemini API key required")
				}
				if err := accounts.SetNativeGeminiApiKey(ctx, args[1]); err != nil {
					return err
				}
				if apiKeyJSON {
					printJSON(map[string]any{"ok": true})
					return nil
				}
				fmt.Println("[OK] Native Gemini API key updated on running Language Server (restart LS/chat session to switch mode)")
				return nil
			case "clear":
				if err := accounts.SetNativeGeminiApiKey(ctx, ""); err != nil {
					return err
				}
				if apiKeyJSON {
					printJSON(map[string]any{"ok": true})
					return nil
				}
				fmt.Println("[OK] Native Gemini API key cleared")
				return nil
			default:
				return fmt.Errorf("unknown api-key subcommand: %s", sub)
			}
		},
	}
	cmd.Flags().BoolVar(&apiKeyJSON, "json", false, "Output JSON")
	return cmd
}
