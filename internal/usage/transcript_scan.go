package usage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	minQualifiedMs  = 200
	minQualifiedTok = 8
	maxPlausibleTPS = 600.0
)

// ResolveEffectiveTurnModel resolves the canonical model ID for a scanned turn without falling back to "unknown" when account metadata provides a concrete model.
func ResolveEffectiveTurnModel(rtModel, rowModel, prevModel string, accMeta AccountMeta) string {
	candidates := []string{
		strings.TrimSpace(rtModel),
		strings.TrimSpace(rowModel),
		strings.TrimSpace(accMeta.ActiveModel),
		strings.TrimSpace(prevModel),
	}
	for _, c := range candidates {
		if c != "" && !strings.EqualFold(c, "unknown") {
			return ResolvePlaceholderModel(c)
		}
	}
	if len(accMeta.AvailableModels) == 1 && strings.TrimSpace(accMeta.AvailableModels[0]) != "" {
		return ResolvePlaceholderModel(accMeta.AvailableModels[0])
	}
	switch accMeta.Provider {
	case "codex_oauth", "codex":
		if len(accMeta.AvailableModels) > 0 {
			return ResolvePlaceholderModel(accMeta.AvailableModels[0])
		}
		return "gpt-5.3-codex"
	case "gemini_api_key":
		if len(accMeta.AvailableModels) > 0 {
			return ResolvePlaceholderModel(accMeta.AvailableModels[0])
		}
		return "gemini-2.5-pro"
	case "openai_api_key", "custom_endpoint":
		if len(accMeta.AvailableModels) > 0 {
			return ResolvePlaceholderModel(accMeta.AvailableModels[0])
		}
	}
	return "unknown"
}

func asFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case float32:
		return float64(x)
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f
	default:
		return 0
	}
}

func parseTSMillis(v any) int64 {
	switch x := v.(type) {
	case float64:
		if x > 0 {
			if x < 1e12 {
				return int64(x * 1000)
			}
			return int64(x)
		}
	case int64:
		if x > 0 {
			if x < 1e12 {
				return x * 1000
			}
			return x
		}
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil && f > 0 {
			if f < 1e12 {
				return int64(f * 1000)
			}
			return int64(f)
		}
		for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05Z07:00"} {
			if t, err := time.Parse(layout, s); err == nil {
				return t.UnixMilli()
			}
		}
	}
	return 0
}

func readSubagentIDs(cidDir string) []string {
	subDir := filepath.Join(cidDir, ".system_generated", "subagents")
	entries, err := os.ReadDir(subDir)
	if err != nil {
		return nil
	}
	var ids []string
	for _, ent := range entries {
		if !ent.IsDir() && strings.HasSuffix(ent.Name(), ".json") {
			ids = append(ids, strings.TrimSuffix(ent.Name(), ".json"))
		}
	}
	return ids
}

func scanTranscriptFile(cid, tPath, boundEmail string, mtimeMs, size, rtSize int64, metaMap map[string]AccountMeta, subCIDs []string) *ScannedSession {
	sess, _, _ := scanTranscriptFileWithMemCached(cid, tPath, boundEmail, mtimeMs, size, rtSize, metaMap, subCIDs, nil, nil)
	return sess
}

func scanTranscriptFileWithMem(cid, tPath, boundEmail string, mtimeMs, size, rtSize int64, metaMap map[string]AccountMeta, subCIDs []string, memTimings []RouterTimingRecord) *ScannedSession {
	sess, _, _ := scanTranscriptFileWithMemCached(cid, tPath, boundEmail, mtimeMs, size, rtSize, metaMap, subCIDs, memTimings, nil)
	return sess
}

type groupSpeedState struct {
	qualOut   int
	qualGenMs int64
	e2eOut    int
	e2eMs     int64
}

func scanTranscriptFileWithMemCached(cid, tPath, boundEmail string, mtimeMs, size, rtSize int64, metaMap map[string]AccountMeta, subCIDs []string, memTimings []RouterTimingRecord, prevStep *transcriptStepCache) (*ScannedSession, *transcriptStepCache, []RouterTimingRecord) {
	logsDir := filepath.Dir(tPath)
	diskTimings := readRouterTimings(logsDir)
	timings := make([]RouterTimingRecord, 0, len(diskTimings)+len(memTimings))
	timings = append(timings, diskTimings...)
	for _, mt := range memTimings {
		if !timingPresentOnDisk(diskTimings, mt) {
			timings = append(timings, mt)
		}
	}
	sort.SliceStable(timings, func(i, j int) bool {
		return effectiveTimingTS(timings[i]) < effectiveTimingTS(timings[j])
	})

	stepCache, ok := readTranscriptStepsIncremental(prevStep, tPath, mtimeMs, size, len(timings) > 0)
	if !ok || stepCache == nil {
		return nil, prevStep, diskTimings
	}

	accMeta := lookupAccountMeta(metaMap, boundEmail)
	sess := &ScannedSession{
		CascadeID:    cid,
		Title:        stepCache.title,
		AccountEmail: boundEmail,
		MtimeMs:      mtimeMs,
		Size:         size,
		RtSize:       rtSize,
		AccKey:       strings.ToLower(boundEmail) + ":" + accMeta.Provider,
		SubCIDs:      subCIDs,
		Tools:        cloneStringIntMap(stepCache.tools),
		Skills:       cloneStringIntMap(stepCache.skills),
		Projects:     cloneStringIntMap(stepCache.projects),
		ContextLimit: 1048576,
	}
	if accMeta.ContextWindow > 0 {
		sess.ContextLimit = accMeta.ContextWindow
	}

	bucketMap := map[string]*ScannedBucket{}
	visibleIdxMap := map[string]int{}
	groupSpeed := map[int]*groupSpeedState{}
	steps := stepCache.steps
	observedLastModel := ""
	matchedRTs := matchAllTimings(steps, timings)
	// Seed initial model from the first concrete timing/row model so early steps before model-tagging inherit cleanly instead of becoming "unknown" ($0.00).
	for si, st := range steps {
		if m := ResolveEffectiveTurnModel(matchedRTs[si].Model, st.RowModel, "", accMeta); m != "" && !strings.EqualFold(m, "unknown") {
			observedLastModel = m
			break
		}
	}
	var prevHit float64
	var hasPrevHit bool
	var prevPromptTot int
	var prevMs int64
	fallbackDay := time.UnixMilli(mtimeMs).Local().Format("2006-01-02")
	fallbackHour := time.UnixMilli(mtimeMs).Local().Format("2006-01-02T15")

	for i, st := range steps {
		rt := matchedRTs[i]
		tsMs, tsRaw := st.TSMs, st.TSRaw
		stepIdx := st.StepIndex
		rtInp := normalizeRTUncachedInput(st, rt)
		inp := maxInt(st.RowInp, rtInp)
		cr := maxInt(st.RowCr, rt.CacheReadTokens)
		out := maxInt(st.RowOut, rt.OutputTokens)
		think := maxInt(st.RowThink, rt.ThoughtsTokens)
		if inp <= 0 && cr <= 0 && out <= 0 && think <= 0 {
			continue
		}
		turnAcc := boundEmail
		if rt.Account != "" {
			turnAcc = rt.Account
		}
		if turnAcc == "" {
			turnAcc = "unbound"
		}
		turnAccMeta := lookupAccountMeta(metaMap, turnAcc)
		effModel := ResolveEffectiveTurnModel(rt.Model, st.RowModel, observedLastModel, turnAccMeta)
		if effModel != "" && effModel != "unknown" {
			observedLastModel = effModel
			sess.LastModel = effModel
		}
		turnCost := ComputeCostUSD(effModel, inp+cr, cr, out)
		fullInpCost := ComputeCostUSD(effModel, inp+cr, 0, out)
		turnSave := 0.0
		if fullInpCost > turnCost {
			turnSave = fullInpCost - turnCost
		}
		promptTot := inp + cr
		hitPct := 0.0
		if promptTot > 0 {
			hitPct = float64(int(float64(cr)*1000.0/float64(promptTot)+0.5)) / 10.0
		}
		cacheStatus := "miss"
		if cr > 0 {
			cacheStatus = "hit"
		} else if promptTot < 1024 {
			cacheStatus = "below_min"
		}

		isAnomaly := false
		if hasPrevHit && prevHit >= 50 && hitPct < prevHit-25 && tsMs > 0 && prevMs > 0 && (tsMs-prevMs) <= 300000 {
			dropPct := float64(int((prevHit-hitPct)*10+0.5)) / 10.0
			cause := "cold_miss"
			if prevPromptTot > 0 && float64(promptTot) <= float64(prevPromptTot)*0.65 {
				cause = "compaction"
			} else {
				isAnomaly = true
			}
			sess.Anomalies = append(sess.Anomalies, CacheAnomaly{
				StepIndex:  stepIdx,
				PrevHitPct: prevHit,
				HitPct:     hitPct,
				DropPct:    dropPct,
				Cause:      cause,
				Timestamp:  tsRaw,
			})
		}
		prevHit = hitPct
		hasPrevHit = true
		prevPromptTot = promptTot
		if tsMs > 0 {
			prevMs = tsMs
		}

		effMs := tsMs
		if effMs <= 0 {
			effMs = mtimeMs
		}
		dt := time.UnixMilli(effMs).Local()
		dayKey := dt.Format("2006-01-02")
		hourKey := dt.Format("2006-01-02T15")
		if dayKey == "" {
			dayKey = fallbackDay
			hourKey = fallbackHour
		}
		bKey := hourKey + "|" + turnAcc + "|" + effModel
		b := bucketMap[bKey]
		if b == nil {
			b = &ScannedBucket{
				Day: dayKey, HourKey: hourKey, MaxTsMs: effMs,
				Model: effModel, AccountEmail: turnAcc,
			}
			bucketMap[bKey] = b
		}
		if tsMs > b.MaxTsMs {
			b.MaxTsMs = tsMs
		}
		b.Turns++
		b.Inp += inp
		b.Cache += cr
		b.Out += out
		b.Think += think
		b.Cost += turnCost
		b.Save += turnSave
		if isAnomaly {
			b.Anom++
		}

		dispModel := DisplayModelName(effModel)
		uStep := st.UStep
		var groupKey string
		if uStep < 0 {
			uStep = len(sess.Turns)
			groupKey = "a:" + strconv.Itoa(uStep)
		} else {
			groupKey = "u:" + strconv.Itoa(uStep)
		}

		var vIdx int
		if existingIdx, exists := visibleIdxMap[groupKey]; exists {
			vIdx = existingIdx
			vt := &sess.Turns[vIdx]
			vt.StepIndex = stepIdx
			vt.TSMs = effMs
			if turnAcc != "" && turnAcc != "unbound" {
				vt.AccountEmail = turnAcc
			}
			if dispModel != "" && dispModel != "unknown" {
				if !strings.Contains(strings.ToLower(vt.Model), "orchestrator") || strings.Contains(strings.ToLower(dispModel), "orchestrator") {
					vt.Model = dispModel
				}
			}
			vt.InputTokens += inp
			vt.CacheReadTokens += cr
			vt.OutputTokens += out
			vt.ThoughtsTokens += think
			if rt.TTFTMs > 0 {
				vt.TTFTMs = rt.TTFTMs
			}
			vt.GenMs += rt.GenMs
			vt.ToolWaitMs += rt.StallMs
			vt.DurationMs += rt.TotalMs
			if rt.RateQuality != "" {
				vt.RateQuality = rt.RateQuality
			}
			vt.CostUSD += turnCost
			vt.SavingsUSD += turnSave
			if isAnomaly {
				vt.Anomaly = true
			}
			gPromptTot := vt.InputTokens + vt.CacheReadTokens
			if gPromptTot > 0 {
				vt.CacheHitPct = round1(float64(vt.CacheReadTokens) * 100.0 / float64(gPromptTot))
			}
			if vt.CacheReadTokens > 0 {
				vt.CacheStatus = "hit"
			} else if gPromptTot < 1024 {
				vt.CacheStatus = "below_min"
			} else {
				vt.CacheStatus = "miss"
			}
		} else {
			vIdx = len(sess.Turns)
			visibleIdxMap[groupKey] = vIdx
			groupSpeed[vIdx] = &groupSpeedState{}
			sess.Turns = append(sess.Turns, ScannedTurn{
				StepIndex:       stepIdx,
				UserStepIndex:   uStep,
				TSMs:            effMs,
				AccountEmail:    turnAcc,
				Model:           dispModel,
				InputTokens:     inp,
				CacheReadTokens: cr,
				OutputTokens:    out,
				ThoughtsTokens:  think,
				CacheHitPct:     hitPct,
				CacheStatus:     cacheStatus,
				TokPerSec:       rt.TokPerSec,
				E2ETokPerSec:    rt.E2ETokPerSec,
				TTFTMs:          rt.TTFTMs,
				GenMs:           rt.GenMs,
				ToolWaitMs:      rt.StallMs,
				DurationMs:      rt.TotalMs,
				RateQuality:     rt.RateQuality,
				CostUSD:         turnCost,
				SavingsUSD:      turnSave,
				Anomaly:         isAnomaly,
			})
		}

		gs := groupSpeed[vIdx]
		rtTotMs := rt.TotalMs
		if rtTotMs == 0 && (rt.GenMs > 0 || rt.TTFTMs > 0) {
			rtTotMs = rt.GenMs + rt.TTFTMs
		}
		decTok := out + think
		if isQualifiedDecodeTiming(rt) {
			gs.qualOut += decTok
			gs.qualGenMs += rt.GenMs
			b.TimedOut += decTok
			b.DecodeMs += rt.GenMs
			if rtTotMs > rt.GenMs {
				b.E2EMs += rtTotMs
			} else {
				b.E2EMs += rt.GenMs
			}
		} else if rt.TokPerSec > 0 && rt.GenMs > 0 && rt.RateQuality != "buffered" && rt.RateQuality != "outlier" {
			gs.qualOut += decTok
			gs.qualGenMs += rt.GenMs
		}
		if rtTotMs >= 150 && out >= 3 {
			if float64(out)/(float64(rtTotMs)/1000.0) <= maxPlausibleTPS {
				gs.e2eOut += out
				gs.e2eMs += rtTotMs
			}
		}
		vt := &sess.Turns[vIdx]
		addStepToTurnBreakdown(vt, dispModel, inp, cr, out, think, turnCost, turnSave)
		if gs.qualGenMs >= minQualifiedMs && gs.qualOut >= minQualifiedTok {
			if cand := float64(gs.qualOut) / (float64(gs.qualGenMs) / 1000.0); cand <= maxPlausibleTPS {
				vt.TokPerSec = round1(cand)
			}
		} else if vt.RateQuality != "buffered" && vt.GenMs >= minQualifiedMs && vt.OutputTokens+vt.ThoughtsTokens >= minQualifiedTok {
			if cand := float64(vt.OutputTokens+vt.ThoughtsTokens) / (float64(vt.GenMs) / 1000.0); cand <= maxPlausibleTPS {
				vt.TokPerSec = round1(cand)
			}
		}
		if gs.e2eMs >= 150 && gs.e2eOut >= 3 {
			if cand := float64(gs.e2eOut) / (float64(gs.e2eMs) / 1000.0); cand <= maxPlausibleTPS {
				vt.E2ETokPerSec = round1(cand)
			}
		} else if vt.DurationMs >= 150 && vt.OutputTokens >= 3 {
			if cand := float64(vt.OutputTokens) / (float64(vt.DurationMs) / 1000.0); cand <= maxPlausibleTPS {
				vt.E2ETokPerSec = round1(cand)
			}
		}

		sess.TotalInput += inp
		sess.TotalCache += cr
		sess.TotalOutput += out
		sess.TotalThoughts += think
		sess.TotalCost += turnCost
		sess.TotalSavings += turnSave
		sess.LastContext = promptTot
	}

	if sess.LastModel == "" {
		sess.LastModel = ResolveEffectiveTurnModel("", "", "", accMeta)
	}
	finalizeTurnBreakdowns(sess.Turns)
	sess.TurnsCount = len(sess.Turns)
	if len(sess.Turns) > 200 {
		sess.Turns = append([]ScannedTurn(nil), sess.Turns[len(sess.Turns)-200:]...)
	}
	if n := len(sess.Turns); n > 0 {
		lt := sess.Turns[n-1]
		lt.ModelBreakdown = append([]TurnModelBreakdown(nil), lt.ModelBreakdown...)
		sess.LastTurn = &lt
	}
	if sess.Title == "" && stepCache.fallbackTitle != "" {
		sess.Title = stepCache.fallbackTitle
	}
	if sess.Title == "" {
		if len(cid) >= 8 {
			sess.Title = cid[:8]
		} else {
			sess.Title = cid
		}
	}
	if rate, ok := ResolveRate(sess.LastModel); ok && rate.ContextLimit > 0 && accMeta.ContextWindow == 0 {
		sess.ContextLimit = rate.ContextLimit
	}
	if cl, ok := accMeta.ModelContextWindows[strings.ToLower(sess.LastModel)]; ok && cl > 0 {
		sess.ContextLimit = cl
	}
	accumulateSessionTimings(sess, timings)
	for _, b := range bucketMap {
		sess.Buckets = append(sess.Buckets, *b)
	}
	sort.Slice(sess.Buckets, func(i, j int) bool {
		return sess.Buckets[i].MaxTsMs < sess.Buckets[j].MaxTsMs
	})
	return sess, stepCache, diskTimings
}
