package gateway

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultWatchdogZeroTimeout = 75 * time.Second
	defaultWatchdogIdleTimeout = 90 * time.Second
	defaultWatchdogThinkCap    = 240 * time.Second
	watchdogScaleStep          = 15 * time.Second
	watchdogScaleMax           = 45 * time.Second
)

// WatchdogConfig controls stream stall timeouts and loop detection.
type WatchdogConfig struct {
	Enabled       bool
	ZeroTimeout   time.Duration
	IdleTimeout   time.Duration
	ThinkingCap   time.Duration
	CheckInterval time.Duration
}

func readWatchdogConfig(activeStreams int) WatchdogConfig {
	cfg := WatchdogConfig{
		Enabled:       true,
		ZeroTimeout:   defaultWatchdogZeroTimeout,
		IdleTimeout:   defaultWatchdogIdleTimeout,
		ThinkingCap:   defaultWatchdogThinkCap,
		CheckInterval: 2 * time.Second,
	}
	prefs := readExperimentsConfigMap()
	if flags, ok := prefs["flags"].(map[string]any); ok {
		if v, exists := flags["enable-thinking-stall-watchdog"]; exists {
			if b, okB := v.(bool); okB {
				cfg.Enabled = b
			}
		}
	}
	if expCfg, ok := prefs["config"].(map[string]any); ok {
		if sec, okF := expCfg["thinkingStallTimeoutSec"].(float64); okF && sec > 0 {
			cfg.ThinkingCap = time.Duration(sec) * time.Second
		}
	}
	if activeStreams > 1 {
		extra := time.Duration(activeStreams-1) * watchdogScaleStep
		if extra > watchdogScaleMax {
			extra = watchdogScaleMax
		}
		cfg.ZeroTimeout += extra
		cfg.IdleTimeout += extra
		cfg.ThinkingCap += extra
	}
	return cfg
}

// ThinkingLoopMonitor detects 4x repeated thought blocks or phrases in streaming reasoning deltas.
type ThinkingLoopMonitor struct {
	mu      sync.Mutex
	buf     string
	counts  map[string]int
	order   []string
	tripped bool
}

// Observe records a thought text delta and returns true if a 4x repetition loop is detected.
func (m *ThinkingLoopMonitor) Observe(thought string) bool {
	if m == nil || thought == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.tripped {
		return true
	}
	if m.counts == nil {
		m.counts = make(map[string]int)
	}
	m.buf += thought
	if len(m.buf) > 4096 {
		m.buf = m.buf[len(m.buf)-4096:]
	}

	// 1. Check newline-delimited thought blocks (>= 20 chars).
	for {
		nl := strings.IndexByte(m.buf, '\n')
		if nl < 0 {
			break
		}
		line := strings.TrimSpace(m.buf[:nl])
		m.buf = m.buf[nl+1:]
		if len(line) >= 20 && m.recordBlockLocked(line) {
			m.tripped = true
			return true
		}
	}

	// 2. Check standalone complete thought chunks without newlines (>= 20 chars).
	trimmedChunk := strings.TrimSpace(thought)
	if !strings.ContainsRune(thought, '\n') && len(trimmedChunk) >= 20 && trimmedChunk != strings.TrimSpace(m.buf) {
		if m.recordBlockLocked(trimmedChunk) {
			m.tripped = true
			return true
		}
	}

	// 3. Check 4x consecutive repeated tail pattern in un-delimited thinking buffer.
	if len(m.buf) >= 80 {
		s := m.buf
		maxL := len(s) / 4
		if maxL > 512 {
			maxL = 512
		}
		for l := 20; l <= maxL; l++ {
			pat := s[len(s)-l:]
			if strings.TrimSpace(pat) == "" {
				continue
			}
			if s[len(s)-2*l:len(s)-l] == pat &&
				s[len(s)-3*l:len(s)-2*l] == pat &&
				s[len(s)-4*l:len(s)-3*l] == pat {
				m.tripped = true
				return true
			}
		}
	}
	return false
}

func (m *ThinkingLoopMonitor) recordBlockLocked(norm string) bool {
	m.counts[norm]++
	m.order = append(m.order, norm)
	if len(m.order) > 32 {
		old := m.order[0]
		m.order = m.order[1:]
		if m.counts[old] <= 1 {
			delete(m.counts, old)
		} else {
			m.counts[old]--
		}
	}
	return m.counts[norm] >= 4
}

// StreamWatchdog detects hung streams (zero-token/idle/thinking cap) and thought loops and cancels cleanly.
type StreamWatchdog struct {
	cfg           WatchdogConfig
	lastActivity  atomic.Int64
	thinkingSince atomic.Int64
	gotToken      atomic.Bool
	abortReason   atomic.Value
	loopMon       *ThinkingLoopMonitor
	cancel        context.CancelFunc
	stopCh        chan struct{}
	once          sync.Once
}

func startStreamWatchdog(ctx context.Context, parentCancel context.CancelFunc) *StreamWatchdog {
	return startStreamWatchdogWithConfig(ctx, parentCancel, readWatchdogConfig(1))
}

func startStreamWatchdogForActive(ctx context.Context, parentCancel context.CancelFunc, activeStreams int) *StreamWatchdog {
	return startStreamWatchdogWithConfig(ctx, parentCancel, readWatchdogConfig(activeStreams))
}

func startStreamWatchdogWithConfig(ctx context.Context, parentCancel context.CancelFunc, cfg WatchdogConfig) *StreamWatchdog {
	if cfg.CheckInterval <= 0 {
		cfg.CheckInterval = 2 * time.Second
	}
	w := &StreamWatchdog{
		cfg:     cfg,
		loopMon: &ThinkingLoopMonitor{},
		cancel:  parentCancel,
		stopCh:  make(chan struct{}),
	}
	w.lastActivity.Store(time.Now().UnixMilli())
	if cfg.Enabled {
		go w.loop(ctx)
	}
	return w
}

// RecordActivity updates stream activity timestamp and marks whether visible output was received.
func (w *StreamWatchdog) RecordActivity(gotOutput bool) {
	now := time.Now().UnixMilli()
	w.lastActivity.Store(now)
	if gotOutput {
		w.gotToken.Store(true)
		w.thinkingSince.Store(0)
	} else {
		w.thinkingSince.CompareAndSwap(0, now)
	}
}

// RecordThinking feeds thought text into the 4x loop monitor and aborts the stream if looping.
func (w *StreamWatchdog) RecordThinking(thought string) bool {
	w.RecordActivity(false)
	if w.cfg.Enabled && w.loopMon != nil && w.loopMon.Observe(thought) {
		w.Abort("thinking_loop_detected")
		return true
	}
	return false
}

// Abort cancels the watched stream and records a structured abort reason.
func (w *StreamWatchdog) Abort(reason string) {
	if reason != "" {
		w.abortReason.CompareAndSwap(nil, reason)
		if cur, _ := w.abortReason.Load().(string); cur == "" {
			w.abortReason.Store(reason)
		}
	}
	if w.cancel != nil {
		w.cancel()
	}
}

// Reason returns the watchdog abort reason if the stream was canceled for stalling or looping.
func (w *StreamWatchdog) Reason() string {
	if v := w.abortReason.Load(); v != nil {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// Stop halts the watchdog background goroutine cleanly.
func (w *StreamWatchdog) Stop() {
	w.once.Do(func() { close(w.stopCh) })
}

func (w *StreamWatchdog) loop(ctx context.Context) {
	t := time.NewTicker(w.cfg.CheckInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-w.stopCh:
			return
		case now := <-t.C:
			nowMs := now.UnixMilli()
			idle := time.Duration(nowMs-w.lastActivity.Load()) * time.Millisecond
			limit := w.cfg.ZeroTimeout
			reason := "zero_token_stall"
			if w.gotToken.Load() {
				limit = w.cfg.IdleTimeout
				reason = "stream_idle_stall"
			}
			if limit > 0 && idle >= limit {
				w.Abort(reason)
				return
			}
			if ts := w.thinkingSince.Load(); ts > 0 && w.cfg.ThinkingCap > 0 {
				if time.Duration(nowMs-ts)*time.Millisecond >= w.cfg.ThinkingCap {
					w.Abort("thinking_stall_cap")
					return
				}
			}
		}
	}
}
