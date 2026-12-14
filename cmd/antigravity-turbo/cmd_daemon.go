package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
	"github.com/spf13/cobra"
)

func newDaemonCmd() *cobra.Command {
	var port int
	var token string
	cmd := &cobra.Command{
		Use:   "daemon",
		Short: "Run the unified Go sidecar router, model proxy, and share gateway",
		RunE: func(cmd *cobra.Command, args []string) error {
			tok := strings.TrimSpace(token)
			if tok == "" {
				tok = strings.TrimSpace(os.Getenv("AGY_SESSION_TOKEN"))
			}
			srv := sharegw.NewServer(sharegw.DefaultConfig())
			if err := srv.LoadFromDisk(); err != nil {
				fmt.Fprintf(os.Stderr, "warning: share state load failed: %v\n", err)
			}
			defer srv.ShutdownListeners()
			d := gateway.NewDaemonServer(gateway.DaemonOptions{
				Port:         port,
				SessionToken: tok,
				ShareServer:  srv,
				ShareHandler: srv,
			})
			ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer cancel()
			addr, err := d.Start(ctx)
			if err != nil {
				return err
			}
			fmt.Printf("Antigravity Turbo daemon listening on %s\n", addr)
			<-ctx.Done()
			return nil
		},
	}
	cmd.Flags().IntVar(&port, "port", 41999, "Loopback TCP port to listen on")
	cmd.Flags().StringVar(&token, "session-token", "", "256-bit capability token (defaults to AGY_SESSION_TOKEN or random)")
	return cmd
}
