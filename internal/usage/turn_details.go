package usage

import (
	"sort"
	"strings"
)

func extractStepToolNames(row *summaryLine) []string {
	if row == nil || len(row.ToolCalls) == 0 {
		return nil
	}
	out := make([]string, 0, len(row.ToolCalls))
	for i := range row.ToolCalls {
		tc := &row.ToolCalls[i]
		name := strings.TrimSpace(tc.Name)
		if name == "" {
			name = strings.TrimSpace(tc.Function.Name)
		}
		if name != "" {
			out = append(out, name)
		}
	}
	return out
}

func trackStepCacheRowPromptMeta(c *transcriptStepCache, row *summaryLine, isUserRow, isPlannerCand bool) {
	if c == nil || row == nil || c.lastUserStep < 0 {
		return
	}
	tsMs, _ := parseRawTS(row.CreatedAt)
	if tsMs == 0 {
		tsMs, _ = parseRawTS(row.Timestamp)
	}
	if tsMs > 0 {
		if c.userBounds == nil {
			c.userBounds = map[int][2]int64{}
		}
		b := c.userBounds[c.lastUserStep]
		if isUserRow {
			if b[0] == 0 || tsMs < b[0] {
				b[0] = tsMs
			}
		}
		if b[0] == 0 {
			b[0] = tsMs
		}
		if tsMs > b[1] {
			b[1] = tsMs
		}
		c.userBounds[c.lastUserStep] = b
	}
	if !isPlannerCand && !isUserRow {
		if tools := extractStepToolNames(row); len(tools) > 0 {
			if c.extraTools == nil {
				c.extraTools = map[int][]string{}
			}
			c.extraTools[c.lastUserStep] = append(c.extraTools[c.lastUserStep], tools...)
		}
	}
}

func appendPromptToolCalls(vt *ScannedTurn, tools []string) {
	if vt == nil || len(tools) == 0 {
		return
	}
	vt.ToolsCount += len(tools)
	for _, tName := range tools {
		found := false
		for i := range vt.ToolBreakdown {
			if vt.ToolBreakdown[i].Name == tName {
				vt.ToolBreakdown[i].Count++
				found = true
				break
			}
		}
		if !found {
			vt.ToolBreakdown = append(vt.ToolBreakdown, NameCount{Name: tName, Count: 1})
		}
	}
}

func buildTurnSubStep(stepIdx int, tsMs int64, model, acc, prov string, inp, cr, out, think int, hitPct float64, cacheStatus string, rt RouterTimingRecord, tools []string, cost, save float64) TurnSubStep {
	effStreamMs := effectiveStreamDurationMs(rt)
	totMs := effectiveTotalDurationMs(rt)
	decTok := timingDecodeTokens(rt)
	if decTok <= 0 {
		decTok = out + think
	}
	var stepTPS, stepE2E float64
	qual := strings.TrimSpace(rt.RateQuality)
	if isQualifiedDecodeTiming(rt) && effStreamMs >= minQualifiedMs && decTok >= minQualifiedTok {
		cand := float64(decTok) / (float64(effStreamMs) / 1000.0)
		if cand <= maxPlausibleTPS {
			stepTPS = round1(cand)
			qual = "ok"
		}
	} else if qual == "" && effStreamMs > 0 {
		qual = "short"
	}
	e2eTok := out + think
	if e2eTok <= 0 {
		e2eTok = decTok
	}
	if totMs >= 150 && e2eTok >= 3 {
		candE2E := float64(e2eTok) / (float64(totMs) / 1000.0)
		if candE2E <= maxPlausibleTPS {
			stepE2E = round1(candE2E)
			if stepTPS == 0 && qual == "" {
				qual = "buffered"
			}
		}
	}
	return TurnSubStep{
		StepIndex:       stepIdx,
		TSMs:            tsMs,
		Model:           model,
		AccountEmail:    acc,
		Provider:        prov,
		InputTokens:     inp,
		CacheReadTokens: cr,
		OutputTokens:    out,
		ThoughtsTokens:  think,
		CacheHitPct:     hitPct,
		CacheStatus:     cacheStatus,
		TTFTMs:          rt.TTFTMs,
		StreamMs:        effStreamMs,
		DurationMs:      totMs,
		PauseMs:         rt.StallMs,
		TokPerSec:       stepTPS,
		E2ETokPerSec:    stepE2E,
		RateQuality:     qual,
		Tools:           append([]string(nil), tools...),
		CostUSD:         cost,
		SavingsUSD:      save,
	}
}

func finalizePromptMetrics(turns []ScannedTurn, groupSpeed map[int]*groupSpeedState, promptBounds map[int][2]int64, extraTools map[int][]string) {
	for idx := range turns {
		vt := &turns[idx]
		if len(extraTools) > 0 {
			if xt := extraTools[vt.UserStepIndex]; len(xt) > 0 {
				appendPromptToolCalls(vt, xt)
			}
		}
		if len(vt.ToolBreakdown) > 1 {
			sort.SliceStable(vt.ToolBreakdown, func(i, j int) bool {
				if vt.ToolBreakdown[i].Count != vt.ToolBreakdown[j].Count {
					return vt.ToolBreakdown[i].Count > vt.ToolBreakdown[j].Count
				}
				return vt.ToolBreakdown[i].Name < vt.ToolBreakdown[j].Name
			})
		}
		if b, ok := promptBounds[vt.UserStepIndex]; ok {
			if b[0] > 0 && (vt.StartedAtMs == 0 || b[0] < vt.StartedAtMs) {
				vt.StartedAtMs = b[0]
			}
			if b[1] > vt.EndedAtMs {
				vt.EndedAtMs = b[1]
			}
		}
		if vt.EndedAtMs > vt.StartedAtMs && vt.StartedAtMs > 0 {
			wall := vt.EndedAtMs - vt.StartedAtMs
			if wall > vt.PromptWallMs {
				vt.PromptWallMs = wall
			}
		}
		if vt.AISumMs > vt.PromptWallMs {
			vt.PromptWallMs = vt.AISumMs
		}
		if vt.PromptWallMs > vt.AISumMs {
			vt.ToolExecMs = vt.PromptWallMs - vt.AISumMs
		}

		gs := groupSpeed[idx]
		if gs != nil && gs.qualGenMs >= minQualifiedMs && gs.qualOut >= minQualifiedTok {
			if cand := float64(gs.qualOut) / (float64(gs.qualGenMs) / 1000.0); cand <= maxPlausibleTPS {
				vt.TokPerSec = round1(cand)
				vt.RateQuality = "ok"
			}
		} else {
			vt.TokPerSec = 0
			if gs != nil && gs.anyBuffered {
				vt.RateQuality = "buffered"
			} else if vt.RateQuality == "" || vt.RateQuality == "ok" {
				vt.RateQuality = "short"
			}
		}
		if gs != nil && gs.e2eMs >= 150 && gs.e2eOut >= 3 {
			if cand := float64(gs.e2eOut) / (float64(gs.e2eMs) / 1000.0); cand <= maxPlausibleTPS {
				vt.E2ETokPerSec = round1(cand)
			}
		} else {
			e2eTok := vt.OutputTokens + vt.ThoughtsTokens
			effDur := vt.DurationMs
			if vt.PromptWallMs > effDur && effDur == 0 {
				effDur = vt.PromptWallMs
			}
			if effDur >= 150 && e2eTok >= 3 {
				if cand := float64(e2eTok) / (float64(effDur) / 1000.0); cand <= maxPlausibleTPS {
					vt.E2ETokPerSec = round1(cand)
				}
			}
		}
	}
}

func trimTurnsSubStepsForActive(turns []ScannedTurn, keepLastN int) []ScannedTurn {
	if len(turns) == 0 {
		return []ScannedTurn{}
	}
	out := make([]ScannedTurn, len(turns))
	copy(out, turns)
	cutoff := 0
	if keepLastN > 0 && len(out) > keepLastN {
		cutoff = len(out) - keepLastN
	}
	for i := 0; i < cutoff; i++ {
		out[i].SubSteps = nil
	}
	return out
}
