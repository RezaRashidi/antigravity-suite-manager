package gui

import (
	"context"
	"fmt"
	"strings"
	"time"

	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

type cmInlineEditState struct {
	presetIdx int
	formatIdx int
	keySuffix string
	activate  bool
	labelIn   widget.Editor
	urlIn     widget.Editor
	keyIn     widget.Editor
	presetBtn widget.Clickable
	formatBtn widget.Clickable
	reloadBtn widget.Clickable
	saveBtn   widget.Clickable
	cancelBtn widget.Clickable
	statusMsg string
	statusErr bool
}

func (a *addonUIState) cmOpenInlineEdit(acc accounts.Account, isActive bool) {
	a.cmEditingID = acc.Email
	a.cmInline.keySuffix = acc.KeySuffix
	a.cmInline.activate = isActive
	a.cmInline.labelIn.SetText(acc.Label)
	a.cmInline.urlIn.SetText(acc.APIURL)
	a.cmInline.keyIn.SetText("")
	a.cmInline.statusMsg = ""
	a.cmInline.statusErr = false
	for i, pr := range a.presets {
		if strings.EqualFold(pr.ID, acc.ProviderPreset) {
			a.cmInline.presetIdx = i
			break
		}
	}
	for i, f := range cmFormats {
		if strings.EqualFold(f, acc.APIFormat) {
			a.cmInline.formatIdx = i
			break
		}
	}
}

func (a *addonUIState) cmCloseInlineEdit() {
	a.cmEditingID = ""
	a.cmInline.keySuffix = ""
	a.cmInline.keyIn.SetText("")
	a.cmInline.statusMsg = ""
	a.cmInline.statusErr = false
}

func (s *AppState) layoutCustomEndpointInlineRows(th *material.Theme, pal ApplePalette, eb *cmEndpointRowBtns, acc accounts.Account, isAct bool) []layout.FlexChild {
	a := &s.addons
	var out []layout.FlexChild
	if a.cmDelConfirmID == eb.email {
		lbl := fallbackDash(acc.Label)
		out = append(out,
			layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				macro := op.Record(gtx.Ops)
				dims := layout.UniformInset(unit.Dp(10)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							t := m3BodyBold(th, pal, fmt.Sprintf("Delete provider \"%s\"?", lbl))
							t.Color = pal.Red
							return t.Layout(gtx)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: unit.Dp(2), Bottom: unit.Dp(6)}.Layout(gtx, m3Sub(th, pal, "Removes this endpoint account and its saved model configuration.").Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
								appleButton(th, pal, &eb.delCancelBtn, "Cancel", false).Layout,
								appleDangerButton(th, pal, &eb.delConfirmBtn, "Confirm Delete").Layout,
							)
						}),
					)
				})
				call := macro.Stop()
				fillRectStroke(gtx, dims.Size, unit.Dp(10), pal.ErrorBg, pal.Red, 1.1)
				call.Add(gtx.Ops)
				return dims
			}),
		)
	}
	if eb.statusMsg != "" {
		out = append(out,
			layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
			layout.Rigid(m3TonalPillWidget(th, pal.ErrorBg, pal.Red, eb.statusMsg)),
		)
	}
	if a.cmEditingID == eb.email {
		curPreset := "OpenAI Compatible"
		if len(a.presets) > 0 && a.cmInline.presetIdx < len(a.presets) {
			curPreset = a.presets[a.cmInline.presetIdx].Label
		}
		curFmt := cmFormatDisplay(cmFormats[a.cmInline.formatIdx])
		keyHint := "API Key (leave blank to keep existing)"
		if a.cmInline.keySuffix != "" {
			keyHint = fmt.Sprintf(`API Key saved (••••%s) — blank keeps current, "none" clears`, a.cmInline.keySuffix)
		}
		_ = isAct
		out = append(out,
			layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				macro := op.Record(gtx.Ops)
				dims := layout.UniformInset(unit.Dp(10)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = gtx.Constraints.Max.X
					inRows := []layout.FlexChild{
						layout.Rigid(m3BodyBold(th, pal, "Edit Provider Settings: "+fallbackDash(acc.Label)).Layout),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
								appleButton(th, pal, &a.cmInline.presetBtn, "Preset: "+curPreset, false).Layout,
								appleButton(th, pal, &a.cmInline.formatBtn, "Format: "+curFmt, false).Layout,
							)
						}),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(s.layoutEditor(th, pal, &a.cmInline.labelIn, "Provider Label")),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(s.layoutEditor(th, pal, &a.cmInline.urlIn, "Endpoint Base URL")),
						layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
						layout.Rigid(s.layoutEditor(th, pal, &a.cmInline.keyIn, keyHint)),
					}
					if a.cmInline.statusMsg != "" {
						bg, fg := pal.SuccessBg, pal.Green
						if a.cmInline.statusErr {
							bg, fg = pal.ErrorBg, pal.Red
						}
						inRows = append(inRows,
							layout.Rigid(layout.Spacer{Height: unit.Dp(6)}.Layout),
							layout.Rigid(m3TonalPillWidget(th, bg, fg, a.cmInline.statusMsg)),
						)
					}
					inRows = append(inRows,
						layout.Rigid(layout.Spacer{Height: unit.Dp(8)}.Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6),
								appleButton(th, pal, &a.cmInline.reloadBtn, "↻ Re-load Models from URL", false).Layout,
								appleButton(th, pal, &a.cmInline.cancelBtn, "Cancel", false).Layout,
								appleButton(th, pal, &a.cmInline.saveBtn, "Save Changes", true).Layout,
							)
						}),
					)
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx, inRows...)
				})
				call := macro.Stop()
				fillRectStroke(gtx, dims.Size, unit.Dp(10), pal.CardAlt, pal.Accent, 1.0)
				call.Add(gtx.Ops)
				return dims
			}),
		)
	}
	return out
}

func (s *AppState) handleCustomEndpointInlineEvents(gtx layout.Context, row *cmEndpointRowBtns, acc accounts.Account, scope string, isAct bool) {
	a := &s.addons
	if row.delCancelBtn.Clicked(gtx) && a.cmDelConfirmID == row.email {
		a.cmDelConfirmID = ""
	}
	if row.delConfirmBtn.Clicked(gtx) && a.cmDelConfirmID == row.email {
		em := row.email
		a.cmDelConfirmID = ""
		s.runAsync("Deleting "+em, func() (string, error) {
			s.postUI(func() {
				if a.cmEditingID == em {
					a.cmCloseInlineEdit()
				}
			})
			return "Deleted " + em, accounts.DeleteCustomEndpoint(em)
		})
	}
	if a.cmEditingID != row.email {
		return
	}
	if a.cmInline.presetBtn.Clicked(gtx) && len(a.presets) > 0 {
		a.cmInline.presetIdx = (a.cmInline.presetIdx + 1) % len(a.presets)
		pr := a.presets[a.cmInline.presetIdx]
		for i, f := range cmFormats {
			if f == pr.APIFormat {
				a.cmInline.formatIdx = i
			}
		}
	}
	if a.cmInline.formatBtn.Clicked(gtx) {
		a.cmInline.formatIdx = (a.cmInline.formatIdx + 1) % len(cmFormats)
	}
	if a.cmInline.cancelBtn.Clicked(gtx) {
		a.cmCloseInlineEdit()
		return
	}
	if a.cmInline.reloadBtn.Clicked(gtx) {
		u := strings.TrimSpace(a.cmInline.urlIn.Text())
		if u == "" {
			a.cmInline.statusMsg = "Enter an Endpoint Base URL first."
			a.cmInline.statusErr = true
			return
		}
		modsSnap := cmEndpointModelsSlice(row.modelChecks)
		presetID := "custom"
		if len(a.presets) > 0 && a.cmInline.presetIdx >= 0 && a.cmInline.presetIdx < len(a.presets) {
			presetID = a.presets[a.cmInline.presetIdx].ID
		}
		in := accounts.CustomEndpointInput{
			ID:        row.email,
			Label:     strings.TrimSpace(a.cmInline.labelIn.Text()),
			Provider:  presetID,
			APIFormat: cmFormats[a.cmInline.formatIdx],
			APIURL:    u,
			APIKey:    strings.TrimSpace(a.cmInline.keyIn.Text()),
			Activate:  isAct,
		}
		s.runAsync("Syncing models for "+row.email, func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			found, err := accounts.DiscoverEndpointModels(ctx, in)
			if err != nil {
				s.postUI(func() {
					if a.cmEditingID == in.ID {
						a.cmInline.statusMsg = err.Error()
						a.cmInline.statusErr = true
					}
				})
				return "", err
			}
			merged := mergeInlineDiscoveredModels(modsSnap, found)
			in.DiscoveredModels = merged
			accSaved, err := accounts.SaveCustomEndpoint(ctx, in)
			if err != nil {
				return "", err
			}
			if isAct && accSaved.Email != "" && scope != "both" {
				_ = accounts.SetActiveTarget(accSaved.Email, scope)
			}
			s.postUI(func() {
				if a.cmEditingID == in.ID {
					a.cmInline.statusMsg = fmt.Sprintf("Synced %d model(s) from URL.", len(found))
					a.cmInline.statusErr = false
				}
			})
			return fmt.Sprintf("Synced %d models for %s", len(found), fallbackDash(accSaved.Label)), nil
		})
	}
	if a.cmInline.saveBtn.Clicked(gtx) {
		u := strings.TrimSpace(a.cmInline.urlIn.Text())
		if u == "" {
			a.cmInline.statusMsg = "Endpoint Base URL is required."
			a.cmInline.statusErr = true
			return
		}
		presetID := "custom"
		if len(a.presets) > 0 && a.cmInline.presetIdx >= 0 && a.cmInline.presetIdx < len(a.presets) {
			presetID = a.presets[a.cmInline.presetIdx].ID
		}
		in := accounts.CustomEndpointInput{
			ID:               row.email,
			Label:            strings.TrimSpace(a.cmInline.labelIn.Text()),
			Provider:         presetID,
			APIFormat:        cmFormats[a.cmInline.formatIdx],
			APIURL:           u,
			APIKey:           strings.TrimSpace(a.cmInline.keyIn.Text()),
			Activate:         isAct,
			DiscoveredModels: cmEndpointModelsSlice(row.modelChecks),
		}
		s.runAsync("Updating "+row.email, func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			accSaved, err := accounts.SaveCustomEndpoint(ctx, in)
			if err != nil {
				s.postUI(func() {
					if a.cmEditingID == in.ID {
						a.cmInline.statusMsg = err.Error()
						a.cmInline.statusErr = true
					}
				})
				return "", err
			}
			if isAct && accSaved.Email != "" && scope != "both" {
				_ = accounts.SetActiveTarget(accSaved.Email, scope)
			}
			s.postUI(func() {
				if a.cmEditingID == in.ID {
					a.cmCloseInlineEdit()
				}
				row.statusMsg = ""
			})
			return fmt.Sprintf("Updated provider %s", fallbackDash(accSaved.Label)), nil
		})
	}
	_ = acc
}

func mergeInlineDiscoveredModels(prevMods, found []accounts.DiscoveredModel) []accounts.DiscoveredModel {
	prevMap := map[string]bool{}
	for _, pm := range prevMods {
		prevMap[strings.ToLower(pm.ID)] = pm.Enabled
	}
	seenNew := map[string]bool{}
	out := make([]accounts.DiscoveredModel, 0, len(found))
	for _, fm := range found {
		low := strings.ToLower(fm.ID)
		seenNew[low] = true
		if prev, ok := prevMap[low]; ok {
			fm.Enabled = prev
		} else {
			fm.Enabled = true
		}
		out = append(out, fm)
	}
	for _, pm := range prevMods {
		if pm.Manual && pm.ID != "" && !seenNew[strings.ToLower(pm.ID)] {
			out = append([]accounts.DiscoveredModel{pm}, out...)
		}
	}
	return out
}
