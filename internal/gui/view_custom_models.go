package gui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func (s *AppState) layoutCustomModelsTab(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	a := &s.addons
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Custom Models (URL Loader & Account Manager)")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		d, _ := s.layoutAddonPatchGuard(gtx, th, pal, "models", "Custom Models")
		return d
	}))

	ideStat := "Stopped"
	if s.modelsOnline[50998] {
		ideStat = "Running (:50998)"
	}
	appStat := "Stopped"
	if s.modelsOnline[50999] {
		appStat = "Running (:50999)"
	}
	curPreset := "OpenAI Compatible"
	if len(a.presets) > 0 {
		curPreset = a.presets[a.presetIdx].Label
	}
	curFmt := strings.ToUpper(cmFormats[a.formatIdx])

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			step1Title := "1. Connect Custom URL & Auto-Load Models"
			resetLbl := "Reset Form"
			loadLbl := "Load Models from URL"
			keyHint := "API Key (leave blank for local servers)"
			rows := []layout.FlexChild{
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
						m3Title(th, pal, step1Title).Layout,
						m3TonalPillWidget(th, pal.Track, pal.Muted, fmt.Sprintf("App Proxy: %s • IDE Proxy: %s", appStat, ideStat)),
						appleButton(th, pal, &a.cmNewBtn, resetLbl, false).Layout,
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
						appleButton(th, pal, &a.cmPresetBtn, "Preset: "+curPreset, false).Layout,
						appleButton(th, pal, &a.cmFormatBtn, "Format: "+curFmt, false).Layout,
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &a.cmLabelIn, "Account Label (e.g. OpenRouter / Local Ollama)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &a.cmURLIn, "Endpoint URL (e.g. https://api.openai.com/v1)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &a.cmKeyIn, keyHint)),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					btns := []layout.Widget{
						appleButton(th, pal, &a.cmLoadBtn, loadLbl, true).Layout,
					}
					if len(a.cmDiscovered) == 0 && !a.cmManualOpen {
						btns = append(btns, appleButton(th, pal, &a.cmManualToggle, "+ Add Model ID Manually", false).Layout)
					}
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6), btns...)
				}),
			}
			if a.cmStatusMsg != "" {
				bg, fg := pal.SuccessBg, pal.Green
				if a.cmStatusErr {
					bg, fg = pal.ErrorBg, pal.Red
				}
				rows = append(rows,
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(m3TonalPillWidget(th, bg, fg, a.cmStatusMsg)),
				)
			}
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
		})
	}))

	if len(a.cmDiscovered) > 0 || a.cmManualOpen {
		enCnt := 0
		for _, r := range a.cmDiscovered {
			if r.toggle.Value {
				enCnt++
			}
		}
		filtered := a.cmFilteredRows()
		filterLbls := [3]string{"Filter: All", "Filter: Enabled", "Filter: Disabled"}
		isSubset := strings.TrimSpace(a.cmSearchIn.Text()) != "" || a.cmFilterMode != 0
		selLbl, clrLbl := "Select All", "Clear All"
		if isSubset {
			selLbl = fmt.Sprintf("Select Shown (%d)", len(filtered))
			clrLbl = fmt.Sprintf("Clear Shown (%d)", len(filtered))
		}
		saveLbl := fmt.Sprintf("Save Custom Account (%d)", enCnt)

		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				rows := []layout.FlexChild{
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
							m3Title(th, pal, fmt.Sprintf("2. Manage Models (%d / %d Selected)", enCnt, len(a.cmDiscovered))).Layout,
							material.CheckBox(th, &a.cmActivateBool, "Activate in Chat").Layout,
							appleButton(th, pal, &a.cmSaveBtn, saveLbl, true).Layout,
						)
					}),
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &a.cmFilterBtn, filterLbls[a.cmFilterMode], a.cmFilterMode != 0).Layout,
							appleButton(th, pal, &a.cmSelAllBtn, selLbl, false).Layout,
							appleButton(th, pal, &a.cmClrAllBtn, clrLbl, false).Layout,
						)
					}),
					layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
					layout.Rigid(s.layoutEditor(th, pal, &a.cmSearchIn, fmt.Sprintf("Filter %d models by ID or name...", len(a.cmDiscovered)))),
					layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				}
				if len(filtered) == 0 {
					msg := "No models loaded yet. Click Load Models from URL or add a model ID below."
					if len(a.cmDiscovered) > 0 {
						msg = "No models match the current search/filter."
					}
					rows = append(rows, layout.Rigid(m3Sub(th, pal, msg).Layout))
				} else {
					rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						cgtx := gtx
						cgtx.Constraints.Min.Y = 0
						maxH := gtx.Dp(unit.Dp(260))
						if cgtx.Constraints.Max.Y > maxH || cgtx.Constraints.Max.Y <= 0 {
							cgtx.Constraints.Max.Y = maxH
						}
						return material.List(th, &a.cmDiscList).Layout(cgtx, len(filtered), func(gtx layout.Context, i int) layout.Dimensions {
							row := filtered[i]
							lbl := row.model.ID
							if row.model.DisplayName != "" && row.model.DisplayName != row.model.ID {
								lbl = fmt.Sprintf("%s  (%s)", row.model.DisplayName, row.model.ID)
							}
							if row.model.SupportsThinking {
								lbl += "  [Reasoning]"
							}
							return layout.Inset{Top: unit.Dp(2), Bottom: unit.Dp(2)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
										cb := material.CheckBox(th, &row.toggle, lbl)
										cb.TextSize = unit.Sp(13.5)
										return cb.Layout(gtx)
									}),
									layout.Rigid(layout.Spacer{Width: unit.Dp(6)}.Layout),
									layout.Rigid(appleButton(th, pal, &row.rmBtn, "✕", false).Layout),
								)
							})
						})
					}))
				}
				rows = append(rows,
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, s.layoutEditor(th, pal, &a.cmManualIn, "Optional extra model slug (if /models omits one)")),
							layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
							layout.Rigid(appleButton(th, pal, &a.cmManualAdd, "+ Add ID", false).Layout),
						)
					}),
				)
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
			})
		}))
	}

	epByEmail := map[string]accounts.Account{}
	for _, acc := range s.accSnapshot.Accounts {
		if acc.Provider == "custom_endpoint" {
			epByEmail[acc.Email] = acc
		}
	}
	if len(a.cmEndpoints) == 0 {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), m3Body(th, pal, "No Custom Model endpoint accounts saved yet. Enter a URL above and click Load Models from URL.").Layout)
		}))
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
	}

	for _, epBtn := range a.cmEndpoints {
		eb := epBtn
		acc := epByEmail[eb.email]
		activeForScope := s.accSnapshot.ActiveDefault
		useLbl := "Use Account"
		if !s.accSnapshot.SharedAppIde {
			if s.activeTarget == "ide" {
				activeForScope = s.accSnapshot.ActiveIde
				useLbl = "Use in IDE"
			} else {
				activeForScope = s.accSnapshot.ActiveApp
				useLbl = "Use in App"
			}
		}
		isAct := strings.EqualFold(acc.Email, activeForScope)
		enCount := len(acc.AvailableModels)
		totCount := len(acc.DiscoveredModels)
		if totCount == 0 {
			totCount = enCount
		}
		managing := a.cmManagingID == eb.email
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				if isAct {
					useLbl = "✓ Active"
					if s.accSnapshot.SharedAppIde {
						useLbl = "✓ Active in Chat"
					}
				}
				editLbl := "Edit"
				if a.cmEditingID == eb.email {
					editLbl = "Close Edit"
				}
				mngLbl := fmt.Sprintf("Manage Models (%d/%d)", enCount, totCount)
				if managing {
					mngLbl = fmt.Sprintf("Hide Models (%d/%d)", enCount, totCount)
				}
				delLbl := "Delete"
				if a.cmDelConfirmID == eb.email {
					delLbl = "Cancel Delete"
				}
				meta := fmt.Sprintf("%s  •  ID: %s", fallbackDash(acc.APIURL), acc.Email)
				if acc.KeySuffix != "" {
					meta += fmt.Sprintf("  •  Key: ••••%s", acc.KeySuffix)
				}
				rows := []layout.FlexChild{
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
							m3Title(th, pal, fallbackDash(acc.Label)).Layout,
							m3TonalPillWidget(th, pal.Track, pal.Muted, strings.ToUpper(fallbackDash(acc.APIFormat))),
							m3TonalPillWidget(th, pal.SelectedBg, pal.SelectedTxt, fmt.Sprintf("%d/%d models", enCount, totCount)),
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(8)}.Layout(gtx, m3Sub(th, pal, meta).Layout)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &eb.useBtn, useLbl, !isAct).Layout,
							appleButton(th, pal, &eb.editBtn, editLbl, a.cmEditingID == eb.email).Layout,
							appleButton(th, pal, &eb.manageBtn, mngLbl, managing).Layout,
							appleButton(th, pal, &eb.reloadBtn, "↻ Reload URL", false).Layout,
							appleDangerButton(th, pal, &eb.delBtn, delLbl).Layout,
						)
					}),
					layout.Rigid(s.layoutUtilityRuleInline(th, pal, "account:"+strings.ToLower(eb.email), eb.email)),
				}
				rows = append(rows, s.layoutCustomEndpointInlineRows(th, pal, eb, acc, isAct)...)
				if managing {
					inFilt := cmInlineFilteredRows(eb)
					fLbl := "All"
					if eb.filterMode == 1 {
						fLbl = "Enabled Only"
					}
					selTxt, clrTxt := "Enable All", "Disable All"
					if strings.TrimSpace(eb.searchIn.Text()) != "" || eb.filterMode != 0 {
						selTxt = fmt.Sprintf("Enable Shown (%d)", len(inFilt))
						clrTxt = fmt.Sprintf("Disable Shown (%d)", len(inFilt))
					}
					rows = append(rows,
						layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
								appleButton(th, pal, &eb.filterBtn, fLbl, eb.filterMode != 0).Layout,
								appleButton(th, pal, &eb.selAllBtn, selTxt, false).Layout,
								appleButton(th, pal, &eb.clrAllBtn, clrTxt, false).Layout,
							)
						}),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(s.layoutEditor(th, pal, &eb.searchIn, fmt.Sprintf("Filter %d models...", len(eb.modelChecks)))),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
					)
					if len(inFilt) == 0 {
						rows = append(rows, layout.Rigid(m3Sub(th, pal, "No models match filter.").Layout))
					} else {
						rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							cgtx := gtx
							cgtx.Constraints.Min.Y = 0
							maxH := gtx.Dp(unit.Dp(220))
							if cgtx.Constraints.Max.Y > maxH || cgtx.Constraints.Max.Y <= 0 {
								cgtx.Constraints.Max.Y = maxH
							}
							return material.List(th, &eb.modelList).Layout(cgtx, len(inFilt), func(gtx layout.Context, i int) layout.Dimensions {
								mRow := inFilt[i]
								lbl := mRow.model.ID
								if mRow.model.DisplayName != "" && mRow.model.DisplayName != mRow.model.ID {
									lbl = fmt.Sprintf("%s  (%s)", mRow.model.DisplayName, mRow.model.ID)
								}
								cb := material.CheckBox(th, &mRow.toggle, lbl)
								cb.TextSize = unit.Sp(13)
								return cb.Layout(gtx)
							})
						}))
					}
					rows = append(rows,
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
								layout.Flexed(1, s.layoutEditor(th, pal, &eb.manualIn, "Add extra model ID to this endpoint...")),
								layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
								layout.Rigid(appleButton(th, pal, &eb.manualAdd, "+ Add ID", false).Layout),
							)
						}),
					)
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}
