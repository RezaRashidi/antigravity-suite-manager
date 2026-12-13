package gui

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
)

func TestImmutableViewSnapshotAndDIHandlers(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", tmp)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	st.checkSelfFn = func(_ context.Context) updater.SelfCheckResult {
		return updater.SelfCheckResult{CurrentVersion: "4.0.0", LatestVersion: "4.0.1", UpdateAvailable: true}
	}
	st.fetchUsageFn = func(rangeStr, _, _ string) (UsageDashboardData, bool) {
		return UsageDashboardData{Range: rangeStr, Totals: UsageTotals{Turns: 42}}, true
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			st.setToast("info", "msg", "", i%2 == 0)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			_ = st.CurrentSnapshot()
		}
	}()
	wg.Wait()

	st.RefreshUsageAsync("7d")
	time.Sleep(40 * time.Millisecond)
	_, _ = st.syncOrApplyPatches("all", false)
	snap := st.CurrentSnapshot()
	if snap.SelfCheck.LatestVersion != "4.0.1" {
		t.Fatalf("expected DI CheckSelf snapshot update, got %+v", snap.SelfCheck)
	}
}
