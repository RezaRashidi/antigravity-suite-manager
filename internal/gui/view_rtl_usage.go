package gui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget/material"
)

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
					appleButton(th, pal, &s.usageDashRefreshBtn, "↻ Refresh", false).Layout,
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
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return s.layoutDefaultPricingCard(gtx, th, pal)
	}))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions { return s.layoutCliOutputCard(gtx, th, pal) }))
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}
