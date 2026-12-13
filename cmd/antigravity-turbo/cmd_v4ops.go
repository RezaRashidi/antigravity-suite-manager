package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/bench"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/cloudsync"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/history"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/keyring"
	"github.com/spf13/cobra"
)

func newKeyringCmd() *cobra.Command {
	var jsonOut bool
	cmd := &cobra.Command{
		Use:   "keyring [status|get-token|list|set|purge] [target] [mode]",
		Short: "Inspect and manage GNOME Secret Service keyring tokens and modes",
		RunE: func(cmd *cobra.Command, args []string) error {
			action := "status"
			if len(args) > 0 {
				action = strings.ToLower(strings.TrimSpace(args[0]))
			}
			switch action {
			case "get-token":
				tok := keyring.GetToken()
				if jsonOut {
					printJSON(map[string]any{"found": tok != "", "token": tok})
					return nil
				}
				if tok != "" {
					fmt.Print(tok)
				}
				return nil
			case "list":
				items := keyring.ListItems()
				if jsonOut {
					printJSON(items)
					return nil
				}
				fmt.Printf("Found %d Antigravity keyring item(s)\n", len(items))
				return nil
			case "set":
				if len(args) < 3 {
					return fmt.Errorf("usage: keyring set <all|app1|app2|ide> <normal|gnome>")
				}
				cfg, err := keyring.SetMode(args[1], args[2])
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(cfg)
					return nil
				}
				fmt.Printf("Keyring modes: app1=%s app2=%s ide=%s\n", cfg.App1, cfg.App2, cfg.IDE)
				return nil
			case "purge":
				n := keyring.PurgeItems()
				if jsonOut {
					printJSON(map[string]int{"deleted": n})
					return nil
				}
				fmt.Printf("Purged %d keyring item(s)\n", n)
				return nil
			default:
				st := keyring.Inspect()
				if jsonOut {
					printJSON(st)
					return nil
				}
				fmt.Printf("Keyring D-Bus available=%v items=%d modes={app1:%s app2:%s ide:%s}\n", st.Available, st.ItemCount, st.Config.App1, st.Config.App2, st.Config.IDE)
				return nil
			}
		},
	}
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Output JSON")
	return cmd
}

func newCloudSyncCmd() *cobra.Command {
	var remote string
	var jsonOut bool
	cmd := &cobra.Command{
		Use:   "cloud-sync [status|push|pull|set-remote] [remote]",
		Short: "Synchronize conversations and brain artifacts via rclone + SQLite WAL flush",
		RunE: func(cmd *cobra.Command, args []string) error {
			action := "status"
			if len(args) > 0 {
				action = strings.ToLower(strings.TrimSpace(args[0]))
			}
			param := ""
			if len(args) > 1 {
				param = args[1]
			}
			effRemote := remote
			if effRemote == "" && action != "set-remote" && action != "config" {
				effRemote = param
			}
			if effRemote == "" {
				effRemote = cloudsync.LoadRemote()
			}
			client := cloudsync.DefaultClient()
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
			defer cancel()

			switch action {
			case "set-remote", "config":
				target := param
				if target == "" {
					target = remote
				}
				if target == "" {
					fmt.Println(cloudsync.LoadRemote())
					return nil
				}
				saved, err := cloudsync.SaveRemote(target)
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(map[string]string{"remote": saved})
					return nil
				}
				fmt.Printf("Configured cloud remote: %s\n", saved)
				return nil
			case "push":
				stats, err := client.Push(ctx, effRemote)
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(stats)
					return nil
				}
				fmt.Println(stats.Message)
				return nil
			case "pull":
				stats, err := client.Pull(ctx, effRemote)
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(stats)
					return nil
				}
				fmt.Println(stats.Message)
				return nil
			default:
				st := client.Status(ctx, effRemote)
				if jsonOut {
					printJSON(st)
					return nil
				}
				fmt.Printf("Rclone installed=%v remote=%s configured=%v conversations=%d\n", st.RcloneInstalled, st.ConfiguredRemote, st.RemoteConfigured, st.LocalConversations)
				return nil
			}
		},
	}
	cmd.Flags().StringVar(&remote, "remote", "", "Override configured rclone remote")
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Output JSON")
	return cmd
}

func newHistoryCmd() *cobra.Command {
	var srcDir, dstDir, idsCSV string
	var force, jsonOut bool
	cmd := &cobra.Command{
		Use:   "history [list|merge|migrate]",
		Short: "Inspect, merge, and selectively migrate Antigravity conversation stores",
		RunE: func(cmd *cobra.Command, args []string) error {
			action := "list"
			if len(args) > 0 {
				action = strings.ToLower(strings.TrimSpace(args[0]))
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			switch action {
			case "merge":
				stats, err := history.Merge(ctx, dstDir, srcDir, force)
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(stats)
					return nil
				}
				fmt.Println(stats.Message)
				return nil
			case "migrate":
				var ids []string
				for _, s := range strings.Split(idsCSV, ",") {
					if t := strings.TrimSpace(s); t != "" {
						ids = append(ids, t)
					}
				}
				stats, err := history.MigrateSelected(ctx, srcDir, dstDir, ids, force)
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(stats)
					return nil
				}
				fmt.Println(stats.Message)
				return nil
			default:
				items, err := history.ListConversations(srcDir)
				if err != nil {
					return err
				}
				if jsonOut {
					printJSON(items)
					return nil
				}
				fmt.Printf("Found %d conversation(s)\n", len(items))
				return nil
			}
		},
	}
	cmd.Flags().StringVar(&srcDir, "source", "", "Source .gemini/antigravity directory")
	cmd.Flags().StringVar(&dstDir, "target", "", "Target .gemini/antigravity directory")
	cmd.Flags().StringVar(&idsCSV, "ids", "", "Comma-separated conversation IDs to migrate")
	cmd.Flags().BoolVar(&force, "force", false, "Overwrite newer destination records")
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Output JSON")
	return cmd
}

func newBenchmarkCmd() *cobra.Command {
	var jsonOut bool
	var hosts []string
	cmd := &cobra.Command{
		Use:   "benchmark",
		Short: "Measure IPv4/IPv6 DNS, DoH, TCP, and TLS latency to Cloud Code endpoints",
		Run: func(cmd *cobra.Command, args []string) {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			res := bench.RunNetworkBenchmark(ctx, hosts)
			if jsonOut {
				printJSON(res)
				return
			}
			for _, m := range res {
				fmt.Printf("%s resolved=%s real=%s fakeIP=%v v6Blackhole=%v alpn=%s tlsErr=%s\n", m.Host, m.ResolvedIP, m.RealIP, m.FakeIPDetected, m.IPv6Blackhole, m.NegotiatedALPN, m.TLSError)
			}
			os.Stdout.Sync()
		},
	}
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Output JSON")
	cmd.Flags().StringSliceVar(&hosts, "host", nil, "Target hostname(s)")
	return cmd
}
