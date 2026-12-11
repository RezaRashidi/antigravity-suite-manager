package gui

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"gioui.org/app"
	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// ErrorRecord mirrors entries written to ~/.config/antigravity/logs/errors.jsonl.
type ErrorRecord struct {
	ErrorID          string `json:"errorId"`
	TS               string `json:"ts"`
	LocalTime        string `json:"localTime"`
	Category         string `json:"category"`
	Model            string `json:"model"`
	CascadeID        string `json:"cascadeId"`
	Account          string `json:"account"`
	RequestedAccount string `json:"requestedAccount"`
	ActualAccount    string `json:"actualAccount"`
	StatusCode       int    `json:"statusCode"`
	Reason           string `json:"reason"`
	Proxy            string `json:"proxy"`
	Error            string `json:"error"`
}

// InstanceItem describes a detected primary App/IDE or custom clone profile.
type InstanceItem struct {
	ID           string
	Name         string
	Kind         string // "app" | "ide"
	EngineDir    string
	Executable   string
	ProfileDir   string
	Version      string
	Installed    bool
	HistoryMode  string
	SkillsMode   string
	AccountsMode string
	KeyringMode  string
	IsPrimary    bool
}

// RtlConfig mirrors ~/.config/antigravity/rtl_config.json.
type RtlConfig struct {
	IsRTL    bool   `json:"isRTL"`
	ForceRTL bool   `json:"forceRTL"`
	FaFont   string `json:"faFont"`
	EnFont   string `json:"enFont"`
	CodeFont string `json:"codeFont"`
	LH       string `json:"lh"`
	FS       string `json:"fs"`
	FW       string `json:"fw"`
}

// ProxyConfig mirrors ~/.config/antigravity/proxy_config.json.
type ProxyConfig struct {
	Mode string `json:"mode"`
	URL  string `json:"url"`
}

type patchClickSet struct {
	target    string
	patchID   string
	toggle    widget.Bool
	updateBtn widget.Clickable
}

type expFlagSet struct {
	id     string
	label  string
	toggle widget.Bool
}

type releaseBtn struct {
	rel installer.Release
	btn widget.Clickable
}

type accountRowBtns struct {
	email      string
	verifyURL  string
	setActive  widget.Clickable
	setApp     widget.Clickable
	setIde     widget.Clickable
	refreshOne widget.Clickable
	setPrim    widget.Clickable
	moveUp     widget.Clickable
	moveDown   widget.Clickable
	copyVerify widget.Clickable
	remove     widget.Clickable
}

type backupRowBtn struct {
	entry   backups.BackupEntry
	restore widget.Clickable
}

type instanceRowBtn struct {
	inst       InstanceItem
	selectBtn  widget.Clickable
	launchBtn  widget.Clickable
	patchBtn   widget.Clickable
	installBtn widget.Clickable
}

type candBtn struct {
	cand netprobe.Candidate
	btn  widget.Clickable
}

// UsageTotals mirrors totals/allAccountsTotals from /api/usage/dashboard.
type UsageTotals struct {
	Sessions        int     `json:"sessions"`
	Turns           int     `json:"turns"`
	InputTokens     int64   `json:"inputTokens"`
	CacheReadTokens int64   `json:"cacheReadTokens"`
	OutputTokens    int64   `json:"outputTokens"`
	TotalTokens     int64   `json:"totalTokens"`
	CostUsd         float64 `json:"costUsd"`
	CacheHitPct     float64 `json:"cacheHitPct"`
}

// UsageModelItem describes per-model token consumption.
type UsageModelItem struct {
	Model           string  `json:"model"`
	Turns           int     `json:"turns"`
	InputTokens     int64   `json:"inputTokens"`
	CacheReadTokens int64   `json:"cacheReadTokens"`
	OutputTokens    int64   `json:"outputTokens"`
	TotalTokens     int64   `json:"totalTokens"`
	CostUsd         float64 `json:"costUsd"`
}

// UsageAccountItem describes per-account tokens and its nested per-model breakdown.
type UsageAccountItem struct {
	Email           string           `json:"email"`
	Sessions        int              `json:"sessions"`
	Turns           int              `json:"turns"`
	InputTokens     int64            `json:"inputTokens"`
	CacheReadTokens int64            `json:"cacheReadTokens"`
	OutputTokens    int64            `json:"outputTokens"`
	TotalTokens     int64            `json:"totalTokens"`
	CostUsd         float64          `json:"costUsd"`
	Models          []UsageModelItem `json:"models"`
}

// UsageDailyAccount describes per-account tokens within a single timeline bar.
type UsageDailyAccount struct {
	Email       string  `json:"email"`
	Turns       int     `json:"turns"`
	TotalTokens int64   `json:"totalTokens"`
	CostUsd     float64 `json:"costUsd"`
}

// UsageModelAccountEntry captures exact per-model + per-account consumption inside one timeline bar.
type UsageModelAccountEntry struct {
	Model       string  `json:"model"`
	Account     string  `json:"account"`
	Inp         int64   `json:"inp"`
	Cache       int64   `json:"cache"`
	Out         int64   `json:"out"`
	TotalTokens int64   `json:"totalTokens"`
	Turns       int     `json:"turns"`
	CostUsd     float64 `json:"costUsd"`
}

// UsageDailyBar represents one interactive bar (hour or day) in the adaptive usage timeline chart.
type UsageDailyBar struct {
	Day                string                       `json:"day"`
	Label              string                       `json:"label"`
	Inp                int64                        `json:"inp"`
	Cache              int64                        `json:"cache"`
	Out                int64                        `json:"out"`
	TotalTokens        int64                        `json:"totalTokens"`
	Turns              int                          `json:"turns"`
	CostUsd            float64                      `json:"costUsd"`
	ModelsTokens       map[string]int64             `json:"modelsTokens"`
	Accounts           map[string]UsageDailyAccount `json:"accounts"`
	ModelAccountMatrix []UsageModelAccountEntry     `json:"modelAccountMatrix"`
}

// UsageDashboardData mirrors /api/usage/dashboard JSON response.
type UsageDashboardData struct {
	Range             string             `json:"range"`
	TimelineMode      string             `json:"timelineMode"`
	TimelineLabel     string             `json:"timelineLabel"`
	Totals            UsageTotals        `json:"totals"`
	AllAccountsTotals UsageTotals        `json:"allAccountsTotals"`
	Accounts          []UsageAccountItem `json:"accounts"`
	Models            []UsageModelItem   `json:"models"`
	AllModels         []UsageModelItem   `json:"allModels"`
	DailySeries       []UsageDailyBar    `json:"dailySeries"`
	TimelineSeries    []UsageDailyBar    `json:"timelineSeries"`
}

type usageBarBtn struct {
	bar UsageDailyBar
	btn widget.Clickable
}

// AppState manages the 8-section Material Design 3 GUI state & background jobs matching In-App Turbo.
type AppState struct {
	mu      sync.Mutex
	win     *app.Window
	appOv   string
	ideOv   string
	dark    bool
	section int // 0..7

	// Snapshot state
	appInfo        paths.InstallInfo
	ideInfo        paths.InstallInfo
	appPatches     []patcher.TargetPatchStatus
	idePatches     []patcher.TargetPatchStatus
	instances      []InstanceItem
	selectedInst   int
	featureMap     map[string]features.FeatureSpec
	netReport      netprobe.Report
	proxyCfg       ProxyConfig
	failoverPolicy string
	rtlCfg         RtlConfig
	selfCheck      updater.SelfCheckResult
	remotePatches  map[string]version.PatchMeta
	remotePatchErr string
	appReleases    []installer.Release
	ideReleases    []installer.Release
	accSnapshot    accounts.Snapshot
	backupsList    []backups.BackupEntry
	backupManifest []backups.CategorySpec
	errors         []ErrorRecord
	logTail        string
	cliOutput      string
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
	activeTarget       string // "app" or "ide"

	// Confirm-twice map for destructive actions
	confirmKeys map[string]time.Time
	selectables map[string]*widget.Selectable

	// Sidebar & header widgets
	navBtns       [8]widget.Clickable
	themeBtn      widget.Clickable
	themeBool     widget.Bool
	refreshBtn    widget.Clickable
	toastCloseBtn widget.Clickable

	// Control Center & Per-Instance widgets
	guiUpdateBtn     widget.Clickable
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
	proxyModeBtns [5]widget.Clickable // auto, tun, http, socks5, direct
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

	list widget.List
}

var expDefaultsCatalog = []struct {
	id    string
	label string
}{
	{"enable-input-draft-persistence", "Input Draft Persistence"},
	{"configure-artifact-width", "Configurable Artifact Width"},
	{"enable-conversation-forking", "Conversation Forking"},
	{"enable-context-usage-indicator", "Context Usage Indicator"},
	{"enable-auto-recover-stall", "Auto-Recover Thinking Stall"},
	{"enable-clean-copy-and-save", "Clean Copy & Save Responses"},
	{"enable-fulltext-search", "Fulltext Search"},
	{"enable-speed-telemetry", "Speed Telemetry"},
	{"enable-open-in-ide-button", "Open in IDE Button"},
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
	return st
}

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

type asyncJob struct {
	label string
	fn    func() (string, error)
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
		alreadyPending := s.activeJobLabel == label
		if !alreadyPending {
			for _, q := range s.jobQueue {
				if q.label == label {
					alreadyPending = true
					break
				}
			}
		}
		if alreadyPending {
			s.toastKind = "info"
			s.jobBanner = fmt.Sprintf("%s... (%d queued)", s.activeJobLabel, len(s.jobQueue))
			s.toastExpires = time.Time{}
			s.mu.Unlock()
			s.invalidate()
			return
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

// RefreshSync refreshes local filesystem state + fast loopback checks.
func (s *AppState) RefreshSync() {
	s.mu.Lock()
	remoteMap := s.remotePatches
	s.mu.Unlock()
	appInfo := paths.DetectApp(s.appOv)
	ideInfo := paths.DetectIDE(s.ideOv)
	appPatches := patcher.InspectTargetWithRemote("app", appInfo.Dir, remoteMap)
	idePatches := patcher.InspectTargetWithRemote("ide", ideInfo.Dir, remoteMap)
	insts := detectAllInstances(appInfo, ideInfo)
	netRep := netprobe.Discover()
	pCfg := readProxyConfigFile()
	fPol := readFailoverPolicyFile()
	rtl := readRtlConfigFile()
	accSnap := accounts.LoadSnapshot()
	bkList, _ := backups.List()
	errs := readErrorRecords(s.errSearchIn.Text(), 40)
	tail := readTurboLogsTail(s.errSearchIn.Text())
	expMap := readExperimentsFlagsFile()
	m50998 := isLocalPortOpen(50998)
	m50999 := isLocalPortOpen(50999)

	s.mu.Lock()
	s.appInfo = appInfo
	s.ideInfo = ideInfo
	s.appPatches = appPatches
	s.idePatches = idePatches
	s.instances = insts
	if s.selectedInst >= len(insts) {
		s.selectedInst = 0
	}
	s.netReport = netRep
	s.proxyCfg = pCfg
	s.failoverPolicy = fPol
	s.rtlCfg = rtl
	s.rtlEnableBool.Value = rtl.IsRTL
	s.rtlForceBool.Value = rtl.ForceRTL
	s.accSnapshot = accSnap
	s.backupsList = bkList
	s.errors = errs
	s.logTail = tail
	s.expFlags = expMap
	s.modelsOnline[50998] = m50998
	s.modelsOnline[50999] = m50999
	s.lastRefresh = time.Now()
	s.lastErrPoll = time.Now()

	if s.appDirIn.Text() == "" {
		s.appDirIn.SetText(appInfo.Dir)
	}
	if s.ideDirIn.Text() == "" {
		s.ideDirIn.SetText(ideInfo.Dir)
	}
	if s.proxyURLIn.Text() == "" && pCfg.URL != "" {
		s.proxyURLIn.SetText(pCfg.URL)
	}
	if s.rtlFaIn.Text() == "" && rtl.FaFont != "" {
		s.rtlFaIn.SetText(rtl.FaFont)
	}
	if s.rtlEnIn.Text() == "" && rtl.EnFont != "" {
		s.rtlEnIn.SetText(rtl.EnFont)
	}
	if s.rtlCodeIn.Text() == "" && rtl.CodeFont != "" {
		s.rtlCodeIn.SetText(rtl.CodeFont)
	}

	syncPatch := func(tgt string, list []patcher.TargetPatchStatus) {
		for _, p := range list {
			k := tgt + ":" + p.ID
			cs, ok := s.patchToggles[k]
			if !ok {
				cs = &patchClickSet{target: tgt, patchID: p.ID}
				s.patchToggles[k] = cs
			}
			cs.toggle.Value = p.Installed
		}
	}
	syncPatch("app", appPatches)
	syncPatch("ide", idePatches)

	for _, ef := range s.expToggles {
		if v, ok := expMap[ef.id]; ok {
			ef.toggle.Value = v
		} else {
			ef.toggle.Value = true
		}
	}

	s.instBtns = make([]*instanceRowBtn, 0, len(insts))
	for _, in := range insts {
		s.instBtns = append(s.instBtns, &instanceRowBtn{inst: in})
	}

	s.accRows = make([]*accountRowBtns, 0, len(accSnap.Accounts))
	for _, a := range accSnap.Accounts {
		actionURL := a.ActionURL
		if actionURL == "" {
			actionURL = a.AppealURL
		}
		if actionURL == "" {
			actionURL = a.VerifyURL
		}
		s.accRows = append(s.accRows, &accountRowBtns{email: a.Email, verifyURL: actionURL})
	}

	s.backupRows = make([]*backupRowBtn, 0, len(bkList))
	for _, bk := range bkList {
		s.backupRows = append(s.backupRows, &backupRowBtn{entry: bk})
	}

	s.candBtns = make([]*candBtn, 0, len(netRep.Candidates))
	for _, c := range netRep.Candidates {
		s.candBtns = append(s.candBtns, &candBtn{cand: c})
	}
	s.errCopyBtns = make([]widget.Clickable, len(errs))
	ur := s.usageRange
	if ur == "" {
		ur = "7d"
	}
	s.mu.Unlock()
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		s.RefreshUsageAsync(ur)
	}
}

func fetchUsageDashboardHTTP(rangeStr, fromStr, toStr string) (UsageDashboardData, bool) {
	var out UsageDashboardData
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return out, false
	}
	cl := &http.Client{Timeout: 3500 * time.Millisecond}
	u := accounts.RouterBaseURL() + "/api/usage/dashboard?range=" + url.QueryEscape(rangeStr) + "&account=all"
	if rangeStr == "custom" {
		if strings.TrimSpace(fromStr) != "" {
			u += "&from=" + url.QueryEscape(strings.TrimSpace(fromStr))
		}
		if strings.TrimSpace(toStr) != "" {
			u += "&to=" + url.QueryEscape(strings.TrimSpace(toStr))
		}
	}
	resp, err := cl.Get(u)
	if err != nil || resp == nil {
		return out, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return out, false
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return out, false
	}
	// Filter zero-usage accounts from By Account display
	var nonZero []UsageAccountItem
	for _, a := range out.Accounts {
		tot := a.TotalTokens
		if tot == 0 {
			tot = a.InputTokens + a.CacheReadTokens + a.OutputTokens
		}
		if tot > 0 || a.Turns > 0 {
			nonZero = append(nonZero, a)
		}
	}
	out.Accounts = nonZero
	return out, true
}

func (s *AppState) RefreshUsageAsync(rangeStr string) {
	s.mu.Lock()
	fromStr := strings.TrimSpace(s.usageFromIn.Text())
	toStr := strings.TrimSpace(s.usageToIn.Text())
	s.mu.Unlock()
	go func() {
		td, okTd := fetchUsageDashboardHTTP("today", "", "")
		rg, okRg := fetchUsageDashboardHTTP(rangeStr, fromStr, toStr)
		if !okTd && !okRg {
			return
		}
		s.mu.Lock()
		if okTd {
			s.todayUsage = td
		}
		if okRg {
			s.rangeUsage = rg
			series := rg.TimelineSeries
			if len(series) == 0 {
				series = rg.DailySeries
			}
			s.usageDayBtns = make([]*usageBarBtn, 0, len(series))
			for _, bar := range series {
				s.usageDayBtns = append(s.usageDayBtns, &usageBarBtn{bar: bar})
			}
			if s.selectedUsageDay < 0 || s.selectedUsageDay >= len(series) || (series[s.selectedUsageDay].TotalTokens == 0 && series[s.selectedUsageDay].Turns == 0) {
				s.selectedUsageDay = -1
				for idx := len(series) - 1; idx >= 0; idx-- {
					if series[idx].TotalTokens > 0 || series[idx].Turns > 0 {
						s.selectedUsageDay = idx
						break
					}
				}
			}
		}
		s.mu.Unlock()
		s.invalidate()
	}()
}

func (s *AppState) FetchRemoteChecksAsync() {
	s.mu.Lock()
	if s.remoteCheckRunning {
		s.mu.Unlock()
		return
	}
	s.remoteCheckRunning = true
	s.mu.Unlock()
	s.setToast("info", "Checking updates & releases in background...", "", false)

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		var (
			sc        updater.SelfCheckResult
			appRels   []installer.Release
			ideRels   []installer.Release
			remoteReg map[string]version.PatchMeta
			remoteErr error
			wg        sync.WaitGroup
		)
		wg.Add(4)
		go func() { defer wg.Done(); sc = updater.CheckSelf(ctx) }()
		go func() { defer wg.Done(); appRels, _ = installer.FetchReleases(ctx, "app") }()
		go func() { defer wg.Done(); ideRels, _ = installer.FetchReleases(ctx, "ide") }()
		go func() { defer wg.Done(); remoteReg, remoteErr = updater.FetchRemotePatchRegistry(ctx) }()
		wg.Wait()

		s.mu.Lock()
		s.remoteCheckRunning = false
		s.selfCheck = sc
		if len(remoteReg) > 0 {
			s.remotePatches = remoteReg
		}
		if remoteErr != nil {
			s.remotePatchErr = remoteErr.Error()
		} else {
			s.remotePatchErr = ""
		}
		s.appReleases = appRels
		s.ideReleases = ideRels
		s.appRelBtns = make([]*releaseBtn, 0, len(appRels))
		for _, r := range appRels {
			s.appRelBtns = append(s.appRelBtns, &releaseBtn{rel: r})
		}
		s.ideRelBtns = make([]*releaseBtn, 0, len(ideRels))
		for _, r := range ideRels {
			s.ideRelBtns = append(s.ideRelBtns, &releaseBtn{rel: r})
		}
		s.mu.Unlock()
		s.RefreshSync()

		s.mu.Lock()
		outdatedCnt := 0
		for _, p := range s.appPatches {
			if p.Installed && p.Outdated {
				outdatedCnt++
			}
		}
		for _, p := range s.idePatches {
			if p.Installed && p.Outdated {
				outdatedCnt++
			}
		}
		s.mu.Unlock()
		latV := sc.LatestVersion
		if latV == "" {
			latV = version.Current()
		}
		if sc.UpdateAvailable {
			s.setToast("warn", fmt.Sprintf("GUI Outdated: v%s -> v%s — Click 'Update & Restart GUI'", version.Current(), latV), "", false)
		} else {
			s.setToast("success", fmt.Sprintf("Checked Turbo v%s • Outdated patches: %d • Releases: App %d / IDE %d", latV, outdatedCnt, len(appRels), len(ideRels)), "", false)
		}
	}()
}

func (s *AppState) setGuiUpdateProgress(active bool, pct int, stage string) {
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	s.mu.Lock()
	s.guiUpdating = active
	s.guiUpdatePct = pct
	s.guiUpdateStage = stage
	if active && stage != "" {
		s.jobBanner = fmt.Sprintf("[%d%%] %s", pct, stage)
	}
	s.mu.Unlock()
	s.invalidate()
}

// UpdateAndRestartGUI updates the antigravity-turbo binary + repo and relaunches the new GUI window cleanly.
func (s *AppState) UpdateAndRestartGUI() {
	s.setGuiUpdateProgress(true, 2, "Preparing GUI update...")
	s.runAsync("Updating & restarting Antigravity Turbo GUI", func() (string, error) {
		defer s.setGuiUpdateProgress(false, 0, "")
		// Resolve the real binary path BEFORE overwriting on disk so Linux does not append " (deleted)".
		launchExe := updater.ResolveExecutablePath()
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		res, err := updater.ApplySelfWithProgress(ctx, func(pct int, stage string) {
			s.setGuiUpdateProgress(true, pct, stage)
		})
		if err != nil {
			return "", err
		}
		if launchExe == "" || strings.HasSuffix(launchExe, " (deleted)") {
			launchExe = updater.ResolveExecutablePath()
		}
		if launchExe != "" && os.Getenv("ANTIGRAVITY_TEST") != "1" {
			s.setGuiUpdateProgress(true, 100, "Relaunching updated Antigravity Turbo GUI...")
			_ = os.Setenv("ANTIGRAVITY_RELAUNCHED", "1")
			if sErr := proc.Relaunch(0, launchExe, []string{"gui"}); sErr == nil {
				go func() {
					time.Sleep(300 * time.Millisecond)
					os.Exit(0)
				}()
			} else {
				return "", fmt.Errorf("updated v%s -> v%s, but relaunch failed (%s): %w", res.CurrentVersion, res.LatestVersion, launchExe, sErr)
			}
		}
		return fmt.Sprintf("Updated GUI binary v%s -> v%s", res.CurrentVersion, res.LatestVersion), nil
	})
}

// UpdateTargetPatches checks for remote updates and applies/updates patches only when missing, outdated, or stale.
func (s *AppState) UpdateTargetPatches(scope string) {
	s.UpdateTargetPatchesWithForce(scope, false)
}

func (s *AppState) syncOrApplyPatches(scope string, force bool) (string, error) {
	embeddedReg, _ := version.LoadPatchRegistry()
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		ctxCheck, cancelCheck := context.WithTimeout(context.Background(), 10*time.Second)
		sc := updater.CheckSelf(ctxCheck)
		remReg, _ := updater.FetchRemotePatchRegistry(ctxCheck)
		cancelCheck()
		s.mu.Lock()
		s.selfCheck = sc
		if len(remReg) > 0 {
			s.remotePatches = remReg
		}
		s.mu.Unlock()
	}
	s.mu.Lock()
	remoteMap := s.remotePatches
	hasNewBinary := s.selfCheck.UpdateAvailable
	appOv, ideOv := s.appOv, s.ideOv
	s.mu.Unlock()

	remoteAhead := false
	for id, rm := range remoteMap {
		em, ok := embeddedReg[id]
		if !ok || patcher.CompareVersions(rm.Version, em.Version) > 0 {
			remoteAhead = true
			break
		}
	}

	appInfo := paths.DetectApp(appOv)
	ideInfo := paths.DetectIDE(ideOv)
	appTot, appPatched, appOut, appMiss, appMissIDs, _ := patcher.SummarizeTargetPatches(patcher.InspectTargetWithRemote("app", appInfo.Dir, remoteMap))
	ideTot, idePatched, ideOut, ideMiss, ideMissIDs, _ := patcher.SummarizeTargetPatches(patcher.InspectTargetWithRemote("ide", ideInfo.Dir, remoteMap))

	wantApp := (scope == "all" || scope == "app") && appInfo.Dir != ""
	wantIde := (scope == "all" || scope == "ide") && ideInfo.Dir != ""
	if !wantApp && !wantIde {
		return "No installed App/IDE target found to patch", nil
	}

	anyNeeded := force || hasNewBinary || remoteAhead ||
		(wantApp && (appMiss > 0 || appOut > 0)) ||
		(wantIde && (ideMiss > 0 || ideOut > 0))
	if !anyNeeded {
		var okParts []string
		if wantApp {
			okParts = append(okParts, fmt.Sprintf("App (%d/%d up to date)", appPatched, appTot))
		}
		if wantIde {
			okParts = append(okParts, fmt.Sprintf("IDE (%d/%d up to date)", idePatched, ideTot))
		}
		return "Already up to date: " + strings.Join(okParts, " | ") + ". Use 'Force Re-Patch' in Patches tab to re-apply.", nil
	}

	if (remoteAhead || hasNewBinary) && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		_, _ = updater.ApplySelf(ctx)
		cancel()

		repoDir := updater.FindSuiteRepoDir()
		if repoDir == "" {
			repoDir = filepath.Join(paths.HomeDir(), ".antigravity-suite-manager")
		}
		manageSh := filepath.Join(repoDir, "bin", "manage-antigravity.sh")
		if st, err := os.Stat(filepath.Join(repoDir, ".git")); err == nil && st.IsDir() {
			if _, err := os.Stat(manageSh); err == nil {
				_ = exec.Command("git", "-C", repoDir, "-c", "core.fileMode=false", "pull", "--ff-only", "--quiet", "origin", "main").Run()
				if out, err := exec.Command("bash", manageSh, "--no-auto-update", "patch-all", scope, "--force").CombinedOutput(); err == nil {
					return fmt.Sprintf("Synced remote repo, binary & applied patches (%s)", strings.ToUpper(scope)), nil
				} else {
					_ = out
				}
			}
		}
	}

	var msgs []string
	var upToDate []string
	if wantApp {
		needApp := force || hasNewBinary || remoteAhead || appMiss > 0 || appOut > 0
		if !needApp {
			upToDate = append(upToDate, fmt.Sprintf("App (%d/%d up to date)", appPatched, appTot))
		} else {
			var onlyApp []string
			forceApp := true
			if !force && appPatched > 0 && appOut == 0 && !remoteAhead && !hasNewBinary && appMiss > 0 {
				onlyApp = appMissIDs
				forceApp = false
			}
			applied, err := patcher.PatchApp(appInfo.Dir, onlyApp, forceApp)
			if err != nil {
				return "", fmt.Errorf("App patch failed: %w", err)
			}
			msgs = append(msgs, fmt.Sprintf("App (%d patches)", len(applied)))
		}
	}
	if wantIde {
		needIde := force || hasNewBinary || remoteAhead || ideMiss > 0 || ideOut > 0
		if !needIde {
			upToDate = append(upToDate, fmt.Sprintf("IDE (%d/%d up to date)", idePatched, ideTot))
		} else {
			var onlyIde []string
			forceIde := true
			if !force && idePatched > 0 && ideOut == 0 && !remoteAhead && !hasNewBinary && ideMiss > 0 {
				onlyIde = ideMissIDs
				forceIde = false
			}
			applied, err := patcher.PatchIDE(ideInfo.Dir, onlyIde, forceIde)
			if err != nil {
				return "", fmt.Errorf("IDE patch failed: %w", err)
			}
			u, tot, _ := checksums.Sync(ideInfo.Dir, false)
			msgs = append(msgs, fmt.Sprintf("IDE (%d patches, %s)", len(applied), checksums.FormatSyncSummary(u, tot)))
		}
	}
	if len(msgs) == 0 && len(upToDate) > 0 {
		return "Already up to date: " + strings.Join(upToDate, " | "), nil
	}
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, AppDir: appOv, IDEDir: ideOv})
	}
	if len(msgs) == 0 {
		return "No installed App/IDE target found to patch", nil
	}
	verb := "Updated patches: "
	if force {
		verb = "Force re-patched: "
	} else if (wantApp && appPatched == 0) || (wantIde && idePatched == 0) {
		verb = "Applied patches: "
	}
	return verb + strings.Join(msgs, " | "), nil
}

// UpdateTargetPatchesWithForce checks remote registry & applies/updates patches (forcing unconditional re-apply only when force=true).
func (s *AppState) UpdateTargetPatchesWithForce(scope string, force bool) {
	label := "Checking & updating " + strings.ToUpper(scope) + " patches"
	if force {
		label = "Force re-patching " + strings.ToUpper(scope) + " patches"
	} else if scope == "all" {
		label = "Checking & updating App + IDE patches"
	}
	s.runAsync(label, func() (string, error) {
		return s.syncOrApplyPatches(scope, force)
	})
}

func isLocalPortOpen(port int) bool {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 180*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func detectAllInstances(appInfo, ideInfo paths.InstallInfo) []InstanceItem {
	home := paths.HomeDir()
	out := []InstanceItem{
		{
			ID:           "app1",
			Name:         "Antigravity App (Primary)",
			Kind:         "app",
			EngineDir:    appInfo.Dir,
			Executable:   appInfo.Executable,
			ProfileDir:   home,
			Version:      appInfo.Version,
			Installed:    appInfo.Installed,
			HistoryMode:  "Primary Master",
			SkillsMode:   "Shared",
			AccountsMode: "Shared (:41999)",
			KeyringMode:  detectKeyringState(filepath.Join(home, ".gemini", "cache", "antigravity-keyring-unavailable")),
			IsPrimary:    true,
		},
		{
			ID:           "ide1",
			Name:         "Antigravity IDE (Primary)",
			Kind:         "ide",
			EngineDir:    ideInfo.Dir,
			Executable:   ideInfo.Executable,
			ProfileDir:   home,
			Version:      ideInfo.Version,
			Installed:    ideInfo.Installed,
			HistoryMode:  detectSharedLink(filepath.Join(home, ".gemini", "antigravity")),
			SkillsMode:   "Shared",
			AccountsMode: "Shared (:41999)",
			KeyringMode:  detectKeyringState(filepath.Join(home, ".gemide", "cache", "antigravity-keyring-unavailable")),
			IsPrimary:    true,
		},
	}

	if runtime.GOOS != "windows" {
		p2 := filepath.Join(home, ".antigravity-profile2")
		if _, err := os.Stat(p2); err == nil {
			out = append(out, InstanceItem{
				ID:           "app2",
				Name:         "Antigravity App (Profile 2)",
				Kind:         "app",
				EngineDir:    appInfo.Dir,
				Executable:   appInfo.Executable,
				ProfileDir:   p2,
				Version:      appInfo.Version,
				Installed:    appInfo.Installed,
				HistoryMode:  detectSharedLink(filepath.Join(p2, ".gemini", "antigravity")),
				SkillsMode:   detectSharedLink(filepath.Join(p2, ".gemini", "antigravity", "skills")),
				AccountsMode: "Shared / Custom",
				KeyringMode:  detectKeyringState(filepath.Join(p2, ".gemini", "cache", "antigravity-keyring-unavailable")),
			})
		}
		if ents, err := os.ReadDir(home); err == nil {
			for _, e := range ents {
				if e.IsDir() && strings.HasPrefix(e.Name(), ".antigravity-clone-") {
					cid := strings.TrimPrefix(e.Name(), ".antigravity-clone-")
					cp := filepath.Join(home, e.Name())
					kind := "app"
					eng := appInfo
					if strings.Contains(strings.ToLower(cid), "ide") {
						kind = "ide"
						eng = ideInfo
					}
					out = append(out, InstanceItem{
						ID:           cid,
						Name:         "Clone: " + cid,
						Kind:         kind,
						EngineDir:    eng.Dir,
						Executable:   eng.Executable,
						ProfileDir:   cp,
						Version:      eng.Version,
						Installed:    eng.Installed,
						HistoryMode:  detectSharedLink(filepath.Join(cp, ".gemini", "antigravity")),
						SkillsMode:   detectSharedLink(filepath.Join(cp, ".gemini", "antigravity", "skills")),
						AccountsMode: "Clone",
						KeyringMode:  detectKeyringState(filepath.Join(cp, ".gemini", "cache", "antigravity-keyring-unavailable")),
					})
				}
			}
		}
	}
	return out
}

func detectSharedLink(target string) string {
	fi, err := os.Lstat(target)
	if err != nil {
		return "Default"
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return "Shared Sync"
	}
	return "Isolated"
}

func detectKeyringState(marker string) string {
	if _, err := os.Stat(marker); err == nil {
		return "File Storage"
	}
	return "GNOME Keyring"
}

func readExperimentsFlagsFile() map[string]bool {
	out := map[string]bool{}
	p := filepath.Join(paths.ConfigDir(), "experiments.json")
	raw, err := os.ReadFile(p)
	if err != nil {
		return out
	}
	var doc struct {
		Flags map[string]bool `json:"flags"`
	}
	if json.Unmarshal(raw, &doc) == nil && doc.Flags != nil {
		return doc.Flags
	}
	return out
}

func writeExperimentsFlagsFile(flags map[string]bool) error {
	p := filepath.Join(paths.ConfigDir(), "experiments.json")
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	doc := map[string]any{}
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	doc["flags"] = flags
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, append(raw, '\n'), 0o600)
}

func runGoNetworkBenchmark(proxyURL string) (string, error) {
	targets := []string{
		"https://daily-cloudcode-pa.googleapis.com",
		"https://aicode.googleapis.com",
		"https://oauth2.googleapis.com",
		"https://api.github.com",
	}
	probe := func(label string, tr *http.Transport) []string {
		cl := &http.Client{Timeout: 6 * time.Second}
		if tr != nil {
			cl.Transport = tr
		}
		var out []string
		for _, u := range targets {
			start := time.Now()
			resp, err := cl.Head(u)
			ms := time.Since(start).Milliseconds()
			if err != nil {
				out = append(out, fmt.Sprintf("  [%s] %s -> ERR (%v) in %dms", label, u, err, ms))
				continue
			}
			_ = resp.Body.Close()
			out = append(out, fmt.Sprintf("  [%s] %s -> HTTP %d in %dms", label, u, resp.StatusCode, ms))
		}
		return out
	}

	var lines []string
	lines = append(lines, "=== Direct Connection Latency ===")
	lines = append(lines, probe("Direct", &http.Transport{Proxy: nil})...)
	if strings.TrimSpace(proxyURL) != "" {
		if pu, err := url.Parse(strings.TrimSpace(proxyURL)); err == nil {
			lines = append(lines, "")
			lines = append(lines, "=== Configured Proxy ("+proxyURL+") ===")
			lines = append(lines, probe("Proxy", &http.Transport{Proxy: http.ProxyURL(pu)})...)
		}
	}
	rep := netprobe.Discover()
	if rep.TunActive {
		lines = append(lines, fmt.Sprintf("\nActive TUN interfaces: %v", rep.TunNames))
	}
	if len(rep.Candidates) > 0 {
		lines = append(lines, "\n=== Local Proxy Candidates Port Ping ===")
		for _, c := range rep.Candidates {
			hostPort := fmt.Sprintf("127.0.0.1:%d", c.Port)
			if c.Port <= 0 {
				lines = append(lines, fmt.Sprintf("  %s (%s)", c.URL, c.Source))
				continue
			}
			start := time.Now()
			conn, err := net.DialTimeout("tcp", hostPort, 800*time.Millisecond)
			ms := time.Since(start).Milliseconds()
			if err != nil {
				lines = append(lines, fmt.Sprintf("  %s -> unreachable (%v)", c.URL, err))
			} else {
				_ = conn.Close()
				lines = append(lines, fmt.Sprintf("  %s (%s) -> TCP OK in %dms", c.URL, c.Source, ms))
			}
		}
	}
	return strings.Join(lines, "\n"), nil
}

func readUsageSummaryLocal() string {
	p := filepath.Join(paths.ConfigDir(), "usage_stats.json")
	if raw, err := os.ReadFile(p); err == nil && len(raw) > 0 {
		return string(raw)
	}
	resp, err := (&http.Client{Timeout: 3 * time.Second}).Get(accounts.RouterBaseURL() + "/api/usage/dashboard?range=7d&account=all")
	if err == nil {
		defer resp.Body.Close()
		var buf strings.Builder
		b := make([]byte, 4096)
		n, _ := resp.Body.Read(b)
		buf.Write(b[:n])
		if buf.Len() > 0 {
			return buf.String()
		}
	}
	return "No local usage stats recorded yet (start Antigravity router to accumulate live token metrics)."
}

func readProxyConfigFile() ProxyConfig {
	cfg := ProxyConfig{Mode: "auto"}
	p := filepath.Join(paths.ConfigDir(), "proxy_config.json")
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.Mode == "" {
		cfg.Mode = "auto"
	}
	return cfg
}

func writeProxyConfigFile(mode, rawURL string) error {
	p := filepath.Join(paths.ConfigDir(), "proxy_config.json")
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	cur := map[string]any{}
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &cur)
	}
	cur["mode"] = strings.ToLower(strings.TrimSpace(mode))
	if rawURL != "" || mode == "direct" || mode == "auto" || mode == "tun" {
		cur["url"] = strings.TrimSpace(rawURL)
	}
	out, err := json.MarshalIndent(cur, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(p, append(out, '\n'), 0o600); err != nil {
		return err
	}
	syncRouterPost("/api/turbo/proxy", map[string]any{"mode": cur["mode"], "url": cur["url"]})
	return nil
}

func syncRouterPost(pathSuffix string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	cl := &http.Client{Timeout: 1800 * time.Millisecond}
	resp, err := cl.Post(accounts.RouterBaseURL()+pathSuffix, "application/json", strings.NewReader(string(raw)))
	if err == nil && resp != nil {
		_ = resp.Body.Close()
	}
}

func readFailoverPolicyFile() string {
	p := filepath.Join(accounts.AccountsDir(), "router_policy.json")
	if raw, err := os.ReadFile(p); err == nil {
		var doc struct {
			FailoverPolicy string `json:"failoverPolicy"`
		}
		if json.Unmarshal(raw, &doc) == nil && doc.FailoverPolicy == "manual" {
			return "manual"
		}
	}
	return "smart"
}

func writeFailoverPolicyFile(policy string) error {
	val := "smart"
	if strings.ToLower(strings.TrimSpace(policy)) == "manual" {
		val = "manual"
	}
	p := filepath.Join(accounts.AccountsDir(), "router_policy.json")
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	out, err := json.MarshalIndent(map[string]any{
		"failoverPolicy": val,
		"updated_at":     time.Now().UTC().Format(time.RFC3339),
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(p, append(out, '\n'), 0o600); err != nil {
		return err
	}
	syncRouterPost("/api/turbo/failover-policy", map[string]string{"policy": val})
	return nil
}

func readRtlConfigFile() RtlConfig {
	cfg := RtlConfig{IsRTL: true, LH: "1.6", FS: "16"}
	p := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.LH == "" {
		cfg.LH = "1.6"
	}
	if cfg.FS == "" {
		cfg.FS = "16"
	}
	return cfg
}

func writeRtlConfigFile(cfg RtlConfig) error {
	p := filepath.Join(paths.ConfigDir(), "rtl_config.json")
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	cur := map[string]any{}
	if raw, err := os.ReadFile(p); err == nil {
		_ = json.Unmarshal(raw, &cur)
	}
	cur["isRTL"] = cfg.IsRTL
	cur["forceRTL"] = cfg.ForceRTL
	cur["faFont"] = strings.TrimSpace(cfg.FaFont)
	cur["enFont"] = strings.TrimSpace(cfg.EnFont)
	cur["codeFont"] = strings.TrimSpace(cfg.CodeFont)
	cur["lh"] = cfg.LH
	cur["fs"] = cfg.FS
	cur["fw"] = cfg.FW
	out, err := json.MarshalIndent(cur, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(p, append(out, '\n'), 0o600)
}

func readErrorRecords(filter string, limit int) []ErrorRecord {
	logDir := filepath.Join(paths.ConfigDir(), "logs")
	entries, err := os.ReadDir(logDir)
	if err != nil {
		return nil
	}
	q := strings.ToLower(strings.TrimSpace(filter))
	var out []ErrorRecord
	for _, e := range entries {
		if e.IsDir() || (!strings.HasPrefix(e.Name(), "errors") || !strings.HasSuffix(e.Name(), ".jsonl")) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(logDir, e.Name()))
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			t := strings.TrimSpace(line)
			if t == "" {
				continue
			}
			var rec ErrorRecord
			if json.Unmarshal([]byte(t), &rec) != nil {
				continue
			}
			if q != "" {
				hay := strings.ToLower(strings.Join([]string{
					rec.ErrorID, rec.Model, rec.Account, rec.RequestedAccount, rec.ActualAccount, rec.Error, rec.Reason, rec.CascadeID,
				}, " "))
				if !strings.Contains(hay, q) {
					continue
				}
			}
			out = append(out, rec)
		}
	}
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j].TS > out[i].TS {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func readTurboLogsTail(filter string) string {
	q := strings.ToLower(strings.TrimSpace(filter))
	var parts []string
	for _, name := range []string{"traffic.log", "router.log", "ui_debug.log"} {
		fp := filepath.Join(paths.ConfigDir(), name)
		raw, err := os.ReadFile(fp)
		if err != nil {
			continue
		}
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		var kept []string
		for _, ln := range lines {
			if q == "" || strings.Contains(strings.ToLower(ln), q) {
				kept = append(kept, ln)
			}
		}
		if len(kept) > 40 {
			kept = kept[len(kept)-40:]
		}
		if len(kept) > 0 {
			parts = append(parts, "=== "+name+" ===\n"+strings.Join(kept, "\n"))
		}
	}
	return strings.Join(parts, "\n\n")
}

// QueryErrorRecords filters persistent Error IDs from logs/errors.jsonl.
func QueryErrorRecords(filter string, limit int) []ErrorRecord {
	if limit <= 0 {
		limit = 30
	}
	return readErrorRecords(filter, limit)
}

func findManageScript() string {
	cands := []string{
		filepath.Join(os.Getenv("ANTIGRAVITY_SUITE_DIR"), "bin", "manage-antigravity.sh"),
		filepath.Join(paths.HomeDir(), ".antigravity-suite-manager", "bin", "manage-antigravity.sh"),
	}
	for _, c := range cands {
		if c != "" {
			if _, err := os.Stat(c); err == nil {
				return c
			}
		}
	}
	return ""
}

func runManageScript(args ...string) (string, error) {
	if runtime.GOOS == "windows" {
		return "", fmt.Errorf("this Linux-only suite shell command is disabled on Windows")
	}
	scr := findManageScript()
	if scr == "" {
		return "", fmt.Errorf("manage-antigravity.sh not found")
	}
	cmd := exec.Command("bash", append([]string{scr, "--no-auto-update"}, args...)...)
	cmd.Env = append(os.Environ(), "REAL_HOME="+paths.HomeDir(), "TERM=dumb", "NO_COLOR=1")
	out, err := cmd.CombinedOutput()
	txt := strings.TrimSpace(string(out))
	if err != nil {
		if txt != "" {
			return txt, fmt.Errorf("%s", txt)
		}
		return "", err
	}
	return txt, nil
}

func (s *AppState) ApplyPatchToggle(target, patchID string, enable bool) {
	act := "Unpatching"
	if enable {
		act = "Patching"
	}
	s.runAsync(fmt.Sprintf("%s %s/%s", act, target, patchID), func() (string, error) {
		if target == "app" {
			dir := s.appInfo.Dir
			if enable {
				_, err := patcher.PatchApp(dir, []string{patchID}, false)
				return fmt.Sprintf("Applied %s on App", patchID), err
			}
			err := patcher.UnpatchAppOnly(dir, []string{patchID})
			return fmt.Sprintf("Unpatched %s on App", patchID), err
		}
		dir := s.ideInfo.Dir
		if enable {
			_, err := patcher.PatchIDE(dir, []string{patchID}, false)
			return fmt.Sprintf("Applied %s on IDE", patchID), err
		}
		err := patcher.UnpatchIDEOnly(dir, []string{patchID})
		return fmt.Sprintf("Unpatched %s on IDE", patchID), err
	})
}

// UpdateSinglePatch updates one installed/selected patch (syncing repo/binary first if remote is newer) without affecting other patches.
func (s *AppState) UpdateSinglePatch(target, patchID string) {
	s.runAsync(fmt.Sprintf("Updating %s patch: %s", strings.ToUpper(target), patchID), func() (string, error) {
		embeddedReg, _ := version.LoadPatchRegistry()
		s.mu.Lock()
		remoteMap := s.remotePatches
		hasNewBinary := s.selfCheck.UpdateAvailable
		s.mu.Unlock()

		rm, hasRem := remoteMap[patchID]
		em, hasEmb := embeddedReg[patchID]
		remoteAhead := hasRem && (!hasEmb || patcher.CompareVersions(rm.Version, em.Version) > 0)

		if remoteAhead || hasNewBinary {
			exe := updater.ResolveExecutablePath()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			_, _ = updater.ApplySelfWithProgress(ctx, func(pct int, stage string) {
				s.setBanner(fmt.Sprintf("[%d%%] %s", pct, stage), "", true)
			})
			cancel()

			if exe != "" && !strings.HasSuffix(exe, " (deleted)") && os.Getenv("ANTIGRAVITY_TEST") != "1" {
				if out, pErr := exec.Command(exe, "patch", target, "--only", patchID).CombinedOutput(); pErr == nil {
					return fmt.Sprintf("Updated %s on %s cleanly", patchID, strings.ToUpper(target)), nil
				} else {
					_ = out
				}
			}
		}

		if target == "ide" {
			_, err := patcher.PatchIDE(s.ideInfo.Dir, []string{patchID}, false)
			if err != nil {
				return "", err
			}
			_, _, _ = checksums.Sync(s.ideInfo.Dir, false)
			return fmt.Sprintf("Updated %s on IDE cleanly", patchID), nil
		}
		_, err := patcher.PatchApp(s.appInfo.Dir, []string{patchID}, false)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("Updated %s on App cleanly", patchID), nil
	})
}

func (s *AppState) InstallTargetVersion(target, verOrURL string, forceDownload bool) {
	s.runAsync(fmt.Sprintf("Installing %s (%s)", strings.ToUpper(target), verOrURL), func() (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
		defer cancel()
		dir := s.appInfo.Dir
		if target == "ide" {
			dir = s.ideInfo.Dir
		}
		if strings.TrimSpace(dir) == "" {
			dir = paths.DefaultInstallDir(target)
		}
		cur := paths.ReadInstalledVersion(target, dir)
		rel, err := installer.ResolveTarget(ctx, target, verOrURL, cur)
		if err != nil {
			return "", err
		}
		arch, err := installer.Download(ctx, rel, forceDownload, func(ph string, pct int, msg string) {
			s.setBanner(fmt.Sprintf("[%s %d%%] %s", ph, pct, msg), "", true)
		})
		if err != nil {
			return "", err
		}
		if err := installer.InstallPackage(ctx, target, arch, dir, func(ph string, pct int, msg string) {
			s.setBanner(fmt.Sprintf("[%s %d%%] %s", ph, pct, msg), "", true)
		}); err != nil {
			return "", err
		}
		if target == "ide" {
			_, err = patcher.PatchIDE(dir, nil, true)
		} else {
			_, err = patcher.PatchApp(dir, nil, true)
		}
		_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, AppDir: s.appOv, IDEDir: s.ideOv})
		return fmt.Sprintf("Installed & patched %s v%s", strings.ToUpper(target), rel.Version), err
	})
}
