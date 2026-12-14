package usage

import "sort"

func addStepToTurnBreakdown(vt *ScannedTurn, dispModel string, inp, cr, out, think int, cost, save float64) {
	if vt == nil {
		return
	}
	vt.Steps++
	m := dispModel
	if m == "" {
		m = "unknown"
	}
	for i := range vt.ModelBreakdown {
		if vt.ModelBreakdown[i].Model == m {
			b := &vt.ModelBreakdown[i]
			b.Steps++
			b.InputTokens += inp
			b.CacheReadTokens += cr
			b.OutputTokens += out
			b.ThoughtsTokens += think
			b.CostUSD += cost
			b.SavingsUSD += save
			return
		}
	}
	vt.ModelBreakdown = append(vt.ModelBreakdown, TurnModelBreakdown{
		Model:           m,
		Steps:           1,
		InputTokens:     inp,
		CacheReadTokens: cr,
		OutputTokens:    out,
		ThoughtsTokens:  think,
		CostUSD:         cost,
		SavingsUSD:      save,
	})
}

func finalizeTurnBreakdowns(turns []ScannedTurn) {
	var runningCost float64
	for i := range turns {
		runningCost += turns[i].CostUSD
		turns[i].CumulativeCostUSD = runningCost
		if len(turns[i].ModelBreakdown) > 1 {
			sort.SliceStable(turns[i].ModelBreakdown, func(a, b int) bool {
				if turns[i].ModelBreakdown[a].CostUSD != turns[i].ModelBreakdown[b].CostUSD {
					return turns[i].ModelBreakdown[a].CostUSD > turns[i].ModelBreakdown[b].CostUSD
				}
				tokA := turns[i].ModelBreakdown[a].InputTokens + turns[i].ModelBreakdown[a].CacheReadTokens + turns[i].ModelBreakdown[a].OutputTokens
				tokB := turns[i].ModelBreakdown[b].InputTokens + turns[i].ModelBreakdown[b].CacheReadTokens + turns[i].ModelBreakdown[b].OutputTokens
				return tokA > tokB
			})
		}
	}
}
