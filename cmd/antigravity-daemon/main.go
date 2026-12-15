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

	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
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
	logFile := fs.String("log-file", "", "Daemon rotating log file path (defaults to ANTIGRAVITY_DAEMON_LOG_FILE or ~/.config/antigravity/logs/daemon.log)")
	logLevel := fs.String("log-level", "", "Daemon log level: debug, info, warn, error (defaults to ANTIGRAVITY_DAEMON_LOG_LEVEL or info)")
	_ = fs.Parse(args)

	if lErr := dlog.Init(dlog.Options{
		FilePath:   strings.TrimSpace(*logFile),
		Level:      strings.TrimSpace(*logLevel),
		AlsoStderr: true,
	}); lErr != nil {
		fmt.Fprintf(os.Stderr, "warning: daemon file log unavailable (%v); continuing with stderr\n", lErr)
	}
	defer func() { _ = dlog.Close() }()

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
	dlog.Infof("daemon started addr=%s version=%s autoExit=%v level=%s log=%s", addr, version.Current(), *autoExit, dlog.GetLevel(), dlog.ActiveFilePath())
	_, _ = errlog.Log(errlog.Record{
		Source:     "go_daemon",
		Category:   "startup",
		Phase:      "startup",
		Path:       addr,
		AppVersion: version.Current(),
		Error:      fmt.Sprintf("daemon listening on %s (level=%s log=%s)", addr, dlog.GetLevel(), dlog.ActiveFilePath()),
	}, errlog.Options{})
	<-ctx.Done()
}
