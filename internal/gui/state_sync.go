package gui

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

func (s *AppState) applyRefreshSnapshot(snap *refreshSnapshot) {
	if snap == nil {
		return
	}
	s.mu.Lock()
	s.appInfo = snap.appInfo
	s.ideInfo = snap.ideInfo
	s.appPatches = snap.appPatches
	s.idePatches = snap.idePatches
	s.instances = snap.insts
	if s.selectedInst >= len(snap.insts) {
		s.selectedInst = 0
	}
	s.netReport = snap.netRep
	s.proxyCfg = snap.pCfg
	s.failoverPolicy = snap.fPol
	s.rtlCfg = snap.rtl
	s.rtlEnableBool.Value = snap.rtl.IsRTL
	s.rtlForceBool.Value = snap.rtl.ForceRTL
	s.prov.policy = snap.routerPol
	s.prov.paidFailBool.Value = snap.routerPol.AllowPaidKeyFailover
	s.prov.syncAllRuleEditors()
	s.accSnapshot = snap.accSnap
	s.backupsList = snap.bkList
	s.errors = snap.errs
	s.logTail = snap.tail
	s.expFlags = snap.expMap
	s.modelsOnline[41999] = snap.daemon41999
	s.lastRefresh = snap.refreshedAt
	s.lastErrPoll = snap.refreshedAt

	if s.appDirIn.Text() == "" {
		s.appDirIn.SetText(snap.appInfo.Dir)
	}
	if s.ideDirIn.Text() == "" {
		s.ideDirIn.SetText(snap.ideInfo.Dir)
	}
	if s.proxyURLIn.Text() == "" && snap.pCfg.URL != "" {
		s.proxyURLIn.SetText(snap.pCfg.URL)
	}
	if s.rtlFaIn.Text() == "" && snap.rtl.FaFont != "" {
		s.rtlFaIn.SetText(snap.rtl.FaFont)
	}
	if s.rtlEnIn.Text() == "" && snap.rtl.EnFont != "" {
		s.rtlEnIn.SetText(snap.rtl.EnFont)
	}
	if s.rtlCodeIn.Text() == "" && snap.rtl.CodeFont != "" {
		s.rtlCodeIn.SetText(snap.rtl.CodeFont)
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
	syncPatch("app", snap.appPatches)
	syncPatch("ide", snap.idePatches)

	s.syncExpTogglesLocked(snap.expMap)
	s.pricing.syncFromDisk(false)

	prevInst := make(map[string]*instanceRowBtn, len(s.instBtns))
	for _, ib := range s.instBtns {
		prevInst[ib.inst.ID] = ib
	}
	nextInst := make([]*instanceRowBtn, 0, len(snap.insts))
	for _, in := range snap.insts {
		if existing := prevInst[in.ID]; existing != nil {
			existing.inst = in
			nextInst = append(nextInst, existing)
		} else {
			nextInst = append(nextInst, &instanceRowBtn{inst: in})
		}
	}
	s.instBtns = nextInst

	prevAcc := make(map[string]*accountRowBtns, len(s.accRows))
	for _, r := range s.accRows {
		prevAcc[r.email] = r
	}
	nextAcc := make([]*accountRowBtns, 0, len(snap.accSnap.Accounts))
	for _, a := range snap.accSnap.Accounts {
		actionURL := a.ActionURL
		if actionURL == "" {
			actionURL = a.AppealURL
		}
		if actionURL == "" {
			actionURL = a.VerifyURL
		}
		if existing := prevAcc[a.Email]; existing != nil {
			existing.verifyURL = actionURL
			nextAcc = append(nextAcc, existing)
		} else {
			nextAcc = append(nextAcc, &accountRowBtns{email: a.Email, verifyURL: actionURL})
		}
	}
	s.accRows = nextAcc
	s.syncAddonRows(snap.accSnap.Accounts)

	prevBk := make(map[string]*backupRowBtn, len(s.backupRows))
	for _, br := range s.backupRows {
		prevBk[br.entry.Path] = br
	}
	nextBk := make([]*backupRowBtn, 0, len(snap.bkList))
	for _, bk := range snap.bkList {
		if existing := prevBk[bk.Path]; existing != nil {
			existing.entry = bk
			nextBk = append(nextBk, existing)
		} else {
			nextBk = append(nextBk, &backupRowBtn{entry: bk})
		}
	}
	s.backupRows = nextBk

	prevCand := make(map[string]*candBtn, len(s.candBtns))
	for _, cb := range s.candBtns {
		prevCand[cb.cand.URL] = cb
	}
	nextCand := make([]*candBtn, 0, len(snap.netRep.Candidates))
	for _, c := range snap.netRep.Candidates {
		if existing := prevCand[c.URL]; existing != nil {
			existing.cand = c
			nextCand = append(nextCand, existing)
		} else {
			nextCand = append(nextCand, &candBtn{cand: c})
		}
	}
	s.candBtns = nextCand
	s.errCopyBtns = make([]widget.Clickable, len(snap.errs))
	s.pruneSelectablesLocked()
	s.publishSnapshotLocked()
	s.mu.Unlock()
}

func (s *AppState) applyUsageUpdateLocked(u *pendingUsageUpdate) {
	if u == nil {
		return
	}
	if u.okTd {
		s.todayUsage = u.td
	}
	if u.okRg {
		s.rangeUsage = u.rg
		series := u.rg.TimelineSeries
		if len(series) == 0 {
			series = u.rg.DailySeries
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
}

func (s *AppState) applyRemoteUpdateLocked(rem *pendingRemoteUpdate) {
	if rem == nil {
		return
	}
	s.selfCheck = rem.sc
	if len(rem.remoteReg) > 0 {
		s.remotePatches = rem.remoteReg
	}
	s.remotePatchErr = rem.remoteErr
	s.appReleases = rem.appRels
	s.ideReleases = rem.ideRels
	s.appRelBtns = make([]*releaseBtn, 0, len(rem.appRels))
	for _, r := range rem.appRels {
		s.appRelBtns = append(s.appRelBtns, &releaseBtn{rel: r})
	}
	s.ideRelBtns = make([]*releaseBtn, 0, len(rem.ideRels))
	for _, r := range rem.ideRels {
		s.ideRelBtns = append(s.ideRelBtns, &releaseBtn{rel: r})
	}
}

func (s *AppState) flushPendingUI() {
	s.mu.Lock()
	snap := s.pendingSnap
	s.pendingSnap = nil
	usageUpd := s.pendingUsage
	s.pendingUsage = nil
	remUpd := s.pendingRem
	s.pendingRem = nil
	fns := append([]func(){}, s.pendingUIFns...)
	s.pendingUIFns = nil
	updated := false
	if usageUpd != nil {
		s.applyUsageUpdateLocked(usageUpd)
		updated = true
	}
	if remUpd != nil {
		s.applyRemoteUpdateLocked(remUpd)
		updated = true
	}
	if updated {
		s.publishSnapshotLocked()
	}
	s.mu.Unlock()

	for _, fn := range fns {
		if fn != nil {
			fn()
		}
	}
	if len(fns) > 0 {
		s.mu.Lock()
		s.publishSnapshotLocked()
		s.mu.Unlock()
	}
	if snap != nil {
		s.applyRefreshSnapshot(snap)
	}
}

// RefreshSync collects local state and applies synchronously when headless or marshals to the UI frame loop when windowed.
func (s *AppState) RefreshSync() {
	snap := s.collectRefreshSnapshot()
	if s.isDirectHeadlessUI() {
		s.applyRefreshSnapshot(snap)
	} else {
		s.mu.Lock()
		s.pendingSnap = snap
		s.mu.Unlock()
		s.invalidate()
	}
	s.mu.Lock()
	ur := s.usageRange
	s.mu.Unlock()
	if ur == "" {
		ur = "7d"
	}
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		s.RefreshUsageAsync(ur)
	}
}

func fetchUsageDashboardHTTP(rangeStr, fromStr, toStr string) (UsageDashboardData, bool) {
	var out UsageDashboardData
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return out, false
	}
	u := accounts.RouterBaseURL() + "/api/usage/dashboard?range=" + url.QueryEscape(rangeStr) + "&account=all"
	if rangeStr == "custom" {
		if strings.TrimSpace(fromStr) != "" {
			u += "&from=" + url.QueryEscape(strings.TrimSpace(fromStr))
		}
		if strings.TrimSpace(toStr) != "" {
			u += "&to=" + url.QueryEscape(strings.TrimSpace(toStr))
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3500*time.Millisecond)
	defer cancel()
	req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if reqErr != nil {
		return out, false
	}
	setRouterAuthHeader(req)
	resp, err := (&http.Client{Timeout: 3500 * time.Millisecond}).Do(req)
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

// RefreshUsageAsync fetches today and selected-range token telemetry from the router asynchronously.
func (s *AppState) RefreshUsageAsync(rangeStr string) {
	s.mu.Lock()
	fromStr := s.lastUsageFrom
	toStr := s.lastUsageTo
	if s.isDirectHeadlessUI() {
		if fromStr == "" {
			fromStr = strings.TrimSpace(s.usageFromIn.Text())
		}
		if toStr == "" {
			toStr = strings.TrimSpace(s.usageToIn.Text())
		}
	}
	s.mu.Unlock()
	fetchFn := s.fetchUsageFn
	if fetchFn == nil {
		fetchFn = fetchUsageDashboardHTTP
	}
	go func() {
		td, okTd := fetchFn("today", "", "")
		rg, okRg := fetchFn(rangeStr, fromStr, toStr)
		if !okTd && !okRg {
			return
		}
		upd := &pendingUsageUpdate{okTd: okTd, td: td, okRg: okRg, rg: rg}
		s.mu.Lock()
		if s.isDirectHeadlessUI() {
			s.applyUsageUpdateLocked(upd)
			s.publishSnapshotLocked()
		} else {
			s.pendingUsage = upd
		}
		s.mu.Unlock()
		s.invalidate()
	}()
}

// FetchRemoteChecksAsync checks GitHub Releases, upstream App/IDE feeds, and remote patch manifests in background.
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

		remErrStr := ""
		if remoteErr != nil {
			remErrStr = remoteErr.Error()
		}
		rem := &pendingRemoteUpdate{
			sc:        sc,
			remoteReg: remoteReg,
			remoteErr: remErrStr,
			appRels:   appRels,
			ideRels:   ideRels,
		}
		s.mu.Lock()
		s.remoteCheckRunning = false
		if len(remoteReg) > 0 {
			s.remotePatches = remoteReg
		}
		if s.isDirectHeadlessUI() {
			s.applyRemoteUpdateLocked(rem)
		} else {
			s.pendingRem = rem
		}
		s.publishSnapshotLocked()
		s.mu.Unlock()
		snap := s.collectRefreshSnapshot()
		if s.isDirectHeadlessUI() {
			s.applyRefreshSnapshot(snap)
		} else {
			s.mu.Lock()
			s.pendingSnap = snap
			s.mu.Unlock()
			s.invalidate()
		}
		outdatedCnt := 0
		for _, p := range snap.appPatches {
			if p.Installed && p.Outdated {
				outdatedCnt++
			}
		}
		for _, p := range snap.idePatches {
			if p.Installed && p.Outdated {
				outdatedCnt++
			}
		}
		latV := sc.LatestVersion
		if latV == "" {
			latV = version.Current()
		}
		if sc.UpdateAvailable {
			s.setToast("warning", fmt.Sprintf("GUI Outdated: v%s -> v%s — Click 'Update & Restart GUI'", version.Current(), latV), "", false)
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
