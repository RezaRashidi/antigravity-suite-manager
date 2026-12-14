// Package gui implements the native Gio Material Design 3 Control Center window and loopback API server.
package gui

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"gioui.org/app"
	"gioui.org/op"
	"gioui.org/unit"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

const (
	secControl = iota
	secPatches
	secAccounts
	secCustomModels
	secCodex
	secGeminiKey
	secRTL
	secFlagsUsage
	secBackups
	secNetwork
	secErrors
)

var navLabels = [11]string{
	"Control Center",
	"Patches & Updates",
	"Accounts & Quotas",
	"Custom Models",
	"OpenAI Codex",
	"Gemini Key",
	"RTL & Reading",
	"Flags & Usage",
	"Backups & Data",
	"Network & Proxy",
	"Errors & Traffic",
}

func logStartupEvent(msg string) {
	p := filepath.Join(paths.CacheDir(), "turbo_startup.log")
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	if st, err := os.Stat(p); err == nil && st.Size() > 256*1024 {
		_ = safefs.WriteFileAtomic(p, nil, 0o600)
	}
	if f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		_ = os.Chmod(p, 0o600)
		_, _ = fmt.Fprintf(f, "[%s] %s\n", time.Now().Format(time.RFC3339), msg)
		_ = f.Close()
	}
	platformLogStartupMirror(msg)
}

// RunNativeWindow opens the desktop GUI window powered by OS default fonts and Material Design 3 styling.
func RunNativeWindow(appDirOverride, ideDirOverride string) error {
	logStartupEvent("RunNativeWindow start v" + version.Current() + " os=" + runtime.GOOS + " arch=" + runtime.GOARCH)
	errCh := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				pErr := fmt.Errorf("gui panic: %v", r)
				ReportStartupError("Antigravity Turbo Crash", pErr)
				errCh <- pErr
				os.Exit(1)
			}
		}()
		logStartupEvent("Initializing AppState & pre-warming theme before window creation")
		st := newShellAppState(nil, appDirOverride, ideDirOverride)
		// Pre-load system fonts & theme BEFORE mapping the OS window so Frame 1 renders immediately
		// in the exact Light/Dark palette without a black/dark startup flash.
		_, _ = NewAppleTheme(st.dark)
		applyPlatformWindowTheme(st.dark)
		st.setBanner("Loading installed instances & accounts...", "", true)

		w := new(app.Window)
		st.mu.Lock()
		st.win = w
		st.mu.Unlock()
		w.Option(
			app.Title("Antigravity Turbo v"+version.Current()),
			app.Size(unit.Dp(1080), unit.Dp(760)),
			app.MinSize(unit.Dp(520), unit.Dp(480)),
		)
		logStartupEvent("Window created with pre-warmed theme")
		err := runWindowLoop(w, st, func() {
			logStartupEvent("First frame rendered")
			startWindowIconEnforcer()
			go func() {
				defer func() {
					if r := recover(); r != nil {
						logStartupEvent(fmt.Sprintf("PANIC in background init: %v", r))
						st.setBanner("", fmt.Sprintf("Init warning: %v", r), false)
					}
				}()
				updater.EnsureSelfInstalled(appDirOverride, ideDirOverride)
				st.RefreshSync()
				st.FetchRemoteChecksAsync()
				st.setBanner("", "", false)
				logStartupEvent("Background init & RefreshSync complete")
			}()
		})
		if err != nil {
			ReportStartupError("Antigravity Turbo Startup Error", err)
			errCh <- err
			os.Exit(1)
		}
		errCh <- nil
		os.Exit(0)
	}()
	app.Main()
	return <-errCh
}

func preferredShortcutTurboExe() string {
	defExe := paths.DefaultTurboExecutablePath()
	if st, err := os.Stat(defExe); err == nil && !st.IsDir() {
		return defExe
	}
	return ""
}

func runWindowLoop(w *app.Window, s *AppState, onFirstFrame func()) error {
	var ops op.Ops
	var once sync.Once
	var sizeOnce sync.Once
	for {
		switch ev := w.Event().(type) {
		case app.DestroyEvent:
			return ev.Err
		case app.ConfigEvent:
			if ev.Config.Size.X > 0 && ev.Config.Size.Y > 0 {
				sizeOnce.Do(func() {
					logStartupEvent(fmt.Sprintf("Window configured size=%dx%d mode=%v", ev.Config.Size.X, ev.Config.Size.Y, ev.Config.Mode))
				})
			}
		case app.FrameEvent:
			if onFirstFrame != nil {
				once.Do(onFirstFrame)
			}
			gtx := app.NewContext(&ops, ev)
			s.handleEvents(gtx)
			s.layoutRoot(gtx)
			ev.Frame(gtx.Ops)
		}
	}
}

func (s *AppState) currentInst() *InstanceItem {
	if len(s.instances) == 0 {
		return nil
	}
	if s.selectedInst < 0 || s.selectedInst >= len(s.instances) {
		s.selectedInst = 0
	}
	return &s.instances[s.selectedInst]
}

func (s *AppState) navLabelWithBadge(idx int) string {
	lbl := navLabels[idx]
	if idx == secPatches {
		cnt := 0
		for _, p := range s.appPatches {
			if p.Installed && p.Outdated {
				cnt++
			}
		}
		for _, p := range s.idePatches {
			if p.Installed && p.Outdated {
				cnt++
			}
		}
		if cnt > 0 {
			return fmt.Sprintf("%s (%d)", lbl, cnt)
		}
	}
	return lbl
}

func formatCompactTokensGo(n int64) string {
	if n >= 1_000_000_000 {
		return fmt.Sprintf("%.2fB", float64(n)/1e9)
	}
	if n >= 1_000_000 {
		return fmt.Sprintf("%.2fM", float64(n)/1e6)
	}
	if n >= 1_000 {
		return fmt.Sprintf("%.1fK", float64(n)/1e3)
	}
	return fmt.Sprintf("%d", n)
}

func fallbackDash(v string) string {
	if strings.TrimSpace(v) == "" {
		return "-"
	}
	return v
}
