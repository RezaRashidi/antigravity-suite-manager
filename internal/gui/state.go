package gui

import (
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gioui.org/app"
	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// AppState manages the 8-section Material Design 3 GUI state & background jobs matching In-App Turbo.
type AppState struct {
	mu      sync.Mutex
	win     *app.Window
	appOv   string
	ideOv   string
	dark    bool
	section int // 0..7

	// Snapshot state
	appInfo            paths.InstallInfo
	ideInfo            paths.InstallInfo
	appPatches         []patcher.TargetPatchStatus
	idePatches         []patcher.TargetPatchStatus
	instances          []InstanceItem
	selectedInst       int
	featureMap         map[string]features.FeatureSpec
	netReport          netprobe.Report
	proxyCfg           ProxyConfig
	failoverPolicy     string
	rtlCfg             RtlConfig
	selfCheck          updater.SelfCheckResult
	remotePatches      map[string]version.PatchMeta
	remotePatchErr     string
	appReleases        []installer.Release
	ideReleases        []installer.Release
	accSnapshot        accounts.Snapshot
	backupsList        []backups.BackupEntry
	backupManifest     []backups.CategorySpec
	errors             []ErrorRecord
	logTail            string
	cliOutput          string
	modelsOnline       map[int]bool
	expFlags           map[string]bool
	todayUsage         UsageDashboardData
	rangeUsage         UsageDashboardData
	usageRange         string
	selectedUsageDay   int
	jobRunning         bool
	jobQueue           []asyncJob
	guiUpdating        bool
	guiUpdatePct       int
	guiUpdateStage     string
	remoteCheckRunning bool
	activeJobLabel     string
	jobBanner          string
	jobErr             string
	toastKind          string
	toastExpires       time.Time
	lastRefresh        time.Time
	lastErrPoll        time.Time
	lastErrQuery       string
	activeTarget       string // "app" or "ide"

	// Confirm-twice map for destructive actions
	confirmKeys map[string]time.Time
	selectables map[string]*widget.Selectable

	// Sidebar & header widgets
	navBtns       [11]widget.Clickable
	themeBtn      widget.Clickable
	themeBool     widget.Bool
	refreshBtn    widget.Clickable
	toastCloseBtn widget.Clickable
	githubBtn     widget.Clickable

	// Control Center & Per-Instance widgets
	guiUpdateBtn     widget.Clickable
	appKpiUpdateBtn  widget.Clickable
	ideKpiUpdateBtn  widget.Clickable
	ccGithubBtn      widget.Clickable
	checkAllUpdBtn   widget.Clickable
	updAllPatchesBtn widget.Clickable
	openUsageTabBtn  widget.Clickable
	todayUsageRefBtn widget.Clickable
	instBtns         []*instanceRowBtn
	instLaunchBtn    widget.Clickable
	instToggleHist   widget.Clickable
	instToggleSkills widget.Clickable
	instToggleAccts  widget.Clickable
	instToggleKey    widget.Clickable
	instRelocateBtn  widget.Clickable
	instShortcutBtn  widget.Clickable
	instDeleteBtn    widget.Clickable
	instUpdateBtn    widget.Clickable
	instCreateBtn    widget.Clickable
	instHistSelBtn   widget.Clickable
	instTypeSelBtn   widget.Clickable
	instNewHist      string
	instNewType      string
	applyDirBtn      widget.Clickable
	detectRelocBtn   widget.Clickable
	shortcutBtn      widget.Clickable

	// Accounts & Quotas widgets
	accRows          []*accountRowBtns
	accSharedBtn     widget.Clickable
	smartSwitchBtn   widget.Clickable
	accAddOAuthBtn   widget.Clickable
	accRefreshAllBtn widget.Clickable
	policySmartBtn   widget.Clickable
	policyManualBtn  widget.Clickable
	prov             providerUIState
	addons           addonUIState

	// Patches, Updates, Checksums, Experiments & Models widgets
	targetAppBtn     widget.Clickable
	targetIdeBtn     widget.Clickable
	updTargetBtn     widget.Clickable
	patchAllBtn      widget.Clickable
	forceRepatchBtn  widget.Clickable
	unpatchAllBtn    widget.Clickable
	syncChecksumsBtn widget.Clickable
	patchToggles     map[string]*patchClickSet

	// RTL & Reading widgets
	rtlEnableBool widget.Bool
	rtlForceBool  widget.Bool
	rtlFsBtn      widget.Clickable
	rtlLhBtn      widget.Clickable
	rtlSaveBtn    widget.Clickable

	// Flags & Usage widgets
	expToggles          []*expFlagSet
	saveExpBtn          widget.Clickable
	usageRangeBtns      [7]widget.Clickable // today, yesterday, 48h, 7d, 30d, all, custom
	usageDashRefreshBtn widget.Clickable
	usageCustomApplyBtn widget.Clickable
	usageDayBtns        []*usageBarBtn

	// Updates & Repo widgets
	selfUpdateBtn    widget.Clickable
	checkReleasesBtn widget.Clickable
	installLatestBtn widget.Clickable
	forceReinstBtn   widget.Clickable
	updateRepoBtn    widget.Clickable
	installUrlBtn    widget.Clickable
	appRelBtns       []*releaseBtn
	ideRelBtns       []*releaseBtn

	// Backups, Data, Export/Import & Icons widgets
	selectedBackupIdx int
	backupCatBtns     [5]widget.Clickable // all, history, suite, app, ide selector cards
	backupCreateBtn   widget.Clickable
	backupRefreshBtn  widget.Clickable
	backupRows        []*backupRowBtn
	exportBtns        [3]widget.Clickable // history, suite, all
	importArchiveBtn  widget.Clickable
	cleanCacheBtn     widget.Clickable
	cleanDataBtns     [4]widget.Clickable // app, ide, history, all
	uninstallBtns     [4]widget.Clickable // app-keep, app-purge, ide-keep, ide-purge
	migrateChatsBtn   widget.Clickable
	iconApplyBtn      widget.Clickable
	iconAcc1CycleBtn  widget.Clickable
	iconAcc2CycleBtn  widget.Clickable
	iconIdeCycleBtn   widget.Clickable
	iconAcc1Theme     string
	iconAcc2Theme     string
	iconIdeTheme      string

	// Network, Benchmarks & Services widgets
	proxyModeBtns [4]widget.Clickable // auto, direct (inc. tun), http, socks5
	proxySaveBtn  widget.Clickable
	netScanBtn    widget.Clickable
	benchGoBtn    widget.Clickable
	benchFullBtn  widget.Clickable
	usageBtn      widget.Clickable
	restartSvcBtn widget.Clickable
	candBtns      []*candBtn

	// Errors & Traffic widgets
	errSearchBtn  widget.Clickable
	errClearBtn   widget.Clickable
	errRefreshBtn widget.Clickable
	errAutoBool   widget.Bool
	errCopyBtns   []widget.Clickable

	// Text inputs
	customURLIn   widget.Editor
	proxyURLIn    widget.Editor
	errSearchIn   widget.Editor
	instNameIn    widget.Editor
	appDirIn      widget.Editor
	ideDirIn      widget.Editor
	importPathIn  widget.Editor
	backupLabelIn widget.Editor
	rtlFaIn       widget.Editor
	rtlEnIn       widget.Editor
	rtlCodeIn     widget.Editor
	usageFromIn   widget.Editor
	usageToIn     widget.Editor

	list         widget.List
	navList      widget.List
	pendingSnap  *refreshSnapshot
	pendingUsage *pendingUsageUpdate
	pendingRem   *pendingRemoteUpdate
	pendingUIFns []func()
	errPollBusy  atomic.Bool
	uiLoopActive atomic.Bool
}

func (s *AppState) isDirectHeadlessUI() bool {
	return s.win == nil && !s.uiLoopActive.Load()
}

func newShellAppState(w *app.Window, appDirOv, ideDirOv string) *AppState {
	isDark := DetectSystemDarkTheme()
	st := &AppState{
		win:              w,
		appOv:            appDirOv,
		ideOv:            ideDirOv,
		dark:             isDark,
		themeBool:        widget.Bool{Value: isDark},
		activeTarget:     "app",
		usageRange:       "7d",
		selectedUsageDay: -1,
		instNewHist:      "shared",
		instNewType:      "app",
		iconAcc1Theme:    "black",
		iconAcc2Theme:    "black",
		iconIdeTheme:     "white",
		featureMap:       features.ByID(),
		backupManifest:   backups.CategoryManifest(),
		confirmKeys:      map[string]time.Time{},
		patchToggles:     map[string]*patchClickSet{},
		modelsOnline:     map[int]bool{},
		expFlags:         map[string]bool{},
	}
	st.list.Axis = 1
	st.navList.Axis = 1
	for _, ed := range []*widget.Editor{
		&st.customURLIn, &st.proxyURLIn, &st.errSearchIn, &st.instNameIn,
		&st.appDirIn, &st.ideDirIn, &st.importPathIn, &st.backupLabelIn,
		&st.rtlFaIn, &st.rtlEnIn, &st.rtlCodeIn, &st.usageFromIn, &st.usageToIn,
	} {
		ed.SingleLine = true
	}
	todayStr := time.Now().Format("2006-01-02")
	st.usageFromIn.SetText(time.Now().AddDate(0, 0, -2).Format("2006-01-02"))
	st.usageToIn.SetText(todayStr)
	for _, item := range expDefaultsCatalog {
		st.expToggles = append(st.expToggles, &expFlagSet{id: item.id, label: item.label})
	}
	st.prov.init()
	st.addons.init()
	return st
}

// NewAppState constructs an AppState snapshot synchronized with local App/IDE state.
func NewAppState(w *app.Window, appDirOv, ideDirOv string) *AppState {
	st := newShellAppState(w, appDirOv, ideDirOv)
	st.RefreshSync()
	return st
}

func (s *AppState) isFeatureVisible(id string) bool {
	f, ok := s.featureMap[id]
	if !ok {
		return true
	}
	return f.SupportedOnCurrentOS
}

func (s *AppState) invalidate() {
	if s.win != nil {
		s.win.Invalidate()
	}
}

func summarizeToastText(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	for _, ln := range strings.Split(s, "\n") {
		t := strings.TrimSpace(ln)
		if t != "" {
			if len(t) > 115 {
				return t[:112] + "..."
			}
			return t
		}
	}
	return s
}

func (s *AppState) setBanner(msg, errMsg string, running bool) {
	kind := "info"
	if errMsg != "" {
		kind = "error"
	} else if !running && msg != "" {
		kind = "success"
	}
	s.setToast(kind, msg, errMsg, running)
}

func (s *AppState) setToast(kind, msg, errMsg string, running bool) {
	s.mu.Lock()
	s.toastKind = kind
	s.jobBanner = summarizeToastText(msg)
	s.jobErr = summarizeToastText(errMsg)
	if running {
		s.jobRunning = true
	} else if s.activeJobLabel == "" && len(s.jobQueue) == 0 {
		s.jobRunning = false
	}
	if !running {
		if errMsg != "" {
			s.toastKind = "error"
			s.toastExpires = time.Now().Add(9 * time.Second)
		} else if s.jobBanner != "" {
			if kind == "warning" {
				s.toastExpires = time.Now().Add(5 * time.Second)
			} else {
				s.toastExpires = time.Now().Add(4500 * time.Millisecond)
			}
		} else {
			s.toastExpires = time.Time{}
		}
	} else {
		s.toastKind = "info"
		s.toastExpires = time.Time{}
	}
	s.mu.Unlock()
	s.invalidate()
}

func (s *AppState) dismissBanner() {
	s.mu.Lock()
	s.jobBanner = ""
	s.jobErr = ""
	s.toastKind = ""
	s.toastExpires = time.Time{}
	s.mu.Unlock()
	s.invalidate()
}

func (s *AppState) sel(key string) *widget.Selectable {
	if s.selectables == nil {
		s.selectables = map[string]*widget.Selectable{}
	}
	st := s.selectables[key]
	if st == nil {
		st = &widget.Selectable{}
		s.selectables[key] = st
	}
	return st
}

func (s *AppState) isConfirmArmed(key string) bool {
	exp, ok := s.confirmKeys[key]
	if !ok {
		return false
	}
	if time.Now().After(exp) {
		delete(s.confirmKeys, key)
		return false
	}
	return true
}

func (s *AppState) armOrConsumeConfirm(key, prompt string) bool {
	if s.isConfirmArmed(key) {
		delete(s.confirmKeys, key)
		return true
	}
	s.confirmKeys[key] = time.Now().Add(4500 * time.Millisecond)
	s.setToast("warning", prompt, "", false)
	return false
}

func (s *AppState) runAsync(label string, fn func() (string, error)) {
	if fn == nil {
		return
	}
	s.mu.Lock()
	if s.jobRunning {
		for i := range s.jobQueue {
			if s.jobQueue[i].label == label {
				s.jobQueue[i].fn = fn
				s.toastKind = "info"
				s.jobBanner = fmt.Sprintf("%s... (%d queued)", s.activeJobLabel, len(s.jobQueue))
				s.toastExpires = time.Time{}
				s.mu.Unlock()
				s.invalidate()
				return
			}
		}
		s.jobQueue = append(s.jobQueue, asyncJob{label: label, fn: fn})
		s.toastKind = "info"
		s.jobBanner = fmt.Sprintf("%s... (+%d queued: %s)", s.activeJobLabel, len(s.jobQueue), label)
		s.toastExpires = time.Time{}
		s.mu.Unlock()
		s.invalidate()
		return
	}
	s.jobRunning = true
	s.activeJobLabel = label
	s.toastKind = "info"
	s.jobBanner = label + "..."
	s.jobErr = ""
	s.toastExpires = time.Time{}
	s.mu.Unlock()
	s.invalidate()

	go func(curLabel string, curFn func() (string, error)) {
		var completed []string
		var lastErr error
		for {
			out, err := curFn()
			s.RefreshSync()
			s.mu.Lock()
			if err != nil {
				lastErr = err
			} else if out != "" {
				s.cliOutput = out
				completed = append(completed, summarizeToastText(out))
			}
			if len(s.jobQueue) > 0 {
				next := s.jobQueue[0]
				s.jobQueue = s.jobQueue[1:]
				curLabel = next.label
				curFn = next.fn
				s.activeJobLabel = curLabel
				s.toastKind = "info"
				if len(s.jobQueue) > 0 {
					s.jobBanner = fmt.Sprintf("%s... (%d more queued)", curLabel, len(s.jobQueue))
				} else {
					s.jobBanner = curLabel + "..."
				}
				s.jobErr = ""
				s.toastExpires = time.Time{}
				s.mu.Unlock()
				s.invalidate()
				continue
			}
			s.jobRunning = false
			s.activeJobLabel = ""
			if lastErr != nil {
				s.toastKind = "error"
				s.jobErr = summarizeToastText(lastErr.Error())
				s.jobBanner = ""
				s.toastExpires = time.Now().Add(9 * time.Second)
			} else {
				s.toastKind = "success"
				if len(completed) > 1 {
					s.jobBanner = summarizeToastText(strings.Join(completed, " | "))
				} else if len(completed) == 1 {
					s.jobBanner = completed[0]
				} else {
					s.jobBanner = ""
				}
				s.jobErr = ""
				if s.jobBanner != "" {
					s.toastExpires = time.Now().Add(4500 * time.Millisecond)
				}
			}
			s.mu.Unlock()
			s.invalidate()
			return
		}
	}(label, fn)
}

func isLocalPortOpen(port int) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 180*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}
