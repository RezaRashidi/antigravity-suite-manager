package gui

import (
	"fmt"
	"io"
	"os/exec"
	"strings"

	"gioui.org/io/clipboard"
	"gioui.org/layout"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
)

func launchInstanceDetached(exe string) error {
	cmd := exec.Command(exe)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func (s *AppState) handleEvents(gtx layout.Context) {
	s.uiLoopActive.Store(true)
	s.flushPendingUI()
	s.mu.Lock()
	s.lastErrQuery = s.errSearchIn.Text()
	s.lastUsageFrom = strings.TrimSpace(s.usageFromIn.Text())
	s.lastUsageTo = strings.TrimSpace(s.usageToIn.Text())
	s.mu.Unlock()
	s.handleNavAndUsageEvents(gtx)
	s.handleInstanceEvents(gtx)
	s.handleAccountEvents(gtx)
	s.handleAddonEvents(gtx)
	s.handlePatchAndUpdateEvents(gtx)
	s.handleRtlBackupNetworkEvents(gtx)
	s.handleDynamicWidgetEvents(gtx)
}

func (s *AppState) handleNavAndUsageEvents(gtx layout.Context) {
	for i := range s.navBtns {
		if s.navBtns[i].Clicked(gtx) {
			s.section = i
			s.list.Position = layout.Position{}
		}
	}
	if s.toastCloseBtn.Clicked(gtx) {
		s.dismissBanner()
	}
	if s.githubBtn.Clicked(gtx) || s.ccGithubBtn.Clicked(gtx) {
		if err := openExternalURL(updater.RepoURL); err != nil {
			s.setToast("error", "", err.Error(), false)
		} else {
			s.setToast("success", "Opened GitHub repository — thank you for starring!", "", false)
		}
	}
	if s.guiUpdateBtn.Clicked(gtx) {
		s.UpdateAndRestartGUI()
	}
	if s.appKpiUpdateBtn.Clicked(gtx) {
		s.InstallTargetVersion("app", "latest", false)
	}
	if s.ideKpiUpdateBtn.Clicked(gtx) {
		s.InstallTargetVersion("ide", "latest", false)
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
		if s.getSelfCheck().UpdateAvailable {
			s.UpdateAndRestartGUI()
		} else {
			s.runAsync("Refreshing local status", func() (string, error) {
				return "", nil
			})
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
	if s.todayUsageRefBtn.Clicked(gtx) {
		s.mu.Lock()
		ur := s.usageRange
		s.mu.Unlock()
		if ur == "" {
			ur = "7d"
		}
		s.RefreshUsageAsync(ur)
		s.setBanner("Refreshing today's token usage...", "", false)
	}
	if s.openUsageTabBtn.Clicked(gtx) {
		s.section = secFlagsUsage
		s.list.Position = layout.Position{}
		s.mu.Lock()
		ur := s.usageRange
		s.mu.Unlock()
		s.RefreshUsageAsync(ur)
	}
	if s.usageDashRefreshBtn.Clicked(gtx) {
		s.mu.Lock()
		ur := s.usageRange
		s.mu.Unlock()
		s.RefreshUsageAsync(ur)
		s.setBanner("Refreshing live token usage...", "", false)
	}
	usageRanges := [7]string{"today", "yesterday", "48h", "7d", "30d", "all", "custom"}
	for i := range s.usageRangeBtns {
		if s.usageRangeBtns[i].Clicked(gtx) {
			s.mu.Lock()
			s.usageRange = usageRanges[i]
			s.mu.Unlock()
			s.selectedUsageDay = -1
			if usageRanges[i] != "custom" {
				s.RefreshUsageAsync(usageRanges[i])
			}
		}
	}
	if s.usageCustomApplyBtn.Clicked(gtx) {
		s.mu.Lock()
		s.usageRange = "custom"
		s.mu.Unlock()
		s.selectedUsageDay = -1
		s.RefreshUsageAsync("custom")
	}
	for i := range s.usageDayBtns {
		if s.usageDayBtns[i].btn.Clicked(gtx) {
			s.selectedUsageDay = i
		}
	}
}

func (s *AppState) handleInstanceEvents(gtx layout.Context) {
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
				if err := launchInstanceDetached(ib.inst.Executable); err != nil {
					s.setToast("error", "", "Launch failed: "+err.Error(), false)
				} else {
					s.setBanner("Launched "+ib.inst.Name, "", false)
				}
			}
		}
		if ib.selectBtn.Clicked(gtx) {
			s.selectedInst = i
		}
	}
	if inst := s.currentInst(); inst != nil {
		sel := *inst
		if s.instLaunchBtn.Clicked(gtx) && sel.Executable != "" {
			if err := launchInstanceDetached(sel.Executable); err != nil {
				s.setToast("error", "", "Launch failed: "+err.Error(), false)
			} else {
				s.setBanner("Launched "+sel.Name, "", false)
			}
		}
		if s.instShortcutBtn.Clicked(gtx) {
			s.runAsync("Refreshing Desktop & Menu shortcuts", func() (string, error) {
				_, _, appOv, ideOv := s.getInstallDirs()
				created, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: appOv, IDEDir: ideOv})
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
			if s.armOrConsumeConfirm("delete-inst:"+sel.ID, "Click Delete Clone again within 4s to confirm removing "+sel.ID) {
				s.runAsync("Removing clone "+sel.ID, func() (string, error) {
					return runManageScript("remove-instance", sel.ID, "--yes")
				})
			}
		}
		if s.instUpdateBtn.Clicked(gtx) {
			s.InstallTargetVersion(sel.Kind, "latest", false)
		}
	}

	if s.applyDirBtn.Clicked(gtx) {
		appDir := strings.TrimSpace(s.appDirIn.Text())
		ideDir := strings.TrimSpace(s.ideDirIn.Text())
		s.mu.Lock()
		s.appOv = appDir
		s.ideOv = ideDir
		s.mu.Unlock()
		s.runAsync("Saving App/IDE installation directories", func() (string, error) {
			if err := paths.SaveInstallOverrides(appDir, ideDir); err != nil {
				return "", err
			}
			return "Saved App/IDE installation directories", nil
		})
	}
	if s.detectRelocBtn.Clicked(gtx) {
		s.runAsync("Scanning installed instances", func() (string, error) {
			return runManageScript("detect")
		})
	}
	if s.shortcutBtn.Clicked(gtx) {
		s.runAsync("Creating Desktop & Menu shortcuts", func() (string, error) {
			_, _, appOv, ideOv := s.getInstallDirs()
			created, err := shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, TurboExe: preferredShortcutTurboExe(), AppDir: appOv, IDEDir: ideOv})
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
}

func (s *AppState) handleAccountEvents(gtx layout.Context) {
	s.handleProviderEvents(gtx)
	if s.policySmartBtn.Clicked(gtx) {
		s.runAsync("Setting failover policy to Smart Quota-Aware", func() (string, error) {
			if err := writeFailoverPolicyFile("smart"); err != nil {
				return "", err
			}
			return "Failover policy set to Smart Quota-Aware", nil
		})
	}
	if s.policyManualBtn.Clicked(gtx) {
		s.runAsync("Setting failover policy to Strict Manual", func() (string, error) {
			if err := writeFailoverPolicyFile("manual"); err != nil {
				return "", err
			}
			return "Failover policy set to Strict Manual", nil
		})
	}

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
}
