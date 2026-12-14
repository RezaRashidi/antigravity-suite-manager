package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gatewayadmin"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
	"github.com/spf13/cobra"
)

func applyDaemonRuntimeTuning() {
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(100 << 20)
	}
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(35)
	}
}

func newDaemonCmd() *cobra.Command {
	var port int
	var token string
	var autoExit bool
	var idleGrace time.Duration
	cmd := &cobra.Command{
		Use:   "daemon",
		Short: "Run the unified Go sidecar router, model proxy, and share gateway",
		RunE: func(cmd *cobra.Command, args []string) error {
			// When the lean headless antigravity-daemon sibling exists, delegate to it so
			// daemon processes never map Gio/X11/OpenGL/patcher/updater sections into RAM.
			if os.Getenv("ANTIGRAVITY_INPROCESS_DAEMON") != "1" {
				if daemonExe := paths.ResolveDaemonExecutablePath(); daemonExe != "" {
					child := exec.Command(daemonExe, os.Args[2:]...)
					child.Stdout = os.Stdout
					child.Stderr = os.Stderr
					child.Stdin = os.Stdin
					env := append([]string(nil), os.Environ()...)
					if selfExe := paths.ResolveTurboExecutablePath(); selfExe != "" {
						env = append(env, "ANTIGRAVITY_TURBO_BIN="+selfExe)
					}
					child.Env = env
					return child.Run()
				}
			}

			applyDaemonRuntimeTuning()
			tok := strings.TrimSpace(token)
			if tok == "" {
				tok = strings.TrimSpace(os.Getenv("AGY_SESSION_TOKEN"))
			}
			srv := sharegw.NewServer(sharegw.DefaultConfig())
			if err := srv.LoadFromDisk(); err != nil {
				fmt.Fprintf(os.Stderr, "warning: share state load failed: %v\n", err)
			}
			defer srv.ShutdownListeners()
			ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer cancel()
			d := gateway.NewDaemonServer(gateway.DaemonOptions{
				Port:         port,
				SessionToken: tok,
				ShareServer:  srv,
				ShareHandler: srv,
				AutoExit:     autoExit,
				IdleGrace:    idleGrace,
				ShutdownFn:   cancel,
				AdminOps:     gatewayadmin.New(),
			})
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
	cmd.Flags().BoolVar(&autoExit, "auto-exit", false, "Exit automatically when no Antigravity App/IDE process or active Share session remains")
	cmd.Flags().DurationVar(&idleGrace, "idle-grace", 15*time.Second, "Grace period before auto-exit once all Antigravity hosts close")
	return cmd
}
