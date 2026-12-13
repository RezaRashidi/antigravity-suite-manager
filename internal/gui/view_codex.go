package gui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func (s *AppState) layoutCodexTab(gtx layout.Context, th *material.Theme, pal ApplePalette) layout.Dimensions {
	a := &s.addons
	var children []layout.FlexChild
	children = append(children, layout.Rigid(s.sectionHeading(th, pal, "OpenAI Codex (ChatGPT Subscription OAuth)")))
	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		d, _ := s.layoutAddonPatchGuard(gtx, th, pal, "codex", "OpenAI Codex (ChatGPT OAuth)")
		return d
	}))

	children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(m3Title(th, pal, "Connect ChatGPT Codex Account").Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(8)}.Layout(gtx, m3Sub(th, pal, "Authenticate via ChatGPT browser OAuth PKCE (localhost:1455, no Codex CLI required) or import ~/.codex/auth.json.").Layout)
				}),
				layout.Rigid(s.layoutEditor(th, pal, &a.codexLabelIn, "Optional label (defaults to ChatGPT email)")),
				layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
						appleButton(th, pal, &a.codexLogin, "Sign in with ChatGPT (Codex OAuth)", true).Layout,
						appleButton(th, pal, &a.codexImport, "Import ~/.codex/auth.json", false).Layout,
					)
				}),
			)
		})
	}))
	children = append(children, layout.Rigid(s.layoutUtilityRuleCard(
		th, pal, "provider:codex_oauth", "",
		"Codex Chat Title & Utility Model",
		"Used for chat titles, summaries & helper calls while any Codex account is active (never switches main chat).",
	)))

	codexByEmail := map[string]accounts.Account{}
	for _, acc := range s.accSnapshot.Accounts {
		if acc.Provider == "codex_oauth" {
			codexByEmail[acc.Email] = acc
		}
	}
	if len(a.codexRows) == 0 {
		children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return appleCard(gtx, pal, unit.Dp(14), m3Body(th, pal, "No Codex accounts connected yet. Sign in above to add one.").Layout)
		}))
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
	}

	for _, r := range a.codexRows {
		row := r
		acc := codexByEmail[row.email]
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
				var rows []layout.FlexChild
				if isAct {
					useLbl = "✓ Active"
				}
				rows = append(rows,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
							m3Title(th, pal, disp).Layout,
							m3TonalPillWidget(th, pal.Track, pal.Muted, "CODEX OAUTH"),
							m3TonalPillWidget(th, pal.Track, pal.Muted, fmt.Sprintf("%d models", acc.ModelCount)),
						)
					}),
					layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
				)
				for _, qb := range acc.Quotas {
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
					barClr := pal.Green
					if pct < 20 {
						barClr = pal.Red
					} else if pct < 50 {
						barClr = pal.Amber
					}
					rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(m3Sub(th, pal, fmt.Sprintf("%s (%s) — %d%%", strings.ToUpper(q.Family), q.Window, pct)).Layout),
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									return drawProgressBar(gtx, pal, barClr, float32(pct)/100.0)
								}),
							)
						})
					}))
				}
				rmLbl := "Log Out"
				if s.isConfirmArmed("addon-rm:" + row.email) {
					rmLbl = "Confirm Log Out?"
				}
				rows = append(rows, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6),
						appleButton(th, pal, &row.useBtn, useLbl, !isAct).Layout,
						appleButton(th, pal, &row.refBtn, "↻ Refresh", false).Layout,
						appleDangerButton(th, pal, &row.rmBtn, rmLbl).Layout,
					)
				}))
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
			})
		}))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
}
