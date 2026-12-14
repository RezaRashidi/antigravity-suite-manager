package gateway

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

func TestSleepWatchdogDetectsWallClockJump(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var step atomic.Int64
	base := time.Date(2026, 12, 14, 10, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		n := step.Add(1)
		// Tick 1: initial baseline; Tick 2: normal +20ms; Tick 3: simulated 5-minute OS sleep jump.
		if n <= 2 {
			return base.Add(time.Duration(n) * 20 * time.Millisecond)
		}
		return base.Add(5 * time.Minute)
	}

	woke := make(chan struct{}, 2)
	go StartSleepWatchdogWith(ctx, 15*time.Millisecond, 5*time.Second, nowFn, func() {
		select {
		case woke <- struct{}{}:
		default:
		}
	})

	select {
	case <-woke:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected sleep watchdog to trigger on wall-clock jump")
	}
}

func TestHostLifecycleWatchdogAutoExitAndShareProtection(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var shareActive atomic.Bool
	shareActive.Store(true)
	var exited atomic.Bool
	done := make(chan struct{})

	d := NewDaemonServer(DaemonOptions{AutoExit: true, IdleGrace: 40 * time.Millisecond, ShutdownFn: func() {
		exited.Store(true)
		close(done)
	}})
	go d.runHostLifecycleWatchdog(ctx, HostLifecycleConfig{
		CheckInterval:  15 * time.Millisecond,
		GracePeriod:    40 * time.Millisecond,
		HostExitDelay:  15 * time.Millisecond,
		IsHostRunning:  func() bool { return false },
		HasShareActive: func() bool { return shareActive.Load() },
		HasStreams:     func() bool { return false },
		OnExit: func() {
			exited.Store(true)
			close(done)
		},
	})

	// While Share is active, daemon MUST stay alive even when no Antigravity host runs.
	time.Sleep(80 * time.Millisecond)
	if exited.Load() {
		t.Fatalf("daemon must not auto-exit while Share activity is active")
	}

	// Once Share stops and host-exit arrives, daemon exits cleanly.
	shareActive.Store(false)
	rr := doDaemonReq(t, d.Handler(), http.MethodPost, "/api/turbo/host-exit", d.SessionToken(), map[string]any{"pid": 12345}, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("expected /api/turbo/host-exit 200 OK, got %d %s", rr.Code, rr.Body.String())
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected auto-exit after host-exit when no host or share active")
	}
}

type flakyHTTP2Doer struct {
	calls atomic.Int32
}

func (f *flakyHTTP2Doer) Do(req *http.Request) (*http.Response, error) {
	c := f.calls.Add(1)
	if c == 1 {
		return nil, errors.New(`Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": http2: timeout awaiting response headers`)
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"cloudaicompanionProject":"proj-ok"}`)),
	}, nil
}

func TestForwardGoogleRawRetriesStaleHTTP2TimeoutOnSameAccount(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "primary@example.com.json"), []byte(`{"email":"primary@example.com","provider":"google_oauth","access_token":"tok-1","is_primary":true,"license_status":"ok"}`), 0o600)
	accounts.InvalidateCache()

	if !isTransientHTTP2Err(errors.New("http2: timeout awaiting response headers")) {
		t.Fatalf("expected http2 timeout awaiting response headers classified as transient")
	}
	flaky := &flakyHTTP2Doer{}
	d := NewDaemonServer(DaemonOptions{HTTPClient: flaky, UpstreamOrigin: "https://example.org"})
	rr := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:loadCodeAssist", "", map[string]any{}, nil)
	if rr.Code != http.StatusOK || flaky.calls.Load() != 2 {
		t.Fatalf("expected single fresh retry recovering HTTP 200, got code=%d calls=%d body=%s", rr.Code, flaky.calls.Load(), rr.Body.String())
	}
}

func TestFetchAvailableModelsFallsBackToCachedCatalogOnOutage(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "primary@example.com.json"), []byte(`{"email":"primary@example.com","provider":"google_oauth","access_token":"tok-1","is_primary":true,"license_status":"ok"}`), 0o600)
	_ = os.WriteFile(filepath.Join(cfgDir, "cached_available_models.json"), []byte(`{"models":{"gemini-2.5-pro":{"displayName":"Gemini 2.5 Pro"}}}`), 0o600)
	accounts.InvalidateCache()

	failSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		if ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
				return
			}
		}
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer failSrv.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: failSrv.Client(), UpstreamOrigin: failSrv.URL})
	rr := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:fetchAvailableModels", "", map[string]any{}, nil)
	if rr.Code != http.StatusOK || rr.Header().Get("X-Agy-Catalog-Fallback") != "cache" || !strings.Contains(rr.Body.String(), "gemini-2.5-pro") {
		t.Fatalf("expected cached catalog fallback 200 OK, got code=%d hdr=%q body=%s", rr.Code, rr.Header().Get("X-Agy-Catalog-Fallback"), rr.Body.String())
	}

	// Verify ShareServer HasActiveActivity reflects live share state cleanly.
	srv := sharegw.NewServer(sharegw.DefaultConfig())
	if srv.HasActiveActivity() {
		t.Fatalf("expected default share server inactive")
	}
}
