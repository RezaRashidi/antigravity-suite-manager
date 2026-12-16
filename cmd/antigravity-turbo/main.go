// Package main implements the Antigravity Turbo CLI, egress forwarder, and standalone GUI entrypoint.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gui"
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

	root.AddCommand(
		newVersionCmd(),
		newGuiCmd(&appDirOv, &ideDirOv),
		newStatusCmd(&appDirOv, &ideDirOv),
		newPatchCmd(&appDirOv, &ideDirOv),
		newUnpatchCmd(&appDirOv, &ideDirOv),
		newInstallCmd(&appDirOv, &ideDirOv),
		newReleasesCmd(),
		newChecksumsCmd(&ideDirOv),
		newSelfUpdateCmd(),
		newDetachedSelfUpdateCmd(&appDirOv, &ideDirOv),
		newShortcutCmd(&appDirOv, &ideDirOv),
		newFontsCmd(),
		newNetProbeCmd(),
		newRelaunchCmd(),
		newDetachedUpdateCmd(&appDirOv, &ideDirOv),
		newLogsCmd(),
		newDiagnosticsCmd(),
		newFeaturesCmd(),
		newBackupsCmd(),
		newAccountsCmd(),
		newApiKeyCmd(),
		newKeyringCmd(),
		newCloudSyncCmd(),
		newHistoryCmd(),
		newBenchmarkCmd(),
		newDaemonCmd(),
		newServerCmd(&appDirOv),
		newAdminRPCCmd(),
		newInstancesCmd(),
		newDetectCmd(&appDirOv, &ideDirOv),
		newUsageCmd(),
		newCleanDataCmd(),
		newModelsCmd(),
	)

	return root
}
