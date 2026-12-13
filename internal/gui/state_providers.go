package gui

import (
	"strings"

	"gioui.org/layout"
	"gioui.org/widget"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

type bgRuleWidget struct {
	modeBtn  widget.Clickable
	accBtn   widget.Clickable
	modBtn   widget.Clickable
	saveBtn  widget.Clickable
	customIn widget.Editor
}

type bgRuleTarget struct {
	key          string
	defaultAccID string
}

type providerUIState struct {
	policy accounts.RouterPolicy

	paidFailBool widget.Bool
	bgRules      map[string]*bgRuleWidget
}

func parseBgRuleKey(key string) (bool, string) {
	if strings.HasPrefix(key, "account:") {
		return true, strings.ToLower(strings.TrimSpace(strings.TrimPrefix(key, "account:")))
	}
	return false, strings.ToLower(strings.TrimSpace(strings.TrimPrefix(key, "provider:")))
}

func (p *providerUIState) ensureRuleWidget(key string) *bgRuleWidget {
	if p.bgRules == nil {
		p.bgRules = map[string]*bgRuleWidget{}
	}
	if w, ok := p.bgRules[key]; ok {
		return w
	}
	w := &bgRuleWidget{}
	w.customIn.SingleLine = true
	w.customIn.SetText(p.ruleStored(key, "").ModelID)
	p.bgRules[key] = w
	return w
}

func (p *providerUIState) ruleStored(key, defaultAccID string) accounts.BackgroundProviderRule {
	isAcc, mapKey := parseBgRuleKey(key)
	var r accounts.BackgroundProviderRule
	var ok bool
	if isAcc {
		r, ok = p.policy.BackgroundModelRouting.ByAccount[mapKey]
	} else {
		r, ok = p.policy.BackgroundModelRouting.ByProvider[mapKey]
	}
	if !ok || r.Mode == "" || r.Mode == "inherit" {
		r.Mode = "google"
	}
	if r.Mode == "custom" && r.AccountID == "" && defaultAccID != "" {
		r.AccountID = defaultAccID
	}
	return r
}

func (p *providerUIState) syncAllRuleEditors() {
	for k, w := range p.bgRules {
		if strings.TrimSpace(w.customIn.Text()) == "" {
			w.customIn.SetText(p.ruleStored(k, "").ModelID)
		}
	}
}

func cloneRuleMap(src map[string]accounts.BackgroundProviderRule) map[string]accounts.BackgroundProviderRule {
	if len(src) == 0 {
		return map[string]accounts.BackgroundProviderRule{}
	}
	out := make(map[string]accounts.BackgroundProviderRule, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func (p *providerUIState) saveNamedRule(key string, rule accounts.BackgroundProviderRule) accounts.RouterPolicy {
	pol := p.policy
	pol.BackgroundModelRouting.ByProvider = cloneRuleMap(pol.BackgroundModelRouting.ByProvider)
	pol.BackgroundModelRouting.ByAccount = cloneRuleMap(pol.BackgroundModelRouting.ByAccount)
	isAcc, mapKey := parseBgRuleKey(key)
	if rule.Mode == "" || rule.Mode == "inherit" {
		rule.Mode = "google"
	}
	if isAcc {
		pol.BackgroundModelRouting.ByAccount[mapKey] = rule
	} else {
		pol.BackgroundModelRouting.ByProvider[mapKey] = rule
	}
	return pol
}

func (p *providerUIState) init() {
	p.policy = accounts.ReadRouterPolicy()
	p.paidFailBool.Value = p.policy.AllowPaidKeyFailover
	p.bgRules = map[string]*bgRuleWidget{}
	p.ensureRuleWidget("provider:codex_oauth")
	p.ensureRuleWidget("provider:gemini_api_key")
}

func (s *AppState) refreshProviderPolicy() {
	pol := accounts.ReadRouterPolicy()
	s.mu.Lock()
	s.prov.policy = pol
	s.prov.paidFailBool.Value = pol.AllowPaidKeyFailover
	s.prov.syncAllRuleEditors()
	s.mu.Unlock()
}

func (s *AppState) utilityAccountCandidates(mode string) []string {
	out := []string{""}
	for _, a := range s.accSnapshot.Accounts {
		if a.Email == "" {
			continue
		}
		if mode == "google" && a.Provider != "" && a.Provider != "google_oauth" {
			continue
		}
		out = append(out, a.Email)
	}
	return out
}

func (s *AppState) ruleModelCandidates(mode, accID string) []string {
	if mode == "google" {
		return []string{"", "gemini-2.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-4-hydrogen-sonar"}
	}
	for _, a := range s.accSnapshot.Accounts {
		if !strings.EqualFold(a.Email, accID) {
			continue
		}
		if a.Provider == "custom_endpoint" && len(a.DiscoveredModels) > 0 {
			var out []string
			for _, m := range a.DiscoveredModels {
				if m.ID != "" && m.Enabled {
					out = append(out, m.ID)
				}
			}
			if len(out) > 0 {
				return out
			}
		}
		if len(a.AvailableModels) > 0 {
			return a.AvailableModels
		}
		switch a.Provider {
		case "codex_oauth":
			return []string{"gpt-6-luna", "gpt-6.3-astra", "gpt-5.6-luna"}
		case "gemini_api_key":
			return []string{"gemini-2.5-flash-lite", "gemini-2.5-flash", "gemini-2.0-flash-lite"}
		case "google_oauth", "":
			return []string{"gemini-2.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"}
		}
	}
	return []string{"gemini-2.5-flash-lite", "gpt-6-luna", "gpt-6.3-astra"}
}

func (s *AppState) persistPolicyAndNotify(pol accounts.RouterPolicy, okMsg string) {
	s.mu.Lock()
	s.prov.policy = pol
	s.mu.Unlock()
	s.runAsync("Saving routing policy", func() (string, error) {
		if err := accounts.WriteRouterPolicy(pol); err != nil {
			return "", err
		}
		return okMsg, nil
	})
}

func (s *AppState) activeRuleTargets() []bgRuleTarget {
	targets := []bgRuleTarget{
		{key: "provider:codex_oauth"},
		{key: "provider:gemini_api_key"},
	}
	for _, a := range s.accSnapshot.Accounts {
		if a.Provider == "custom_endpoint" && a.Email != "" {
			targets = append(targets, bgRuleTarget{
				key:          "account:" + strings.ToLower(a.Email),
				defaultAccID: a.Email,
			})
		}
	}
	return targets
}

func (s *AppState) handleProviderEvents(gtx layout.Context) {
	p := &s.prov
	if p.paidFailBool.Update(gtx) {
		pol := p.policy
		pol.AllowPaidKeyFailover = p.paidFailBool.Value
		msg := "Paid API keys excluded from free failover"
		if pol.AllowPaidKeyFailover {
			msg = "Failover now allowed across paid/metered API keys"
		}
		s.persistPolicyAndNotify(pol, msg)
	}
	modes := []string{"google", "custom", "active"}
	for _, tgt := range s.activeRuleTargets() {
		w := p.ensureRuleWidget(tgt.key)
		isAcc, mapKey := parseBgRuleKey(tgt.key)
		if w.modeBtn.Clicked(gtx) {
			cur := p.ruleStored(tgt.key, tgt.defaultAccID)
			nextMode := modes[0]
			for i, m := range modes {
				if m == cur.Mode {
					nextMode = modes[(i+1)%len(modes)]
					break
				}
			}
			cur.Mode = nextMode
			cur.ModelID = strings.TrimSpace(w.customIn.Text())
			if nextMode == "custom" {
				if isAcc && cur.AccountID == "" && tgt.defaultAccID != "" {
					cur.AccountID = tgt.defaultAccID
				}
				if cur.ModelID == "" {
					if cands := s.ruleModelCandidates("custom", cur.AccountID); len(cands) > 0 {
						cur.ModelID = cands[0]
						w.customIn.SetText(cur.ModelID)
					}
				}
			} else if nextMode == "google" {
				if !strings.HasPrefix(strings.ToLower(cur.ModelID), "gemini-") {
					cur.ModelID = ""
					w.customIn.SetText("")
				}
				googleCands := s.utilityAccountCandidates("google")
				validG := false
				for _, gc := range googleCands {
					if gc != "" && strings.EqualFold(gc, cur.AccountID) {
						validG = true
						break
					}
				}
				if !validG {
					cur.AccountID = ""
				}
			}
			s.persistPolicyAndNotify(p.saveNamedRule(tgt.key, cur), "Title utility ("+mapKey+"): "+nextMode)
		}
		if w.accBtn.Clicked(gtx) {
			cur := p.ruleStored(tgt.key, tgt.defaultAccID)
			cands := s.utilityAccountCandidates(cur.Mode)
			nextAcc := cands[0]
			for i, em := range cands {
				if strings.EqualFold(em, cur.AccountID) {
					nextAcc = cands[(i+1)%len(cands)]
					break
				}
			}
			cur.AccountID = nextAcc
			cur.ModelID = strings.TrimSpace(w.customIn.Text())
			if cur.Mode == "custom" {
				mCands := s.ruleModelCandidates("custom", cur.AccountID)
				if len(mCands) > 0 && cur.ModelID == "" {
					cur.ModelID = mCands[0]
					w.customIn.SetText(cur.ModelID)
				}
			}
			lbl := nextAcc
			if lbl == "" {
				lbl = "Auto"
			}
			s.persistPolicyAndNotify(p.saveNamedRule(tgt.key, cur), "Title utility account ("+mapKey+"): "+lbl)
		}
		if w.modBtn.Clicked(gtx) {
			cur := p.ruleStored(tgt.key, tgt.defaultAccID)
			mCands := s.ruleModelCandidates(cur.Mode, cur.AccountID)
			if len(mCands) > 0 {
				curModel := strings.TrimSpace(w.customIn.Text())
				nextModel := mCands[0]
				for i, mid := range mCands {
					if mid == curModel {
						nextModel = mCands[(i+1)%len(mCands)]
						break
					}
				}
				cur.ModelID = nextModel
				w.customIn.SetText(nextModel)
				lbl := nextModel
				if lbl == "" {
					lbl = "Auto (gemini-2.5-flash-lite)"
				}
				s.persistPolicyAndNotify(p.saveNamedRule(tgt.key, cur), "Title utility model ("+mapKey+"): "+lbl)
			}
		}
		if w.saveBtn.Clicked(gtx) {
			cur := p.ruleStored(tgt.key, tgt.defaultAccID)
			cur.ModelID = strings.TrimSpace(w.customIn.Text())
			s.persistPolicyAndNotify(p.saveNamedRule(tgt.key, cur), "Saved title utility rule ("+mapKey+")")
		}
	}
}
