package gui

import (
	"strings"
	"time"

	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

type refreshSnapshot struct {
	appInfo     paths.InstallInfo
	ideInfo     paths.InstallInfo
	appPatches  []patcher.TargetPatchStatus
	idePatches  []patcher.TargetPatchStatus
	insts       []InstanceItem
	netRep      netprobe.Report
	pCfg        ProxyConfig
	fPol        string
	rtl         RtlConfig
	routerPol   accounts.RouterPolicy
	accSnap     accounts.Snapshot
	bkList      []backups.BackupEntry
	errs        []ErrorRecord
	tail        string
	expMap      map[string]bool
	m50998      bool
	m50999      bool
	refreshedAt time.Time
}

type pendingUsageUpdate struct {
	okTd bool
	td   UsageDashboardData
	okRg bool
	rg   UsageDashboardData
}

type pendingRemoteUpdate struct {
	sc        updater.SelfCheckResult
	remoteReg map[string]version.PatchMeta
	remoteErr string
	appRels   []installer.Release
	ideRels   []installer.Release
}

func (s *AppState) collectRefreshSnapshot() *refreshSnapshot {
	s.mu.Lock()
	remoteMap := s.remotePatches
	appOv, ideOv := s.appOv, s.ideOv
	errQ := s.lastErrQuery
	if s.isDirectHeadlessUI() && errQ == "" {
		errQ = s.errSearchIn.Text()
	}
	s.mu.Unlock()

	appInfo := paths.DetectApp(appOv)
	ideInfo := paths.DetectIDE(ideOv)
	appPatches := patcher.InspectTargetWithRemote("app", appInfo.Dir, remoteMap)
	idePatches := patcher.InspectTargetWithRemote("ide", ideInfo.Dir, remoteMap)
	insts := detectAllInstances(appInfo, ideInfo)
	netRep := netprobe.Discover()
	pCfg := readProxyConfigFile()
	fPol := readFailoverPolicyFile()
	routerPol := accounts.ReadRouterPolicy()
	rtl := readRtlConfigFile()
	accSnap := accounts.LoadSnapshot()
	bkList, _ := backups.List()
	errs := readErrorRecords(errQ, 40)
	tail := readTurboLogsTail(errQ)
	expMap := readExperimentsFlagsFile()
	m50998 := isLocalPortOpen(50998)
	m50999 := isLocalPortOpen(50999)

	return &refreshSnapshot{
		appInfo:     appInfo,
		ideInfo:     ideInfo,
		appPatches:  appPatches,
		idePatches:  idePatches,
		insts:       insts,
		netRep:      netRep,
		pCfg:        pCfg,
		fPol:        fPol,
		routerPol:   routerPol,
		rtl:         rtl,
		accSnap:     accSnap,
		bkList:      bkList,
		errs:        errs,
		tail:        tail,
		expMap:      expMap,
		m50998:      m50998,
		m50999:      m50999,
		refreshedAt: time.Now(),
	}
}

func (s *AppState) postUI(fn func()) {
	if fn == nil {
		return
	}
	if s.isDirectHeadlessUI() {
		s.mu.Lock()
		fn()
		s.mu.Unlock()
		return
	}
	s.mu.Lock()
	s.pendingUIFns = append(s.pendingUIFns, fn)
	s.mu.Unlock()
	s.invalidate()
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

func (s *AppState) setToastLocked(kind, msg, errMsg string, running bool) {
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
}

func (s *AppState) setToast(kind, msg, errMsg string, running bool) {
	s.mu.Lock()
	s.setToastLocked(kind, msg, errMsg, running)
	s.publishSnapshotLocked()
	s.mu.Unlock()
	s.invalidate()
}

func (s *AppState) dismissBanner() {
	s.mu.Lock()
	s.jobBanner = ""
	s.jobErr = ""
	s.toastKind = ""
	s.toastExpires = time.Time{}
	s.publishSnapshotLocked()
	s.mu.Unlock()
	s.invalidate()
}

func (s *AppState) getSelfCheck() updater.SelfCheckResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.selfCheck
}

func (s *AppState) getCLIOutput() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cliOutput
}

func (s *AppState) getInstallDirs() (appDir, ideDir, appOv, ideOv string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.appInfo.Dir, s.ideInfo.Dir, s.appOv, s.ideOv
}

func (s *AppState) getProxyURL() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.proxyCfg.URL
}

// RefreshErrorsOnly reloads only error records and log tails for background polling without full disk/network sweeps.
func (s *AppState) RefreshErrorsOnly() {
	s.mu.Lock()
	errQ := s.lastErrQuery
	s.mu.Unlock()
	errs := readErrorRecords(errQ, 40)
	tail := readTurboLogsTail(errQ)
	s.postUI(func() {
		s.errors = errs
		s.logTail = tail
		s.errCopyBtns = make([]widget.Clickable, len(errs))
	})
}
