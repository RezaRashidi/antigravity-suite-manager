package gui

import (
	"image"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func newMockTestDirs(t *testing.T) (appDir, ideDir string) {
	t.Helper()
	root := t.TempDir()
	appDir = filepath.Join(root, "mock-app")
	srcDir := filepath.Join(root, "mock-app-src")
	_ = os.MkdirAll(filepath.Join(appDir, "resources"), 0o755)
	_ = os.MkdirAll(srcDir, 0o755)
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"version":"2.40.0","main":"dist/main.js"}`), 0o644)
	_ = os.MkdirAll(filepath.Join(srcDir, "dist"), 0o755)
	_ = os.WriteFile(filepath.Join(srcDir, "dist", "main.js"), []byte("// mock app main\n"), 0o644)
	if err := asarutil.Pack(filepath.Join(appDir, "resources", "app.asar"), srcDir, nil); err != nil {
		t.Fatal(err)
	}
	ideDir = filepath.Join(root, "mock-ide")
	_ = os.MkdirAll(filepath.Join(ideDir, "resources", "app", "out"), 0o755)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "main.js"), []byte("// mock ide main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"ideVersion":"2.10.0","checksums":{}}`), 0o644)
	return appDir, ideDir
}

func TestPaletteAndErrorRecordLookup(t *testing.T) {
	light := Palette(false)
	dark := Palette(true)
	if light.Dark || !dark.Dark {
		t.Fatalf("expected distinct light/dark palettes")
	}
	if light.Bg == dark.Bg || light.Accent == dark.Accent {
		t.Fatalf("expected Apple HIG light and dark palette colors to differ")
	}

	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	logDir := filepath.Join(tmp, ".config", "antigravity", "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sample := `{"errorId":"ERR-20261210-A1B2C3","ts":"2026-12-10T10:00:00Z","localTime":"2026-12-10 13:30:00","model":"gemini-4","account":"user2@example.com","requestedAccount":"user1@example.com","actualAccount":"user2@example.com","statusCode":429,"error":"Quota reached"}` + "\n"
	sample += `{"errorId":"ERR-20261210-999999","ts":"2026-12-10T10:01:00Z","localTime":"2026-12-10 13:31:00","model":"claude-4","account":"user1@example.com","statusCode":502,"error":"Upstream timeout"}` + "\n"
	if err := os.WriteFile(filepath.Join(logDir, "errors.jsonl"), []byte(sample), 0o600); err != nil {
		t.Fatal(err)
	}

	matched := QueryErrorRecords("ERR-20261210-A1B2C3", 10)
	if len(matched) != 1 || matched[0].ActualAccount != "user2@example.com" || matched[0].StatusCode != 429 {
		t.Fatalf("unexpected Error ID match: %+v", matched)
	}
}

func TestToastTimeoutConfirmPolicyAndRtlSync(t *testing.T) {
	defer netprobe.EnableTestLoopback()()
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	st.setBanner("Backup created", "", false)
	if st.toastExpires.IsZero() {
		t.Fatalf("expected toastExpires to be set for success toast")
	}
	st.dismissBanner()
	if st.jobBanner != "" || !st.toastExpires.IsZero() {
		t.Fatalf("expected dismissBanner to clear toast")
	}

	if st.armOrConsumeConfirm("clean:app", "Click again") {
		t.Fatalf("first click on destructive action must only arm confirmation")
	}
	if !st.armOrConsumeConfirm("clean:app", "Click again") {
		t.Fatalf("second click within window must execute")
	}

	if err := writeFailoverPolicyFile("manual"); err != nil {
		t.Fatal(err)
	}
	if got := readFailoverPolicyFile(); got != "manual" {
		t.Fatalf("expected manual policy, got %q", got)
	}
	if err := writeFailoverPolicyFile("smart"); err != nil {
		t.Fatal(err)
	}
	if got := readFailoverPolicyFile(); got != "smart" {
		t.Fatalf("expected smart policy, got %q", got)
	}

	if err := writeRtlConfigFile(RtlConfig{IsRTL: true, ForceRTL: true, FaFont: "Vazirmatn", FS: "17", LH: "1.8"}); err != nil {
		t.Fatal(err)
	}
	rtl := readRtlConfigFile()
	if !rtl.ForceRTL || rtl.FaFont != "Vazirmatn" || rtl.FS != "17" {
		t.Fatalf("unexpected rtl config round-trip: %+v", rtl)
	}

	th, pal := NewAppleTheme(true)
	if th.TextSize < unit.Sp(16) {
		t.Fatalf("expected readable base font size >= 16sp, got %v", th.TextSize)
	}
	if m3Title(th, pal, "t").TextSize < unit.Sp(18) || m3Sub(th, pal, "s").TextSize < unit.Sp(14.5) {
		t.Fatalf("expected larger readable typography scales")
	}

	if got := summarizeToastText("First line summary\nSecond line verbose detail"); got != "First line summary" {
		t.Fatalf("expected 1-line toast summary, got %q", got)
	}
	st.setToast("error", "", "Something failed\ndetailed trace", false)
	if st.toastKind != "error" || st.jobErr != "Something failed" || st.toastExpires.IsZero() {
		t.Fatalf("unexpected error toast state: kind=%q err=%q exp=%v", st.toastKind, st.jobErr, st.toastExpires)
	}

	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")
	_ = accounts.SetActiveTarget("user1@example.com", "both")
	_ = accounts.SetSharedAppIde(false)
	_ = accounts.SetActiveTarget("user2@example.com", "ide")
	snap := accounts.LoadSnapshot()
	if snap.SharedAppIde {
		t.Fatalf("expected SharedAppIde=false after toggle")
	}
	if snap.ActiveApp != "user1@example.com" || snap.ActiveIde != "user2@example.com" {
		t.Fatalf("expected separate App=%q IDE=%q, got App=%q IDE=%q", "user1@example.com", "user2@example.com", snap.ActiveApp, snap.ActiveIde)
	}

	// Simulate an older in-memory router omitting top-level shared_app_ide: disk __shared_app_ide=false must win.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"accounts":[{"email":"user1@example.com"},{"email":"user2@example.com"}],"bindings":{},"active_default":"user1@example.com"}`))
	}))
	defer srv.Close()
	port := strings.TrimPrefix(srv.URL, "http://127.0.0.1:")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", port)
	snapOnline := accounts.LoadSnapshot()
	if snapOnline.SharedAppIde {
		t.Fatalf("expected disk __shared_app_ide=false to override legacy router without shared_app_ide")
	}
	if snapOnline.ActiveIde != "user2@example.com" {
		t.Fatalf("expected disk ActiveIde=user2@example.com, got %q", snapOnline.ActiveIde)
	}

	// Verify selectable label helper, responsive wrap row, and responsive multi-column grid
	sel1 := st.sel("row1")
	sel2 := st.sel("row1")
	if sel1 == nil || sel1 != sel2 {
		t.Fatalf("expected stable per-key selectable state")
	}
	var ops op.Ops
	gtx := layout.Context{
		Ops:         &ops,
		Constraints: layout.Constraints{Max: image.Pt(320, 800)},
	}
	var clicks [4]widget.Clickable
	wrapDims := m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
		appleButton(th, pal, &clicks[0], "Smart Quota Failover", true).Layout,
		appleButton(th, pal, &clicks[1], "Strict Manual", false).Layout,
		appleButton(th, pal, &clicks[2], "Smart Switch Best", false).Layout,
		appleButton(th, pal, &clicks[3], "Refresh Quotas", false).Layout,
	)
	if wrapDims.Size.X > 320 || wrapDims.Size.Y <= 40 || wrapDims.Size.Y > 220 {
		t.Fatalf("unexpected wrap row dimensions at 320px width: %+v", wrapDims.Size)
	}
	gridDims := m3ResponsiveGrid(gtx, unit.Dp(200), unit.Dp(8), unit.Dp(8),
		m3Body(th, pal, "A").Layout,
		m3Body(th, pal, "B").Layout,
		m3Body(th, pal, "C").Layout,
	)
	if gridDims.Size.X != 320 || gridDims.Size.Y <= 0 {
		t.Fatalf("unexpected responsive grid dims: %+v", gridDims.Size)
	}

	// Verify remote patch_versions.json update detection flags outdated local patches
	regSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"patches":{"selector":{"label":"Multi-Account & Router","version":"9.9.9","targets":["app","ide"]}}}`))
	}))
	defer regSrv.Close()
	t.Setenv("ANTIGRAVITY_PATCH_REGISTRY_URL", regSrv.URL)
	remMap, err := updater.FetchRemotePatchRegistry(t.Context())
	if err != nil || remMap["selector"].Version != "9.9.9" {
		t.Fatalf("FetchRemotePatchRegistry failed: err=%v map=%+v", err, remMap)
	}
	fakeApp := filepath.Join(tmp, "app-remote-check")
	_ = os.MkdirAll(filepath.Join(fakeApp, "resources"), 0o755)
	_ = patcher.RecordManifestApplied("app", filepath.Join(fakeApp, "resources"), "selector", "3.5.0")
	statuses := patcher.InspectTargetWithRemote("app", fakeApp, remMap)
	foundOutdated := false
	for _, ps := range statuses {
		if ps.ID == "selector" && ps.Installed && ps.Outdated && ps.LatestVersion == "9.9.9" {
			foundOutdated = true
		}
	}
	if !foundOutdated {
		t.Fatalf("expected InspectTargetWithRemote to mark selector 3.5.0 outdated vs remote 9.9.9: %+v", statuses)
	}

	// Verify CheckSelf flags GUI binary outdated when remote main/VERSION OR remote patch_versions is ahead
	verSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("9.9.9\n"))
	}))
	defer verSrv.Close()
	t.Setenv("ANTIGRAVITY_REMOTE_VERSION_URL", verSrv.URL)
	sc := updater.CheckSelf(t.Context())
	if !sc.UpdateAvailable || sc.LatestVersion != "9.9.9" || sc.Reason == "" {
		t.Fatalf("expected CheckSelf to flag outdated GUI against remote VERSION 9.9.9, got %+v", sc)
	}

	sameVerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(version.Current() + "\n"))
	}))
	defer sameVerSrv.Close()
	t.Setenv("ANTIGRAVITY_REMOTE_VERSION_URL", sameVerSrv.URL)
	scPatch := updater.CheckSelf(t.Context())
	if !scPatch.UpdateAvailable || scPatch.Reason == "" {
		t.Fatalf("expected CheckSelf to flag outdated GUI when remote patch_versions is ahead, got %+v", scPatch)
	}

	// Verify outdated patch nav badge and per-patch Update button clickSet initialization
	stCheck := NewAppState(nil, appDir, ideDir)
	stCheck.idePatches = nil
	stCheck.appPatches = []patcher.TargetPatchStatus{
		{ID: "selector", Label: "Multi-Account & Router", Installed: true, InstalledVersion: "3.5.0", LatestVersion: "3.5.16", Outdated: true},
	}
	if lbl := stCheck.navLabelWithBadge(secPatches); lbl != "Patches & Updates (1)" {
		t.Fatalf("expected nav badge count (1), got %q", lbl)
	}
	if formatCompactTokensGo(1500) != "1.5K" || formatCompactTokensGo(2500000) != "2.50M" {
		t.Fatalf("unexpected token compact format")
	}

	// Verify Linux "(deleted)" executable path cleanup and GUI update progress state
	if got := updater.CleanExecutablePath("/home/user/.local/bin/antigravity-turbo (deleted)"); got != "/home/user/.local/bin/antigravity-turbo" {
		t.Fatalf("CleanExecutablePath mismatch: %q", got)
	}
	if exe := updater.ResolveExecutablePath(); exe == "" || strings.Contains(exe, "(deleted)") {
		t.Fatalf("ResolveExecutablePath returned invalid path: %q", exe)
	}
	stCheck.setGuiUpdateProgress(true, 64, "Downloading v2.6.3...")
	if !stCheck.guiUpdating || stCheck.guiUpdatePct != 64 || stCheck.guiUpdateStage != "Downloading v2.6.3..." {
		t.Fatalf("unexpected GUI update progress state: updating=%v pct=%d stage=%q", stCheck.guiUpdating, stCheck.guiUpdatePct, stCheck.guiUpdateStage)
	}
	stCheck.setGuiUpdateProgress(false, 0, "")
	if stCheck.guiUpdating || stCheck.guiUpdatePct != 0 {
		t.Fatalf("expected cleared GUI update progress state")
	}
}

func TestPatchSummaryUnpatchedVsUpToDateNoOpAndForceRepatch(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	unpatched := []patcher.TargetPatchStatus{
		{ID: "rtl", SupportedOnCurrentOS: true, Installed: false},
		{ID: "selector", SupportedOnCurrentOS: true, Installed: false},
		{ID: "window_bounds", SupportedOnCurrentOS: false, Installed: false},
	}
	tot, pat, out, miss, _, _ := patcher.SummarizeTargetPatches(unpatched)
	if tot != 2 || pat != 0 || out != 0 || miss != 2 {
		t.Fatalf("unexpected unpatched summary: tot=%d pat=%d out=%d miss=%d", tot, pat, out, miss)
	}

	// Build minimal mock IDE directory with all current-OS patches marked up to date
	ideDir := filepath.Join(tmp, "ide")
	outDir := filepath.Join(ideDir, "resources", "app", "out")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outDir, "main.js"), []byte("// mock main\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"checksums":{}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	embReg, err := version.LoadPatchRegistry()
	if err != nil {
		t.Fatal(err)
	}
	manifestPatches := map[string]patcher.AppliedPatch{}
	for _, st := range patcher.InspectTargetWithRemote("ide", ideDir, nil) {
		if st.SupportedOnCurrentOS {
			manifestPatches[st.ID] = patcher.AppliedPatch{Version: embReg[st.ID].Version}
		}
	}
	m := patcher.Manifest{Target: "ide", Patches: manifestPatches}
	if err := patcher.WriteManifestFile(filepath.Join(outDir, "suite_patches.json"), m); err != nil {
		t.Fatal(err)
	}

	_, appDirUnused := ideDir, ""
	_ = appDirUnused
	appDir2, ideDir2 := newMockTestDirs(t)
	_ = ideDir2
	st := NewAppState(nil, appDir2, ideDir)
	msgNoOp, err := st.syncOrApplyPatches("ide", false)
	if err != nil {
		t.Fatalf("syncOrApplyPatches(ide, false) unexpected error: %v", err)
	}
	if !strings.Contains(msgNoOp, "Already up to date") || !strings.Contains(msgNoOp, "Force Re-Patch") {
		t.Fatalf("expected Already up to date message without re-patching, got %q", msgNoOp)
	}

	// Non-force update check leaves main.js untouched; force=true re-patches cleanly.
	mainInfoBefore, _ := os.Stat(filepath.Join(outDir, "main.js"))
	_, _ = st.syncOrApplyPatches("ide", false)
	mainInfoAfter, _ := os.Stat(filepath.Join(outDir, "main.js"))
	if !mainInfoBefore.ModTime().Equal(mainInfoAfter.ModTime()) {
		t.Fatalf("expected non-force update check to leave main.js untouched")
	}

	msgForce, err := st.syncOrApplyPatches("ide", true)
	if err != nil {
		t.Fatalf("syncOrApplyPatches(ide, true) failed: %v", err)
	}
	if !strings.Contains(strings.ToLower(msgForce), "patch") {
		t.Fatalf("expected force re-patch status message, got %q", msgForce)
	}
	if _, statErr := os.Stat(filepath.Join(outDir, "suite_patches.json")); statErr != nil {
		t.Fatalf("expected suite_patches.json after force re-patch: %v", statErr)
	}
}

func TestAccountAppealURLRowMapping(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	accDir := filepath.Join(tmp, ".config", "antigravity", "accounts")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")
	t.Setenv("ANTIGRAVITY_TEST", "1")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tosAcc := `{"email":"tos@example.com","tier":"TOS Disabled","license_status":"tos_violation","appeal_url":"https://antigravity.google.com/appeal"}`
	if err := os.WriteFile(filepath.Join(accDir, "tos@example.com.json"), []byte(tosAcc), 0o600); err != nil {
		t.Fatal(err)
	}
	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	st.RefreshSync()
	if len(st.accRows) != 1 || st.accRows[0].verifyURL != "https://antigravity.google.com/appeal" {
		t.Fatalf("expected appeal_url mapped into accountRowBtns.verifyURL, got %+v", st.accRows)
	}
}

func TestPatchesAndUpdatesGuideAndPerPatchDescriptionsRender(t *testing.T) {
	reg, err := version.LoadPatchRegistry()
	if err != nil {
		t.Fatal(err)
	}
	for id, meta := range reg {
		if strings.TrimSpace(meta.Description) == "" {
			t.Fatalf("expected non-empty patch description for %q", id)
		}
	}

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	st.section = 2
	th, pal := NewAppleTheme(true)
	var ops op.Ops
	gtx := layout.Context{
		Ops: &ops,
		Constraints: layout.Constraints{
			Min: image.Pt(800, 600),
			Max: image.Pt(800, 600),
		},
	}
	dims := st.layoutPatchesAndUpdates(gtx, th, pal)
	if dims.Size.X <= 0 || dims.Size.Y <= 0 {
		t.Fatalf("expected positive dimensions rendering Patches & Updates view, got %+v", dims)
	}
}

func TestRunAsyncQueuesConcurrentJobsSequentially(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	var orderMu sync.Mutex
	var order []string
	started1 := make(chan struct{})
	release1 := make(chan struct{})

	st.runAsync("Updating APP patches", func() (string, error) {
		orderMu.Lock()
		order = append(order, "app-start")
		orderMu.Unlock()
		close(started1)
		<-release1
		orderMu.Lock()
		order = append(order, "app-end")
		orderMu.Unlock()
		return "App patched", nil
	})
	<-started1

	st.runAsync("Updating IDE patches", func() (string, error) {
		orderMu.Lock()
		order = append(order, "ide-start")
		order = append(order, "ide-end")
		orderMu.Unlock()
		return "IDE patched", nil
	})

	st.mu.Lock()
	qLen := len(st.jobQueue)
	st.mu.Unlock()
	if qLen != 1 {
		t.Fatalf("expected second distinct job queued (len=1), got %d", qLen)
	}

	close(release1)
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		st.mu.Lock()
		done := !st.jobRunning && len(st.jobQueue) == 0
		banner := st.jobBanner
		st.mu.Unlock()
		if done {
			if !strings.Contains(banner, "App patched") || !strings.Contains(banner, "IDE patched") {
				t.Fatalf("expected combined completion banner, got %q", banner)
			}
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	orderMu.Lock()
	got := strings.Join(order, ",")
	orderMu.Unlock()
	if got != "app-start,app-end,ide-start,ide-end" {
		t.Fatalf("expected strict FIFO sequential execution, got %q", got)
	}
}

func TestGithubStarLinkAndExternalURLSafety(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	if !strings.HasPrefix(updater.RepoURL, "https://github.com/RezaRashidi/antigravity-suite-manager") {
		t.Fatalf("unexpected RepoURL: %q", updater.RepoURL)
	}
	if err := openExternalURL(updater.RepoURL); err != nil {
		t.Fatalf("expected safe GitHub URL to succeed in test guard mode: %v", err)
	}
	if err := openExternalURL("javascript:alert(1)"); err == nil {
		t.Fatalf("expected non-http(s) URL to be rejected")
	}
	if err := openExternalURL("not a url"); err == nil {
		t.Fatalf("expected invalid URL to be rejected")
	}

	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	th, pal := NewAppleTheme(true)
	var ops op.Ops
	gtx := layout.Context{
		Ops: &ops,
		Constraints: layout.Constraints{
			Min: image.Pt(1024, 700),
			Max: image.Pt(1024, 700),
		},
	}
	if dims := st.layoutSidebar(gtx, th, pal); dims.Size.X <= 0 || dims.Size.Y <= 0 {
		t.Fatalf("expected valid sidebar dimensions, got %+v", dims)
	}
	if dims := st.layoutControlCenter(gtx, th, pal); dims.Size.X <= 0 || dims.Size.Y <= 0 {
		t.Fatalf("expected valid control center dimensions, got %+v", dims)
	}
}

func TestAllSectionsAndEventsRenderWithoutPanic(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	st.RefreshSync()
	th, pal := NewAppleTheme(false)
	var ops op.Ops
	gtx := layout.Context{
		Ops: &ops,
		Constraints: layout.Constraints{
			Min: image.Pt(1100, 720),
			Max: image.Pt(1100, 720),
		},
	}
	st.handleEvents(gtx)
	sections := []int{
		secControl, secAccounts, secCustomModels, secCodex, secGeminiKey,
		secPatches, secRTL, secFlagsUsage, secBackups, secNetwork, secErrors,
	}
	for _, sec := range sections {
		st.section = sec
		dims := st.layoutMain(gtx, th, pal)
		if dims.Size.X <= 0 || dims.Size.Y <= 0 {
			t.Fatalf("section %d rendered non-positive size: %+v", sec, dims)
		}
	}
}

func TestRunAsyncCoalescesRapidSameLabelJobs(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	started := make(chan struct{})
	release := make(chan struct{})
	var mu sync.Mutex
	var executed []string

	st.runAsync("Saving Utility Routing", func() (string, error) {
		mu.Lock()
		executed = append(executed, "first")
		mu.Unlock()
		close(started)
		<-release
		return "first", nil
	})
	<-started

	// Queue same-label A then rapidly replace with B: latest B must not be dropped.
	st.runAsync("Saving Utility Routing", func() (string, error) {
		mu.Lock()
		executed = append(executed, "stale-A")
		mu.Unlock()
		return "stale-A", nil
	})
	st.runAsync("Saving Utility Routing", func() (string, error) {
		mu.Lock()
		executed = append(executed, "latest-B")
		mu.Unlock()
		return "latest-B", nil
	})
	close(release)

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		st.mu.Lock()
		done := !st.jobRunning && len(st.jobQueue) == 0
		st.mu.Unlock()
		if done {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	mu.Lock()
	got := strings.Join(executed, ",")
	mu.Unlock()
	if got != "first,latest-B" {
		t.Fatalf("expected coalesced trailing execution [first,latest-B], got %q", got)
	}
}

func TestGuiConcurrentRefreshLayoutAndWorkersRaceFree(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	st.uiLoopActive.Store(true)
	var wg sync.WaitGroup
	stop := make(chan struct{})

	wg.Add(3)
	go func() {
		defer wg.Done()
		for i := 0; i < 8; i++ {
			st.RefreshSync()
			st.RefreshErrorsOnly()
			select {
			case <-stop:
				return
			default:
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 8; i++ {
			st.postUI(func() {
				st.addons.nativeKnown = true
				st.addons.codexLabelIn.SetText("")
				st.addons.cmStatusMsg = "ok"
			})
			st.runAsync("Concurrent worker", func() (string, error) {
				_, _, _, _ = st.getInstallDirs()
				return "done", nil
			})
			time.Sleep(5 * time.Millisecond)
		}
	}()
	go func() {
		defer wg.Done()
		var ops op.Ops
		gtx := layout.Context{Ops: &ops, Constraints: layout.Exact(image.Pt(1024, 700))}
		th, pal := NewAppleTheme(true)
		for i := 0; i < 20; i++ {
			st.handleEvents(gtx)
			_ = st.layoutMain(gtx, th, pal)
			ops.Reset()
			time.Sleep(3 * time.Millisecond)
		}
		close(stop)
	}()
	wg.Wait()
}

func TestHeadlessRenderAllTabsLightDarkAndNarrowNoPanic(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)
	for _, dark := range []bool{false, true} {
		th, pal := NewAppleTheme(dark)
		for _, pt := range []image.Point{image.Pt(1280, 760), image.Pt(480, 800)} {
			for sec := 0; sec < 8; sec++ {
				st.section = sec
				var ops op.Ops
				gtx := layout.Context{
					Ops:         &ops,
					Constraints: layout.Exact(pt),
				}
				dims := st.layoutMain(gtx, th, pal)
				if dims.Size.X <= 0 || dims.Size.Y <= 0 {
					t.Fatalf("section %d (dark=%v, size=%v) produced empty dims %+v", sec, dark, pt, dims.Size)
				}
			}
		}
	}
}

func TestThemeSingletonRuneTruncateInstanceIDSelectablesPruneAndPostUI(t *testing.T) {
	thLight1, _ := NewAppleTheme(false)
	thLight2, _ := NewAppleTheme(false)
	thDark1, _ := NewAppleTheme(true)
	thDark2, _ := NewAppleTheme(true)
	if thLight1 != thLight2 || thDark1 != thDark2 || thLight1 == thDark1 {
		t.Fatalf("expected singleton cached Light and Dark material themes")
	}

	persian := strings.Repeat("آ", 130)
	trunc := summarizeToastText(persian)
	if len([]rune(trunc)) != 115 {
		t.Fatalf("expected 115 runes after truncation, got %d (%q)", len([]rune(trunc)), trunc)
	}

	for _, okID := range []string{"app2", "clone-1.test_a"} {
		if !isValidInstanceID(okID) {
			t.Fatalf("expected valid instance ID %q", okID)
		}
	}
	for _, badID := range []string{"", "--yes", "../evil", "bad space", "-lead"} {
		if isValidInstanceID(badID) {
			t.Fatalf("expected invalid instance ID %q to be rejected", badID)
		}
	}

	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")
	appDir, ideDir := newMockTestDirs(t)
	st := NewAppState(nil, appDir, ideDir)

	_ = st.sel("acc:stale@example.com:hdr")
	_ = st.sel("bk:row:/tmp/gone.tar.gz")
	_ = st.sel("inst:hdr:gone-clone")
	_ = st.sel("cc:hdr")
	st.RefreshSync()
	if _, ok := st.selectables["acc:stale@example.com:hdr"]; ok {
		t.Fatalf("expected stale acc selectable pruned")
	}
	if _, ok := st.selectables["bk:row:/tmp/gone.tar.gz"]; ok {
		t.Fatalf("expected stale backup selectable pruned")
	}
	if _, ok := st.selectables["inst:hdr:gone-clone"]; ok {
		t.Fatalf("expected stale instance selectable pruned")
	}
	if _, ok := st.selectables["cc:hdr"]; !ok {
		t.Fatalf("expected static selectable cc:hdr preserved")
	}

	// Verify widget reuse across refreshes
	prevInstBtn := st.instBtns[0]
	st.RefreshSync()
	if len(st.instBtns) == 0 || st.instBtns[0] != prevInstBtn {
		t.Fatalf("expected existing instanceRowBtn pointer reused across RefreshSync")
	}

	// Verify flushPendingUI invokes postUI callbacks outside s.mu (can call setToast without deadlock)
	st.uiLoopActive.Store(true)
	done := make(chan struct{})
	st.postUI(func() {
		st.setToast("info", "safe outside lock", "", false)
		close(done)
	})
	st.flushPendingUI()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatalf("flushPendingUI deadlocked or did not invoke postUI callback")
	}
}
