package gui

import (
	"fmt"
	"strings"

	"gioui.org/font"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
	"gioui.org/widget/material"
	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/features"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// Section 2: Patches & Updates (App & IDE Updates Check + Patch Matrix + Releases + Custom Models Proxy)
func (s *AppState) layoutPatchesAndUpdates(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	s.mu.Lock()
	patches := append([]patcher.TargetPatchStatus(nil), s.appPatches...)
	rels := append([]*releaseBtn(nil), s.appRelBtns...)
	if s.activeTarget == "ide" {
		patches = append([]patcher.TargetPatchStatus(nil), s.idePatches...)
		rels = append([]*releaseBtn(nil), s.ideRelBtns...)
	}
	appLat := "?"
	if len(s.appReleases) > 0 {
		appLat = s.appReleases[0].Version
	}
	ideLat := "?"
	if len(s.ideReleases) > 0 {
		ideLat = s.ideReleases[0].Version
	}
	appVer := s.appInfo.Version
	ideVer := s.ideInfo.Version
	scLatest := s.selfCheck.LatestVersion
	modelsOnline := s.modelsOnline[41999]
	s.mu.Unlock()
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
				layout.Rigid(withSel(m3Title(th, pal, fmt.Sprintf("App v%s -> v%s   •   IDE v%s -> v%s", fallbackDash(appVer), appLat, fallbackDash(ideVer), ideLat)), pal, s.sel("pu:hdr")).Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(8)}.Layout(gtx, withSel(m3Sub(th, pal, fmt.Sprintf("Turbo Engine v%s (Latest v%s)", version.Current(), fallbackDash(scLatest))), pal, s.sel("pu:sub")).Layout)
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
				unpatchLbl := "Unpatch All"
				if s.isConfirmArmed("unpatch-all:" + s.activeTarget) {
					unpatchLbl = "Confirm Unpatch?"
				}
				rowBtns := []layout.Widget{
					m3Title(th, pal, strings.ToUpper(s.activeTarget)+" Patches & Checksums").Layout,
					appleButton(th, pal, &s.patchAllBtn, mainPatchLbl, mainPatchAccent).Layout,
					appleButton(th, pal, &s.forceRepatchBtn, "Force Re-Patch", false).Layout,
					appleDangerButton(th, pal, &s.unpatchAllBtn, unpatchLbl).Layout,
				}
				if s.activeTarget == "ide" {
					rowBtns = append(rowBtns, appleButton(th, pal, &s.syncChecksumsBtn, "Sync IDE Checksums", false).Layout)
				}
				return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6), rowBtns...)
			}))
			pRows = append(pRows, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))

			labelByID := map[string]string{}
			for _, vp := range visiblePatches {
				labelByID[vp.ID] = vp.Label
			}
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
				depTxt := ""
				depBg, depFg := pal.Track, pal.Muted
				if len(item.Requires) > 0 {
					var rNames []string
					for _, rid := range item.Requires {
						if lbl := labelByID[rid]; lbl != "" {
							rNames = append(rNames, lbl)
						} else {
							rNames = append(rNames, rid)
						}
					}
					if len(item.MissingPrereqs) > 0 {
						depTxt = "Requires: " + strings.Join(rNames, ", ") + " (Missing)"
						depBg, depFg = pal.WarnBg, pal.Amber
					} else {
						depTxt = "Prerequisite: " + strings.Join(rNames, ", ") + " ✓"
						depBg, depFg = pal.SuccessBg, pal.Green
					}
				} else if len(item.RequiredBy) > 0 {
					var cNames []string
					for _, cid := range item.RequiredBy {
						if lbl := labelByID[cid]; lbl != "" {
							cNames = append(cNames, lbl)
						} else {
							cNames = append(cNames, cid)
						}
					}
					depTxt = "BASE • Used by: " + strings.Join(cNames, ", ")
				}
				rowLeft := func(gtx layout.Context) layout.Dimensions {
					var colChildren []layout.FlexChild
					colChildren = append(colChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						var hdrRow []layout.Widget
						hdrRow = append(hdrRow, withSel(m3BodyBold(th, pal, item.Label), pal, s.sel("patch:"+key+":lbl")).Layout)
						if depTxt != "" {
							dTxt, dBg, dFg := depTxt, depBg, depFg
							hdrRow = append(hdrRow, func(gtx layout.Context) layout.Dimensions {
								return m3TonalPill(gtx, th, dBg, dFg, dTxt)
							})
						}
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(4), hdrRow...)
					}))
					if strings.TrimSpace(item.Description) != "" {
						colChildren = append(colChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							desc := withSel(m3Sub(th, pal, item.Description), pal, s.sel("patch:"+key+":desc"))
							desc.Color = pal.Text
							return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, desc.Layout)
						}))
					}
					colChildren = append(colChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						sub := withSel(m3Sub(th, pal, metaLine), pal, s.sel("patch:"+key+":meta"))
						if item.Installed && item.Outdated {
							sub.Color = pal.Amber
							sub.Font.Weight = font.SemiBold
						}
						return layout.Inset{Top: unit.Dp(3)}.Layout(gtx, sub.Layout)
					}))
					insetLeft := unit.Dp(0)
					if len(item.Requires) > 0 {
						insetLeft = unit.Dp(14)
					}
					return layout.Inset{Left: insetLeft}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx, colChildren...)
					})
				}
				pRows = append(pRows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3DividerRow(gtx, pal, isLast, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									layout.Flexed(1, rowLeft),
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
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return s.layoutPatchConfirmBanner(gtx, th, pal, item.ID)
							}),
						)
					})
				}))
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, pRows...)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		appStat := "Stopped"
		if modelsOnline {
			appStat = "Running (Go :41999)"
		}
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return withSel(m3BodyBold(th, pal, fmt.Sprintf("Unified Go Router & Custom Models Daemon: %s", appStat)), pal, s.sel("pu:models")).Layout(gtx)
		})
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		curTargetVer := appVer
		if s.activeTarget == "ide" {
			curTargetVer = ideVer
		}
		prevRelVer := findPrevReleaseVersion(rels, curTargetVer)
		downgradeLbl := "Downgrade " + strings.ToUpper(s.activeTarget)
		if prevRelVer != "" {
			downgradeLbl = fmt.Sprintf("Downgrade %s -> v%s", strings.ToUpper(s.activeTarget), prevRelVer)
		}
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			var relChildren []layout.FlexChild
			relChildren = append(relChildren, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
					appleButton(th, pal, &s.installLatestBtn, "Update "+strings.ToUpper(s.activeTarget)+" Latest", true).Layout,
					appleButton(th, pal, &s.downgradeBtn, downgradeLbl, false).Layout,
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
			if maxRels > 10 {
				maxRels = 10
			}
			if maxRels > 0 {
				relChildren = append(relChildren, layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout))
			}
			for i := 0; i < maxRels; i++ {
				item := rels[i]
				isLast := i == maxRels-1
				tag := classifyReleaseActionLabel(item.rel.Version, curTargetVer, item.rel.Cached)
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

func findPrevReleaseVersion(rels []*releaseBtn, curVer string) string {
	curClean := strings.TrimPrefix(strings.TrimSpace(curVer), "v")
	curSV, curErr := semver.NewVersion(curClean)
	for i, rb := range rels {
		rvClean := strings.TrimPrefix(strings.TrimSpace(rb.rel.Version), "v")
		if rvClean == curClean && i+1 < len(rels) {
			return rels[i+1].rel.Version
		}
		if curErr == nil {
			if rv, err := semver.NewVersion(rvClean); err == nil && rv.LessThan(curSV) {
				return rb.rel.Version
			}
		}
	}
	return ""
}

func classifyReleaseActionLabel(relVer, curVer string, cached bool) string {
	relClean := strings.TrimPrefix(strings.TrimSpace(relVer), "v")
	curClean := strings.TrimPrefix(strings.TrimSpace(curVer), "v")
	label := "Install / Rollback"
	if curClean != "" && curClean != "?" && curClean != "Unknown" {
		if relClean == curClean {
			label = "Reinstall (Current)"
		} else if rv, e1 := semver.NewVersion(relClean); e1 == nil {
			if cv, e2 := semver.NewVersion(curClean); e2 == nil {
				if rv.LessThan(cv) {
					label = "Downgrade"
				} else if rv.GreaterThan(cv) {
					label = "Upgrade"
				}
			}
		}
	}
	if cached {
		return label + " (Cached)"
	}
	return label
}
