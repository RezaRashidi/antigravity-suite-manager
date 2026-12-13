package gui

import (
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func accountProviderPill(a accounts.Account) string {
	switch a.Provider {
	case "codex_oauth":
		return "CODEX OAUTH"
	case "gemini_api_key":
		if a.KeySuffix != "" {
			return "GEMINI KEY ••••" + a.KeySuffix
		}
		return "GEMINI KEY"
	case "openai_api_key":
		if a.KeySuffix != "" {
			return "OPENAI KEY ••••" + a.KeySuffix
		}
		return "OPENAI KEY"
	case "custom_endpoint":
		return "CUSTOM"
	default:
		return ""
	}
}

func (s *AppState) layoutProviderControls(th *material.Theme, pal ApplePalette) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		p := &s.prov
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
				layout.Flexed(1, m3Body(th, pal, "Allow Failover to Paid/Metered API Keys (default OFF to guard billing)").Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					sw := material.Switch(th, &p.paidFailBool, "Paid Key Failover")
					sw.Color.Enabled = pal.Amber
					return sw.Layout(gtx)
				}),
			)
		})
	}
}

func (s *AppState) layoutUtilityRuleCard(th *material.Theme, pal ApplePalette, key, defaultAccID, title, subtitle string) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		return appleCard(gtx, pal, unit.Dp(14), func(gtx layout.Context) layout.Dimensions {
			return s.layoutUtilityRuleBody(gtx, th, pal, key, defaultAccID, title, subtitle)
		})
	}
}

func (s *AppState) layoutUtilityRuleInline(th *material.Theme, pal ApplePalette, key, defaultAccID string) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		return layout.Inset{Top: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return s.layoutUtilityRuleBody(gtx, th, pal, key, defaultAccID, "Chat Title & Utility Model (this provider)", "Applies only when this Custom Model provider is active.")
		})
	}
}

func (s *AppState) layoutUtilityRuleBody(gtx layout.Context, th *material.Theme, pal ApplePalette, key, defaultAccID, title, subtitle string) layout.Dimensions {
	p := &s.prov
	w := p.ensureRuleWidget(key)
	rule := p.ruleStored(key, defaultAccID)
	isAcc, _ := parseBgRuleKey(key)

	customLbl := "Mode: Specific Account & Model"
	if isAcc {
		customLbl = "Mode: This Provider / Specific Model"
	}
	modeLabels := map[string]string{
		"google": "Mode: Google OAuth (Auto Free first)",
		"custom": customLbl,
		"active": "Mode: Same Active Account (No Reroute)",
	}
	modeTxt := modeLabels[rule.Mode]
	if modeTxt == "" {
		modeTxt = modeLabels["google"]
	}

	accLbl := "Account: Auto Google (Free first)"
	if rule.Mode == "custom" {
		if rule.AccountID == "" {
			accLbl = "Account: Same Active Account"
		} else {
			accLbl = "Account: " + rule.AccountID
		}
	} else if rule.AccountID != "" {
		accLbl = "Account: " + rule.AccountID
	}

	modTxt := strings.TrimSpace(w.customIn.Text())
	if modTxt == "" {
		if rule.Mode == "custom" {
			modTxt = "Select model..."
		} else {
			modTxt = "Auto (gemini-2.5-flash-lite)"
		}
	}

	items := []layout.FlexChild{
		layout.Rigid(m3Title(th, pal, title).Layout),
	}
	if subtitle != "" {
		items = append(items, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: unit.Dp(2), Bottom: unit.Dp(6)}.Layout(gtx, m3Sub(th, pal, subtitle).Layout)
		}))
	} else {
		items = append(items, layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout))
	}

	btns := []layout.Widget{
		appleButton(th, pal, &w.modeBtn, modeTxt, rule.Mode != "google").Layout,
	}
	if rule.Mode == "google" || rule.Mode == "custom" {
		btns = append(btns,
			appleButton(th, pal, &w.accBtn, accLbl, false).Layout,
			appleButton(th, pal, &w.modBtn, "Model: "+modTxt, false).Layout,
		)
	}
	items = append(items, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return m3WrapRow(gtx, unit.Dp(6), unit.Dp(6), btns...)
	}))

	if rule.Mode == "google" || rule.Mode == "custom" {
		hint := "Optional Google model slug (blank = gemini-2.5-flash-lite)"
		if rule.Mode == "custom" {
			hint = "Utility model slug (e.g. gpt-5.1-codex-mini or small model ID)"
		}
		items = append(items,
			layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
					layout.Flexed(1, s.layoutEditor(th, pal, &w.customIn, hint)),
					layout.Rigid(layout.Spacer{Width: unit.Dp(8)}.Layout),
					layout.Rigid(appleButton(th, pal, &w.saveBtn, "Save", true).Layout),
				)
			}),
		)
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, items...)
}
