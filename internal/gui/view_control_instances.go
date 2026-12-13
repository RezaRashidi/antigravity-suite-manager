package gui

import (
	"fmt"
	"runtime"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget/material"
)

func (s *AppState) layoutInstancesCard(
	gtx layout.Context, th *material.Theme, pal ApplePalette,
	appTotal, appPatched, appOutdated, appMissing int,
	ideTotal, idePatched, ideOutdated, ideMissing int,
) layout.Dimensions {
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
}

func (s *AppState) layoutInstanceInspectorCard(gtx layout.Context, th *material.Theme, pal ApplePalette, sel InstanceItem) layout.Dimensions {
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
					delLbl := "Delete Clone"
					if s.isConfirmArmed("delete-inst:" + sel.ID) {
						delLbl = "Confirm Delete?"
					}
					lWidgets = append(lWidgets, appleDangerButton(th, pal, &s.instDeleteBtn, delLbl).Layout)
				}
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), lWidgets...)
			}))
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx, opts...)
	})
}

func (s *AppState) layoutCustomPathsCard(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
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
}

func (s *AppState) layoutCloneCreatorCard(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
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
}
