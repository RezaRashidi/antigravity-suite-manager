package gui

import (
	"time"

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
	hasWin := s.win != nil
	if !hasWin && errQ == "" {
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
	s.refreshProviderPolicy()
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
