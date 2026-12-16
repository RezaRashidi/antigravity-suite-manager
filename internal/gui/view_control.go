package gui

import (
	"fmt"
	"image/color"
	"strings"

	"gioui.org/font"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// Section 0: Control Center — Unified Health/Updates Summary + Clear App/IDE/Clone Cards
func (s *AppState) layoutControlCenter(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	s.mu.Lock()
	appPatches := append([]patcher.TargetPatchStatus(nil), s.appPatches...)
	idePatches := append([]patcher.TargetPatchStatus(nil), s.idePatches...)
	s.mu.Unlock()
	appTotal, appPatched, appOutdated, appMissing, _, _ := patcher.SummarizeTargetPatches(appPatches)
	ideTotal, idePatched, ideOutdated, ideMissing, _, _ := patcher.SummarizeTargetPatches(idePatches)

	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Control Center — Apps, Updates & Instances")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return s.layoutOverviewCard(gtx, th, pal, appTotal, appPatched, appOutdated, appMissing, ideTotal, idePatched, ideOutdated, ideMissing)
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return s.layoutTodayUsageCard(gtx, th, pal)
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return s.layoutInstancesCard(gtx, th, pal, appTotal, appPatched, appOutdated, appMissing, ideTotal, idePatched, ideOutdated, ideMissing)
	}))
	if inst := s.currentInst(); inst != nil {
		sel := *inst
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return s.layoutInstanceInspectorCard(gtx, th, pal, sel)
		}))
	}
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return s.layoutCustomPathsCard(gtx, th, pal)
	}))
	if s.isFeatureVisible("instances_isolation") {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return s.layoutCloneCreatorCard(gtx, th, pal)
		}))
	}
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return s.layoutCliOutputCard(gtx, th, pal)
	}))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}

func (s *AppState) layoutOverviewCard(
	gtx layout.Context, th *material.Theme, pal ApplePalette,
	appTotal, appPatched, appOutdated, appMissing int,
	ideTotal, idePatched, ideOutdated, ideMissing int,
) layout.Dimensions {
	s.mu.Lock()
	appLat := "?"
	if len(s.appReleases) > 0 {
		appLat = s.appReleases[0].Version
	}
	ideLat := "?"
	if len(s.ideReleases) > 0 {
		ideLat = s.ideReleases[0].Version
	}
	appInfo := s.appInfo
	ideInfo := s.ideInfo
	accSnap := s.accSnapshot
	proxyMode := s.proxyCfg.Mode
	sc := s.selfCheck
	s.mu.Unlock()

	renderKpi := func(key, title, val, sub string, toneColor color.NRGBA, updBtn *widget.Clickable, updLbl string) layout.Widget {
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
						if updBtn == nil || updLbl == "" {
							return sLbl.Layout(gtx)
						}
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(4),
							sLbl.Layout,
							appleButton(th, pal, updBtn, updLbl, true).Layout,
						)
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
	if accSnap.RouterOnline {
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
	totalOutdated := 0
	totalMissing := 0
	if appInfo.Installed {
		totalOutdated += appOutdated
		totalMissing += appMissing
	}
	if ideInfo.Installed {
		totalOutdated += ideOutdated
		totalMissing += ideMissing
	}
	anyUnpatched := (appInfo.Installed && appPatched == 0) || (ideInfo.Installed && idePatched == 0)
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
	var appUpdBtn *widget.Clickable
	appUpdTxt := ""
	if appInfo.Installed {
		appVal = "v" + fallbackDash(appInfo.Version)
		if appLat != "?" && patcher.CompareVersions(appLat, appInfo.Version) > 0 {
			appSub = fmt.Sprintf("Update -> v%s", appLat)
			appBadgeTone = pal.Accent
			appUpdBtn = &s.appKpiUpdateBtn
			appUpdTxt = "Update"
		} else {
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
	}
	ideVal, ideSub, ideBadgeTone := "Not Installed", "Ready to install v"+ideLat, pal.Red
	var ideUpdBtn *widget.Clickable
	ideUpdTxt := ""
	if ideInfo.Installed {
		ideVal = "v" + fallbackDash(ideInfo.Version)
		if ideLat != "?" && patcher.CompareVersions(ideLat, ideInfo.Version) > 0 {
			ideSub = fmt.Sprintf("Update -> v%s", ideLat)
			ideBadgeTone = pal.Accent
			ideUpdBtn = &s.ideKpiUpdateBtn
			ideUpdTxt = "Update"
		} else if idePatched == 0 {
			ideSub = fmt.Sprintf("Unpatched (0/%d) • Latest v%s", ideTotal, ideLat)
			ideBadgeTone = ideTone
		} else if ideOutdated > 0 {
			ideSub = fmt.Sprintf("%d Outdated (%d/%d Patched) • Latest v%s", ideOutdated, idePatched, ideTotal, ideLat)
			ideBadgeTone = ideTone
		} else if ideMissing > 0 {
			ideSub = fmt.Sprintf("Partial (%d/%d Patched) • Latest v%s", idePatched, ideTotal, ideLat)
			ideBadgeTone = ideTone
		} else {
			ideSub = fmt.Sprintf("Patched %d/%d • Up to Date", idePatched, ideTotal)
			ideBadgeTone = ideTone
		}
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
					appleButton(th, pal, &s.ccGithubBtn, "Star on GitHub", false).Layout,
				)
			}),
			layout.Rigid(layout.Spacer{Height: unit.Dp(10)}.Layout),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return m3ResponsiveGrid(gtx, unit.Dp(190), unit.Dp(8), unit.Dp(8),
					renderKpi("app", "Antigravity App", appVal, appSub, appBadgeTone, appUpdBtn, appUpdTxt),
					renderKpi("ide", "Antigravity IDE", ideVal, ideSub, ideBadgeTone, ideUpdBtn, ideUpdTxt),
					renderKpi("turbo", "Turbo Engine", "v"+version.Current(), "Latest v"+fallbackDash(sc.LatestVersion), pal.Accent, nil, ""),
					renderKpi("router", "Router & Active", fallbackDash(accSnap.ActiveDefault), routerState+" • Proxy "+strings.ToUpper(proxyMode), routerTone, nil, ""),
				)
			}),
		)
	})
}

func (s *AppState) layoutTodayUsageCard(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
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
}

func (s *AppState) layoutTargetRestartBanners(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	s.mu.Lock()
	appPend, idePend := s.restartAppPending, s.restartIdePending
	appMsg, ideMsg := s.restartAppMsg, s.restartIdeMsg
	s.mu.Unlock()
	type item struct {
		title   string
		msg     string
		btnLbl  string
		btn     *widget.Clickable
		dismiss *widget.Clickable
	}
	var items []item
	if appPend {
		items = append(items, item{
			title:   "Antigravity App Updated — Restart Required",
			msg:     fallbackDash(appMsg),
			btnLbl:  "↻ Restart App Now",
			btn:     &s.restartAppBtn,
			dismiss: &s.dismissRestartAppBtn,
		})
	}
	if idePend {
		items = append(items, item{
			title:   "Antigravity IDE Updated — Restart Required",
			msg:     fallbackDash(ideMsg),
			btnLbl:  "↻ Restart IDE Now",
			btn:     &s.restartIdeBtn,
			dismiss: &s.dismissRestartIdeBtn,
		})
	}
	if len(items) == 0 {
		return layout.Dimensions{}
	}
	var rows []layout.FlexChild
	for _, it := range items {
		cur := it
		rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				macro := op.Record(gtx.Ops)
				dims := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(8),
						func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									h := m3BodyBold(th, pal, cur.title)
									h.Color = pal.Amber
									return h.Layout(gtx)
								}),
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									sub := m3Sub(th, pal, cur.msg)
									sub.Color = pal.Text
									return layout.Inset{Top: unit.Dp(2)}.Layout(gtx, sub.Layout)
								}),
							)
						},
						appleButton(th, pal, cur.dismiss, "Dismiss", false).Layout,
						appleButton(th, pal, cur.btn, cur.btnLbl, true).Layout,
					)
				})
				call := macro.Stop()
				fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.WarnBg, pal.Amber, 1.2)
				call.Add(gtx.Ops)
				return dims
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
}
