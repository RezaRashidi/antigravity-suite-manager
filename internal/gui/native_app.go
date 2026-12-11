package gui

import (
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"gioui.org/app"
	"gioui.org/font"
	"gioui.org/io/clipboard"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

var navLabels = [8]string{
	"Control Center",
	"Accounts & Quotas",
	"Patches & Updates",
	"RTL & Reading",
	"Flags & Usage",
	"Backups & Data",
	"Network & Proxy",
	"Errors & Traffic",
}

func logStartupEvent(msg string) {
	p := filepath.Join(paths.CacheDir(), "turbo_startup.log")
	_ = os.MkdirAll(filepath.Dir(p), 0o755)
	if st, err := os.Stat(p); err == nil && st.Size() > 256*1024 {
		_ = os.WriteFile(p, nil, 0o644)
	}
	if f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); err == nil {
		_, _ = fmt.Fprintf(f, "[%s] %s\n", time.Now().Format(time.RFC3339), msg)
		_ = f.Close()
	}
	platformLogStartupMirror(msg)
}

// RunNativeWindow opens the desktop GUI window powered by OS default fonts and Material Design 3 styling.
func RunNativeWindow(appDirOverride, ideDirOverride string) error {
	logStartupEvent("RunNativeWindow start v" + version.Current() + " os=" + runtime.GOOS + " arch=" + runtime.GOARCH)
	errCh := make(chan error, 1)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				pErr := fmt.Errorf("gui panic: %v", r)
				ReportStartupError("Antigravity Turbo Crash", pErr)
				errCh <- pErr
				os.Exit(1)
			}
		}()
		w := new(app.Window)
		w.Option(
			app.Title("Antigravity Turbo v"+version.Current()),
			app.Size(unit.Dp(1080), unit.Dp(760)),
			app.MinSize(unit.Dp(520), unit.Dp(480)),
		)
		logStartupEvent("Window created; initializing AppState")
		st := newShellAppState(w, appDirOverride, ideDirOverride)
		st.setBanner("Loading installed instances & accounts...", "", true)
		err := runWindowLoop(w, st, func() {
			logStartupEvent("First frame rendered")
			startWindowIconEnforcer()
			go func() {
				defer func() {
					if r := recover(); r != nil {
						logStartupEvent(fmt.Sprintf("PANIC in background init: %v", r))
						st.setBanner("", fmt.Sprintf("Init warning: %v", r), false)
					}
				}()
				updater.EnsureSelfInstalled(appDirOverride, ideDirOverride)
				st.RefreshSync()
				st.FetchRemoteChecksAsync()
				st.setBanner("", "", false)
				logStartupEvent("Background init & RefreshSync complete")
			}()
		})
		if err != nil {
			ReportStartupError("Antigravity Turbo Startup Error", err)
			errCh <- err
			os.Exit(1)
		}
		errCh <- nil
		os.Exit(0)
	}()
	app.Main()
	return <-errCh
}

func preferredShortcutTurboExe() string {
	defExe := paths.DefaultTurboExecutablePath()
	if st, err := os.Stat(defExe); err == nil && !st.IsDir() {
		return defExe
	}
	return ""
}

func runWindowLoop(w *app.Window, s *AppState, onFirstFrame func()) error {
	var ops op.Ops
	var once sync.Once
	var sizeOnce sync.Once
	for {
		switch ev := w.Event().(type) {
		case app.DestroyEvent:
			return ev.Err
		case app.ConfigEvent:
			if ev.Config.Size.X > 0 && ev.Config.Size.Y > 0 {
				sizeOnce.Do(func() {
					logStartupEvent(fmt.Sprintf("Window configured size=%dx%d mode=%v", ev.Config.Size.X, ev.Config.Size.Y, ev.Config.Mode))
				})
			}
		case app.FrameEvent:
			if onFirstFrame != nil {
				once.Do(onFirstFrame)
			}
			gtx := app.NewContext(&ops, ev)
			s.handleEvents(gtx)
			s.layoutRoot(gtx)
			ev.Frame(gtx.Ops)
		}
	}
}

func (s *AppState) currentInst() *InstanceItem {
	if len(s.instances) == 0 {
		return nil
	}
	if s.selectedInst < 0 || s.selectedInst >= len(s.instances) {
		s.selectedInst = 0
	}
	return &s.instances[s.selectedInst]
}

func (s *AppState) handleEvents(gtx layout.Context) {
	for i := range s.navBtns {
		if s.navBtns[i].Clicked(gtx) {
			s.section = i
			s.list.Position = layout.Position{}
		}
	}
	if s.toastCloseBtn.Clicked(gtx) {
		s.dismissBanner()
	}
	if s.guiUpdateBtn.Clicked(gtx) {
		s.UpdateAndRestartGUI()
	}
	if s.checkAllUpdBtn.Clicked(gtx) {
		s.FetchRemoteChecksAsync()
	}
	if s.updAllPatchesBtn.Clicked(gtx) {
		s.UpdateTargetPatches("all")
	}
	if s.themeBool.Update(gtx) {
		s.dark = s.themeBool.Value
	}
	if s.themeBtn.Clicked(gtx) {
		s.dark = !s.dark
		s.themeBool.Value = s.dark
	}
	if s.refreshBtn.Clicked(gtx) {
		if s.selfCheck.UpdateAvailable {
			s.UpdateAndRestartGUI()
		} else {
			s.RefreshSync()
			s.FetchRemoteChecksAsync()
		}
	}
	if s.targetAppBtn.Clicked(gtx) {
		s.activeTarget = "app"
	}
	if s.targetIdeBtn.Clicked(gtx) {
		s.activeTarget = "ide"
	}
	if s.updTargetBtn.Clicked(gtx) {
		s.UpdateTargetPatches(s.activeTarget)
	}
	if s.openUsageTabBtn.Clicked(gtx) {
		s.section = 4
		s.list.Position = layout.Position{}
		s.RefreshUsageAsync(s.usageRange)
	}
	if s.todayUsageRefBtn.Clicked(gtx) {
		s.RefreshUsageAsync(s.usageRange)
		s.setBanner("Refreshing live token usage...", "", false)
	}
	usageRanges := [7]string{"today", "yesterday", "48h", "7d", "30d", "all", "custom"}
	for i := range s.usageRangeBtns {
		if s.usageRangeBtns[i].Clicked(gtx) {
			s.usageRange = usageRanges[i]
			s.selectedUsageDay = -1
			if usageRanges[i] != "custom" {
				s.RefreshUsageAsync(usageRanges[i])
			}
		}
	}
	if s.usageCustomApplyBtn.Clicked(gtx) {
		s.usageRange = "custom"
		s.selectedUsageDay = -1
		s.RefreshUsageAsync("custom")
	}
	for i := range s.usageDayBtns {
		if s.usageDayBtns[i].btn.Clicked(gtx) {
			s.selectedUsageDay = i
		}
	}

	// Instance selection + inline direct launch / patch / install controls
	for i, ib := range s.instBtns {
		if ib.installBtn.Clicked(gtx) {
			s.selectedInst = i
			s.InstallTargetVersion(ib.inst.Kind, "latest", false)
		}
		if ib.patchBtn.Clicked(gtx) {
			s.selectedInst = i
			s.UpdateTargetPatches(ib.inst.Kind)
		}
		if ib.launchBtn.Clicked(gtx) {
			s.selectedInst = i
			if ib.inst.Executable != "" {
				_ = exec.Command(ib.inst.Executable).Start()
				s.setBanner("Launched "+ib.inst.Name, "", false)
			}
		}
		if ib.selectBtn.Clicked(gtx) {
			s.selectedInst = i
		}
	}
	if inst := s.currentInst(); inst != nil {
		sel := *inst
		if s.instLaunchBtn.Clicked(gtx) && sel.Executable != "" {
			_ = exec.Command(sel.Executable).Start()
			s.setBanner("Launched "+sel.Name, "", false)
		}
		if s.instShortcutBtn.Clicked(gtx) {
			s.runAsync("Refreshing Desktop & Menu shortcuts", func() (string, error) {
				created, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: s.appOv, IDEDir: s.ideOv})
				return fmt.Sprintf("Updated %d shortcut(s)", len(created)), err
			})
		}
		if s.instToggleHist.Clicked(gtx) {
			s.runAsync("Toggling History Mode", func() (string, error) {
				next := "shared"
				if strings.Contains(strings.ToLower(sel.HistoryMode), "shared") {
					next = "isolated"
				}
				return runManageScript("set-history", sel.ID, next)
			})
		}
		if s.instToggleSkills.Clicked(gtx) {
			s.runAsync("Toggling Skills Mode", func() (string, error) {
				next := "shared"
				if strings.Contains(strings.ToLower(sel.SkillsMode), "shared") {
					next = "isolated"
				}
				return runManageScript("set-skills", sel.ID, next)
			})
		}
		if s.instToggleAccts.Clicked(gtx) {
			s.runAsync("Toggling Accounts Isolation", func() (string, error) {
				next := "isolated"
				if strings.Contains(strings.ToLower(sel.AccountsMode), "isol") {
					next = "shared"
				}
				return runManageScript("set-accounts", sel.ID, next)
			})
		}
		if s.instToggleKey.Clicked(gtx) {
			s.runAsync("Toggling Keyring Mode", func() (string, error) {
				next := "file"
				if strings.Contains(sel.KeyringMode, "File") {
					next = "gnome"
				}
				return runManageScript("keyring", "set", sel.ID, next)
			})
		}
		if s.instRelocateBtn.Clicked(gtx) {
			s.runAsync("Checking / relocating non-standard paths", func() (string, error) {
				return runManageScript("detect")
			})
		}
		if s.instDeleteBtn.Clicked(gtx) && !sel.IsPrimary {
			s.runAsync("Removing clone "+sel.ID, func() (string, error) {
				return runManageScript("remove-instance", sel.ID, "--yes")
			})
		}
		if s.instUpdateBtn.Clicked(gtx) {
			s.InstallTargetVersion(sel.Kind, "latest", false)
		}
	}

	if s.applyDirBtn.Clicked(gtx) {
		s.appOv = strings.TrimSpace(s.appDirIn.Text())
		s.ideOv = strings.TrimSpace(s.ideDirIn.Text())
		s.RefreshSync()
		s.setBanner("Updated App/IDE installation directories", "", false)
	}
	if s.detectRelocBtn.Clicked(gtx) {
		s.runAsync("Scanning installed instances", func() (string, error) {
			return runManageScript("detect")
		})
	}
	if s.shortcutBtn.Clicked(gtx) {
		s.runAsync("Creating Desktop & Menu shortcuts", func() (string, error) {
			created, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: s.appOv, IDEDir: s.ideOv})
			return fmt.Sprintf("Created/updated %d shortcut(s)", len(created)), err
		})
	}
	if s.instTypeSelBtn.Clicked(gtx) {
		if s.instNewType == "app" {
			s.instNewType = "ide"
		} else {
			s.instNewType = "app"
		}
	}
	if s.instHistSelBtn.Clicked(gtx) {
		if s.instNewHist == "shared" {
			s.instNewHist = "isolated"
		} else {
			s.instNewHist = "shared"
		}
	}
	if s.instCreateBtn.Clicked(gtx) {
		name := strings.TrimSpace(s.instNameIn.Text())
		if name != "" {
			kind, hist := s.instNewType, s.instNewHist
			s.runAsync("Creating clone "+name, func() (string, error) {
				return runManageScript("create-instance", name, kind, hist)
			})
		}
	}

	if s.policySmartBtn.Clicked(gtx) {
		if err := writeFailoverPolicyFile("smart"); err != nil {
			s.setBanner("", err.Error(), false)
		} else {
			s.RefreshSync()
			s.setBanner("Failover policy set to Smart Quota-Aware", "", false)
		}
	}
	if s.policyManualBtn.Clicked(gtx) {
		if err := writeFailoverPolicyFile("manual"); err != nil {
			s.setBanner("", err.Error(), false)
		} else {
			s.RefreshSync()
			s.setBanner("Failover policy set to Strict Manual", "", false)
		}
	}

	// Accounts & Quotas actions
	if s.accSharedBtn.Clicked(gtx) {
		nextShared := !s.accSnapshot.SharedAppIde
		lbl := "Shared App & IDE Accounts: ON"
		if !nextShared {
			lbl = "Independent App & IDE Accounts: ON (Separate)"
		}
		s.runAsync("Updating App/IDE account sharing", func() (string, error) {
			return lbl, accounts.SetSharedAppIde(nextShared)
		})
	}
	if s.accAddOAuthBtn.Clicked(gtx) {
		s.runAsync("Starting Google OAuth sign-in", func() (string, error) {
			return accounts.StartOAuthLogin()
		})
	}
	if s.accRefreshAllBtn.Clicked(gtx) {
		s.runAsync("Syncing App/IDE logins & refreshing quotas", func() (string, error) {
			snap, err := accounts.RefreshAll(true)
			if err != nil {
				return "", err
			}
			if !snap.RouterOnline {
				if snap.ImportedCount > 0 {
					return fmt.Sprintf("Imported %d new account(s) from App/IDE (%d total; start App/IDE for live quotas)", snap.ImportedCount, len(snap.Accounts)), nil
				}
				return fmt.Sprintf("Synced %d local account(s) (Router offline — start App/IDE for live quotas)", len(snap.Accounts)), nil
			}
			if snap.ImportedCount > 0 {
				return fmt.Sprintf("Imported %d new account(s) & refreshed %d account(s)", snap.ImportedCount, len(snap.Accounts)), nil
			}
			return fmt.Sprintf("Refreshed %d account(s) & live quotas", len(snap.Accounts)), nil
		})
	}
	if s.smartSwitchBtn.Clicked(gtx) {
		s.runAsync("Smart switching to best healthy account", func() (string, error) {
			chosen, err := accounts.SmartSwitch()
			if err != nil {
				return "", err
			}
			return "Switched to " + chosen, nil
		})
	}
	for _, row := range s.accRows {
		r := row
		if r.refreshOne.Clicked(gtx) {
			s.runAsync("Refreshing quota & status for "+r.email, func() (string, error) {
				if _, err := accounts.RefreshAccount(r.email, true); err != nil {
					return "", err
				}
				return "Refreshed " + r.email, nil
			})
		}
		if r.setActive.Clicked(gtx) {
			s.runAsync("Setting active account for App & IDE to "+r.email, func() (string, error) {
				return "Active account for App & IDE set to " + r.email, accounts.SetActiveTarget(r.email, "both")
			})
		}
		if r.setApp.Clicked(gtx) {
			s.runAsync("Setting App active account to "+r.email, func() (string, error) {
				return "Antigravity App account set to " + r.email, accounts.SetActiveTarget(r.email, "app")
			})
		}
		if r.setIde.Clicked(gtx) {
			s.runAsync("Setting IDE active account to "+r.email, func() (string, error) {
				return "Antigravity IDE account set to " + r.email, accounts.SetActiveTarget(r.email, "ide")
			})
		}
		if r.setPrim.Clicked(gtx) {
			s.runAsync("Promoting "+r.email+" to Primary", func() (string, error) {
				return r.email + " promoted to ★ Primary account", accounts.SetPrimary(r.email)
			})
		}
		if r.moveUp.Clicked(gtx) {
			s.runAsync("Moving "+r.email+" up", func() (string, error) {
				return "Updated priority order", accounts.MoveOrder(r.email, -1)
			})
		}
		if r.moveDown.Clicked(gtx) {
			s.runAsync("Moving "+r.email+" down", func() (string, error) {
				return "Updated priority order", accounts.MoveOrder(r.email, +1)
			})
		}
		if r.copyVerify.Clicked(gtx) && r.verifyURL != "" {
			gtx.Execute(clipboard.WriteCmd{Type: "text/plain", Data: io.NopCloser(strings.NewReader(r.verifyURL))})
			s.setBanner("Copied verification URL for "+r.email, "", false)
		}
		if r.remove.Clicked(gtx) {
			s.runAsync("Removing account "+r.email, func() (string, error) {
				return "Removed " + r.email, accounts.Remove(r.email)
			})
		}
	}

	// Patches, Checksums & Experiments
	if s.patchAllBtn.Clicked(gtx) {
		s.UpdateTargetPatchesWithForce(s.activeTarget, false)
	}
	if s.forceRepatchBtn.Clicked(gtx) {
		s.UpdateTargetPatchesWithForce(s.activeTarget, true)
	}
	if s.unpatchAllBtn.Clicked(gtx) {
		tgt := s.activeTarget
		s.runAsync("Restoring unpatched "+strings.ToUpper(tgt), func() (string, error) {
			if tgt == "ide" {
				return "IDE restored to original", patcher.UnpatchIDE(s.ideInfo.Dir)
			}
			return "App restored to original", patcher.UnpatchApp(s.appInfo.Dir)
		})
	}
	if s.syncChecksumsBtn.Clicked(gtx) {
		s.runAsync("Verifying IDE product.json checksums", func() (string, error) {
			u, tot, err := checksums.Sync(s.ideInfo.Dir, false)
			if err != nil {
				return "", err
			}
			return checksums.FormatSyncSummary(u, tot), nil
		})
	}
	for _, ef := range s.expToggles {
		ef.toggle.Update(gtx)
	}
	if s.saveExpBtn.Clicked(gtx) {
		nextFlags := map[string]bool{}
		for k, v := range s.expFlags {
			nextFlags[k] = v
		}
		for _, ef := range s.expToggles {
			nextFlags[ef.id] = ef.toggle.Value
		}
		if err := writeExperimentsFlagsFile(nextFlags); err != nil {
			s.setBanner("", err.Error(), false)
		} else {
			s.RefreshSync()
			s.setBanner("Saved Experiment Flags to experiments.json", "", false)
		}
	}

	// Updates, Wizard & Repo
	if s.selfUpdateBtn.Clicked(gtx) {
		s.UpdateAndRestartGUI()
	}
	if s.checkReleasesBtn.Clicked(gtx) {
		s.FetchRemoteChecksAsync()
	}
	if s.installLatestBtn.Clicked(gtx) {
		s.InstallTargetVersion(s.activeTarget, "latest", false)
	}
	if s.forceReinstBtn.Clicked(gtx) {
		s.InstallTargetVersion(s.activeTarget, "latest", true)
	}
	if s.updateRepoBtn.Clicked(gtx) {
		s.runAsync("Updating Suite repository", func() (string, error) {
			return runManageScript("update-repo")
		})
	}
	if s.installUrlBtn.Clicked(gtx) {
		if u := strings.TrimSpace(s.customURLIn.Text()); u != "" {
			s.InstallTargetVersion(s.activeTarget, u, true)
		}
	}

	// RTL & Reading handlers
	if s.rtlEnableBool.Update(gtx) {
		s.rtlCfg.IsRTL = s.rtlEnableBool.Value
		_ = writeRtlConfigFile(s.rtlCfg)
		s.setBanner(fmt.Sprintf("RTL Mode %s", map[bool]string{true: "enabled", false: "disabled"}[s.rtlCfg.IsRTL]), "", false)
	}
	if s.rtlForceBool.Update(gtx) {
		s.rtlCfg.ForceRTL = s.rtlForceBool.Value
		_ = writeRtlConfigFile(s.rtlCfg)
		s.setBanner(fmt.Sprintf("Force RTL %s", map[bool]string{true: "enabled", false: "disabled"}[s.rtlCfg.ForceRTL]), "", false)
	}
	if s.rtlFsBtn.Clicked(gtx) {
		sizes := []string{"14", "15", "16", "17", "18"}
		cur := 0
		for i, v := range sizes {
			if v == s.rtlCfg.FS {
				cur = (i + 1) % len(sizes)
				break
			}
		}
		s.rtlCfg.FS = sizes[cur]
		_ = writeRtlConfigFile(s.rtlCfg)
		s.setBanner("RTL Font Size set to "+s.rtlCfg.FS+"px", "", false)
	}
	if s.rtlLhBtn.Clicked(gtx) {
		lhs := []string{"1.5", "1.6", "1.75", "1.9"}
		cur := 0
		for i, v := range lhs {
			if v == s.rtlCfg.LH {
				cur = (i + 1) % len(lhs)
				break
			}
		}
		s.rtlCfg.LH = lhs[cur]
		_ = writeRtlConfigFile(s.rtlCfg)
		s.setBanner("RTL Line Height set to "+s.rtlCfg.LH, "", false)
	}
	if s.rtlSaveBtn.Clicked(gtx) {
		s.rtlCfg.FaFont = strings.TrimSpace(s.rtlFaIn.Text())
		s.rtlCfg.EnFont = strings.TrimSpace(s.rtlEnIn.Text())
		s.rtlCfg.CodeFont = strings.TrimSpace(s.rtlCodeIn.Text())
		if err := writeRtlConfigFile(s.rtlCfg); err != nil {
			s.setBanner("", err.Error(), false)
		} else {
			s.RefreshSync()
			s.setBanner("Saved RTL & Reading settings to rtl_config.json", "", false)
		}
	}

	// Backups, Export/Import, Data Cleanup, Uninstall & Icons
	for i := range s.backupCatBtns {
		if s.backupCatBtns[i].Clicked(gtx) {
			s.selectedBackupIdx = i
		}
	}
	if s.backupCreateBtn.Clicked(gtx) {
		cat := "all"
		if s.selectedBackupIdx >= 0 && s.selectedBackupIdx < len(s.backupManifest) {
			cat = s.backupManifest[s.selectedBackupIdx].ID
		}
		lbl := strings.TrimSpace(s.backupLabelIn.Text())
		s.runAsync("Creating "+cat+" backup", func() (string, error) {
			e, err := backups.Create(cat, lbl)
			if err != nil {
				return "", err
			}
			return fmt.Sprintf("Backup created: %s (%d KB)", e.Name, e.Size/1024), nil
		})
	}
	if s.backupRefreshBtn.Clicked(gtx) {
		s.RefreshSync()
		s.setBanner(fmt.Sprintf("Found %d backup archive(s)", len(s.backupsList)), "", false)
	}
	for _, br := range s.backupRows {
		row := br
		if row.restore.Clicked(gtx) {
			if !s.armOrConsumeConfirm("restore:"+row.entry.Path, "Click Restore again within 4s to confirm restoring "+row.entry.Name) {
				break
			}
			s.runAsync("Restoring backup "+row.entry.Name, func() (string, error) {
				n, err := backups.Restore(row.entry.Path)
				if err != nil {
					return "", err
				}
				return fmt.Sprintf("Restored %d file(s) from %s", n, row.entry.Name), nil
			})
		}
	}
	expKinds := [3]string{"history", "suite", "all"}
	for i := range s.exportBtns {
		if s.exportBtns[i].Clicked(gtx) {
			k := expKinds[i]
			s.runAsync("Exporting "+k+" bundle", func() (string, error) {
				e, err := backups.Create(k, "export")
				if err != nil {
					return "", err
				}
				return fmt.Sprintf("Exported %s -> %s", k, e.Path), nil
			})
		}
	}
	if s.importArchiveBtn.Clicked(gtx) {
		p := strings.TrimSpace(s.importPathIn.Text())
		if p != "" {
			if s.armOrConsumeConfirm("import:"+p, "Click Import Archive again within 4s to overwrite current files") {
				s.runAsync("Importing archive "+filepath.Base(p), func() (string, error) {
					n, err := backups.Restore(p)
					if err != nil {
						return "", err
					}
					return fmt.Sprintf("Imported %d file(s) from %s", n, p), nil
				})
			}
		}
	}
	if s.cleanCacheBtn.Clicked(gtx) {
		s.runAsync("Cleaning cached downloads", func() (string, error) {
			n, err := backups.CleanCache()
			return fmt.Sprintf("Removed %d cached archive(s)", n), err
		})
	}
	cleanScopes := [4]string{"app", "ide", "history", "all"}
	for i := range s.cleanDataBtns {
		if s.cleanDataBtns[i].Clicked(gtx) {
			sc := cleanScopes[i]
			if !s.armOrConsumeConfirm("clean:"+sc, "Click again within 4s to confirm cleaning "+strings.ToUpper(sc)+" data") {
				break
			}
			s.runAsync("Cleaning "+sc+" cache/data", func() (string, error) {
				n, err := backups.CleanData(sc)
				return fmt.Sprintf("Cleaned %d directory target(s) for %s", n, sc), err
			})
		}
	}
	if s.uninstallBtns[0].Clicked(gtx) {
		if s.armOrConsumeConfirm("unpatch:app", "Click again within 4s to confirm unpatching App & removing shortcuts") {
			s.runAsync("Unpatching & removing App shortcuts (keeping data)", func() (string, error) {
				_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, Remove: true, AppDir: s.appOv, IDEDir: s.ideOv})
				_ = patcher.UnpatchApp(s.appInfo.Dir)
				return "Restored unpatched App & removed shortcuts (user data kept)", nil
			})
		}
	}
	if s.uninstallBtns[1].Clicked(gtx) {
		s.runAsync("Uninstalling App via Suite CLI (--keep-data)", func() (string, error) {
			return runManageScript("uninstall", "app", "--keep-data", "--yes")
		})
	}
	if s.uninstallBtns[2].Clicked(gtx) {
		s.runAsync("Restoring IDE & removing shortcuts (keeping data)", func() (string, error) {
			_ = patcher.UnpatchIDE(s.ideInfo.Dir)
			return "Restored unpatched IDE (user data kept)", nil
		})
	}
	if s.uninstallBtns[3].Clicked(gtx) {
		s.runAsync("Uninstalling IDE via Suite CLI (--keep-data)", func() (string, error) {
			return runManageScript("uninstall", "ide", "--keep-data", "--yes")
		})
	}
	if s.migrateChatsBtn.Clicked(gtx) {
		s.runAsync("Migrating legacy chats (v2.5.5 -> v2.6.0)", func() (string, error) {
			return runManageScript("migrate-chats", "--yes")
		})
	}
	if s.iconAcc1CycleBtn.Clicked(gtx) {
		if s.iconAcc1Theme == "black" {
			s.iconAcc1Theme = "white"
		} else {
			s.iconAcc1Theme = "black"
		}
	}
	if s.iconAcc2CycleBtn.Clicked(gtx) {
		if s.iconAcc2Theme == "black" {
			s.iconAcc2Theme = "white"
		} else {
			s.iconAcc2Theme = "black"
		}
	}
	if s.iconIdeCycleBtn.Clicked(gtx) {
		if s.iconIdeTheme == "white" {
			s.iconIdeTheme = "black"
		} else {
			s.iconIdeTheme = "white"
		}
	}
	if s.iconApplyBtn.Clicked(gtx) {
		a1, a2, id := s.iconAcc1Theme, s.iconAcc2Theme, s.iconIdeTheme
		s.runAsync("Applying Desktop Icon Themes", func() (string, error) {
			return runManageScript("set-icons", "--acc1-icon", a1, "--acc2-icon", a2, "--ide-icon", id, "--acc2-recolor", "true", "--yes")
		})
	}

	// Network, Benchmarks, Usage & Cloud
	modes := [5]string{"auto", "tun", "http", "socks5", "direct"}
	for i := range s.proxyModeBtns {
		if s.proxyModeBtns[i].Clicked(gtx) {
			m := modes[i]
			rawU := strings.TrimSpace(s.proxyURLIn.Text())
			if err := writeProxyConfigFile(m, rawU); err != nil {
				s.setBanner("", err.Error(), false)
			} else {
				s.RefreshSync()
				s.setBanner("Proxy mode set to "+strings.ToUpper(m), "", false)
			}
		}
	}
	if s.proxySaveBtn.Clicked(gtx) {
		rawU := strings.TrimSpace(s.proxyURLIn.Text())
		m := s.proxyCfg.Mode
		if strings.HasPrefix(strings.ToLower(rawU), "socks") {
			m = "socks5"
		} else if rawU != "" && (m == "direct" || m == "auto" || m == "tun") {
			m = "http"
		}
		if err := writeProxyConfigFile(m, rawU); err != nil {
			s.setBanner("", err.Error(), false)
		} else {
			s.RefreshSync()
			s.setBanner("Saved proxy URL: "+rawU, "", false)
		}
	}
	if s.netScanBtn.Clicked(gtx) {
		s.RefreshSync()
		s.setBanner(fmt.Sprintf("Detected %d proxy candidate(s) • TUN=%v", len(s.netReport.Candidates), s.netReport.TunActive), "", false)
	}
	if s.benchGoBtn.Clicked(gtx) {
		s.runAsync("Running Pure-Go latency benchmark", func() (string, error) {
			return runGoNetworkBenchmark(s.proxyCfg.URL)
		})
	}
	if s.benchFullBtn.Clicked(gtx) {
		s.runAsync("Running Full Suite AI Benchmark", func() (string, error) {
			return runManageScript("benchmark")
		})
	}
	if s.usageBtn.Clicked(gtx) {
		s.runAsync("Loading Token Usage & Cost Report", func() (string, error) {
			if runtime.GOOS != "windows" {
				if out, err := runManageScript("usage"); err == nil && out != "" {
					return out, nil
				}
			}
			return readUsageSummaryLocal(), nil
		})
	}
	if s.restartSvcBtn.Clicked(gtx) {
		s.runAsync("Restarting Systemd & X11 Daemons", func() (string, error) { return runManageScript("restart-services") })
	}

	// Errors & Traffic
	if s.errSearchBtn.Clicked(gtx) {
		s.RefreshSync()
	}
	if s.errRefreshBtn.Clicked(gtx) {
		s.RefreshSync()
		s.setBanner(fmt.Sprintf("Refreshed %d error entry(ies)", len(s.errors)), "", false)
	}
	if s.errClearBtn.Clicked(gtx) {
		s.errSearchIn.SetText("")
		s.RefreshSync()
	}
	if s.errAutoBool.Update(gtx) {
		s.lastErrPoll = time.Now()
	}
	if s.errAutoBool.Value && s.section == 7 {
		if time.Since(s.lastErrPoll) >= 5*time.Second {
			s.RefreshSync()
		}
		gtx.Execute(op.InvalidateCmd{At: s.lastErrPoll.Add(5 * time.Second)})
	}

	s.mu.Lock()
	for _, cs := range s.patchToggles {
		if cs.updateBtn.Clicked(gtx) {
			tgt, pid := cs.target, cs.patchID
			s.mu.Unlock()
			s.UpdateSinglePatch(tgt, pid)
			s.mu.Lock()
			break
		}
		if cs.toggle.Update(gtx) {
			tgt, pid, val := cs.target, cs.patchID, cs.toggle.Value
			s.mu.Unlock()
			s.ApplyPatchToggle(tgt, pid, val)
			s.mu.Lock()
			break
		}
	}
	for _, rb := range s.appRelBtns {
		if rb.btn.Clicked(gtx) {
			ver := rb.rel.Version
			s.mu.Unlock()
			s.InstallTargetVersion("app", ver, false)
			s.mu.Lock()
			break
		}
	}
	for _, rb := range s.ideRelBtns {
		if rb.btn.Clicked(gtx) {
			ver := rb.rel.Version
			s.mu.Unlock()
			s.InstallTargetVersion("ide", ver, false)
			s.mu.Lock()
			break
		}
	}
	for _, cb := range s.candBtns {
		if cb.btn.Clicked(gtx) {
			u := cb.cand.URL
			s.proxyURLIn.SetText(u)
			m := "http"
			if strings.HasPrefix(strings.ToLower(u), "socks") {
				m = "socks5"
			}
			_ = writeProxyConfigFile(m, u)
			s.mu.Unlock()
			s.RefreshSync()
			s.setBanner("Selected proxy "+u, "", false)
			s.mu.Lock()
			break
		}
	}
	for i := range s.errCopyBtns {
		if i < len(s.errors) && s.errCopyBtns[i].Clicked(gtx) {
			raw, _ := json.MarshalIndent(s.errors[i], "", "  ")
			gtx.Execute(clipboard.WriteCmd{Type: "text/plain", Data: io.NopCloser(strings.NewReader(string(raw)))})
			errID := s.errors[i].ErrorID
			s.mu.Unlock()
			s.setToast("success", "Copied "+errID+" to clipboard", "", false)
			s.mu.Lock()
			break
		}
	}
	s.mu.Unlock()
}

func (s *AppState) layoutRoot(gtx layout.Context) {
	th, pal := NewAppleTheme(s.dark)
	fillRect(gtx, gtx.Constraints.Max, unit.Dp(0), pal.Bg, color.NRGBA{})

	if gtx.Constraints.Max.X < gtx.Dp(760) {
		layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return s.layoutCompactTopNav(gtx, th, pal)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				return s.layoutMain(gtx, th, pal)
			}),
		)
		return
	}

	layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return s.layoutSidebar(gtx, th, pal)
		}),
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			return s.layoutMain(gtx, th, pal)
		}),
	)
}

func (s *AppState) layoutCompactTopNav(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	osDisplay := strings.ToUpper(runtime.GOOS[:1]) + runtime.GOOS[1:]
	macro := op.Record(gtx.Ops)
	dims := layout.Inset{Top: unit.Dp(10), Bottom: unit.Dp(10), Left: unit.Dp(14), Right: unit.Dp(14)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Min.X = gtx.Constraints.Max.X
		navWidgets := make([]layout.Widget, 0, len(navLabels))
		for i := range navLabels {
			idx := i
			navWidgets = append(navWidgets, func(gtx layout.Context) layout.Dimensions {
				active := s.section == idx
				return s.navBtns[idx].Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					m := op.Record(gtx.Ops)
					d := layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(6), Left: unit.Dp(11), Right: unit.Dp(11)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						lbl := material.Body2(th, s.navLabelWithBadge(idx))
						lbl.TextSize = unit.Sp(13.5)
						if active {
							lbl.Font.Weight = font.SemiBold
							lbl.Color = pal.SelectedTxt
						} else {
							lbl.Color = pal.Muted
						}
						return lbl.Layout(gtx)
					})
					c := m.Stop()
					if active {
						fillRectStroke(gtx, d.Size, unit.Dp(999), pal.SelectedBg, color.NRGBA{}, 0)
					} else if s.navBtns[idx].Hovered() {
						fillRectStroke(gtx, d.Size, unit.Dp(999), pal.CardAlt, color.NRGBA{}, 0)
					}
					c.Add(gtx.Ops)
					return d
				})
			})
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Bottom: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
						func(gtx layout.Context) layout.Dimensions {
							t := material.Body1(th, "Antigravity Turbo v"+version.Current()+" • "+osDisplay)
							t.TextSize = unit.Sp(17)
							t.Font.Weight = font.Bold
							t.Color = pal.Text
							return t.Layout(gtx)
						},
						appleButton(th, pal, &s.themeBtn, map[bool]string{true: "Light", false: "Dark"}[s.dark], false).Layout,
						appleButton(th, pal, &s.refreshBtn, "Update", s.selfCheck.UpdateAvailable).Layout,
					)
				})
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), navWidgets...)
			}),
		)
	})
	call := macro.Stop()
	fillRectStroke(gtx, dims.Size, unit.Dp(0), pal.Sidebar, pal.Border, 1)
	call.Add(gtx.Ops)
	return dims
}

func (s *AppState) layoutSidebar(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	wPx := gtx.Dp(246)
	if gtx.Constraints.Max.X < gtx.Dp(960) {
		wPx = gtx.Dp(216)
	}
	gtx.Constraints.Min.X = wPx
	gtx.Constraints.Max.X = wPx
	fillRectStroke(gtx, gtx.Constraints.Max, unit.Dp(0), pal.Sidebar, pal.Border, 1)

	osDisplay := strings.ToUpper(runtime.GOOS[:1]) + runtime.GOOS[1:]
	return layout.UniformInset(unit.Dp(16)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				t := material.Body1(th, "Antigravity Turbo")
				t.TextSize = unit.Sp(19)
				t.Font.Weight = font.Bold
				t.Color = pal.Text
				return t.Layout(gtx)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				sub := material.Caption(th, "v"+version.Current()+" • "+osDisplay)
				sub.TextSize = unit.Sp(14)
				sub.Color = pal.Muted
				return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(16)}.Layout(gtx, sub.Layout)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				var items []layout.FlexChild
				for i := range navLabels {
					idx := i
					items = append(items, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						active := s.section == idx
						return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return s.navBtns[idx].Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								macro := op.Record(gtx.Ops)
								dims := layout.Inset{Top: unit.Dp(10), Bottom: unit.Dp(10), Left: unit.Dp(13), Right: unit.Dp(13)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									gtx.Constraints.Min.X = gtx.Constraints.Max.X
									lbl := material.Body2(th, s.navLabelWithBadge(idx))
									lbl.TextSize = unit.Sp(15.5)
									if active {
										lbl.Font.Weight = font.SemiBold
										lbl.Color = pal.SelectedTxt
									} else {
										lbl.Color = pal.Muted
									}
									return lbl.Layout(gtx)
								})
								call := macro.Stop()
								if active {
									fillRectStroke(gtx, dims.Size, unit.Dp(999), pal.SelectedBg, color.NRGBA{}, 0)
								} else if s.navBtns[idx].Hovered() {
									fillRectStroke(gtx, dims.Size, unit.Dp(999), pal.CardAlt, color.NRGBA{}, 0)
								}
								call.Add(gtx.Ops)
								return dims
							})
						})
					}))
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, items...)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				themeTxt := "Light"
				if s.dark {
					themeTxt = "Dark"
				}
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								sw := material.Switch(th, &s.themeBool, "Toggle dark or light theme")
								sw.Color.Enabled = pal.Accent
								return sw.Layout(gtx)
							}),
							layout.Rigid(layout.Spacer{Width: unit.Dp(6)}.Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return s.themeBtn.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									l := m3BodyBold(th, pal, themeTxt)
									l.TextSize = unit.Sp(13.5)
									return l.Layout(gtx)
								})
							}),
						)
					}),
					layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
					layout.Flexed(1, appleButton(th, pal, &s.refreshBtn, "Update", s.selfCheck.UpdateAvailable).Layout),
				)
			}),
		)
	})
}

func (s *AppState) layoutMain(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	return layout.Stack{Alignment: layout.SE}.Layout(gtx,
		layout.Expanded(func(gtx layout.Context) layout.Dimensions {
			full := gtx.Constraints.Max
			layout.Stack{Alignment: layout.NW}.Layout(gtx,
				layout.Expanded(func(gtx layout.Context) layout.Dimensions {
					return layout.Dimensions{Size: gtx.Constraints.Max}
				}),
				layout.Stacked(func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					return layout.UniformInset(unit.Dp(20)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return material.List(th, &s.list).Layout(gtx, 1, func(gtx layout.Context, _ int) layout.Dimensions {
							content := func(gtx layout.Context) layout.Dimensions {
								switch s.section {
								case 0:
									return s.layoutControlCenter(gtx, th, pal)
								case 1:
									return s.layoutAccountsAndQuotas(gtx, th, pal)
								case 2:
									return s.layoutPatchesAndUpdates(gtx, th, pal)
								case 3:
									return s.layoutRtlAndReading(gtx, th, pal)
								case 4:
									return s.layoutFlagsAndUsage(gtx, th, pal)
								case 5:
									return s.layoutBackupsAndData(gtx, th, pal)
								case 6:
									return s.layoutNetworkAndUsage(gtx, th, pal)
								default:
									return s.layoutErrorsAndTraffic(gtx, th, pal)
								}
							}
							s.mu.Lock()
							guiUpd := s.guiUpdating
							guiPct := s.guiUpdatePct
							guiStage := s.guiUpdateStage
							s.mu.Unlock()
							if !s.selfCheck.UpdateAvailable && !guiUpd {
								return content(gtx)
							}
							latV := fallbackDash(s.selfCheck.LatestVersion)
							reason := s.selfCheck.Reason
							if reason == "" {
								reason = fmt.Sprintf("Antigravity Turbo GUI is outdated (installed v%s -> v%s available).", version.Current(), latV)
							}
							hdrText := fmt.Sprintf("GUI Outdated — Update Available (v%s -> v%s)", version.Current(), latV)
							hdrColor := pal.Amber
							cardBg, cardBorder := pal.WarnBg, pal.Amber
							if guiUpd {
								hdrText = fmt.Sprintf("Updating Antigravity Turbo GUI (%d%%)", guiPct)
								if strings.TrimSpace(guiStage) != "" {
									reason = guiStage
								} else {
									reason = "Downloading updated release binary..."
								}
								hdrColor = pal.Accent
								cardBg, cardBorder = pal.CardAlt, pal.Accent
							}
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									return layout.Inset{Bottom: unit.Dp(12)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
										macro := op.Record(gtx.Ops)
										dims := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
											gtx.Constraints.Min.X = gtx.Constraints.Max.X
											txtCol := func(gtx layout.Context) layout.Dimensions {
												var colItems []layout.FlexChild
												colItems = append(colItems,
													layout.Rigid(func(gtx layout.Context) layout.Dimensions {
														h := m3BodyBold(th, pal, hdrText)
														h.Color = hdrColor
														return h.Layout(gtx)
													}),
													layout.Rigid(func(gtx layout.Context) layout.Dimensions {
														sub := m3Sub(th, pal, reason)
														sub.Color = pal.Text
														return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, sub.Layout)
													}),
												)
												if guiUpd {
													colItems = append(colItems, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
														return layout.Inset{Top: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
															barW := gtx.Constraints.Max.X
															if barW <= 0 {
																barW = gtx.Dp(320)
															}
															barH := gtx.Dp(8)
															fillRectStroke(gtx, image.Point{X: barW, Y: barH}, unit.Dp(4), pal.Bg, pal.Border, 1)
															fillW := (barW * guiPct) / 100
															if fillW > 0 {
																if fillW < gtx.Dp(6) && guiPct > 0 {
																	fillW = gtx.Dp(6)
																}
																fillRectStroke(gtx, image.Point{X: fillW, Y: barH}, unit.Dp(4), pal.Accent, color.NRGBA{}, 0)
															}
															return layout.Dimensions{Size: image.Point{X: barW, Y: barH}}
														})
													}))
												}
												return layout.Flex{Axis: layout.Vertical}.Layout(gtx, colItems...)
											}
											if guiUpd {
												return txtCol(gtx)
											}
											updBtn := appleButton(th, pal, &s.guiUpdateBtn, "Update & Restart GUI", true)
											if gtx.Constraints.Max.X < gtx.Dp(540) {
												return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
													layout.Rigid(txtCol),
													layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
													layout.Rigid(updBtn.Layout),
												)
											}
											return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
												layout.Flexed(1, txtCol),
												layout.Rigid(layout.Spacer{Width: unit.Dp(10)}.Layout),
												layout.Rigid(updBtn.Layout),
											)
										})
										call := macro.Stop()
										fillRectStroke(gtx, dims.Size, unit.Dp(12), cardBg, cardBorder, 1.2)
										call.Add(gtx.Ops)
										return dims
									})
								}),
								layout.Rigid(content),
							)
						})
					})
				}),
			)
			return layout.Dimensions{Size: full}
		}),
		layout.Stacked(func(gtx layout.Context) layout.Dimensions {
			return s.layoutStatusBanner(gtx, th, pal)
		}),
	)
}

func (s *AppState) layoutStatusBanner(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	s.mu.Lock()
	banner, errMsg, running, expires, kind := s.jobBanner, s.jobErr, s.jobRunning, s.toastExpires, s.toastKind
	if !running && (errMsg != "" || banner != "") && !expires.IsZero() {
		if time.Now().After(expires) {
			s.jobBanner = ""
			s.jobErr = ""
			s.toastKind = ""
			s.toastExpires = time.Time{}
			banner = ""
			errMsg = ""
		} else {
			gtx.Execute(op.InvalidateCmd{At: expires})
		}
	}
	s.mu.Unlock()
	if banner == "" && errMsg == "" {
		return layout.Dimensions{}
	}
	txt := banner
	if kind == "" {
		kind = "info"
		if !running && errMsg == "" {
			kind = "success"
		}
	}
	if errMsg != "" {
		txt = errMsg
		kind = "error"
	}
	return layout.Inset{Bottom: unit.Dp(18), Right: unit.Dp(20), Left: unit.Dp(20)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		maxW := gtx.Dp(540)
		if gtx.Constraints.Max.X > 0 && gtx.Constraints.Max.X < maxW {
			maxW = gtx.Constraints.Max.X
		}
		gtx.Constraints.Max.X = maxW
		gtx.Constraints.Min.X = 0
		return m3FloatingToast(gtx, th, pal, kind, txt, &s.toastCloseBtn)
	})
}

func (s *AppState) sectionHeading(th *material.Theme, pal ApplePalette, title string) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		l := material.H6(th, title)
		l.TextSize = unit.Sp(23)
		l.Color = pal.Text
		l.Font.Weight = font.Bold
		return layout.Inset{Bottom: unit.Dp(12)}.Layout(gtx, l.Layout)
	}
}

func (s *AppState) layoutEditor(th *material.Theme, pal ApplePalette, ed *widget.Editor, hint string) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		macro := op.Record(gtx.Ops)
		dims := layout.UniformInset(unit.Dp(9)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			e := material.Editor(th, ed, hint)
			e.Color = pal.Text
			e.HintColor = pal.Muted
			e.TextSize = unit.Sp(14)
			return e.Layout(gtx)
		})
		call := macro.Stop()
		fillRect(gtx, dims.Size, unit.Dp(10), pal.CardAlt, pal.Border)
		call.Add(gtx.Ops)
		return dims
	}
}

func (s *AppState) layoutCliOutputCard(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	if strings.TrimSpace(s.cliOutput) == "" {
		return layout.Dimensions{}
	}
	return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				h := m3Sub(th, pal, "Last Command / Benchmark Output")
				h.Font.Weight = font.SemiBold
				return layout.Inset{Bottom: unit.Dp(6)}.Layout(gtx, h.Layout)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				l := withSel(m3Body(th, pal, s.cliOutput), pal, s.sel("cli:out"))
				l.TextSize = unit.Sp(13.5)
				return l.Layout(gtx)
			}),
		)
	})
}

// Section 0: Control Center — Unified Health/Updates Summary + Clear App/IDE/Clone Cards
func (s *AppState) layoutControlCenter(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Control Center — Apps, Updates & Instances")))

	appTotal, appPatched, appOutdated, appMissing, _, _ := patcher.SummarizeTargetPatches(s.appPatches)
	ideTotal, idePatched, ideOutdated, ideMissing, _, _ := patcher.SummarizeTargetPatches(s.idePatches)
	appLat := "?"
	if len(s.appReleases) > 0 {
		appLat = s.appReleases[0].Version
	}
	ideLat := "?"
	if len(s.ideReleases) > 0 {
		ideLat = s.ideReleases[0].Version
	}

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		renderKpi := func(key, title, val, sub string, toneColor color.NRGBA) layout.Widget {
			return func(gtx layout.Context) layout.Dimensions {
				minH := gtx.Dp(104)
				macro := op.Record(gtx.Ops)
				dims := layout.UniformInset(unit.Dp(11)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							l := withSel(m3Sub(th, pal, title), pal, s.sel("kpi:"+key+":t"))
							return l.Layout(gtx)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							v := withSel(m3Title(th, pal, val), pal, s.sel("kpi:"+key+":v"))
							v.TextSize = unit.Sp(16.5)
							return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(4)}.Layout(gtx, v.Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							sLbl := withSel(m3Sub(th, pal, sub), pal, s.sel("kpi:"+key+":s"))
							sLbl.Color = toneColor
							sLbl.Font.Weight = font.SemiBold
							return sLbl.Layout(gtx)
						}),
					)
				})
				call := macro.Stop()
				if dims.Size.Y < minH {
					dims.Size.Y = minH
				}
				fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.CardAlt, pal.Border, 1)
				call.Add(gtx.Ops)
				return dims
			}
		}

		routerState := "Offline (Disk)"
		routerTone := pal.Amber
		if s.accSnapshot.RouterOnline {
			routerState = "Online (:41999)"
			routerTone = pal.Green
		}
		appTone := pal.Green
		if appPatched == 0 {
			appTone = pal.Red
		} else if appOutdated > 0 || appMissing > 0 {
			appTone = pal.Amber
		}
		ideTone := pal.Green
		if idePatched == 0 {
			ideTone = pal.Red
		} else if ideOutdated > 0 || ideMissing > 0 {
			ideTone = pal.Amber
		}
		totalOutdated := appOutdated + ideOutdated
		totalMissing := appMissing + ideMissing
		anyUnpatched := (s.appInfo.Installed && appPatched == 0) || (s.ideInfo.Installed && idePatched == 0)
		updPatchLbl := "Check Patch Updates"
		updPatchAccent := false
		if anyUnpatched {
			updPatchLbl = "Apply All Patches"
			updPatchAccent = true
		} else if totalOutdated > 0 {
			updPatchLbl = fmt.Sprintf("Update Patches (%d)", totalOutdated)
			updPatchAccent = true
		} else if totalMissing > 0 {
			updPatchLbl = fmt.Sprintf("Apply Missing (%d)", totalMissing)
			updPatchAccent = true
		}

		appVal, appSub, appBadgeTone := "Not Installed", "Ready to install v"+appLat, pal.Red
		if s.appInfo.Installed {
			appVal = "v" + fallbackDash(s.appInfo.Version)
			if appPatched == 0 {
				appSub = fmt.Sprintf("Unpatched (0/%d) • Latest v%s", appTotal, appLat)
			} else if appOutdated > 0 {
				appSub = fmt.Sprintf("%d Outdated (%d/%d Patched) • Latest v%s", appOutdated, appPatched, appTotal, appLat)
			} else if appMissing > 0 {
				appSub = fmt.Sprintf("Partial (%d/%d Patched) • Latest v%s", appPatched, appTotal, appLat)
			} else {
				appSub = fmt.Sprintf("Patched %d/%d • Up to Date", appPatched, appTotal)
			}
			appBadgeTone = appTone
		}
		ideVal, ideSub, ideBadgeTone := "Not Installed", "Ready to install v"+ideLat, pal.Red
		if s.ideInfo.Installed {
			ideVal = "v" + fallbackDash(s.ideInfo.Version)
			if idePatched == 0 {
				ideSub = fmt.Sprintf("Unpatched (0/%d) • Latest v%s", ideTotal, ideLat)
			} else if ideOutdated > 0 {
				ideSub = fmt.Sprintf("%d Outdated (%d/%d Patched) • Latest v%s", ideOutdated, idePatched, ideTotal, ideLat)
			} else if ideMissing > 0 {
				ideSub = fmt.Sprintf("Partial (%d/%d Patched) • Latest v%s", idePatched, ideTotal, ideLat)
			} else {
				ideSub = fmt.Sprintf("Patched %d/%d • Up to Date", idePatched, ideTotal)
			}
			ideBadgeTone = ideTone
		}

		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(8),
						func(gtx layout.Context) layout.Dimensions {
							return withSel(m3Title(th, pal, "System & Updates Overview"), pal, s.sel("cc:hdr")).Layout(gtx)
						},
						appleButton(th, pal, &s.updAllPatchesBtn, updPatchLbl, updPatchAccent).Layout,
						appleButton(th, pal, &s.checkAllUpdBtn, "Check All Updates", !updPatchAccent).Layout,
						appleButton(th, pal, &s.shortcutBtn, "Repair Shortcuts", false).Layout,
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3ResponsiveGrid(gtx, unit.Dp(190), unit.Dp(8), unit.Dp(8),
						renderKpi("app", "Antigravity App", appVal, appSub, appBadgeTone),
						renderKpi("ide", "Antigravity IDE", ideVal, ideSub, ideBadgeTone),
						renderKpi("turbo", "Turbo Engine", "v"+version.Current(), "Latest v"+fallbackDash(s.selfCheck.LatestVersion), pal.Accent),
						renderKpi("router", "Router & Active", fallbackDash(s.accSnapshot.ActiveDefault), routerState+" • Proxy "+strings.ToUpper(s.proxyCfg.Mode), routerTone),
					)
				}),
			)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		td := s.todayUsage
		tot := td.AllAccountsTotals
		if tot.TotalTokens == 0 {
			tot = td.Totals
		}
		totTok := tot.TotalTokens
		if totTok == 0 {
			totTok = tot.InputTokens + tot.CacheReadTokens + tot.OutputTokens
		}
		promptTot := tot.InputTokens + tot.CacheReadTokens
		hitPct := 0.0
		if promptTot > 0 {
			hitPct = float64(tot.CacheReadTokens) * 100 / float64(promptTot)
		}
		mods := td.AllModels
		if len(mods) == 0 {
			mods = td.Models
		}
		topModName := "-"
		topModSub := "No turns recorded today"
		if len(mods) > 0 {
			topModName = mods[0].Model
			topModSub = fmt.Sprintf("%s tok • %d turns", formatCompactTokensGo(mods[0].TotalTokens), mods[0].Turns)
		}
		renderUsageTile := func(key, title, val, sub string, tone color.NRGBA) layout.Widget {
			return func(gtx layout.Context) layout.Dimensions {
				minH := gtx.Dp(92)
				macro := op.Record(gtx.Ops)
				dims := layout.UniformInset(unit.Dp(11)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(withSel(m3Sub(th, pal, title), pal, s.sel("ccu:"+key+":t")).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							v := withSel(m3Title(th, pal, val), pal, s.sel("ccu:"+key+":v"))
							v.TextSize = unit.Sp(16)
							return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(3)}.Layout(gtx, v.Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							sl := withSel(m3Sub(th, pal, sub), pal, s.sel("ccu:"+key+":s"))
							sl.Color = tone
							sl.Font.Weight = font.SemiBold
							return sl.Layout(gtx)
						}),
					)
				})
				call := macro.Stop()
				if dims.Size.Y < minH {
					dims.Size.Y = minH
				}
				fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.CardAlt, pal.Border, 1)
				call.Add(gtx.Ops)
				return dims
			}
		}

		var chips []layout.Widget
		for i, a := range td.Accounts {
			if i >= 4 {
				break
			}
			aTok := a.TotalTokens
			if aTok == 0 {
				aTok = a.InputTokens + a.CacheReadTokens + a.OutputTokens
			}
			if aTok <= 0 && a.Turns <= 0 {
				continue
			}
			chips = append(chips, func(gtx layout.Context) layout.Dimensions {
				return m3TonalPill(gtx, th, pal.CardAlt, pal.Text, fmt.Sprintf("%s: %s", strings.Split(a.Email, "@")[0], formatCompactTokensGo(aTok)))
			})
		}
		for i, m := range mods {
			if i >= 3 {
				break
			}
			chips = append(chips, func(gtx layout.Context) layout.Dimensions {
				return m3TonalPill(gtx, th, pal.SuccessBg, pal.Accent, fmt.Sprintf("%s: %s", m.Model, formatCompactTokensGo(m.TotalTokens)))
			})
		}

		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var cardRows []layout.FlexChild
			cardRows = append(cardRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
					m3Title(th, pal, "Today's Usage & Tokens").Layout,
					func(gtx layout.Context) layout.Dimensions {
						return m3TonalPill(gtx, th, pal.CardAlt, pal.Muted, fmt.Sprintf("%d turns • %d chats", tot.Turns, tot.Sessions))
					},
					appleButton(th, pal, &s.todayUsageRefBtn, "↻ Refresh", false).Layout,
					appleButton(th, pal, &s.openUsageTabBtn, "Open Full Usage", true).Layout,
				)
			}))
			cardRows = append(cardRows, layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout))
			cardRows = append(cardRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3ResponsiveGrid(gtx, unit.Dp(190), unit.Dp(8), unit.Dp(8),
					renderUsageTile("tot", "Total Tokens", formatCompactTokensGo(totTok), fmt.Sprintf("In %s • Out %s", formatCompactTokensGo(tot.InputTokens), formatCompactTokensGo(tot.OutputTokens)), pal.Accent),
					renderUsageTile("cost", "Cache & Est. Spend", fmt.Sprintf("$%.4f", tot.CostUsd), fmt.Sprintf("Cache %s (%.1f%% hit)", formatCompactTokensGo(tot.CacheReadTokens), hitPct), pal.Green),
					renderUsageTile("mod", fmt.Sprintf("Top Model (%d acct)", len(td.Accounts)), topModName, topModSub, pal.Text),
				)
			}))
			if len(chips) > 0 {
				cardRows = append(cardRows, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))
				cardRows = append(cardRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), chips...)
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, cardRows...)
		})
	}))

	// Clear Instance Selector Cards with Responsive Actions
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var rows []layout.FlexChild
			rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Bottom: unit.Dp(2)}.Layout(gtx, m3Title(th, pal, fmt.Sprintf("Installed Apps & Profiles (%d)", len(s.instBtns))).Layout)
			}))
			rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, m3Sub(th, pal, "Click any card to configure its isolation & updates below, or Update Patches / Launch directly.").Layout)
			}))
			for i, ib := range s.instBtns {
				idx := i
				btnSet := ib
				item := btnSet.inst
				selected := idx == s.selectedInst
				kindBadge := strings.ToUpper(item.Kind)
				if !item.IsPrimary {
					kindBadge += " CLONE"
				}
				launchLbl := "Launch " + strings.ToUpper(item.Kind)
				installLbl := "Install " + strings.ToUpper(item.Kind)
				rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3SelectableCard(gtx, pal, &btnSet.selectBtn, selected, func(gtx layout.Context) layout.Dimensions {
						gtx.Constraints.Min.X = gtx.Constraints.Max.X
						infoBlock := func(gtx layout.Context) layout.Dimensions {
							verTxt := "Not Installed"
							if item.Installed {
								verTxt = "v" + fallbackDash(item.Version)
							}
							engTxt := item.EngineDir
							if !item.Installed || engTxt == "" {
								engTxt = "Not installed on this machine — click " + installLbl + " to download & set up"
							}
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									return m3WrapRow(gtx, unit.Dp(8), unit.Dp(5),
										m3TonalPillWidget(th, pal.Track, pal.Muted, kindBadge),
										func(gtx layout.Context) layout.Dimensions {
											t := m3Title(th, pal, fmt.Sprintf("%s  •  %s", item.Name, verTxt))
											t.TextSize = unit.Sp(15.5)
											if selected {
												t.Color = pal.SelectedTxt
											}
											return t.Layout(gtx)
										},
										func(gtx layout.Context) layout.Dimensions {
											if !item.Installed {
												return m3TonalPill(gtx, th, pal.ErrorBg, pal.Red, "Not Installed")
											}
											pCnt, tCnt, oCnt, mCnt := appPatched, appTotal, appOutdated, appMissing
											if item.Kind == "ide" {
												pCnt, tCnt, oCnt, mCnt = idePatched, ideTotal, ideOutdated, ideMissing
											}
											if pCnt == 0 {
												return m3TonalPill(gtx, th, pal.ErrorBg, pal.Red, "Unpatched")
											}
											if oCnt > 0 {
												return m3TonalPill(gtx, th, pal.WarnBg, pal.Amber, fmt.Sprintf("%d Outdated", oCnt))
											}
											if mCnt > 0 {
												return m3TonalPill(gtx, th, pal.WarnBg, pal.Amber, fmt.Sprintf("Partial %d/%d", pCnt, tCnt))
											}
											if selected {
												return m3TonalPill(gtx, th, pal.PrimaryBtn, pal.PrimaryTxt, fmt.Sprintf("✓ Patched %d/%d", pCnt, tCnt))
											}
											return m3TonalPill(gtx, th, pal.SuccessBg, pal.Green, fmt.Sprintf("Patched %d/%d", pCnt, tCnt))
										},
									)
								}),
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									metaTxt := "Engine: " + engTxt
									if s.isFeatureVisible("keyring") {
										metaTxt = fmt.Sprintf("Engine: %s   •   History: %s   •   Keyring: %s", engTxt, item.HistoryMode, item.KeyringMode)
									}
									sub := m3Sub(th, pal, metaTxt)
									return layout.Inset{Top: unit.Dp(4)}.Layout(gtx, sub.Layout)
								}),
							)
						}
						actionBlock := func(gtx layout.Context) layout.Dimensions {
							if !item.Installed {
								return appleButton(th, pal, &btnSet.installBtn, installLbl, true).Layout(gtx)
							}
							pCnt, oCnt, mCnt := appPatched, appOutdated, appMissing
							if item.Kind == "ide" {
								pCnt, oCnt, mCnt = idePatched, ideOutdated, ideMissing
							}
							patchBtnTxt := "Check Updates"
							patchAccent := false
							if pCnt == 0 {
								patchBtnTxt = "Apply Patches"
								patchAccent = true
							} else if oCnt > 0 {
								patchBtnTxt = fmt.Sprintf("Update Patches (%d)", oCnt)
								patchAccent = true
							} else if mCnt > 0 {
								patchBtnTxt = fmt.Sprintf("Apply Missing (%d)", mCnt)
								patchAccent = true
							}
							var acts []layout.Widget
							acts = append(acts, appleButton(th, pal, &btnSet.patchBtn, patchBtnTxt, patchAccent).Layout)
							if item.Executable != "" {
								acts = append(acts, appleButton(th, pal, &btnSet.launchBtn, launchLbl, selected && !patchAccent).Layout)
							}
							return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), acts...)
						}
						if gtx.Constraints.Max.X < gtx.Dp(660) {
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(infoBlock),
								layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
								layout.Rigid(actionBlock),
							)
						}
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, infoBlock),
							layout.Rigid(layout.Spacer{Width: unit.Dp(10)}.Layout),
							layout.Rigid(actionBlock),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
		})
	}))

	// Connected Per-Instance Settings Inspector
	if inst := s.currentInst(); inst != nil {
		sel := *inst
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				var opts []layout.FlexChild
				opts = append(opts, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					t := withSel(m3Title(th, pal, "Settings for: "+sel.Name), pal, s.sel("inst:hdr:"+sel.ID))
					t.Color = pal.Accent
					return layout.Inset{Bottom: unit.Dp(2)}.Layout(gtx, t.Layout)
				}))
				opts = append(opts, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					c := withSel(m3Sub(th, pal, fmt.Sprintf("Instance ID: %s • Profile: %s • Binary: %s", sel.ID, sel.ProfileDir, fallbackDash(sel.Executable))), pal, s.sel("inst:meta:"+sel.ID))
					return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, c.Layout)
				}))
				opts = append(opts, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					updBtnLbl := "Update & Re-Patch Engine"
					if !sel.Installed {
						updBtnLbl = "Install " + strings.ToUpper(sel.Kind) + " Now"
					}
					return layout.Inset{Bottom: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						var acts []layout.Widget
						if sel.Installed && sel.Executable != "" {
							acts = append(acts, appleButton(th, pal, &s.instLaunchBtn, "Launch Selected", true).Layout)
						}
						acts = append(acts, appleButton(th, pal, &s.instUpdateBtn, updBtnLbl, !sel.Installed).Layout)
						acts = append(acts, appleButton(th, pal, &s.instShortcutBtn, "Repair Shortcuts", false).Layout)
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6), acts...)
					})
				}))
				if s.isFeatureVisible("instances_isolation") || s.isFeatureVisible("keyring") {
					opts = append(opts, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						c := m3Sub(th, pal, "Linux Isolation & Keyring for "+sel.ID+" (History/Skills/Accounts share or isolate state; Keyring skips OS lock prompts):")
						return layout.Inset{Top: unit.Dp(2), Bottom: unit.Dp(6)}.Layout(gtx, c.Layout)
					}))
					opts = append(opts, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						var lWidgets []layout.Widget
						lWidgets = append(lWidgets,
							appleButton(th, pal, &s.instToggleHist, "History: "+sel.HistoryMode, false).Layout,
							appleButton(th, pal, &s.instToggleSkills, "Skills: "+sel.SkillsMode, false).Layout,
							appleButton(th, pal, &s.instToggleAccts, "Accounts: "+sel.AccountsMode, false).Layout,
							appleButton(th, pal, &s.instToggleKey, "Keyring: "+sel.KeyringMode, false).Layout,
						)
						if !sel.IsPrimary {
							lWidgets = append(lWidgets, appleDangerButton(th, pal, &s.instDeleteBtn, "Delete Clone").Layout)
						}
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), lWidgets...)
					}))
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, opts...)
			})
		}))
	}

	// Custom Paths Override
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		pathTitle := "Installation Paths Override"
		pathSub := "Set custom App/IDE directories if installed outside standard Windows Programs folders."
		if runtime.GOOS != "windows" {
			pathSub = "Set custom App/IDE directories if installed outside /opt or standard folders."
		}
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, pathTitle).Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(8)}.Layout(gtx, m3Sub(th, pal, pathSub).Layout)
				}),
				layout.Rigid(s.layoutEditor(th, pal, &s.appDirIn, "App Directory")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &s.ideDirIn, "IDE Directory")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					pActs := []layout.Widget{
						appleButton(th, pal, &s.applyDirBtn, "Save & Scan Paths", false).Layout,
					}
					if s.isFeatureVisible("instances_isolation") {
						pActs = append(pActs, appleButton(th, pal, &s.detectRelocBtn, "Relocate Diagnostics (Linux)", false).Layout)
					}
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6), pActs...)
				}),
			)
		})
	}))

	// Linux Clone Creation
	if s.isFeatureVisible("instances_isolation") {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				btnRow := func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
						appleButton(th, pal, &s.instTypeSelBtn, "Type: "+strings.ToUpper(s.instNewType), false).Layout,
						appleButton(th, pal, &s.instHistSelBtn, "History: "+s.instNewHist, false).Layout,
						appleButton(th, pal, &s.instCreateBtn, "Create Clone", true).Layout,
					)
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(m3Title(th, pal, "Create New Isolated / Shared Clone (Linux only)").Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(8)}.Layout(gtx, m3Sub(th, pal, "Creates a separate .desktop launcher, profile folder, and isolated or shared chat history.").Layout)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						if gtx.Constraints.Max.X < gtx.Dp(620) {
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(s.layoutEditor(th, pal, &s.instNameIn, "Clone Name (e.g. work)")),
								layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
								layout.Rigid(btnRow),
							)
						}
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, s.layoutEditor(th, pal, &s.instNameIn, "Clone Name (e.g. work)")),
							layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
							layout.Rigid(btnRow),
						)
					}),
				)
			})
		}))
	}

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions { return s.layoutCliOutputCard(gtx, th, pal) }))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 1: Accounts & Quotas (Account Selector Parity + Set Primary + Add/Remove + Bind App/IDE)
func (s *AppState) layoutAccountsAndQuotas(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Accounts, Quotas & Active Selection (Linux & Windows)")))
	primaryAcc := ""
	for _, a := range s.accSnapshot.Accounts {
		if a.IsPrimary {
			primaryAcc = a.Email
			break
		}
	}
	isSharedScope := s.accSnapshot.SharedAppIde
	activeAppEmail := fallbackDash(s.accSnapshot.ActiveApp)
	activeIdeEmail := fallbackDash(s.accSnapshot.ActiveIde)
	if activeAppEmail == "-" {
		activeAppEmail = fallbackDash(s.accSnapshot.ActiveDefault)
	}
	if activeIdeEmail == "-" {
		activeIdeEmail = fallbackDash(s.accSnapshot.ActiveDefault)
	}
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			routerTxt := "Router Offline (Disk state)"
			if s.accSnapshot.RouterOnline {
				routerTxt = "Router Online (:41999)"
			}
			polHint := "Smart Failover: skips 429 & 0% buckets"
			if s.failoverPolicy == "manual" {
				polHint = "Strict Manual: never auto-switches"
			}
			sharedBtnLbl := "Shared App & IDE: ON (Click to Separate)"
			sharedDesc := "Both Antigravity App & Antigravity IDE share the same active account pool"
			sharedBg, sharedFg := pal.SuccessBg, pal.Green
			if !isSharedScope {
				sharedBtnLbl = "Shared App & IDE: OFF (Independent Mode)"
				sharedDesc = "App and IDE use separate active accounts below"
				sharedBg, sharedFg = pal.WarnBg, pal.Amber
			}
			renderScopeBox := func(key, title, email, desc string, badgeBg, badgeFg color.NRGBA) layout.Widget {
				return func(gtx layout.Context) layout.Dimensions {
					minH := gtx.Dp(102)
					macro := op.Record(gtx.Ops)
					dims := layout.UniformInset(unit.Dp(10)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						gtx.Constraints.Min.X = gtx.Constraints.Max.X
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								l := withSel(m3Sub(th, pal, title), pal, s.sel("scope:"+key+":t"))
								l.Font.Weight = font.Medium
								return l.Layout(gtx)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								e := withSel(m3Body(th, pal, email), pal, s.sel("scope:"+key+":v"))
								e.Font.Weight = font.Bold
								return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(4)}.Layout(gtx, e.Layout)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return m3TonalPill(gtx, th, badgeBg, badgeFg, desc)
							}),
						)
					})
					call := macro.Stop()
					if dims.Size.Y < minH {
						dims.Size.Y = minH
					}
					fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.CardAlt, pal.Border, 1)
					call.Add(gtx.Ops)
					return dims
				}
			}
			appScopeTag := "Shared w/ IDE • " + routerTxt
			ideScopeTag := "Shared w/ App • " + routerTxt
			if !isSharedScope {
				appScopeTag = "App Only (Independent)"
				ideScopeTag = "IDE Only (Independent)"
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
							appleButton(th, pal, &s.accSharedBtn, sharedBtnLbl, isSharedScope).Layout,
							m3TonalPillWidget(th, sharedBg, sharedFg, sharedDesc),
						)
					})
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3ResponsiveGrid(gtx, unit.Dp(210), unit.Dp(8), unit.Dp(8),
						renderScopeBox("app", "Antigravity App Active", activeAppEmail, appScopeTag, pal.SelectedBg, pal.SelectedTxt),
						renderScopeBox("ide", "Antigravity IDE Active", activeIdeEmail, ideScopeTag, pal.SelectedBg, pal.SelectedTxt),
						renderScopeBox("prim", "★ Startup Default (Fallback)", fallbackDash(primaryAcc), polHint, pal.Track, pal.Muted),
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
						m3Sub(th, pal, "Failover Policy:").Layout,
						appleButton(th, pal, &s.policySmartBtn, "Smart Quota Failover", s.failoverPolicy != "manual").Layout,
						appleButton(th, pal, &s.policyManualBtn, "Strict Manual", s.failoverPolicy == "manual").Layout,
						appleButton(th, pal, &s.smartSwitchBtn, "Smart Switch Best", false).Layout,
						appleButton(th, pal, &s.accAddOAuthBtn, "+ Add Account", true).Layout,
						appleButton(th, pal, &s.accRefreshAllBtn, "↻ Refresh & Sync", false).Layout,
					)
				}),
			)
		})
	}))

	if len(s.accSnapshot.Accounts) == 0 {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), m3Body(th, pal, "No multi-account JSON files found yet. Click '+ Add Account' to add an account.").Layout)
		}))
	}

	for i, acc := range s.accSnapshot.Accounts {
		if i >= len(s.accRows) {
			break
		}
		a := acc
		row := s.accRows[i]
		isAppAct := strings.EqualFold(a.Email, activeAppEmail)
		isIdeAct := strings.EqualFold(a.Email, activeIdeEmail)
		isAnyAct := isAppAct || isIdeAct
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				var inner []layout.FlexChild
				tierLabel := a.TierType
				if tierLabel == "" {
					tierLabel = a.Tier
				}
				if tierLabel == "" {
					tierLabel = a.Plan
				}
				statusBadge := "Healthy"
				statusBg := pal.SuccessBg
				statusColor := pal.Green
				switch a.LicenseStatus {
				case "verify_required":
					statusBadge, statusBg, statusColor = "VERIFY REQUIRED", pal.ErrorBg, pal.Red
				case "tos_violation":
					statusBadge, statusBg, statusColor = "TOS DISABLED", pal.ErrorBg, pal.Red
				case "google_blocked":
					lbl := strings.TrimSpace(a.ErrorBadge)
					if lbl == "" {
						lbl = strings.TrimSpace(a.ReasonCode)
					}
					if lbl == "" {
						lbl = "RESTRICTED"
					}
					statusBadge, statusBg, statusColor = lbl, pal.ErrorBg, pal.Red
				case "auth_failed":
					statusBadge, statusBg, statusColor = "LOGGED OUT", pal.ErrorBg, pal.Red
				case "no_license":
					statusBadge, statusBg, statusColor = "NO LICENSE", pal.WarnBg, pal.Amber
				case "exhausted":
					statusBadge, statusBg, statusColor = "QUOTA EXHAUSTED", pal.WarnBg, pal.Amber
				case "refresh_failed", "network_error", "forbidden_transient":
					statusBadge, statusBg, statusColor = "REFRESH ERR", pal.WarnBg, pal.Amber
				}
				if a.RateLimitError != nil {
					statusBadge = fmt.Sprintf("HTTP 429 (%s)", fallbackDash(a.RateLimitError.Model))
					statusBg = pal.ErrorBg
					statusColor = pal.Red
				}

				inner = append(inner, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					var hdrItems []layout.Widget
					hdrItems = append(hdrItems, func(gtx layout.Context) layout.Dimensions {
						l := withSel(m3Title(th, pal, fmt.Sprintf("#%d  %s", i+1, a.Email)), pal, s.sel("acc:"+a.Email+":hdr"))
						if isAnyAct {
							l.Color = pal.Accent
						}
						return l.Layout(gtx)
					})
					if isSharedScope && isAppAct && isIdeAct {
						hdrItems = append(hdrItems, m3TonalPillWidget(th, pal.SelectedBg, pal.SelectedTxt, "✓ Active in App & IDE (Shared)"))
					} else {
						if isAppAct {
							hdrItems = append(hdrItems, m3TonalPillWidget(th, pal.SelectedBg, pal.SelectedTxt, "✓ App Active"))
						}
						if isIdeAct {
							hdrItems = append(hdrItems, m3TonalPillWidget(th, pal.SelectedBg, pal.SelectedTxt, "✓ IDE Active"))
						}
						if !isAppAct && !isIdeAct {
							hdrItems = append(hdrItems, m3TonalPillWidget(th, pal.Track, pal.Muted, "App & IDE Pool"))
						}
					}
					if a.IsPrimary {
						hdrItems = append(hdrItems, m3TonalPillWidget(th, pal.Track, pal.Text, "★ Startup Default"))
					}
					hdrItems = append(hdrItems, m3TonalPillWidget(th, statusBg, statusColor, fmt.Sprintf("%s • %s • %d models", fallbackDash(tierLabel), statusBadge, a.ModelCount)))
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6), hdrItems...)
				}))

				if errTxt := a.LicenseMessage; errTxt != "" || a.RefreshError != "" || a.RateLimitError != nil {
					msg := errTxt
					if msg == "" {
						msg = a.RefreshError
					}
					if a.RateLimitError != nil && a.RateLimitError.Message != "" {
						msg = a.RateLimitError.Message
					}
					inner = append(inner, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						e := withSel(m3Sub(th, pal, msg), pal, s.sel("acc:"+a.Email+":err"))
						e.Color = pal.Red
						return layout.Inset{Top: unit.Dp(4)}.Layout(gtx, e.Layout)
					}))
				}

				if len(a.Quotas) > 0 {
					inner = append(inner, layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout))
					seen := map[string]bool{}
					for _, qb := range a.Quotas {
						key := qb.Family + ":" + qb.Window
						if seen[key] {
							continue
						}
						seen[key] = true
						q := qb
						pct := q.Percent
						if pct == 0 && q.Fraction > 0 {
							pct = int(q.Fraction * 100)
						}
						if pct < 0 {
							pct = 0
						} else if pct > 100 {
							pct = 100
						}
						barColor := pal.Green
						if pct < 20 {
							barColor = pal.Red
						} else if pct < 50 {
							barColor = pal.Amber
						}
						inner = append(inner, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										lbl := withSel(m3Sub(th, pal, fmt.Sprintf("%s (%s) — %d%%", strings.ToUpper(q.Family), q.Window, pct)), pal, s.sel("acc:"+a.Email+":q:"+key))
										return lbl.Layout(gtx)
									}),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										return drawProgressBar(gtx, pal, barColor, float32(pct)/100.0)
									}),
								)
							})
						}))
					}
				}

				// Action buttons row (wrapped cleanly on resize)
				inner = append(inner, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						var btns []layout.Widget
						if isSharedScope {
							activeBtnLbl := "Use in App & IDE"
							if isAppAct && isIdeAct {
								activeBtnLbl = "✓ Active in App & IDE"
							}
							btns = append(btns, appleButton(th, pal, &row.setActive, activeBtnLbl, !(isAppAct && isIdeAct)).Layout)
						} else {
							appLbl := "Use in App"
							if isAppAct {
								appLbl = "✓ App Active"
							}
							ideLbl := "Use in IDE"
							if isIdeAct {
								ideLbl = "✓ IDE Active"
							}
							btns = append(btns,
								appleButton(th, pal, &row.setApp, appLbl, !isAppAct).Layout,
								appleButton(th, pal, &row.setIde, ideLbl, !isIdeAct).Layout,
							)
						}
						primLbl := "Set ★ Startup Default"
						if a.IsPrimary {
							primLbl = "★ Startup Default"
						}
						btns = append(btns,
							appleButton(th, pal, &row.refreshOne, "↻ Refresh", false).Layout,
							appleButton(th, pal, &row.setPrim, primLbl, false).Layout,
							appleButton(th, pal, &row.moveUp, "↑", false).Layout,
							appleButton(th, pal, &row.moveDown, "↓", false).Layout,
						)
						if a.ActionURL != "" || a.AppealURL != "" || a.VerifyURL != "" {
							urlLbl := "Copy Action URL"
							if a.ActionLabel != "" {
								urlLbl = "Copy " + a.ActionLabel + " URL"
							} else if a.LicenseStatus == "tos_violation" || a.AppealURL != "" {
								urlLbl = "Copy Appeal URL"
							} else if a.VerifyURL != "" {
								urlLbl = "Copy Verify URL"
							}
							btns = append(btns, appleButton(th, pal, &row.copyVerify, urlLbl, false).Layout)
						}
						btns = append(btns, appleDangerButton(th, pal, &row.remove, "Remove").Layout)
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), btns...)
					})
				}))
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, inner...)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

func drawProgressBar(gtx layout.Context, pal ApplePalette, fill color.NRGBA, frac float32) layout.Dimensions {
	w := gtx.Constraints.Max.X
	if w <= 0 {
		w = gtx.Dp(320)
	}
	h := gtx.Dp(6)
	size := image.Point{X: w, Y: h}
	fillRect(gtx, size, unit.Dp(3), pal.CardAlt, color.NRGBA{})
	fw := int(float32(w) * frac)
	if fw > 0 {
		rr := clip.UniformRRect(image.Rectangle{Max: image.Point{X: fw, Y: h}}, gtx.Dp(3))
		st := rr.Push(gtx.Ops)
		paint.ColorOp{Color: fill}.Add(gtx.Ops)
		paint.PaintOp{}.Add(gtx.Ops)
		st.Pop()
	}
	return layout.Dimensions{Size: size}
}

// Section 2: Patches & Updates (App & IDE Updates Check + Patch Matrix + Releases + Custom Models Proxy)
func (s *AppState) layoutPatchesAndUpdates(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	patches := s.appPatches
	if s.activeTarget == "ide" {
		patches = s.idePatches
	}
	rels := s.appRelBtns
	if s.activeTarget == "ide" {
		rels = s.ideRelBtns
	}
	appLat := "?"
	if len(s.appReleases) > 0 {
		appLat = s.appReleases[0].Version
	}
	ideLat := "?"
	if len(s.ideReleases) > 0 {
		ideLat = s.ideReleases[0].Version
	}
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Patches, App/IDE Updates & Releases")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return layout.Inset{Bottom: unit.Dp(12)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			macro := op.Record(gtx.Ops)
			dims := layout.UniformInset(unit.Dp(14)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				if gtx.Constraints.Max.X > 0 {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(4),
							m3TonalPillWidget(th, pal.Accent, pal.PrimaryTxt, "GUIDE"),
							withSel(m3Title(th, pal, "What Are Turbo Patches & How They Work"), pal, s.sel("pu:guide:hdr")).Layout,
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						body := withSel(m3Body(th, pal, "Turbo patches inject modular upgrades into Antigravity App (app.asar) and Antigravity IDE (resources/app/out) — including Multi-Account Routing, RTL Typography, Context/Cost Tracking, Conversation Forking, LAN Share, and Custom Models."), pal, s.sel("pu:guide:b1"))
						return layout.Inset{Top: unit.Dp(6)}.Layout(gtx, body.Layout)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						sub := withSel(m3Sub(th, pal, "Safe & Reversible: Before modifying App, Turbo preserves an untouched app.asar.orig backup, records applied patch versions in suite_patches.json, and keeps IDE product.json checksums synced. Toggle any individual patch, update outdated modules one-by-one, or click Unpatch All anytime without touching chats or accounts."), pal, s.sel("pu:guide:b2"))
						return layout.Inset{Top: unit.Dp(4)}.Layout(gtx, sub.Layout)
					}),
				)
			})
			call := macro.Stop()
			fillRectStroke(gtx, dims.Size, unit.Dp(14), pal.SelectedBg, pal.Accent, 1.1)
			call.Add(gtx.Ops)
			return dims
		})
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(12), func(gtx layout.Context) layout.Dimensions {
			var acts []layout.Widget
			acts = append(acts,
				appleButton(th, pal, &s.checkReleasesBtn, "Check All Updates", true).Layout,
				appleButton(th, pal, &s.selfUpdateBtn, "Self-Update Turbo", false).Layout,
			)
			if s.isFeatureVisible("wizard_repo") {
				acts = append(acts, appleButton(th, pal, &s.updateRepoBtn, "Update Repo (Linux)", false).Layout)
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(withSel(m3Title(th, pal, fmt.Sprintf("App v%s -> v%s   •   IDE v%s -> v%s", fallbackDash(s.appInfo.Version), appLat, fallbackDash(s.ideInfo.Version), ideLat)), pal, s.sel("pu:hdr")).Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(8)}.Layout(gtx, withSel(m3Sub(th, pal, fmt.Sprintf("Turbo Engine v%s (Latest v%s)", version.Current(), fallbackDash(s.selfCheck.LatestVersion))), pal, s.sel("pu:sub")).Layout)
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), acts...)
				}),
			)
		})
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return layout.Inset{Bottom: unit.Dp(12)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return m3WrapRow(gtx, unit.Dp(10), unit.Dp(6),
				func(gtx layout.Context) layout.Dimensions {
					return m3SegmentedTabs(gtx, th, pal, []m3SegTab{
						{Click: &s.targetAppBtn, Label: "Antigravity App", Active: s.activeTarget == "app"},
						{Click: &s.targetIdeBtn, Label: "Antigravity IDE", Active: s.activeTarget == "ide"},
					})
				},
				m3Sub(th, pal, fmt.Sprintf("Viewing %s patches, releases & engine updates for current OS", strings.ToUpper(s.activeTarget))).Layout,
			)
		})
	}))

	// Visible patches filtered cleanly to current OS (outdated first, then applied, then inactive)
	var visiblePatches []patcher.TargetPatchStatus
	var outdatedNames []string
	for _, p := range patches {
		if p.SupportedOnCurrentOS {
			visiblePatches = append(visiblePatches, p)
			if p.Installed && p.Outdated {
				outdatedNames = append(outdatedNames, fmt.Sprintf("%s (v%s -> v%s)", p.Label, fallbackDash(p.InstalledVersion), p.LatestVersion))
			}
		}
	}
	if len(outdatedNames) > 0 {
		var sortedOut, sortedRest []patcher.TargetPatchStatus
		for _, p := range visiblePatches {
			if p.Installed && p.Outdated {
				sortedOut = append(sortedOut, p)
			} else {
				sortedRest = append(sortedRest, p)
			}
		}
		visiblePatches = append(sortedOut, sortedRest...)
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				macro := op.Record(gtx.Ops)
				dims := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					txtCol := func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								h := m3BodyBold(th, pal, fmt.Sprintf("%d Outdated %s Patch(es) Available", len(outdatedNames), strings.ToUpper(s.activeTarget)))
								h.Color = pal.Amber
								return h.Layout(gtx)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								sub := m3Sub(th, pal, strings.Join(outdatedNames, "  •  "))
								sub.Color = pal.Text
								return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, sub.Layout)
							}),
						)
					}
					btn := appleButton(th, pal, &s.updTargetBtn, fmt.Sprintf("Update Outdated (%d)", len(outdatedNames)), true)
					if gtx.Constraints.Max.X < gtx.Dp(540) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(txtCol),
							layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
							layout.Rigid(btn.Layout),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, txtCol),
						layout.Rigid(layout.Spacer{Width: unit.Dp(10)}.Layout),
						layout.Rigid(btn.Layout),
					)
				})
				call := macro.Stop()
				fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.WarnBg, pal.Amber, 1.2)
				call.Add(gtx.Ops)
				return dims
			})
		}))
	}

	_, tgtPatched, tgtOutdated, tgtMissing, _, _ := patcher.SummarizeTargetPatches(patches)
	mainPatchLbl := "Check Patch Updates"
	mainPatchAccent := false
	if tgtPatched == 0 {
		mainPatchLbl = "Apply All Patches"
		mainPatchAccent = true
	} else if tgtOutdated > 0 {
		mainPatchLbl = fmt.Sprintf("Update Patches (%d)", tgtOutdated)
		mainPatchAccent = true
	} else if tgtMissing > 0 {
		mainPatchLbl = fmt.Sprintf("Apply Missing (%d)", tgtMissing)
		mainPatchAccent = true
	}

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var pRows []layout.FlexChild
			pRows = append(pRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
					m3Title(th, pal, strings.ToUpper(s.activeTarget)+" Patches & Checksums").Layout,
					appleButton(th, pal, &s.patchAllBtn, mainPatchLbl, mainPatchAccent).Layout,
					appleButton(th, pal, &s.forceRepatchBtn, "Force Re-Patch", false).Layout,
					appleDangerButton(th, pal, &s.unpatchAllBtn, "Unpatch All").Layout,
					appleButton(th, pal, &s.syncChecksumsBtn, "Sync IDE Checksums", false).Layout,
				)
			}))
			pRows = append(pRows, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))

			for idx, p := range visiblePatches {
				item := p
				isLast := idx == len(visiblePatches)-1
				key := s.activeTarget + ":" + item.ID
				cs := s.patchToggles[key]
				osTag := features.FormatPlatforms(item.Platforms)
				agVer := ""
				if item.TestedVersions != nil {
					if v, ok := item.TestedVersions[s.activeTarget]; ok && v != "" {
						agVer = fmt.Sprintf(" • %s v%s", strings.ToUpper(s.activeTarget), v)
					}
				}
				metaLine := fmt.Sprintf("v%s • %s%s (Installed: %s)", item.LatestVersion, osTag, agVer, fallbackDash(item.InstalledVersion))
				if item.Installed && item.Outdated {
					metaLine = fmt.Sprintf("Outdated: v%s -> v%s available • %s%s", fallbackDash(item.InstalledVersion), item.LatestVersion, osTag, agVer)
				}
				pRows = append(pRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
									layout.Rigid(withSel(m3BodyBold(th, pal, item.Label), pal, s.sel("patch:"+key+":lbl")).Layout),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										if strings.TrimSpace(item.Description) == "" {
											return layout.Dimensions{}
										}
										desc := withSel(m3Sub(th, pal, item.Description), pal, s.sel("patch:"+key+":desc"))
										desc.Color = pal.Text
										return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, desc.Layout)
									}),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										sub := withSel(m3Sub(th, pal, metaLine), pal, s.sel("patch:"+key+":meta"))
										if item.Installed && item.Outdated {
											sub.Color = pal.Amber
											sub.Font.Weight = font.SemiBold
										}
										return layout.Inset{Top: unit.Dp(3)}.Layout(gtx, sub.Layout)
									}),
								)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								if cs != nil && item.Installed && item.Outdated {
									return layout.Inset{Right: unit.Dp(8)}.Layout(gtx, appleButton(th, pal, &cs.updateBtn, "Update -> v"+item.LatestVersion, true).Layout)
								}
								return layout.Dimensions{}
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								if item.Installed && item.Outdated {
									return layout.Inset{Right: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
										return m3TonalPill(gtx, th, pal.WarnBg, pal.Amber, "Outdated")
									})
								}
								if item.Installed {
									return layout.Inset{Right: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
										return m3TonalPill(gtx, th, pal.SuccessBg, pal.Green, "Applied")
									})
								}
								return layout.Inset{Right: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return m3TonalPill(gtx, th, pal.Track, pal.Muted, "Inactive")
								})
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								if cs == nil {
									return layout.Dimensions{}
								}
								sw := material.Switch(th, &cs.toggle, item.Label)
								sw.Color.Enabled = pal.Green
								return sw.Layout(gtx)
							}),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, pRows...)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		ideStat := "Stopped"
		if s.modelsOnline[50998] {
			ideStat = "Running (:50998)"
		}
		appStat := "Stopped"
		if s.modelsOnline[50999] {
			appStat = "Running (:50999)"
		}
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return withSel(m3BodyBold(th, pal, fmt.Sprintf("Custom Models Proxy Bridge — App Proxy: %s • IDE Proxy: %s", appStat, ideStat)), pal, s.sel("pu:models")).Layout(gtx)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var relChildren []layout.FlexChild
			relChildren = append(relChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					appleButton(th, pal, &s.installLatestBtn, "Update "+strings.ToUpper(s.activeTarget)+" Latest", true).Layout,
					appleButton(th, pal, &s.forceReinstBtn, "Force Reinstall", false).Layout,
				)
			}))
			relChildren = append(relChildren, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))
			relChildren = append(relChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if gtx.Constraints.Max.X < gtx.Dp(540) {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(s.layoutEditor(th, pal, &s.customURLIn, "Custom .tar.gz / .zip / .exe URL...")),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(appleButton(th, pal, &s.installUrlBtn, "Install URL", false).Layout),
					)
				}
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
					layout.Flexed(1, s.layoutEditor(th, pal, &s.customURLIn, "Custom .tar.gz / .zip / .exe URL...")),
					layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
					layout.Rigid(appleButton(th, pal, &s.installUrlBtn, "Install URL", false).Layout),
				)
			}))
			maxRels := len(rels)
			if maxRels > 6 {
				maxRels = 6
			}
			if maxRels > 0 {
				relChildren = append(relChildren, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))
			}
			for i := 0; i < maxRels; i++ {
				item := rels[i]
				isLast := i == maxRels-1
				tag := "Install / Rollback"
				if item.rel.Cached {
					tag = "Install (Cached)"
				}
				relChildren = append(relChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, m3BodyBold(th, pal, strings.ToUpper(s.activeTarget)+" v"+item.rel.Version).Layout),
							layout.Rigid(appleButton(th, pal, &item.btn, tag, false).Layout),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, relChildren...)
		})
	}))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 3: RTL & Reading (Consolidated inside Turbo — Synced with rtl_config.json)
func (s *AppState) layoutRtlAndReading(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "RTL & Reading Typography (Alt+R • Linux & Windows)")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, m3Sub(th, pal, "Configures Persian/Arabic BiDi formatting and readable fonts for both App & IDE (~/.config/antigravity/rtl_config.json).").Layout)
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, m3BodyBold(th, pal, "Enable RTL Formatting (Alt+R)").Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							sw := material.Switch(th, &s.rtlEnableBool, "Enable RTL")
							sw.Color.Enabled = pal.Green
							return sw.Layout(gtx)
						}),
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, m3BodyBold(th, pal, "Force RTL Direction (Keep tables & code LTR)").Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							sw := material.Switch(th, &s.rtlForceBool, "Force RTL")
							sw.Color.Enabled = pal.Accent
							return sw.Layout(gtx)
						}),
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &s.rtlFaIn, "FA / AR Font (default: Vazirmatn)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &s.rtlEnIn, "EN Font (default: System)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &s.rtlCodeIn, "Code Font (default: System Monospace)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
						appleButton(th, pal, &s.rtlFsBtn, "Font Size: "+s.rtlCfg.FS+"px", false).Layout,
						appleButton(th, pal, &s.rtlLhBtn, "Line Height: "+s.rtlCfg.LH, false).Layout,
						appleButton(th, pal, &s.rtlSaveBtn, "Save Fonts & RTL Config", true).Layout,
					)
				}),
			)
		})
	}))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 4: Flags & Usage (Consolidated inside Turbo — Synced with experiments.json & Live Usage)
func (s *AppState) layoutFlagsAndUsage(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Experiment Flags & Usage Telemetry (Linux & Windows)")))
	rg := s.rangeUsage
	if rg.Range == "" && s.todayUsage.Range != "" {
		rg = s.todayUsage
	}
	allTot := rg.AllAccountsTotals
	if allTot.TotalTokens == 0 {
		allTot = rg.Totals
	}
	allTok := allTot.TotalTokens
	if allTok == 0 {
		allTok = allTot.InputTokens + allTot.CacheReadTokens + allTot.OutputTokens
	}
	allMods := rg.AllModels
	if len(allMods) == 0 {
		allMods = rg.Models
	}

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var uRows []layout.FlexChild
			uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					m3Title(th, pal, "Usage & Token Consumption").Layout,
					appleButton(th, pal, &s.usageRangeBtns[0], "Today", s.usageRange == "today").Layout,
					appleButton(th, pal, &s.usageRangeBtns[1], "Yesterday", s.usageRange == "yesterday").Layout,
					appleButton(th, pal, &s.usageRangeBtns[2], "Last 48h", s.usageRange == "48h").Layout,
					appleButton(th, pal, &s.usageRangeBtns[3], "7 Days", s.usageRange == "7d" || s.usageRange == "").Layout,
					appleButton(th, pal, &s.usageRangeBtns[4], "30 Days", s.usageRange == "30d").Layout,
					appleButton(th, pal, &s.usageRangeBtns[5], "All Time", s.usageRange == "all").Layout,
					appleButton(th, pal, &s.usageRangeBtns[6], "Custom", s.usageRange == "custom").Layout,
					appleButton(th, pal, &s.usageBtn, "↻ Refresh", false).Layout,
				)
			}))
			if s.usageRange == "custom" {
				uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
							func(gtx layout.Context) layout.Dimensions {
								gtx.Constraints.Max.X = gtx.Dp(140)
								return s.layoutEditor(th, pal, &s.usageFromIn, "From YYYY-MM-DD")(gtx)
							},
							func(gtx layout.Context) layout.Dimensions {
								gtx.Constraints.Max.X = gtx.Dp(140)
								return s.layoutEditor(th, pal, &s.usageToIn, "To YYYY-MM-DD")(gtx)
							},
							appleButton(th, pal, &s.usageCustomApplyBtn, "Apply Range", true).Layout,
						)
					})
				}))
			}
			uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				txt := fmt.Sprintf("All Accounts Combined Total: %s tokens (In %s • Out %s • Cache %s) • %d turns • %d chats • $%.4f",
					formatCompactTokensGo(allTok), formatCompactTokensGo(allTot.InputTokens), formatCompactTokensGo(allTot.OutputTokens), formatCompactTokensGo(allTot.CacheReadTokens), allTot.Turns, allTot.Sessions, allTot.CostUsd)
				l := withSel(m3BodyBold(th, pal, txt), pal, s.sel("usage:alltot"))
				l.Color = pal.Accent
				return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(6)}.Layout(gtx, l.Layout)
			}))
			if len(allMods) > 0 {
				uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx, m3Sub(th, pal, "Combined Model Tokens (All Accounts):").Layout)
				}))
				for idx, m := range allMods {
					modLine := fmt.Sprintf("• %s: %s tok (In %s · Out %s · Cache %s · %d turns · $%.4f)",
						m.Model, formatCompactTokensGo(m.TotalTokens), formatCompactTokensGo(m.InputTokens), formatCompactTokensGo(m.OutputTokens), formatCompactTokensGo(m.CacheReadTokens), m.Turns, m.CostUsd)
					uRows = append(uRows, layout.Rigid(withSel(m3Sub(th, pal, modLine), pal, s.sel(fmt.Sprintf("u:gm:%d", idx))).Layout))
				}
			}
			var activeUsageAccounts []UsageAccountItem
			for _, a := range rg.Accounts {
				tok := a.TotalTokens
				if tok == 0 {
					tok = a.InputTokens + a.CacheReadTokens + a.OutputTokens
				}
				if tok > 0 || a.Turns > 0 {
					activeUsageAccounts = append(activeUsageAccounts, a)
				}
			}
			if len(activeUsageAccounts) > 0 {
				uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(4)}.Layout(gtx, m3BodyBold(th, pal, "By Account & Account Models:").Layout)
				}))
				for aIdx, a := range activeUsageAccounts {
					accLine := fmt.Sprintf("%s: %s tok (In %s · Out %s · Cache %s) • %d chats • $%.4f",
						a.Email, formatCompactTokensGo(a.TotalTokens), formatCompactTokensGo(a.InputTokens), formatCompactTokensGo(a.OutputTokens), formatCompactTokensGo(a.CacheReadTokens), a.Sessions, a.CostUsd)
					uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						l := withSel(m3BodyBold(th, pal, accLine), pal, s.sel(fmt.Sprintf("u:acc:%d", aIdx)))
						return layout.Inset{Top: unit.Dp(5)}.Layout(gtx, l.Layout)
					}))
					for mIdx, am := range a.Models {
						amLine := fmt.Sprintf("    └─ %s: %s tok (In %s · Out %s · Cache %s · %dt · $%.4f)",
							am.Model, formatCompactTokensGo(am.TotalTokens), formatCompactTokensGo(am.InputTokens), formatCompactTokensGo(am.OutputTokens), formatCompactTokensGo(am.CacheReadTokens), am.Turns, am.CostUsd)
						uRows = append(uRows, layout.Rigid(withSel(m3Sub(th, pal, amLine), pal, s.sel(fmt.Sprintf("u:accm:%d:%d", aIdx, mIdx))).Layout))
					}
				}
			}
			if len(s.usageDayBtns) > 0 {
				tlHdr := rg.TimelineLabel
				if strings.TrimSpace(tlHdr) == "" {
					tlHdr = "Adaptive Usage Timeline"
				}
				uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(10), Bottom: unit.Dp(4)}.Layout(gtx, m3BodyBold(th, pal, tlHdr+" (Click any slot for Model × Account details):").Layout)
				}))
				var barWidgets []layout.Widget
				for i := range s.usageDayBtns {
					idx := i
					b := s.usageDayBtns[idx]
					if b.bar.TotalTokens <= 0 && b.bar.Turns <= 0 {
						continue
					}
					lbl := b.bar.Label
					if lbl == "" {
						lbl = b.bar.Day
						if len(lbl) > 5 {
							lbl = lbl[5:]
						}
					}
					btnTxt := fmt.Sprintf("%s (%s)", lbl, formatCompactTokensGo(b.bar.TotalTokens))
					barWidgets = append(barWidgets, appleButton(th, pal, &b.btn, btnTxt, s.selectedUsageDay == idx).Layout)
				}
				uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), barWidgets...)
				}))
				if s.selectedUsageDay >= 0 && s.selectedUsageDay < len(s.usageDayBtns) {
					sb := s.usageDayBtns[s.selectedUsageDay].bar
					var detLines []string
					detLines = append(detLines, fmt.Sprintf("%s: %s total (In %s · Out %s · Cache %s) · %d turns · $%.4f",
						sb.Day, formatCompactTokensGo(sb.TotalTokens), formatCompactTokensGo(sb.Inp), formatCompactTokensGo(sb.Out), formatCompactTokensGo(sb.Cache), sb.Turns, sb.CostUsd))
					if len(sb.ModelAccountMatrix) > 0 {
						for _, p := range sb.ModelAccountMatrix {
							detLines = append(detLines, fmt.Sprintf("  • %s · %s: %s tok (In %s · Out %s · Cache %s · %dt · $%.4f)",
								p.Model, p.Account, formatCompactTokensGo(p.TotalTokens), formatCompactTokensGo(p.Inp), formatCompactTokensGo(p.Out), formatCompactTokensGo(p.Cache), p.Turns, p.CostUsd))
						}
					} else {
						for em, da := range sb.Accounts {
							detLines = append(detLines, fmt.Sprintf("  Account %s: %s tok (%dt · $%.4f)", em, formatCompactTokensGo(da.TotalTokens), da.Turns, da.CostUsd))
						}
						for mn, mt := range sb.ModelsTokens {
							detLines = append(detLines, fmt.Sprintf("  Model %s: %s tok", mn, formatCompactTokensGo(mt)))
						}
					}
					uRows = append(uRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						l := withSel(m3Sub(th, pal, strings.Join(detLines, "\n")), pal, s.sel("u:daydetail"))
						l.Color = pal.Text
						return layout.Inset{Top: unit.Dp(6)}.Layout(gtx, l.Layout)
					}))
				}
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, uRows...)
		})
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var fChildren []layout.FlexChild
			fChildren = append(fChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
					m3Title(th, pal, "Experiment Flags (experiments.json)").Layout,
					appleButton(th, pal, &s.saveExpBtn, "Save Flags", true).Layout,
				)
			}))
			fChildren = append(fChildren, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))
			for idx, ef := range s.expToggles {
				item := ef
				isLast := idx == len(s.expToggles)-1
				fChildren = append(fChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, m3BodyBold(th, pal, item.label).Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								sw := material.Switch(th, &item.toggle, item.label)
								sw.Color.Enabled = pal.Accent
								return sw.Layout(gtx)
							}),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, fChildren...)
		})
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions { return s.layoutCliOutputCard(gtx, th, pal) }))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 5: Backups, Export/Import, Data Cleanup, Uninstall & Icons
func (s *AppState) layoutBackupsAndData(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Backups, Restore & Maintenance")))

	manifest := s.backupManifest
	if len(manifest) == 0 {
		manifest = backups.CategoryManifest()
	}
	if s.selectedBackupIdx < 0 || s.selectedBackupIdx >= len(manifest) {
		s.selectedBackupIdx = 0
	}
	chosen := manifest[s.selectedBackupIdx]

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(12), func(gtx layout.Context) layout.Dimensions {
			var cards []layout.FlexChild
			for i, spec := range manifest {
				if i >= len(s.backupCatBtns) {
					break
				}
				idx := i
				sp := spec
				selected := idx == s.selectedBackupIdx
				cards = append(cards, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(5)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return s.backupCatBtns[idx].Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							macro := op.Record(gtx.Ops)
							dims := layout.UniformInset(unit.Dp(8)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								gtx.Constraints.Min.X = gtx.Constraints.Max.X
								return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										t := m3BodyBold(th, pal, sp.Label)
										if selected {
											t.Color = pal.Accent
										}
										return t.Layout(gtx)
									}),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, m3Sub(th, pal, sp.Summary).Layout)
									}),
								)
							})
							call := macro.Stop()
							bdr := pal.Border
							if selected {
								bdr = pal.Accent
							}
							fillRect(gtx, dims.Size, unit.Dp(10), pal.CardAlt, bdr)
							call.Add(gtx.Ops)
							return dims
						})
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Step 1: Choose What to Back Up").Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions { return layout.Flex{Axis: layout.Vertical}.Layout(gtx, cards...) }),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(withSel(m3Sub(th, pal, "Included paths: "+strings.Join(chosen.Paths, "  •  ")), pal, s.sel("bk:inc")).Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(4)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					c := withSel(m3Sub(th, pal, "Destination folder: "+backups.RootDir()), pal, s.sel("bk:dst"))
					c.Color = pal.Accent
					return c.Layout(gtx)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					btnGroup := func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &s.backupCreateBtn, "Create "+strings.ToUpper(chosen.ID)+" Backup", true).Layout,
							appleButton(th, pal, &s.backupRefreshBtn, "↻ Refresh List", false).Layout,
						)
					}
					if gtx.Constraints.Max.X < gtx.Dp(620) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(s.layoutEditor(th, pal, &s.backupLabelIn, "Optional label (default: manual)")),
							layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
							layout.Rigid(btnGroup),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, s.layoutEditor(th, pal, &s.backupLabelIn, "Optional label (default: manual)")),
						layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
						layout.Rigid(btnGroup),
					)
				}),
			)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			if len(s.backupRows) == 0 {
				return m3Sub(th, pal, "No backups stored yet in "+backups.RootDir()).Layout(gtx)
			}
			maxBk := len(s.backupRows)
			if maxBk > 12 {
				maxBk = 12
			}
			var bRows []layout.FlexChild
			for i := 0; i < maxBk; i++ {
				item := s.backupRows[i]
				isLast := i == maxBk-1
				restoreLbl := "Restore"
				armed := s.isConfirmArmed("restore:" + item.entry.Path)
				if armed {
					restoreLbl = "Confirm Restore?"
				}
				bRows = append(bRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, withSel(m3Body(th, pal, fmt.Sprintf("[%s] %s (%d KB • %s)", item.entry.Category, item.entry.Name, item.entry.Size/1024, item.entry.ModTime)), pal, s.sel("bk:row:"+item.entry.Path)).Layout),
							layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								if armed {
									return appleDangerButton(th, pal, &item.restore, restoreLbl).Layout(gtx)
								}
								return appleButton(th, pal, &item.restore, restoreLbl, false).Layout(gtx)
							}),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, bRows...)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Import Archive & Cache / Danger Zone (Click destructive actions twice to confirm)").Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					impBtns := func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &s.importArchiveBtn, "Import Archive", false).Layout,
							appleButton(th, pal, &s.cleanCacheBtn, "Clean Download Cache (Safe)", false).Layout,
						)
					}
					if gtx.Constraints.Max.X < gtx.Dp(640) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(s.layoutEditor(th, pal, &s.importPathIn, "Path to .tar.gz archive to import/restore...")),
							layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
							layout.Rigid(impBtns),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, s.layoutEditor(th, pal, &s.importPathIn, "Path to .tar.gz archive to import/restore...")),
						layout.Rigid(layout.Spacer{Width: unit.Dp(6)}.Layout),
						layout.Rigid(impBtns),
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					cApp := "Clean App Cache"
					if s.isConfirmArmed("clean:app") {
						cApp = "Confirm Clean App?"
					}
					cIde := "Clean IDE Cache"
					if s.isConfirmArmed("clean:ide") {
						cIde = "Confirm Clean IDE?"
					}
					cHist := "Clean History"
					if s.isConfirmArmed("clean:history") {
						cHist = "Confirm Wipe History?"
					}
					uApp := "Unpatch & Remove Shortcuts"
					if s.isConfirmArmed("unpatch:app") {
						uApp = "Confirm Unpatch?"
					}
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
						appleDangerButton(th, pal, &s.cleanDataBtns[0], cApp).Layout,
						appleDangerButton(th, pal, &s.cleanDataBtns[1], cIde).Layout,
						appleDangerButton(th, pal, &s.cleanDataBtns[2], cHist).Layout,
						appleDangerButton(th, pal, &s.uninstallBtns[0], uApp).Layout,
					)
				}),
			)
		})
	}))

	if s.isFeatureVisible("icons_x11") || s.isFeatureVisible("migrate_chats") {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(m3Title(th, pal, "Linux Icons & Legacy Chat Migration (Linux only)").Layout),
					layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &s.iconAcc1CycleBtn, "Acc1: "+s.iconAcc1Theme, false).Layout,
							appleButton(th, pal, &s.iconAcc2CycleBtn, "Acc2: "+s.iconAcc2Theme, false).Layout,
							appleButton(th, pal, &s.iconIdeCycleBtn, "IDE: "+s.iconIdeTheme, false).Layout,
							appleButton(th, pal, &s.iconApplyBtn, "Apply Icons", true).Layout,
							appleButton(th, pal, &s.migrateChatsBtn, "Migrate Legacy Chats", false).Layout,
						)
					}),
				)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 6: Network, Proxy, Speed Benchmark, Usage & Services
func (s *AppState) layoutNetworkAndUsage(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	modes := [5]string{"auto", "tun", "http", "socks5", "direct"}
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Network, Proxy, Benchmark & Token Usage")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var mWidgets []layout.Widget
			for i, m := range modes {
				idx := i
				mWidgets = append(mWidgets, appleButton(th, pal, &s.proxyModeBtns[idx], strings.ToUpper(m), s.proxyCfg.Mode == m).Layout)
			}
			urlBtns := func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					appleButton(th, pal, &s.proxySaveBtn, "Save URL", true).Layout,
					appleButton(th, pal, &s.netScanBtn, "Scan Proxy Ports", false).Layout,
				)
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(withSel(m3Title(th, pal, fmt.Sprintf("Proxy Mode: %s • TUN Active: %v %v", strings.ToUpper(s.proxyCfg.Mode), s.netReport.TunActive, s.netReport.TunNames)), pal, s.sel("net:hdr")).Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions { return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), mWidgets...) }),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					if gtx.Constraints.Max.X < gtx.Dp(580) {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(s.layoutEditor(th, pal, &s.proxyURLIn, "http://127.0.0.1:2070 or socks5://127.0.0.1:1080")),
							layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
							layout.Rigid(urlBtns),
						)
					}
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, s.layoutEditor(th, pal, &s.proxyURLIn, "http://127.0.0.1:2070 or socks5://127.0.0.1:1080")),
						layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
						layout.Rigid(urlBtns),
					)
				}),
			)
		})
	}))

	// Dedicated Network & AI Speed Benchmark Card (Linux + Windows, responsive wrap)
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var bWidgets []layout.Widget
			bWidgets = append(bWidgets, appleButton(th, pal, &s.benchGoBtn, "Latency Bench (Proxy vs Direct)", true).Layout)
			if s.isFeatureVisible("restart_services") {
				bWidgets = append(bWidgets, appleButton(th, pal, &s.benchFullBtn, "Full AI Speed Benchmark (TTFT & LS)", false).Layout)
			}
			bWidgets = append(bWidgets, appleButton(th, pal, &s.usageBtn, "Token Usage Summary", false).Layout)
			if s.isFeatureVisible("restart_services") {
				bWidgets = append(bWidgets, appleButton(th, pal, &s.restartSvcBtn, "Restart Services (Linux)", false).Layout)
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Network & AI Speed Benchmark").Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(4)}.Layout),
				layout.Rigid(withSel(m3Sub(th, pal, "Compare Direct vs Proxy HTTP/TLS latency to Google CloudCode endpoints, ping discovered ports, or run full AI TTFT benchmark."), pal, s.sel("net:benchsub")).Layout),
				layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(8), bWidgets...)
				}),
			)
		})
	}))

	if len(s.candBtns) > 0 {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				var cRows []layout.FlexChild
				for i, cb := range s.candBtns {
					item := cb
					isLast := i == len(s.candBtns)-1
					cRows = append(cRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
								layout.Flexed(1, withSel(m3Body(th, pal, fmt.Sprintf("%s (%s)", item.cand.URL, item.cand.Source)), pal, s.sel("net:cand:"+item.cand.URL)).Layout),
								layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
								layout.Rigid(appleButton(th, pal, &item.btn, "Use", false).Layout),
							)
						})
					}))
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, cRows...)
			})
		}))
	}
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions { return s.layoutCliOutputCard(gtx, th, pal) }))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

// Section 7: Errors by Error ID & Live Traffic Logs
func (s *AppState) layoutErrorsAndTraffic(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Error ID Troubleshooter & Live Traffic (Linux & Windows)")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(12), func(gtx layout.Context) layout.Dimensions {
			ctrlRow := func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					appleButton(th, pal, &s.errSearchBtn, "Search", true).Layout,
					appleButton(th, pal, &s.errClearBtn, "Clear", false).Layout,
					appleButton(th, pal, &s.errRefreshBtn, "↻ Refresh", false).Layout,
					func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Rigid(m3Sub(th, pal, "Auto 5s ").Layout),
							layout.Rigid(material.Switch(th, &s.errAutoBool, "Auto 5s").Layout),
						)
					},
				)
			}
			if gtx.Constraints.Max.X < gtx.Dp(680) {
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(s.layoutEditor(th, pal, &s.errSearchIn, "Filter by Error ID (ERR-YYYYMMDD-...) or account/model...")),
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(ctrlRow),
				)
			}
			return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
				layout.Flexed(1, s.layoutEditor(th, pal, &s.errSearchIn, "Filter by Error ID (ERR-YYYYMMDD-...) or account/model...")),
				layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
				layout.Rigid(ctrlRow),
			)
		})
	}))
	if len(s.errors) > 0 {
		maxErrs := len(s.errors)
		if maxErrs > 12 {
			maxErrs = 12
		}
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				var eRows []layout.FlexChild
				eRows = append(eRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, m3Title(th, pal, "Recorded Upstream & Router Errors").Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return m3TonalPill(gtx, th, pal.ErrorBg, pal.Red, fmt.Sprintf("%d Error(s)", len(s.errors)))
							}),
						)
					})
				}))
				for i := 0; i < maxErrs; i++ {
					r := s.errors[i]
					idx := i
					acct := r.Account
					if r.RequestedAccount != "" && r.ActualAccount != "" && r.RequestedAccount != r.ActualAccount {
						acct = r.RequestedAccount + " -> " + r.ActualAccount
					}
					eRows = append(eRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Bottom: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							macro := op.Record(gtx.Ops)
							dims := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								errTextBlock := func(gtx layout.Context) layout.Dimensions {
									errKey := fmt.Sprintf("err:%d:%s", idx, r.ErrorID)
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(func(gtx layout.Context) layout.Dimensions {
											head := withSel(m3BodyBold(th, pal, fmt.Sprintf("%s • HTTP %d • %s • %s", fallbackDash(r.ErrorID), r.StatusCode, r.Model, r.LocalTime)), pal, s.sel(errKey+":h"))
											head.Color = pal.Red
											return head.Layout(gtx)
										}),
										layout.Rigid(func(gtx layout.Context) layout.Dimensions {
											body := withSel(m3Sub(th, pal, fmt.Sprintf("[%s] %s", fallbackDash(acct), r.Error)), pal, s.sel(errKey+":b"))
											body.Color = pal.Red
											return layout.Inset{Top: unit.Dp(3)}.Layout(gtx, body.Layout)
										}),
									)
								}
								if gtx.Constraints.Max.X < gtx.Dp(540) {
									return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
										layout.Rigid(errTextBlock),
										layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
										layout.Rigid(appleDangerButton(th, pal, &s.errCopyBtns[idx], "Copy Error").Layout),
									)
								}
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									layout.Flexed(1, errTextBlock),
									layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
									layout.Rigid(appleDangerButton(th, pal, &s.errCopyBtns[idx], "Copy Error").Layout),
								)
							})
							call := macro.Stop()
							fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.ErrorBg, pal.Red, 1.2)
							call.Add(gtx.Ops)
							return dims
						})
					}))
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, eRows...)
			})
		}))
	}
	if s.logTail != "" {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				l := withSel(m3Sub(th, pal, s.logTail), pal, s.sel("log:tail"))
				l.Color = pal.Text
				return l.Layout(gtx)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

func (s *AppState) navLabelWithBadge(idx int) string {
	lbl := navLabels[idx]
	if idx == 2 {
		cnt := 0
		for _, p := range s.appPatches {
			if p.Installed && p.Outdated {
				cnt++
			}
		}
		for _, p := range s.idePatches {
			if p.Installed && p.Outdated {
				cnt++
			}
		}
		if cnt > 0 {
			return fmt.Sprintf("%s (%d)", lbl, cnt)
		}
	}
	return lbl
}

func formatCompactTokensGo(n int64) string {
	if n >= 1_000_000_000 {
		return fmt.Sprintf("%.2fB", float64(n)/1e9)
	}
	if n >= 1_000_000 {
		return fmt.Sprintf("%.2fM", float64(n)/1e6)
	}
	if n >= 1_000 {
		return fmt.Sprintf("%.1fK", float64(n)/1e3)
	}
	return fmt.Sprintf("%d", n)
}

func fallbackDash(v string) string {
	if strings.TrimSpace(v) == "" {
		return "-"
	}
	return v
}
