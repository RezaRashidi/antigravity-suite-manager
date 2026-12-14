package gateway

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"runtime/debug"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
)

// HostLifecycleConfig configures automatic daemon exit when no Antigravity host or active share remains.
type HostLifecycleConfig struct {
	CheckInterval  time.Duration
	GracePeriod    time.Duration
	HostExitDelay  time.Duration
	IsHostRunning  func() bool
	HasShareActive func() bool
	HasStreams     func() bool
	OnExit         func()
}

func (d *DaemonServer) hasActiveStreams() bool {
	d.streamMu.Lock()
	n := len(d.activeStreams)
	d.streamMu.Unlock()
	return n > 0
}

func (d *DaemonServer) hasActiveShareActivity() bool {
	return d.shareSrv != nil && d.shareSrv.HasActiveActivity()
}

// StartHostLifecycleWatchdog exits the daemon cleanly once all Antigravity App/IDE hosts
// have quit and no active Share Gateway server/links or live streams remain.
func (d *DaemonServer) StartHostLifecycleWatchdog(ctx context.Context) {
	if !d.autoExit || d.shutdownFn == nil {
		return
	}
	grace := d.idleGrace
	if grace <= 0 {
		grace = 15 * time.Second
	}
	d.runHostLifecycleWatchdog(ctx, HostLifecycleConfig{
		CheckInterval:  5 * time.Second,
		GracePeriod:    grace,
		HostExitDelay:  1500 * time.Millisecond,
		IsHostRunning:  func() bool { return proc.IsAntigravityRunning("") },
		HasShareActive: d.hasActiveShareActivity,
		HasStreams:     d.hasActiveStreams,
		OnExit: func() {
			fmt.Fprintln(os.Stderr, "antigravity-turbo daemon: no active Antigravity host or share sessions; exiting cleanly")
			d.shutdownFn()
		},
	})
}

func (d *DaemonServer) runHostLifecycleWatchdog(ctx context.Context, cfg HostLifecycleConfig) {
	if cfg.CheckInterval <= 0 {
		cfg.CheckInterval = 5 * time.Second
	}
	if cfg.GracePeriod <= 0 {
		cfg.GracePeriod = 15 * time.Second
	}
	if cfg.HostExitDelay <= 0 {
		cfg.HostExitDelay = 1500 * time.Millisecond
	}
	isBusy := func() bool {
		if cfg.IsHostRunning != nil && cfg.IsHostRunning() {
			return true
		}
		if cfg.HasShareActive != nil && cfg.HasShareActive() {
			return true
		}
		if cfg.HasStreams != nil && cfg.HasStreams() {
			return true
		}
		return false
	}

	ticker := time.NewTicker(cfg.CheckInterval)
	defer ticker.Stop()

	var orphanSince time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-d.hostExitCh:
			// Brief delay lets the exiting Electron host process finish tearing down before checking for sibling hosts.
			timer := time.NewTimer(cfg.HostExitDelay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			if !isBusy() {
				if cfg.OnExit != nil {
					cfg.OnExit()
				}
				return
			}
			orphanSince = time.Time{}
		case <-ticker.C:
			if isBusy() {
				orphanSince = time.Time{}
				continue
			}
			if orphanSince.IsZero() {
				orphanSince = time.Now()
				continue
			}
			if time.Since(orphanSince) >= cfg.GracePeriod {
				if cfg.OnExit != nil {
					cfg.OnExit()
				}
				return
			}
		}
	}
}

// handleTurboHostExit receives an Electron will-quit notification so auto-exit daemons shut down promptly
// once the last App/IDE window closes without waiting for the full periodic orphan grace window.
func (d *DaemonServer) handleTurboHostExit(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "method not allowed"})
		return
	}
	if d.autoExit && d.hostExitCh != nil {
		select {
		case d.hostExitCh <- struct{}{}:
		default:
		}
	}
	writeJSONDaemon(w, http.StatusOK, map[string]any{"ok": true, "autoExit": d.autoExit})
}

// StartCacheJanitor periodically evicts idle per-session turn/step/audit caches and returns
// idle Go heap spans to the OS so steady-state RSS stays minimal after large prompts or audits.
func (d *DaemonServer) StartCacheJanitor(ctx context.Context) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			evicted := 0
			if d.usageStore != nil {
				evicted = d.usageStore.EvictIdleCaches(2 * time.Minute)
			}
			if evicted == 0 && !d.hasActiveStreams() {
				var ms runtime.MemStats
				runtime.ReadMemStats(&ms)
				if ms.HeapIdle > (8 << 20) {
					debug.FreeOSMemory()
				}
			}
		}
	}
}

// StartSleepWatchdog detects OS suspend/resume wall-clock jumps and immediately flushes
// stale HTTP/2 and proxy socket pools so requests after wake do not stall for 30s.
func (d *DaemonServer) StartSleepWatchdog(ctx context.Context) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	StartSleepWatchdogWith(ctx, 5*time.Second, 15*time.Second, time.Now, d.resetAllProxyState)
}

// StartSleepWatchdogWith polls wall-clock timestamps (stripped of monotonic clock, which pauses during OS suspend)
// and invokes onWake whenever wall-clock time advances by more than interval + jumpThreshold.
func StartSleepWatchdogWith(ctx context.Context, interval, jumpThreshold time.Duration, nowFn func() time.Time, onWake func()) {
	if interval <= 0 {
		interval = 5 * time.Second
	}
	if jumpThreshold <= 0 {
		jumpThreshold = 15 * time.Second
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	prevWallMs := nowFn().UnixMilli()
	maxExpectedMs := interval.Milliseconds() + jumpThreshold.Milliseconds()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			curWallMs := nowFn().UnixMilli()
			deltaMs := curWallMs - prevWallMs
			prevWallMs = curWallMs
			if deltaMs > maxExpectedMs && onWake != nil {
				onWake()
			}
		}
	}
}
