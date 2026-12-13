package gui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func (s *AppState) layoutGeminiKeyTab(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	a := &s.addons
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "Gemini API Key (Developer API / Native BYOK)")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		d, _ := s.layoutAddonPatchGuard(gtx, th, pal, "gemini_key", "Gemini API Key (BYOK)")
		return d
	}))

	nativeText := "Native LS BYOK: Click Check"
	s.mu.Lock()
	nKnown, nStat := a.nativeKnown, a.nativeStatus
	s.mu.Unlock()
	if nKnown {
		if nStat.HasSavedKey {
			nativeText = fmt.Sprintf("Native LS BYOK: Active (••••%s)", fallbackDash(nStat.SavedKeySuffix))
		} else {
			nativeText = "Native LS BYOK: Off (Cloud Code OAuth)"
		}
	}

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Add & Sync Gemini Developer API Key").Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(8)}.Layout(gtx, m3Sub(th, pal, "Saves Google AI Studio / Gemini API key (v1beta) into the router pool and syncs Language Server BYOK state.").Layout)
				}),
				layout.Rigid(s.layoutEditor(th, pal, &a.gemLabelIn, "Label (e.g. Work Gemini Key)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &a.gemKeyIn, "Gemini API Key (AIza... / AQ...)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				layout.Rigid(s.layoutEditor(th, pal, &a.gemBaseIn, "Optional Base URL (leave blank for Google)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
						layout.Flexed(1, m3Sub(th, pal, "Mark as Metered/Paid Key (excluded from free failover when guard ON)").Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							sw := material.Switch(th, &a.gemPaidBool, "Metered")
							sw.Color.Enabled = pal.Amber
							return sw.Layout(gtx)
						}),
					)
				}),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
						appleButton(th, pal, &a.gemSaveBtn, "Save & Activate Gemini Key", true).Layout,
						appleButton(th, pal, &a.gemNativeCheck, nativeText, false).Layout,
						appleButton(th, pal, &a.gemNativeClear, "Clear Native Key", false).Layout,
					)
				}),
			)
		})
	}))
	children = append(children, layout.Rigid(s.layoutUtilityRuleCard(
		th, pal, "provider:gemini_api_key", "",
		"Gemini Keys Chat Title & Utility Model",
		"Used for chat titles, summaries & helper calls while any Gemini API Key is active.",
	)))

	gemByEmail := map[string]accounts.Account{}
	for _, acc := range s.accSnapshot.Accounts {
		if acc.Provider == "gemini_api_key" {
			gemByEmail[acc.Email] = acc
		}
	}
	if len(a.gemRows) == 0 {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), m3Body(th, pal, "No Gemini API Key accounts saved yet.").Layout)
		}))
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
	}

	for _, r := range a.gemRows {
		row := r
		acc := gemByEmail[row.email]
		activeForScope := s.accSnapshot.ActiveDefault
		useLbl := "Use in App & IDE"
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
		disp := fallbackDash(acc.DisplayEmail)
		if disp == "-" {
			disp = acc.Email
		}
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
				if isAct {
					useLbl = "✓ Active"
				}
				rmLbl := "Remove"
				if s.isConfirmArmed("addon-rm:" + row.email) {
					rmLbl = "Confirm Remove?"
				}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
							m3Title(th, pal, disp).Layout,
							m3TonalPillWidget(th, pal.Track, pal.Muted, accountProviderPill(acc)),
							m3TonalPillWidget(th, pal.Track, pal.Muted, fmt.Sprintf("%d models", acc.ModelCount)),
						)
					}),
					layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
							appleButton(th, pal, &row.useBtn, useLbl, !isAct).Layout,
							appleDangerButton(th, pal, &row.rmBtn, rmLbl).Layout,
						)
					}),
				)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}
