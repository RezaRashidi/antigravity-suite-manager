package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/gatewayadmin"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/spf13/cobra"
)

func readAdminRPCInput() map[string]any {
	st, err := os.Stdin.Stat()
	if err != nil || (st.Mode()&os.ModeCharDevice) != 0 {
		return nil
	}
	rawIn, _ := io.ReadAll(io.LimitReader(os.Stdin, 1<<20))
	var payload map[string]any
	if len(rawIn) > 0 {
		_ = json.Unmarshal(rawIn, &payload)
	}
	return payload
}

func newAdminRPCCmd() *cobra.Command {
	var op string
	cmd := &cobra.Command{
		Use:    "admin-rpc",
		Hidden: true,
		Short:  "Internal JSON RPC bridge invoked by headless antigravity-daemon for rare admin operations",
		RunE: func(cmd *cobra.Command, args []string) error {
			prov := gatewayadmin.Provider{}
			switch strings.TrimSpace(op) {
			case "extract-daemon":
				updater.EnsureEmbeddedDaemon(paths.ResolveTurboExecutablePath())
				return json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true})
			case "bundle-js":
				js, err := prov.BuildMultiAccountBundleJS()
				if err != nil {
					return err
				}
				_, err = os.Stdout.Write(js)
				return err
			case "list-fonts":
				v, err := prov.ListFonts()
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "backup-categories":
				v, err := prov.BackupCategories()
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "backups-list":
				v, err := prov.BackupsList()
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "backups-create":
				payload := readAdminRPCInput()
				cat, _ := payload["category"].(string)
				lbl, _ := payload["label"].(string)
				v, err := prov.BackupCreate(cat, lbl)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "backups-restore":
				payload := readAdminRPCInput()
				f, _ := payload["file"].(string)
				n, err := prov.BackupRestore(f)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(map[string]any{"restored": n})
			case "clean-cache":
				n, err := prov.BackupCleanCache()
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(map[string]any{"cleaned": n})
			case "clean-data":
				payload := readAdminRPCInput()
				sc, _ := payload["scope"].(string)
				n, err := prov.BackupCleanData(sc)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(map[string]any{"cleaned": n})
			case "patch-single":
				payload := readAdminRPCInput()
				tgt, _ := payload["target"].(string)
				pid, _ := payload["patchId"].(string)
				act, _ := payload["action"].(string)
				purge, _ := payload["purgeData"].(bool)
				v, err := prov.PatchSingle(tgt, pid, act, purge)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "patch-bulk":
				payload := readAdminRPCInput()
				tgt, _ := payload["target"].(string)
				force, _ := payload["force"].(bool)
				only := extractStringSlice(payload["only"])
				v, err := prov.PatchBulk(tgt, only, force)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "unpatch-bulk":
				payload := readAdminRPCInput()
				tgt, _ := payload["target"].(string)
				purge, _ := payload["purgeData"].(bool)
				only := extractStringSlice(payload["only"])
				if err := prov.UnpatchBulk(tgt, only, purge); err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(map[string]any{"ok": true})
			case "releases":
				payload := readAdminRPCInput()
				tgt, _ := payload["target"].(string)
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				v, err := prov.FetchReleases(ctx, tgt)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "self-update-check":
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				v, err := prov.CheckSelfUpdate(ctx)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			case "self-update-apply":
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
				defer cancel()
				v, err := prov.ApplySelfUpdate(ctx)
				if err != nil {
					return err
				}
				return json.NewEncoder(os.Stdout).Encode(v)
			default:
				return fmt.Errorf("unknown admin-rpc op %q", op)
			}
		},
	}
	cmd.Flags().StringVar(&op, "op", "", "Admin operation name")
	return cmd
}

func extractStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, it := range arr {
		if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}
