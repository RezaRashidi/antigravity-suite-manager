// Package main implements the pure headless Antigravity Turbo sidecar daemon
// (CGO_ENABLED=0, zero Gio/GUI/OpenGL/X11/typesetting/patcher/updater footprint).
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"syscall"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

const daemonSoftMemoryLimitBytes = 100 << 20 // 100 MB Go runtime soft ceiling

func applyDaemonRuntimeTuning() {
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(daemonSoftMemoryLimitBytes)
	}
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(25)
	}
}

func main() {
	applyDaemonRuntimeTuning()

	// Accept optional leading "daemon" subcommand for CLI compatibility with `antigravity-turbo daemon ...`.
	args := os.Args[1:]
	if len(args) > 0 && args[0] == "daemon" {
		args = args[1:]
	}

	fs := flag.NewFlagSet("antigravity-daemon", flag.ExitOnError)
	port := fs.Int("port", 41999, "Loopback TCP port to listen on")
	token := fs.String("session-token", "", "256-bit capability token (defaults to AGY_SESSION_TOKEN or random)")
	autoExit := fs.Bool("auto-exit", false, "Exit automatically when no Antigravity App/IDE process or active Share session remains")
	idleGrace := fs.Duration("idle-grace", 15*time.Second, "Grace period before auto-exit once all Antigravity hosts close")
	_ = fs.Parse(args)

	tok := strings.TrimSpace(*token)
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
		Port:         *port,
		SessionToken: tok,
		ShareServer:  srv,
		ShareHandler: srv,
		AutoExit:     *autoExit,
		IdleGrace:    *idleGrace,
		ShutdownFn:   cancel,
	})
	addr, err := d.Start(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "antigravity-daemon failed: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("Antigravity Turbo daemon listening on %s\n", addr)
	<-ctx.Done()
}
