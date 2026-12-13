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
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
)

type patchConfirmState struct {
	target        string
	patchID       string
	isUnpatch     bool
	hasData       bool
	title         string
	message       string
	confirmLabel  string
	yesBtn        widget.Clickable
	deleteDataBtn widget.Clickable
	noBtn         widget.Clickable
}

type cmDiscModelRow struct {
	model  accounts.DiscoveredModel
	toggle widget.Bool
	rmBtn  widget.Clickable
}

type cmEndpointRowBtns struct {
	email         string
	useBtn        widget.Clickable
	editBtn       widget.Clickable
	manageBtn     widget.Clickable
	reloadBtn     widget.Clickable
	delBtn        widget.Clickable
	delConfirmBtn widget.Clickable
	delCancelBtn  widget.Clickable
	selAllBtn     widget.Clickable
	clrAllBtn     widget.Clickable
	filterBtn     widget.Clickable
	manualAdd     widget.Clickable
	filterMode    int // 0=all, 1=enabled
	searchIn      widget.Editor
	manualIn      widget.Editor
	modelList     widget.List
	modelChecks   []*cmDiscModelRow
	statusMsg     string
}

type addonAccountBtns struct {
	email  string
	useBtn widget.Clickable
	refBtn widget.Clickable
	rmBtn  widget.Clickable
}

type addonUIState struct {
	pendingConfirm *patchConfirmState

	// Shared add-on guard buttons per patch ID
	guardBtns map[string]*widget.Clickable

	// Custom Models URL-loader & endpoint management
	presets        []accounts.CustomEndpointPreset
	presetIdx      int
	formatIdx      int
	cmEditingID    string
	cmDelConfirmID string
	cmInline       cmInlineEditState
	cmManagingID   string
	cmFilterMode   int // 0=all, 1=enabled, 2=disabled
	cmManualOpen   bool
	cmStatusMsg    string
	cmStatusErr    bool
	cmActivateBool widget.Bool
	cmLabelIn      widget.Editor
	cmURLIn        widget.Editor
	cmKeyIn        widget.Editor
	cmSearchIn     widget.Editor
	cmManualIn     widget.Editor
	cmPresetBtn    widget.Clickable
	cmFormatBtn    widget.Clickable
	cmLoadBtn      widget.Clickable
	cmManualToggle widget.Clickable
	cmNewBtn       widget.Clickable
	cmFilterBtn    widget.Clickable
	cmSelAllBtn    widget.Clickable
	cmClrAllBtn    widget.Clickable
	cmSaveBtn      widget.Clickable
	cmManualAdd    widget.Clickable
	cmDiscList     widget.List
	cmDiscovered   []*cmDiscModelRow
	cmEndpoints    []*cmEndpointRowBtns
	cmPresetsList  []string
	cmDiscoverSeq  uint64
	cmReloadSeq    map[string]uint64

	// Codex menu controls
	codexLabelIn widget.Editor
	codexLogin   widget.Clickable
	codexImport  widget.Clickable
	codexRows    []*addonAccountBtns

	// Gemini Key menu controls
	gemLabelIn     widget.Editor
	gemKeyIn       widget.Editor
	gemBaseIn      widget.Editor
	gemPaidBool    widget.Bool
	gemSaveBtn     widget.Clickable
	gemNativeCheck widget.Clickable
	gemNativeClear widget.Clickable
	nativeStatus   accounts.GeminiApiKeyStatus
	nativeKnown    bool
	gemRows        []*addonAccountBtns
}

var cmFormats = [4]string{"openai", "responses", "anthropic", "google"}

func cmFormatDisplay(format string) string {
	if strings.EqualFold(strings.TrimSpace(format), "responses") {
		return "OpenAI Responses (/v1/responses)"
	}
	return strings.ToUpper(strings.TrimSpace(format))
}

func (a *addonUIState) init() {
	a.presets = accounts.DefaultCustomPresets()
	a.cmDiscList.Axis = layout.Vertical
	a.cmActivateBool.Value = true
	a.guardBtns = map[string]*widget.Clickable{
		"models":     {},
		"codex":      {},
		"gemini_key": {},
	}
	for _, ed := range []*widget.Editor{
		&a.cmLabelIn, &a.cmURLIn, &a.cmKeyIn, &a.cmSearchIn, &a.cmManualIn,
		&a.cmInline.labelIn, &a.cmInline.urlIn, &a.cmInline.keyIn,
		&a.codexLabelIn, &a.gemLabelIn, &a.gemKeyIn, &a.gemBaseIn,
	} {
		ed.SingleLine = true
	}
	a.cmKeyIn.Mask = '•'
	a.cmInline.keyIn.Mask = '•'
	a.gemKeyIn.Mask = '•'
	if len(a.presets) > 0 {
		a.cmURLIn.SetText(a.presets[0].DefaultURL)
	}
}

func (a *addonUIState) guardBtn(patchID string) *widget.Clickable {
	if a.guardBtns == nil {
		a.guardBtns = map[string]*widget.Clickable{}
	}
	b := a.guardBtns[patchID]
	if b == nil {
		b = &widget.Clickable{}
		a.guardBtns[patchID] = b
	}
	return b
}

func (s *AppState) targetPatchesSlice(target string) []patcher.TargetPatchStatus {
	if target == "ide" {
		return s.idePatches
	}
	return s.appPatches
}

func (s *AppState) findPatchStatus(target, patchID string) (patcher.TargetPatchStatus, bool) {
	for _, p := range s.targetPatchesSlice(target) {
		if p.ID == patchID {
			return p, true
		}
	}
	return patcher.TargetPatchStatus{}, false
}

func (s *AppState) syncAddonRows(accList []accounts.Account) {
	a := &s.addons
	prevEp := map[string]*cmEndpointRowBtns{}
	for _, r := range a.cmEndpoints {
		prevEp[r.email] = r
	}
	a.cmEndpoints = nil
	a.codexRows = nil
	a.gemRows = nil
	for _, acc := range accList {
		switch acc.Provider {
		case "custom_endpoint":
			row := prevEp[acc.Email]
			if row == nil {
				row = &cmEndpointRowBtns{email: acc.Email}
				row.modelList.Axis = layout.Vertical
				row.searchIn.SingleLine = true
				row.manualIn.SingleLine = true
			}
			row.modelChecks = nil
			disc := acc.DiscoveredModels
			if len(disc) == 0 && len(acc.AvailableModels) > 0 {
				for _, mid := range acc.AvailableModels {
					disc = append(disc, accounts.DiscoveredModel{ID: mid, DisplayName: mid, Enabled: true})
				}
			}
			for _, dm := range disc {
				row.modelChecks = append(row.modelChecks, &cmDiscModelRow{
					model:  dm,
					toggle: widget.Bool{Value: dm.Enabled},
				})
			}
			a.cmEndpoints = append(a.cmEndpoints, row)
		case "codex_oauth":
			a.codexRows = append(a.codexRows, &addonAccountBtns{email: acc.Email})
		case "gemini_api_key":
			a.gemRows = append(a.gemRows, &addonAccountBtns{email: acc.Email})
		}
	}
}

func (s *AppState) requestPatchToggle(target, patchID string, enable bool) {
	st, ok := s.findPatchStatus(target, patchID)
	if !ok {
		s.ApplyPatchToggle(target, patchID, enable)
		return
	}
	if enable && len(st.MissingPrereqs) > 0 {
		s.addons.pendingConfirm = &patchConfirmState{
			target:       target,
			patchID:      patchID,
			isUnpatch:    false,
			title:        fmt.Sprintf("Prerequisite Required for %s", st.Label),
			message:      fmt.Sprintf("%s requires %s. Install prerequisite + %s together on %s?", st.Label, strings.Join(st.MissingPrereqs, ", "), st.Label, strings.ToUpper(target)),
			confirmLabel: "Install Both",
		}
		return
	}
	if !enable && (len(st.ActiveDependents) > 0 || st.HasData) {
		title := fmt.Sprintf("Unpatch %s (%s)", st.Label, strings.ToUpper(target))
		defLbl := "Keep Data & Unpatch (Default)"
		var parts []string
		if len(st.ActiveDependents) > 0 {
			title = fmt.Sprintf("Cascade Unpatch Warning (%s)", st.Label)
			defLbl = fmt.Sprintf("Remove %d + Keep Data (Default)", 1+len(st.ActiveDependents))
			parts = append(parts, fmt.Sprintf("Removing %s will also unpatch active dependent(s): %s.", st.Label, strings.Join(st.ActiveDependents, ", ")))
		}
		if st.HasData {
			parts = append(parts, fmt.Sprintf("Saved data (%s) is kept by default unless you choose Delete Data.", st.DataLabel))
		}
		s.addons.pendingConfirm = &patchConfirmState{
			target:       target,
			patchID:      patchID,
			isUnpatch:    true,
			hasData:      st.HasData,
			title:        title,
			message:      strings.Join(parts, " "),
			confirmLabel: defLbl,
		}
		return
	}
	s.ApplyPatchToggle(target, patchID, enable)
}

func (s *AppState) layoutPatchConfirmBanner(gtx layout.Context, th *material.Theme, pal ApplePalette, patchID string) layout.Dimensions {
	pc := s.addons.pendingConfirm
	if pc == nil || pc.target != s.activeTarget || (patchID != "" && pc.patchID != patchID) {
		return layout.Dimensions{}
	}
	return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(2)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		macro := op.Record(gtx.Ops)
		dims := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			gtx.Constraints.Min.X = gtx.Constraints.Max.X
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					t := m3BodyBold(th, pal, pc.title)
					t.Color = pal.Amber
					return t.Layout(gtx)
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(3), Bottom: unit.Dp(8)}.Layout(gtx, m3Body(th, pal, pc.message).Layout)
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					yesBtn := appleButton(th, pal, &pc.yesBtn, pc.confirmLabel, true)
					btns := []layout.Widget{
						appleButton(th, pal, &pc.noBtn, "Cancel", false).Layout,
						yesBtn.Layout,
					}
					if pc.isUnpatch && pc.hasData {
						btns = append(btns, appleDangerButton(th, pal, &pc.deleteDataBtn, "Unpatch & Delete Data").Layout)
					}
					return m3WrapRow(gtx, unit.Dp(8), unit.Dp(6), btns...)
				}),
			)
		})
		call := macro.Stop()
		fillRectStroke(gtx, dims.Size, unit.Dp(12), pal.WarnBg, pal.Amber, 1.2)
		call.Add(gtx.Ops)
		return dims
	})
}

func (s *AppState) layoutAddonPatchGuard(gtx layout.Context, th *material.Theme, pal ApplePalette, patchID, addonLabel string) (layout.Dimensions, bool) {
	st, ok := s.findPatchStatus(s.activeTarget, patchID)
	if ok && st.Installed {
		return layout.Dimensions{}, true
	}
	selSt, _ := s.findPatchStatus(s.activeTarget, "selector")
	step1 := "Step 1: Multi-Account & Router (Base — Not Installed)"
	if selSt.Installed {
		step1 = "Step 1: Multi-Account & Router (Base Active ✓)"
	}
	btnLbl := fmt.Sprintf("Enable Multi-Account + %s (%s)", addonLabel, strings.ToUpper(s.activeTarget))
	if selSt.Installed {
		btnLbl = fmt.Sprintf("Enable %s Patch (%s)", addonLabel, strings.ToUpper(s.activeTarget))
	}
	btn := s.addons.guardBtn(patchID)
	dims := layout.Inset{Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		macro := op.Record(gtx.Ops)
		inner := layout.UniformInset(unit.Dp(12)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			gtx.Constraints.Min.X = gtx.Constraints.Max.X
			return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
				layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							h := m3BodyBold(th, pal, fmt.Sprintf("%s Patch Inactive on %s", addonLabel, strings.ToUpper(s.activeTarget)))
							h.Color = pal.Amber
							return h.Layout(gtx)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							sub := m3Sub(th, pal, fmt.Sprintf("%s  •  Step 2: %s (Inactive)", step1, addonLabel))
							return layout.Inset{Top: unit.Dp(3)}.Layout(gtx, sub.Layout)
						}),
					)
				}),
				layout.Rigid(layout.Spacer{Width: unit.Dp(10)}.Layout),
				layout.Rigid(appleButton(th, pal, btn, btnLbl, true).Layout),
			)
		})
		call := macro.Stop()
		fillRectStroke(gtx, inner.Size, unit.Dp(12), pal.WarnBg, pal.Amber, 1.2)
		call.Add(gtx.Ops)
		return inner
	})
	return dims, false
}

func (s *AppState) handleAddonEvents(gtx layout.Context) {
	a := &s.addons
	if a.pendingConfirm != nil {
		pc := a.pendingConfirm
		if pc.noBtn.Clicked(gtx) {
			if cs := s.patchToggles[pc.target+":"+pc.patchID]; cs != nil {
				cs.toggle.Value = pc.isUnpatch
			}
			a.pendingConfirm = nil
		} else if pc.yesBtn.Clicked(gtx) {
			tgt, pid, unp := pc.target, pc.patchID, pc.isUnpatch
			a.pendingConfirm = nil
			s.ApplyPatchToggle(tgt, pid, !unp)
		} else if pc.isUnpatch && pc.hasData && pc.deleteDataBtn.Clicked(gtx) {
			tgt, pid := pc.target, pc.patchID
			a.pendingConfirm = nil
			s.ApplyPatchToggleWithData(tgt, pid, false, true)
		}
	}
	for _, pid := range []string{"models", "codex", "gemini_key"} {
		if b := a.guardBtn(pid); b.Clicked(gtx) {
			s.ApplyPatchToggle(s.activeTarget, pid, true)
		}
	}
	s.handleCustomModelEvents(gtx)
	s.handleCodexAndGeminiKeyEvents(gtx)
}

func (s *AppState) handleCodexAndGeminiKeyEvents(gtx layout.Context) {
	a := &s.addons
	scope := "both"
	if !s.accSnapshot.SharedAppIde {
		scope = s.activeTarget
	}
	if a.codexLogin.Clicked(gtx) {
		lbl := strings.TrimSpace(a.codexLabelIn.Text())
		s.runAsync("Starting ChatGPT Codex OAuth sign-in", func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			defer cancel()
			acc, err := accounts.StartCodexOAuthLogin(ctx, accounts.CodexOAuthOptions{Label: lbl, Timeout: 5 * time.Minute, Activate: true})
			if err != nil {
				return "", err
			}
			_ = accounts.SetActiveTarget(acc.Email, scope)
			s.postUI(func() { a.codexLabelIn.SetText("") })
			return "Signed in Codex account: " + acc.Email, nil
		})
	}
	if a.codexImport.Clicked(gtx) {
		s.runAsync("Importing ~/.codex/auth.json", func() (string, error) {
			acc, err := accounts.ImportCodexCLIAuth()
			if err != nil {
				return "", err
			}
			_ = accounts.SetActiveTarget(acc.Email, scope)
			return "Imported Codex account: " + acc.Email, nil
		})
	}
	if a.gemSaveBtn.Clicked(gtx) {
		lbl := strings.TrimSpace(a.gemLabelIn.Text())
		key := strings.TrimSpace(a.gemKeyIn.Text())
		base := strings.TrimSpace(a.gemBaseIn.Text())
		paid := a.gemPaidBool.Value
		if key == "" {
			s.setBanner("", "Enter Gemini API Key first", false)
			return
		}
		s.runAsync("Saving Gemini API Key", func() (string, error) {
			acc, err := accounts.SaveProviderAccount("gemini_api_key", lbl, key, base, paid)
			if err != nil {
				return "", err
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = accounts.SetNativeGeminiApiKey(ctx, key)
			st, _ := accounts.GetNativeGeminiApiKeyStatus(ctx)
			s.postUI(func() {
				a.nativeStatus = st
				a.nativeKnown = true
				a.gemKeyIn.SetText("")
			})
			_ = accounts.SetActiveTarget(acc.Email, scope)
			return "Saved & activated Gemini Key " + acc.Email, nil
		})
	}
	if a.gemNativeCheck.Clicked(gtx) {
		s.runAsync("Checking Native LS BYOK status", func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			st, err := accounts.GetNativeGeminiApiKeyStatus(ctx)
			s.postUI(func() {
				a.nativeStatus = st
				a.nativeKnown = true
			})
			if err != nil {
				return "Native LS BYOK unavailable (router fallback active)", nil
			}
			return "Checked Native LS BYOK status", nil
		})
	}
	if a.gemNativeClear.Clicked(gtx) {
		s.runAsync("Clearing Native LS Gemini Key", func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := accounts.SetNativeGeminiApiKey(ctx, ""); err != nil {
				return "", err
			}
			st, _ := accounts.GetNativeGeminiApiKeyStatus(ctx)
			s.postUI(func() {
				a.nativeStatus = st
				a.nativeKnown = true
			})
			return "Cleared Native LS Gemini Key", nil
		})
	}
	for _, r := range append(append([]*addonAccountBtns{}, a.codexRows...), a.gemRows...) {
		row := r
		if row.useBtn.Clicked(gtx) {
			s.runAsync("Switching "+strings.ToUpper(scope)+" account to "+row.email, func() (string, error) {
				return "Switched account to " + row.email, accounts.SetActiveTarget(row.email, scope)
			})
		}
		if row.refBtn.Clicked(gtx) {
			s.runAsync("Refreshing "+row.email, func() (string, error) {
				_, err := accounts.RefreshAccount(row.email, true)
				return "Refreshed " + row.email, err
			})
		}
		if row.rmBtn.Clicked(gtx) {
			if s.armOrConsumeConfirm("addon-rm:"+row.email, "Click again within 4s to confirm removing "+row.email) {
				s.runAsync("Removing "+row.email, func() (string, error) {
					return "Removed " + row.email, accounts.Remove(row.email)
				})
			}
		}
	}
}
