package usage

import (
	"sort"
	"strings"
)

// SessionAccountSummary aggregates token usage, cost, speed, and model mix for one account in a session.
type SessionAccountSummary struct {
	Email           string   `json:"email"`
	DisplayEmail    string   `json:"displayEmail"`
	Provider        string   `json:"provider"`
	Turns           int      `json:"turns"`
	Steps           int      `json:"steps"`
	InputTokens     int      `json:"inputTokens"`
	CacheReadTokens int      `json:"cacheReadTokens"`
	OutputTokens    int      `json:"outputTokens"`
	ThoughtsTokens  int      `json:"thoughtsTokens"`
	TotalTokens     int      `json:"totalTokens"`
	CacheHitPct     float64  `json:"cacheHitPct"`
	CostUSD         float64  `json:"costUsd"`
	SavingsUSD      float64  `json:"savingsUsd"`
	DecodeTokPerSec float64  `json:"decodeTokPerSec"`
	Models          []string `json:"models"`
}

// SessionModelSummary aggregates token usage, cost, and speed per model (including Orchestrator sub-models) in a session.
type SessionModelSummary struct {
	Model           string   `json:"model"`
	Turns           int      `json:"turns"`
	Steps           int      `json:"steps"`
	InputTokens     int      `json:"inputTokens"`
	CacheReadTokens int      `json:"cacheReadTokens"`
	OutputTokens    int      `json:"outputTokens"`
	ThoughtsTokens  int      `json:"thoughtsTokens"`
	TotalTokens     int      `json:"totalTokens"`
	CacheHitPct     float64  `json:"cacheHitPct"`
	CostUSD         float64  `json:"costUsd"`
	SavingsUSD      float64  `json:"savingsUsd"`
	DecodeTokPerSec float64  `json:"decodeTokPerSec"`
	Accounts        []string `json:"accounts,omitempty"`
}

// SubagentRollup summarizes subagent spend/tokens alongside combined totals for the parent chat.
type SubagentRollup struct {
	Count       int     `json:"count"`
	Turns       int     `json:"turns"`
	TotalTokens int     `json:"totalTokens"`
	CostUSD     float64 `json:"costUsd"`
}

// SessionBreakdownResult contains canonical per-account, per-model, and subagent rollups shared by ActiveCascade and AuditSessionDetail.
type SessionBreakdownResult struct {
	Accounts        []SessionAccountSummary
	Models          []SessionModelSummary
	SubagentRollup  SubagentRollup
	TotalTokens     int
	CombinedTokens  int
	CombinedCostUSD float64
}

func resolveSessionAccountMeta(metaMap map[string]AccountMeta, accEm string) (normEmail, displayEmail, provider string) {
	trimmed := strings.TrimSpace(accEm)
	if trimmed == "" || strings.EqualFold(trimmed, "unbound") {
		return "unbound", "Unattributed (Legacy)", "google_oauth"
	}
	m := lookupAccountMeta(metaMap, trimmed)
	disp := strings.TrimSpace(m.DisplayEmail)
	if disp == "" {
		disp = trimmed
	}
	prov := strings.TrimSpace(m.Provider)
	if prov == "" {
		prov = inferProvider(nil, trimmed)
	}
	return trimmed, disp, prov
}

type accAccum struct {
	summary  SessionAccountSummary
	tpsNum   float64
	tpsDen   float64
	modelSet map[string]bool
}

type modAccum struct {
	summary    SessionModelSummary
	tpsNum     float64
	tpsDen     float64
	accountSet map[string]bool
}

func sortedMapKeys(m map[string]bool) []string {
	if len(m) == 0 {
		return []string{}
	}
	out := make([]string, 0, len(m))
	for k := range m {
		if k != "" {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

// BuildSessionBreakdowns computes canonical per-account, per-model (including Orchestrator sub-model splits),
// and subagent rollups for a single session. When per-step ScannedBuckets exist, token/cost attribution uses
// them directly so multi-account switches within the same turn are never overwritten.
func BuildSessionBreakdowns(
	turns []ScannedTurn,
	buckets []ScannedBucket,
	fallbackAccount string,
	fallbackModel string,
	metaMap map[string]AccountMeta,
	memTurns []TurnRecord,
	subagents []SubagentStat,
) SessionBreakdownResult {
	accMap := map[string]*accAccum{}
	modMap := map[string]*modAccum{}

	addAcc := func(rawEmail string) *accAccum {
		em, disp, prov := resolveSessionAccountMeta(metaMap, rawEmail)
		key := strings.ToLower(em)
		aa := accMap[key]
		if aa == nil {
			aa = &accAccum{
				summary:  SessionAccountSummary{Email: em, DisplayEmail: disp, Provider: prov},
				modelSet: map[string]bool{},
			}
			accMap[key] = aa
		}
		return aa
	}

	addMod := func(rawModel string) *modAccum {
		disp := DisplayModelName(rawModel)
		if disp == "" {
			disp = DisplayModelName(fallbackModel)
		}
		if disp == "" {
			disp = "unknown"
		}
		mm := modMap[disp]
		if mm == nil {
			mm = &modAccum{
				summary:    SessionModelSummary{Model: disp},
				accountSet: map[string]bool{},
			}
			modMap[disp] = mm
		}
		return mm
	}

	var mainIn, mainCache, mainOut int
	var mainCost float64

	if len(buckets) > 0 {
		for _, b := range buckets {
			rawAcc := strings.TrimSpace(b.AccountEmail)
			if rawAcc == "" {
				rawAcc = fallbackAccount
			}
			steps := b.Turns
			if steps <= 0 {
				steps = 1
			}
			aa := addAcc(rawAcc)
			aa.summary.Steps += steps
			aa.summary.InputTokens += b.Inp
			aa.summary.CacheReadTokens += b.Cache
			aa.summary.OutputTokens += b.Out
			aa.summary.ThoughtsTokens += b.Think
			aa.summary.CostUSD += b.Cost
			aa.summary.SavingsUSD += b.Save

			mm := addMod(b.Model)
			mm.summary.Steps += steps
			mm.summary.InputTokens += b.Inp
			mm.summary.CacheReadTokens += b.Cache
			mm.summary.OutputTokens += b.Out
			mm.summary.ThoughtsTokens += b.Think
			mm.summary.CostUSD += b.Cost
			mm.summary.SavingsUSD += b.Save

			aa.modelSet[mm.summary.Model] = true
			mm.accountSet[aa.summary.DisplayEmail] = true

			mainIn += b.Inp
			mainCache += b.Cache
			mainOut += b.Out
			mainCost += b.Cost
		}
		// Attach user-turn counts and weighted decode speed from turns without overwriting bucket token totals.
		for _, t := range turns {
			rawAcc := strings.TrimSpace(t.AccountEmail)
			if rawAcc == "" {
				rawAcc = fallbackAccount
			}
			em, _, _ := resolveSessionAccountMeta(metaMap, rawAcc)
			if aa := accMap[strings.ToLower(em)]; aa != nil {
				aa.summary.Turns++
				if t.TokPerSec > 0 && t.OutputTokens > 0 {
					aa.tpsNum += t.TokPerSec * float64(t.OutputTokens)
					aa.tpsDen += float64(t.OutputTokens)
				}
			}
			if len(t.ModelBreakdown) > 0 {
				seenInTurn := map[string]bool{}
				for _, mb := range t.ModelBreakdown {
					disp := DisplayModelName(mb.Model)
					if mm := modMap[disp]; mm != nil && !seenInTurn[disp] {
						mm.summary.Turns++
						seenInTurn[disp] = true
						if len(t.ModelBreakdown) == 1 && t.TokPerSec > 0 && mb.OutputTokens > 0 {
							mm.tpsNum += t.TokPerSec * float64(mb.OutputTokens)
							mm.tpsDen += float64(mb.OutputTokens)
						}
					}
				}
			} else {
				disp := DisplayModelName(t.Model)
				if mm := modMap[disp]; mm != nil {
					mm.summary.Turns++
					if t.TokPerSec > 0 && t.OutputTokens > 0 {
						mm.tpsNum += t.TokPerSec * float64(t.OutputTokens)
						mm.tpsDen += float64(t.OutputTokens)
					}
				}
			}
		}
		// Keep Turns as distinct user-turn count (0 when only used as mid-turn sub-steps), while Steps holds exact API step count.
	} else if len(turns) > 0 {
		for _, t := range turns {
			rawAcc := strings.TrimSpace(t.AccountEmail)
			if rawAcc == "" {
				rawAcc = fallbackAccount
			}
			steps := t.Steps
			if steps <= 0 {
				steps = 1
			}
			aa := addAcc(rawAcc)
			aa.summary.Turns++
			aa.summary.Steps += steps
			aa.summary.InputTokens += t.InputTokens
			aa.summary.CacheReadTokens += t.CacheReadTokens
			aa.summary.OutputTokens += t.OutputTokens
			aa.summary.ThoughtsTokens += t.ThoughtsTokens
			aa.summary.CostUSD += t.CostUSD
			aa.summary.SavingsUSD += t.SavingsUSD
			if t.TokPerSec > 0 && t.OutputTokens > 0 {
				aa.tpsNum += t.TokPerSec * float64(t.OutputTokens)
				aa.tpsDen += float64(t.OutputTokens)
			}

			mainIn += t.InputTokens
			mainCache += t.CacheReadTokens
			mainOut += t.OutputTokens
			mainCost += t.CostUSD

			if len(t.ModelBreakdown) > 0 {
				seenInTurn := map[string]bool{}
				for _, mb := range t.ModelBreakdown {
					mm := addMod(mb.Model)
					if !seenInTurn[mm.summary.Model] {
						mm.summary.Turns++
						seenInTurn[mm.summary.Model] = true
					}
					mbSteps := mb.Steps
					if mbSteps <= 0 {
						mbSteps = 1
					}
					mm.summary.Steps += mbSteps
					mm.summary.InputTokens += mb.InputTokens
					mm.summary.CacheReadTokens += mb.CacheReadTokens
					mm.summary.OutputTokens += mb.OutputTokens
					mm.summary.ThoughtsTokens += mb.ThoughtsTokens
					mm.summary.CostUSD += mb.CostUSD
					mm.summary.SavingsUSD += mb.SavingsUSD
					if len(t.ModelBreakdown) == 1 && t.TokPerSec > 0 && mb.OutputTokens > 0 {
						mm.tpsNum += t.TokPerSec * float64(mb.OutputTokens)
						mm.tpsDen += float64(mb.OutputTokens)
					}
					aa.modelSet[mm.summary.Model] = true
					mm.accountSet[aa.summary.DisplayEmail] = true
				}
			} else {
				mm := addMod(t.Model)
				mm.summary.Turns++
				mm.summary.Steps += steps
				mm.summary.InputTokens += t.InputTokens
				mm.summary.CacheReadTokens += t.CacheReadTokens
				mm.summary.OutputTokens += t.OutputTokens
				mm.summary.ThoughtsTokens += t.ThoughtsTokens
				mm.summary.CostUSD += t.CostUSD
				mm.summary.SavingsUSD += t.SavingsUSD
				if t.TokPerSec > 0 && t.OutputTokens > 0 {
					mm.tpsNum += t.TokPerSec * float64(t.OutputTokens)
					mm.tpsDen += float64(t.OutputTokens)
				}
				aa.modelSet[mm.summary.Model] = true
				mm.accountSet[aa.summary.DisplayEmail] = true
			}
		}
	} else {
		for _, mt := range memTurns {
			rawAcc := strings.TrimSpace(mt.Account)
			if rawAcc == "" {
				rawAcc = fallbackAccount
			}
			aa := addAcc(rawAcc)
			aa.summary.Turns++
			aa.summary.Steps++
			aa.summary.InputTokens += mt.PromptTok
			aa.summary.CacheReadTokens += mt.CachedTok
			aa.summary.OutputTokens += mt.OutputTok
			aa.summary.CostUSD += mt.CostUSD
			if mt.TokPerSec > 0 && mt.OutputTok > 0 {
				aa.tpsNum += mt.TokPerSec * float64(mt.OutputTok)
				aa.tpsDen += float64(mt.OutputTok)
			}

			mm := addMod(mt.Model)
			mm.summary.Turns++
			mm.summary.Steps++
			mm.summary.InputTokens += mt.PromptTok
			mm.summary.CacheReadTokens += mt.CachedTok
			mm.summary.OutputTokens += mt.OutputTok
			mm.summary.CostUSD += mt.CostUSD
			if mt.TokPerSec > 0 && mt.OutputTok > 0 {
				mm.tpsNum += mt.TokPerSec * float64(mt.OutputTok)
				mm.tpsDen += float64(mt.OutputTok)
			}
			aa.modelSet[mm.summary.Model] = true
			mm.accountSet[aa.summary.DisplayEmail] = true

			mainIn += mt.PromptTok
			mainCache += mt.CachedTok
			mainOut += mt.OutputTok
			mainCost += mt.CostUSD
		}
	}

	accounts := make([]SessionAccountSummary, 0, len(accMap))
	for _, aa := range accMap {
		pt := aa.summary.InputTokens + aa.summary.CacheReadTokens
		aa.summary.TotalTokens = pt + aa.summary.OutputTokens
		if pt > 0 {
			aa.summary.CacheHitPct = round1(float64(aa.summary.CacheReadTokens) * 100.0 / float64(pt))
		}
		if aa.tpsDen > 0 {
			aa.summary.DecodeTokPerSec = round1(aa.tpsNum / aa.tpsDen)
		}
		aa.summary.CostUSD = round6(aa.summary.CostUSD)
		aa.summary.SavingsUSD = round6(aa.summary.SavingsUSD)
		aa.summary.Models = sortedMapKeys(aa.modelSet)
		accounts = append(accounts, aa.summary)
	}
	sort.Slice(accounts, func(i, j int) bool {
		if accounts[i].TotalTokens != accounts[j].TotalTokens {
			return accounts[i].TotalTokens > accounts[j].TotalTokens
		}
		if accounts[i].CostUSD != accounts[j].CostUSD {
			return accounts[i].CostUSD > accounts[j].CostUSD
		}
		return accounts[i].Email < accounts[j].Email
	})

	models := make([]SessionModelSummary, 0, len(modMap))
	for _, mm := range modMap {
		pt := mm.summary.InputTokens + mm.summary.CacheReadTokens
		mm.summary.TotalTokens = pt + mm.summary.OutputTokens
		if pt > 0 {
			mm.summary.CacheHitPct = round1(float64(mm.summary.CacheReadTokens) * 100.0 / float64(pt))
		}
		if mm.tpsDen > 0 {
			mm.summary.DecodeTokPerSec = round1(mm.tpsNum / mm.tpsDen)
		}
		mm.summary.CostUSD = round6(mm.summary.CostUSD)
		mm.summary.SavingsUSD = round6(mm.summary.SavingsUSD)
		mm.summary.Accounts = sortedMapKeys(mm.accountSet)
		models = append(models, mm.summary)
	}
	sort.Slice(models, func(i, j int) bool {
		if models[i].TotalTokens != models[j].TotalTokens {
			return models[i].TotalTokens > models[j].TotalTokens
		}
		if models[i].CostUSD != models[j].CostUSD {
			return models[i].CostUSD > models[j].CostUSD
		}
		return models[i].Model < models[j].Model
	})

	var subRoll SubagentRollup
	subRoll.Count = len(subagents)
	for _, sa := range subagents {
		subRoll.Turns += sa.Turns
		subRoll.TotalTokens += sa.Tokens
		subRoll.CostUSD += sa.CostUSD
	}
	subRoll.CostUSD = round6(subRoll.CostUSD)

	mainTotal := mainIn + mainCache + mainOut
	return SessionBreakdownResult{
		Accounts:        accounts,
		Models:          models,
		SubagentRollup:  subRoll,
		TotalTokens:     mainTotal,
		CombinedTokens:  mainTotal + subRoll.TotalTokens,
		CombinedCostUSD: round6(mainCost + subRoll.CostUSD),
	}
}
