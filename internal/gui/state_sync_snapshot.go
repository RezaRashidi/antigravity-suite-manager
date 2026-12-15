package gui

import (
	"fmt"
	"strings"
	"time"

	"gioui.org/layout"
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
	daemon41999 bool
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
	catMode := s.currentErrCategorySpec().key
	incDaemon := s.errDaemonLogBool.Value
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
	errs := readErrorRecordsFiltered(errQ, catMode, 40)
	tail := readTurboLogsTailFiltered(errQ, incDaemon)
	expMap := readExperimentsFlagsFile()
	daemon41999 := isLocalPortOpen(41999)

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
		daemon41999: daemon41999,
		refreshedAt: time.Now(),
	}
}

func (s *AppState) postUI(fn func()) {
	if fn == nil {
		return
	}
	if s.isDirectHeadlessUI() {
		fn()
		s.mu.Lock()
		s.publishSnapshotLocked()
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
			runes := []rune(t)
			if len(runes) > 115 {
				return string(runes[:112]) + "..."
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
	catMode := s.currentErrCategorySpec().key
	incDaemon := s.errDaemonLogBool.Value
	s.mu.Unlock()
	errs := readErrorRecordsFiltered(errQ, catMode, 40)
	tail := readTurboLogsTailFiltered(errQ, incDaemon)
	s.postUI(func() {
		s.mu.Lock()
		s.errors = errs
		s.logTail = tail
		s.errCopyBtns = make([]widget.Clickable, len(errs))
		s.pruneSelectablesLocked()
		s.publishSnapshotLocked()
		s.mu.Unlock()
	})
}

func (s *AppState) syncAddonRows(accList []accounts.Account) {
	a := &s.addons
	prevEp := make(map[string]*cmEndpointRowBtns, len(a.cmEndpoints))
	for _, r := range a.cmEndpoints {
		prevEp[r.email] = r
	}
	prevCodex := make(map[string]*addonAccountBtns, len(a.codexRows))
	for _, r := range a.codexRows {
		prevCodex[r.email] = r
	}
	prevGem := make(map[string]*addonAccountBtns, len(a.gemRows))
	for _, r := range a.gemRows {
		prevGem[r.email] = r
	}

	var nextEndpoints []*cmEndpointRowBtns
	var nextCodex []*addonAccountBtns
	var nextGem []*addonAccountBtns
	for _, acc := range accList {
		switch acc.Provider {
		case "custom_endpoint":
			row := prevEp[acc.Email]
			if row == nil {
				row = &cmEndpointRowBtns{email: acc.Email}
				row.modelList.Axis = layout.Vertical
				row.searchIn.SingleLine = true
				row.manualIn.SingleLine = true
			}
			prevChecks := make(map[string]*cmDiscModelRow, len(row.modelChecks))
			for _, mc := range row.modelChecks {
				prevChecks[mc.model.ID] = mc
			}
			disc := acc.DiscoveredModels
			if len(disc) == 0 && len(acc.AvailableModels) > 0 {
				for _, mid := range acc.AvailableModels {
					disc = append(disc, accounts.DiscoveredModel{ID: mid, DisplayName: mid, Enabled: true})
				}
			}
			nextChecks := make([]*cmDiscModelRow, 0, len(disc))
			for _, dm := range disc {
				if existing := prevChecks[dm.ID]; existing != nil {
					existing.model = dm
					existing.toggle.Value = dm.Enabled
					nextChecks = append(nextChecks, existing)
				} else {
					nextChecks = append(nextChecks, &cmDiscModelRow{
						model:  dm,
						toggle: widget.Bool{Value: dm.Enabled},
					})
				}
			}
			row.modelChecks = nextChecks
			nextEndpoints = append(nextEndpoints, row)
		case "codex_oauth":
			if existing := prevCodex[acc.Email]; existing != nil {
				nextCodex = append(nextCodex, existing)
			} else {
				nextCodex = append(nextCodex, &addonAccountBtns{email: acc.Email})
			}
		case "gemini_api_key":
			if existing := prevGem[acc.Email]; existing != nil {
				nextGem = append(nextGem, existing)
			} else {
				nextGem = append(nextGem, &addonAccountBtns{email: acc.Email})
			}
		}
	}
	a.cmEndpoints = nextEndpoints
	a.codexRows = nextCodex
	a.gemRows = nextGem
}

func (s *AppState) pruneSelectablesLocked() {
	if len(s.selectables) == 0 {
		return
	}
	liveAcc := make(map[string]bool, len(s.accSnapshot.Accounts))
	for _, a := range s.accSnapshot.Accounts {
		liveAcc[a.Email] = true
	}
	liveBk := make(map[string]bool, len(s.backupsList))
	for _, b := range s.backupsList {
		liveBk[b.Path] = true
	}
	liveInst := make(map[string]bool, len(s.instances))
	for _, in := range s.instances {
		liveInst[in.ID] = true
	}
	liveCand := make(map[string]bool, len(s.netReport.Candidates))
	for _, c := range s.netReport.Candidates {
		liveCand[c.URL] = true
	}
	liveErr := make(map[string]bool, len(s.errors))
	for i, r := range s.errors {
		liveErr[fmt.Sprintf("err:%d:%s", i, r.ErrorID)] = true
	}

	for k := range s.selectables {
		switch {
		case strings.HasPrefix(k, "acc:"):
			rest := strings.TrimPrefix(k, "acc:")
			email := rest
			if idx := strings.LastIndex(rest, ":q:"); idx >= 0 {
				email = rest[:idx]
			} else if strings.HasSuffix(rest, ":hdr") {
				email = strings.TrimSuffix(rest, ":hdr")
			} else if strings.HasSuffix(rest, ":err") {
				email = strings.TrimSuffix(rest, ":err")
			}
			if !liveAcc[email] {
				delete(s.selectables, k)
			}
		case strings.HasPrefix(k, "bk:row:"):
			if !liveBk[strings.TrimPrefix(k, "bk:row:")] {
				delete(s.selectables, k)
			}
		case strings.HasPrefix(k, "inst:hdr:"):
			if !liveInst[strings.TrimPrefix(k, "inst:hdr:")] {
				delete(s.selectables, k)
			}
		case strings.HasPrefix(k, "inst:meta:"):
			if !liveInst[strings.TrimPrefix(k, "inst:meta:")] {
				delete(s.selectables, k)
			}
		case strings.HasPrefix(k, "net:cand:"):
			if !liveCand[strings.TrimPrefix(k, "net:cand:")] {
				delete(s.selectables, k)
			}
		case strings.HasPrefix(k, "err:"):
			base := strings.TrimSuffix(strings.TrimSuffix(k, ":h"), ":b")
			if !liveErr[base] {
				delete(s.selectables, k)
			}
		}
	}
}
