package gui

import (
	"context"
	"fmt"
	"strings"
	"time"

	"gioui.org/layout"
	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func (a *addonUIState) cmResetDraft() {
	a.cmManualOpen = false
	a.cmFilterMode = 0
	a.cmStatusMsg = ""
	a.cmStatusErr = false
	a.cmActivateBool.Value = true
	a.cmLabelIn.SetText("")
	a.cmKeyIn.SetText("")
	a.cmSearchIn.SetText("")
	a.cmManualIn.SetText("")
	a.cmDiscovered = nil
	if len(a.presets) > 0 {
		a.cmURLIn.SetText(a.presets[a.presetIdx].DefaultURL)
	}
}

func (a *addonUIState) cmFilteredRows() []*cmDiscModelRow {
	q := strings.ToLower(strings.TrimSpace(a.cmSearchIn.Text()))
	out := make([]*cmDiscModelRow, 0, len(a.cmDiscovered))
	for _, r := range a.cmDiscovered {
		if a.cmFilterMode == 1 && !r.toggle.Value {
			continue
		}
		if a.cmFilterMode == 2 && r.toggle.Value {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(r.model.ID+" "+r.model.DisplayName), q) {
			continue
		}
		out = append(out, r)
	}
	return out
}

func cmInlineFilteredRows(row *cmEndpointRowBtns) []*cmDiscModelRow {
	q := strings.ToLower(strings.TrimSpace(row.searchIn.Text()))
	out := make([]*cmDiscModelRow, 0, len(row.modelChecks))
	for _, mc := range row.modelChecks {
		if row.filterMode == 1 && !mc.toggle.Value {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(mc.model.ID+" "+mc.model.DisplayName), q) {
			continue
		}
		out = append(out, mc)
	}
	return out
}

func cmEndpointModelsSlice(checks []*cmDiscModelRow) []accounts.DiscoveredModel {
	out := make([]accounts.DiscoveredModel, 0, len(checks))
	for _, mc := range checks {
		m := mc.model
		m.Enabled = mc.toggle.Value
		out = append(out, m)
	}
	return out
}

func (s *AppState) handleCustomModelEvents(gtx layout.Context) {
	a := &s.addons
	if a.cmPresetBtn.Clicked(gtx) && len(a.presets) > 0 {
		a.presetIdx = (a.presetIdx + 1) % len(a.presets)
		pr := a.presets[a.presetIdx]
		if pr.DefaultURL != "" || strings.TrimSpace(a.cmURLIn.Text()) == "" {
			a.cmURLIn.SetText(pr.DefaultURL)
		}
		for i, f := range cmFormats {
			if f == pr.APIFormat {
				a.formatIdx = i
			}
		}
	}
	if a.cmFormatBtn.Clicked(gtx) {
		a.formatIdx = (a.formatIdx + 1) % len(cmFormats)
	}
	if a.cmNewBtn.Clicked(gtx) {
		a.cmResetDraft()
	}
	if a.cmManualToggle.Clicked(gtx) {
		a.cmManualOpen = !a.cmManualOpen
	}
	if a.cmFilterBtn.Clicked(gtx) {
		a.cmFilterMode = (a.cmFilterMode + 1) % 3
	}
	a.cmActivateBool.Update(gtx)

	if a.cmLoadBtn.Clicked(gtx) {
		presetID := "custom"
		if len(a.presets) > 0 && a.presetIdx >= 0 && a.presetIdx < len(a.presets) {
			presetID = a.presets[a.presetIdx].ID
		}
		in := accounts.CustomEndpointInput{
			Provider:  presetID,
			APIFormat: cmFormats[a.formatIdx],
			APIURL:    strings.TrimSpace(a.cmURLIn.Text()),
			APIKey:    strings.TrimSpace(a.cmKeyIn.Text()),
		}
		a.cmDiscoverSeq++
		reqSeq := a.cmDiscoverSeq
		s.runAsync("Loading models from URL", func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			found, err := accounts.DiscoverEndpointModels(ctx, in)
			if err != nil {
				s.postUI(func() {
					if a.cmDiscoverSeq == reqSeq {
						a.cmManualOpen = true
						a.cmStatusMsg = fmt.Sprintf("%v — verify URL/Key above or add model IDs manually below.", err)
						a.cmStatusErr = true
					}
				})
				return "", err
			}
			s.postUI(func() {
				if a.cmDiscoverSeq != reqSeq {
					s.setToast("info", "Discarded stale discovery result", "", false)
					return
				}
				prevEnabled := map[string]bool{}
				manualKeep := make([]*cmDiscModelRow, 0)
				seenFound := map[string]bool{}
				for _, m := range found {
					seenFound[strings.ToLower(m.ID)] = true
				}
				for _, old := range a.cmDiscovered {
					low := strings.ToLower(old.model.ID)
					prevEnabled[low] = old.toggle.Value
					if old.model.Manual && !seenFound[low] {
						manualKeep = append(manualKeep, old)
					}
				}
				next := make([]*cmDiscModelRow, 0, len(found)+len(manualKeep))
				next = append(next, manualKeep...)
				keptCount := 0
				for _, m := range found {
					en := true
					if prev, ok := prevEnabled[strings.ToLower(m.ID)]; ok {
						en = prev
						keptCount++
					}
					m.Enabled = en
					next = append(next, &cmDiscModelRow{model: m, toggle: widget.Bool{Value: en}})
				}
				a.cmDiscovered = next
				a.cmManualOpen = true
				resMsg := fmt.Sprintf("Loaded %d model(s) from URL", len(found))
				if keptCount > 0 {
					resMsg = fmt.Sprintf("Loaded %d model(s) (preserved %d existing selections)", len(found), keptCount)
				}
				a.cmStatusMsg = resMsg
				a.cmStatusErr = false
				s.cliOutput = resMsg
				s.setToastLocked("success", resMsg, "", false)
			})
			return asyncToastHandled, nil
		})
	}

	filtered := a.cmFilteredRows()
	if a.cmSelAllBtn.Clicked(gtx) {
		for _, r := range filtered {
			r.model.Enabled = true
			r.toggle.Value = true
		}
	}
	if a.cmClrAllBtn.Clicked(gtx) {
		for _, r := range filtered {
			r.model.Enabled = false
			r.toggle.Value = false
		}
	}
	removedIdx := -1
	for i, r := range a.cmDiscovered {
		if r.toggle.Update(gtx) {
			r.model.Enabled = r.toggle.Value
		}
		if r.rmBtn.Clicked(gtx) {
			removedIdx = i
		}
	}
	if removedIdx >= 0 {
		a.cmDiscovered = append(a.cmDiscovered[:removedIdx], a.cmDiscovered[removedIdx+1:]...)
	}

	if a.cmManualAdd.Clicked(gtx) {
		if slug := strings.TrimSpace(a.cmManualIn.Text()); slug == "" {
			s.setToast("warning", "Enter a model ID first", "", false)
		} else {
			foundExisting := false
			for _, r := range a.cmDiscovered {
				if strings.EqualFold(r.model.ID, slug) {
					r.model.Enabled = true
					r.toggle.Value = true
					foundExisting = true
					break
				}
			}
			if !foundExisting {
				a.cmDiscovered = append([]*cmDiscModelRow{{
					model:  accounts.DiscoveredModel{ID: slug, DisplayName: slug, ContextWindow: 128000, SupportsVision: true, Enabled: true, Manual: true},
					toggle: widget.Bool{Value: true},
				}}, a.cmDiscovered...)
			} else {
				for _, r := range a.cmDiscovered {
					if strings.EqualFold(r.model.ID, slug) {
						r.model.Manual = true
						break
					}
				}
			}
			a.cmManualIn.SetText("")
		}
	}

	if a.cmSaveBtn.Clicked(gtx) {
		mods := cmEndpointModelsSlice(a.cmDiscovered)
		if strings.TrimSpace(a.cmURLIn.Text()) == "" {
			s.setBanner("", "Enter endpoint URL first", false)
			return
		}
		if len(mods) == 0 {
			s.setBanner("", "Load or add at least 1 model before saving", false)
			return
		}
		enabledCnt := 0
		for _, m := range mods {
			if m.Enabled {
				enabledCnt++
			}
		}
		if enabledCnt == 0 {
			s.setBanner("", "Enable at least 1 model before saving", false)
			return
		}
		presetID := "custom"
		if len(a.presets) > 0 && a.presetIdx >= 0 && a.presetIdx < len(a.presets) {
			presetID = a.presets[a.presetIdx].ID
		}
		in := accounts.CustomEndpointInput{
			Label:            strings.TrimSpace(a.cmLabelIn.Text()),
			Provider:         presetID,
			APIFormat:        cmFormats[a.formatIdx],
			APIURL:           strings.TrimSpace(a.cmURLIn.Text()),
			APIKey:           strings.TrimSpace(a.cmKeyIn.Text()),
			Activate:         a.cmActivateBool.Value,
			DiscoveredModels: mods,
		}
		scope := "both"
		if !s.accSnapshot.SharedAppIde {
			scope = s.activeTarget
		}
		s.runAsync("Saving Custom Endpoint account", func() (string, error) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			acc, err := accounts.SaveCustomEndpoint(ctx, in)
			if err != nil {
				return "", err
			}
			if in.Activate && acc.Email != "" && scope != "both" {
				_ = accounts.SetActiveTarget(acc.Email, scope)
			}
			s.postUI(func() {
				a.cmResetDraft()
			})
			return fmt.Sprintf("Saved Custom Account %s (%d models)", acc.Label, acc.ModelCount), nil
		})
	}

	accByEmail := map[string]accounts.Account{}
	for _, acc := range s.accSnapshot.Accounts {
		if acc.Provider == "custom_endpoint" {
			accByEmail[acc.Email] = acc
		}
	}
	scope := "both"
	if !s.accSnapshot.SharedAppIde {
		scope = s.activeTarget
	}
	isScopeActive := func(snap accounts.Snapshot, email string) bool {
		active := snap.ActiveDefault
		if !snap.SharedAppIde {
			if scope == "ide" && snap.ActiveIde != "" {
				active = snap.ActiveIde
			} else if scope == "app" && snap.ActiveApp != "" {
				active = snap.ActiveApp
			}
		}
		return strings.EqualFold(email, active)
	}
	for _, ep := range a.cmEndpoints {
		row := ep
		if row.useBtn.Clicked(gtx) {
			s.runAsync("Activating "+row.email+" on "+strings.ToUpper(scope), func() (string, error) {
				return "Switched account to " + row.email, accounts.SetActiveTarget(row.email, scope)
			})
		}
		if row.editBtn.Clicked(gtx) {
			if a.cmEditingID == row.email {
				a.cmCloseInlineEdit()
			} else if acc, ok := accByEmail[row.email]; ok {
				row.statusMsg = ""
				a.cmOpenInlineEdit(acc, isScopeActive(s.accSnapshot, acc.Email))
			}
		}
		if row.manageBtn.Clicked(gtx) {
			if a.cmManagingID == row.email {
				a.cmManagingID = ""
			} else {
				a.cmManagingID = row.email
			}
		}
		if row.reloadBtn.Clicked(gtx) {
			if a.cmReloadSeq == nil {
				a.cmReloadSeq = map[string]uint64{}
			}
			a.cmReloadSeq[row.email]++
			rSeq := a.cmReloadSeq[row.email]
			row.statusMsg = ""
			targetAcc := accByEmail[row.email]
			s.runAsync("Reloading models for "+row.email, func() (string, error) {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				mods, err := accounts.DiscoverEndpointModels(ctx, accounts.CustomEndpointInput{
					ID:                targetAcc.Email,
					Provider:          targetAcc.ProviderPreset,
					APIFormat:         targetAcc.APIFormat,
					APIURL:            targetAcc.APIURL,
					AllowUnauthorized: targetAcc.AllowUnauthorized,
				})
				if err != nil {
					s.postUI(func() {
						if a.cmReloadSeq[targetAcc.Email] == rSeq {
							for _, ep := range a.cmEndpoints {
								if ep.email == targetAcc.Email {
									ep.statusMsg = fmt.Sprintf("Reload failed (%v) — click Edit in this row and retry.", err)
									break
								}
							}
						}
					})
					return "", err
				}
				type reloadRes struct {
					stale  bool
					merged []accounts.DiscoveredModel
					added  int
					label  string
				}
				ch := make(chan reloadRes, 1)
				s.postUI(func() {
					if a.cmReloadSeq[targetAcc.Email] != rSeq {
						s.setToast("info", "Discarded stale model reload", "", false)
						ch <- reloadRes{stale: true}
						return
					}
					baseMods := targetAcc.DiscoveredModels
					lbl := targetAcc.Label
					for _, acc := range s.accSnapshot.Accounts {
						if acc.Email == targetAcc.Email {
							baseMods = acc.DiscoveredModels
							if acc.Label != "" {
								lbl = acc.Label
							}
							break
						}
					}
					merged := mergeInlineDiscoveredModels(baseMods, mods)
					addedNew := len(merged) - len(baseMods)
					if addedNew < 0 {
						addedNew = 0
					}
					ch <- reloadRes{merged: merged, added: addedNew, label: lbl}
				})
				select {
				case res := <-ch:
					if res.stale {
						return asyncToastHandled, nil
					}
					if err := accounts.SaveCustomEndpointModels(targetAcc.Email, res.merged); err != nil {
						return "", err
					}
					return fmt.Sprintf("Reloaded %d models for %s (%d new)", len(res.merged), res.label, res.added), nil
				case <-ctx.Done():
					return "", ctx.Err()
				}
			})
		}
		if row.delBtn.Clicked(gtx) {
			if a.cmDelConfirmID == row.email {
				a.cmDelConfirmID = ""
			} else {
				a.cmDelConfirmID = row.email
			}
		}
		s.handleCustomEndpointInlineEvents(gtx, row, accByEmail[row.email], scope, isScopeActive(s.accSnapshot, row.email))
		if row.filterBtn.Clicked(gtx) {
			row.filterMode = (row.filterMode + 1) % 2
		}
		inlineFiltered := cmInlineFilteredRows(row)
		setInlineEnabled := func(en bool, verb string) {
			for _, mc := range inlineFiltered {
				mc.model.Enabled = en
				mc.toggle.Value = en
			}
			mods, em := cmEndpointModelsSlice(row.modelChecks), row.email
			s.runAsync("Updating models on "+em, func() (string, error) {
				return fmt.Sprintf("%s %d shown model(s) on %s", verb, len(inlineFiltered), em), accounts.SaveCustomEndpointModels(em, mods)
			})
		}
		if row.selAllBtn.Clicked(gtx) {
			setInlineEnabled(true, "Enabled")
		}
		if row.clrAllBtn.Clicked(gtx) {
			setInlineEnabled(false, "Disabled")
		}
		if row.manualAdd.Clicked(gtx) {
			if slug := strings.TrimSpace(row.manualIn.Text()); slug == "" {
				s.setToast("warning", "Enter a model ID first", "", false)
			} else {
				found := false
				for _, mc := range row.modelChecks {
					if strings.EqualFold(mc.model.ID, slug) {
						mc.model.Enabled, mc.model.Manual, mc.toggle.Value, found = true, true, true, true
						break
					}
				}
				if !found {
					row.modelChecks = append([]*cmDiscModelRow{{
						model:  accounts.DiscoveredModel{ID: slug, DisplayName: slug, ContextWindow: 128000, SupportsVision: true, Enabled: true, Manual: true},
						toggle: widget.Bool{Value: true},
					}}, row.modelChecks...)
				}
				row.manualIn.SetText("")
				mods, em := cmEndpointModelsSlice(row.modelChecks), row.email
				s.runAsync("Adding model "+slug, func() (string, error) {
					return fmt.Sprintf("Added %s on %s", slug, em), accounts.SaveCustomEndpointModels(em, mods)
				})
			}
		}
		for _, mc := range row.modelChecks {
			mRow := mc
			if mRow.toggle.Update(gtx) {
				val := mRow.toggle.Value
				mRow.model.Enabled = val
				mID := mRow.model.ID
				em := row.email
				s.runAsync("Updating model "+mID, func() (string, error) {
					return fmt.Sprintf("Updated %s on %s", mID, em), accounts.ToggleCustomEndpointModel(em, mID, val)
				})
			}
		}
	}
}
