package main

import (
	"fmt"
	"os"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/diagbundle"
	"github.com/spf13/cobra"
)

func newDiagnosticsCmd() *cobra.Command {
	root := &cobra.Command{
		Use:   "diagnostics",
		Short: "Export redacted diagnostic bundles and troubleshooting snapshots",
	}
	var outPath string
	var outJSON bool
	bundleCmd := &cobra.Command{
		Use:   "bundle",
		Short: "Create a secret-redacted ZIP archive of errors, daemon/App/IDE tails, net-probe, and masked accounts",
		Run: func(cmd *cobra.Command, args []string) {
			res, err := diagbundle.Create(diagbundle.Options{OutPath: outPath})
			if err != nil {
				fmt.Fprintf(os.Stderr, "diagnostics bundle failed: %v\n", err)
				os.Exit(1)
			}
			if outJSON {
				printJSON(res)
				return
			}
			fmt.Printf("Diagnostics bundle created: %s (%d KB, %d error(s), %d file(s))\n", res.Path, res.SizeBytes/1024, res.ErrorCount, len(res.Files))
		},
	}
	bundleCmd.Flags().StringVar(&outPath, "out", "", "Destination .zip path (defaults to Desktop or logs/bundles/)")
	bundleCmd.Flags().BoolVar(&outJSON, "json", false, "Output JSON")
	root.AddCommand(bundleCmd)
	return root
}
