package usage

import (
	"sort"
	"strings"
	"time"
)

// Dashboard returns full v4-compatible analytics across brain transcripts + live proxy turns.
func (s *Store) Dashboard(rangeStr, accountFilter, fromStr, toStr string) map[string]any {
	_, _ = s.SyncIncremental()
	metaMap, bindings := s.SyncBrain()
	s.mu.Lock()
	// Snapshot sessions + live turns without long lock holds during sorting.
	sessions := make([]*ScannedSession, 0, len(s.scanned)+len(s.byCascade))
	scannedMaxTS := map[string]int64{}
	for cid, ss := range s.scanned {
		sessions = append(sessions, ss)
		var mx int64
		for _, b := range ss.Buckets {
			if b.MaxTsMs > mx {
				mx = b.MaxTsMs
			}
		}
		scannedMaxTS[cid] = mx
	}
	// Synthesize virtual ScannedSession entries from usage_turns.jsonl entries not already reflected in transcripts.
	extraByCid := map[string]*ScannedSession{}
	for _, t := range s.turns {
		cid := strings.TrimSpace(t.CascadeID)
		if cid == "" {
			cid = "live-direct"
		}
		if mx, exists := scannedMaxTS[cid]; exists && mx > 0 && t.TS <= mx+2000 {
			continue
		}
		es := extraByCid[cid]
		if es == nil {
			title := cid
			if as := s.byCascade[cid]; as != nil && as.Title != "" {
				title = as.Title
			}
			em := t.Account
			if em == "" {
				em = bindings[cid]
			}
			if em == "" {
				em = "Primary (Native)"
			}
			es = &ScannedSession{CascadeID: cid, Title: title, AccountEmail: em, LastModel: ResolvePlaceholderModel(t.Model), Tools: map[string]int{}, Skills: map[string]int{}, Projects: map[string]int{}}
			extraByCid[cid] = es
		}
		if t.TS > es.MtimeMs {
			es.MtimeMs = t.TS
		}
		mod := ResolvePlaceholderModel(t.Model)
		if mod == "" {
			mod = "unknown"
		}
		es.LastModel = mod
		dt := time.UnixMilli(t.TS).Local()
		save := 0.0
		fullC := ComputeCostUSD(mod, t.PromptTok+t.CachedTok, 0, t.OutputTok)
		if fullC > t.CostUSD {
			save = fullC - t.CostUSD
		}
		es.Buckets = append(es.Buckets, ScannedBucket{
			Day: dt.Format("2006-01-02"), HourKey: dt.Format("2006-01-02T15"),
			MaxTsMs: t.TS, Model: mod, AccountEmail: es.AccountEmail,
			Turns: 1, Inp: t.PromptTok, Cache: t.CachedTok, Out: t.OutputTok, Think: t.ThoughtTok, Cost: t.CostUSD, Save: save,
		})
		if t.DurationMs >= minQualifiedMs && t.OutputTok >= minQualifiedTok {
			es.TimedOut += t.OutputTok
			es.DecodeMs += t.DurationMs
			es.E2EMs += t.DurationMs
			es.Turns = append(es.Turns, ScannedTurn{
				TSMs:         t.TS,
				AccountEmail: es.AccountEmail,
				OutputTokens: t.OutputTok,
				GenMs:        t.DurationMs,
				DurationMs:   t.DurationMs,
				TokPerSec:    t.TokPerSec,
			})
		}
	}
	for _, es := range extraByCid {
		sessions = append(sessions, es)
	}
	turnsSnap := append([]TurnRecord(nil), s.turns...)
	s.mu.Unlock()

	bounds := computeRangeBounds(rangeStr, fromStr, toStr)
	accFilter := strings.TrimSpace(accountFilter)
	shortHourly := bounds.SpanMs <= 26*3600000

	accountSet := map[string]bool{}
	byAccount := map[string]*dashAgg{}
	byModel := map[string]*dashModAgg{}
	allByModel := map[string]*dashModAgg{}
	timelineMap := map[string]map[string]any{}

	ensureSlot := func(slotKey string) map[string]any {
		sl := timelineMap[slotKey]
		if sl == nil {
			sl = map[string]any{
				"slotKey": slotKey, "inp": 0, "cache": 0, "out": 0, "costUsd": 0.0, "turns": 0,
				"models": map[string]float64{}, "modelsTokens": map[string]int{},
				"accounts": map[string]map[string]any{}, "pairMap": map[string]map[string]any{},
			}
			timelineMap[slotKey] = sl
		}
		return sl
	}
	if bounds.Mode == "hourly" && bounds.StartMs > 0 && bounds.EndMs >= bounds.StartMs {
		cur := time.UnixMilli(bounds.StartMs).Local()
		cur = time.Date(cur.Year(), cur.Month(), cur.Day(), cur.Hour(), 0, 0, 0, cur.Location())
		for guard := 0; cur.UnixMilli() <= bounds.EndMs && guard < 73; guard++ {
			ensureSlot(cur.Format("2006-01-02T15"))
			cur = cur.Add(time.Hour)
		}
	}

	toolsAgg, skillsAgg, projectsAgg := map[string]int{}, map[string]int{}, map[string]int{}
	var totSessions, totTurns, totIn, totCache, totOut, totThink, totAnom int
	var allSessions, allTurns, allIn, allCache, allOut, allThink, allAnom int
	var totCost, totSave, allCost, allSave float64
	var aggTimedOut int
	var aggDecodeMs, aggE2EMs int64
	var aggTTFTs []int64
	type splitAgg struct {
		sessions, turns, inp, cache, out int
		cost                             float64
	}
	var mainSp, swarmSp splitAgg
	var recent []map[string]any
	var anomalies []CacheAnomaly

	for _, ss := range sessions {
		var sTurns, totalSessionTurns, sIn, sCache, sOut, sThink, sAnom int
		var sCost, sSave float64
		anyInBounds := false

		for _, b := range ss.Buckets {
			totalSessionTurns += b.Turns
			ms := b.MaxTsMs
			if ms == 0 {
				ms = ss.MtimeMs
			}
			if bounds.StartMs > 0 && ms < bounds.StartMs {
				continue
			}
			if bounds.EndMs > 0 && ms > bounds.EndMs {
				continue
			}
			anyInBounds = true
			accEm := b.AccountEmail
			if accEm == "" {
				accEm = ss.AccountEmail
			}
			if accEm == "" {
				accEm = "unbound"
			}
			accountSet[accEm] = true
			meta := lookupAccountMeta(metaMap, accEm)
			aa := byAccount[accEm]
			if aa == nil {
				aa = &dashAgg{sessions: map[string]bool{}, provider: meta.Provider, display: meta.DisplayEmail, models: map[string]*dashModAgg{}}
				byAccount[accEm] = aa
			}
			aa.sessions[ss.CascadeID] = true
			aa.turns += b.Turns
			aa.inTok += b.Inp
			aa.cacheTok += b.Cache
			aa.outTok += b.Out
			aa.thinkTok += b.Think
			aa.costUsd += b.Cost
			aa.saveUsd += b.Save
			aa.anom += b.Anom

			modDisp := DisplayModelName(b.Model)
			addModAgg(aa.models, modDisp, b.Model, b)
			addModAgg(allByModel, modDisp, b.Model, b)
			allTurns += b.Turns
			allIn += b.Inp
			allCache += b.Cache
			allOut += b.Out
			allThink += b.Think
			allCost += b.Cost
			allSave += b.Save
			allAnom += b.Anom

			if accFilter == "" || strings.EqualFold(accFilter, "all") || strings.EqualFold(accEm, accFilter) {
				sTurns += b.Turns
				sIn += b.Inp
				sCache += b.Cache
				sOut += b.Out
				sThink += b.Think
				sCost += b.Cost
				sSave += b.Save
				sAnom += b.Anom
				addModAgg(byModel, modDisp, b.Model, b)

				slotKey := b.Day
				if bounds.Mode == "hourly" {
					slotKey = b.HourKey
				}
				if slotKey != "" {
					sl := ensureSlot(slotKey)
					sl["inp"] = sl["inp"].(int) + b.Inp
					sl["cache"] = sl["cache"].(int) + b.Cache
					sl["out"] = sl["out"].(int) + b.Out
					sl["costUsd"] = sl["costUsd"].(float64) + b.Cost
					sl["turns"] = sl["turns"].(int) + b.Turns
					modsMap := sl["models"].(map[string]float64)
					modsMap[modDisp] += b.Cost
					mTokMap := sl["modelsTokens"].(map[string]int)
					mTokMap[modDisp] += b.Inp + b.Cache + b.Out
					accsMap := sl["accounts"].(map[string]map[string]any)
					da := accsMap[accEm]
					if da == nil {
						da = map[string]any{"email": accEm, "turns": 0, "inp": 0, "cache": 0, "out": 0, "totalTokens": 0, "costUsd": 0.0}
						accsMap[accEm] = da
					}
					da["turns"] = da["turns"].(int) + b.Turns
					da["inp"] = da["inp"].(int) + b.Inp
					da["cache"] = da["cache"].(int) + b.Cache
					da["out"] = da["out"].(int) + b.Out
					da["totalTokens"] = da["totalTokens"].(int) + b.Inp + b.Cache + b.Out
					da["costUsd"] = da["costUsd"].(float64) + b.Cost
				}
			}
		}
		if anyInBounds {
			allSessions++
		}
		if sTurns == 0 {
			continue
		}
		totSessions++
		totTurns += sTurns
		totIn += sIn
		totCache += sCache
		totOut += sOut
		totThink += sThink
		totCost += sCost
		totSave += sSave
		totAnom += sAnom
		if ss.IsSubagent {
			swarmSp.sessions++
			swarmSp.turns += sTurns
			swarmSp.inp += sIn
			swarmSp.cache += sCache
			swarmSp.out += sOut
			swarmSp.cost += sCost
		} else {
			mainSp.sessions++
			mainSp.turns += sTurns
			mainSp.inp += sIn
			mainSp.cache += sCache
			mainSp.out += sOut
			mainSp.cost += sCost
		}
		if accFilter == "" || strings.EqualFold(accFilter, "all") || strings.EqualFold(ss.AccountEmail, accFilter) || sTurns == totalSessionTurns {
			for k, v := range ss.Tools {
				toolsAgg[k] += v
			}
			for k, v := range ss.Skills {
				skillsAgg[k] += v
			}
			for k, v := range ss.Projects {
				projectsAgg[k] += v
			}
		}
		if sTurns == totalSessionTurns && len(ss.Buckets) > 0 {
			aggTimedOut += ss.TimedOut
			aggDecodeMs += ss.DecodeMs
			aggE2EMs += ss.E2EMs
			aggTTFTs = append(aggTTFTs, ss.TTFTs...)
		} else if len(ss.Turns) > 0 {
			for _, tr := range ss.Turns {
				ms := tr.TSMs
				if ms == 0 {
					ms = ss.MtimeMs
				}
				if bounds.StartMs > 0 && ms < bounds.StartMs {
					continue
				}
				if bounds.EndMs > 0 && ms > bounds.EndMs {
					continue
				}
				tAcc := tr.AccountEmail
				if tAcc == "" {
					tAcc = ss.AccountEmail
				}
				if accFilter != "" && !strings.EqualFold(accFilter, "all") && !strings.EqualFold(tAcc, accFilter) {
					continue
				}
				if tr.GenMs >= minQualifiedMs && tr.OutputTokens >= minQualifiedTok {
					if cand := float64(tr.OutputTokens) / (float64(tr.GenMs) / 1000.0); cand <= maxPlausibleTPS {
						aggTimedOut += tr.OutputTokens
						aggDecodeMs += tr.GenMs
						if tr.DurationMs > tr.GenMs {
							aggE2EMs += tr.DurationMs
						} else {
							aggE2EMs += tr.GenMs
						}
					}
				}
				if tr.TTFTMs > 0 {
					aggTTFTs = append(aggTTFTs, tr.TTFTMs)
				}
			}
		}

		pTot := sIn + sCache
		hitPct := 0.0
		if pTot > 0 {
			hitPct = round1(float64(sCache) * 100.0 / float64(pTot))
		}
		recent = append(recent, map[string]any{
			"cascadeId": ss.CascadeID, "title": ss.Title, "accountEmail": ss.AccountEmail,
			"account": ss.AccountEmail, "model": DisplayModelName(ss.LastModel), "isSubagent": ss.IsSubagent,
			"turns": sTurns, "totalTokens": pTot + sOut, "thoughtsTokens": sThink,
			"cacheHitPct": hitPct, "costUsd": round6(sCost), "anomalies": sAnom, "updatedAt": ss.MtimeMs,
		})
		for _, a := range ss.Anomalies {
			if aMs := parseTSMillis(a.Timestamp); aMs > 0 {
				if (bounds.StartMs > 0 && aMs < bounds.StartMs) || (bounds.EndMs > 0 && aMs > bounds.EndMs) {
					continue
				}
			}
			aAcc := a.AccountEmail
			if aAcc == "" {
				aAcc = ss.AccountEmail
			}
			if accFilter != "" && !strings.EqualFold(accFilter, "all") && !strings.EqualFold(aAcc, accFilter) {
				continue
			}
			aCopy := a
			aCopy.CascadeID = ss.CascadeID
			aCopy.Title = ss.Title
			aCopy.AccountEmail = aAcc
			anomalies = append(anomalies, aCopy)
		}
	}

	totPrompt := totIn + totCache
	hitPct := 0.0
	if totPrompt > 0 {
		hitPct = round1(float64(totCache) * 100.0 / float64(totPrompt))
	}
	var decTPS, e2eTPS float64
	if aggTimedOut > 0 && aggDecodeMs >= 200 {
		decTPS = round1(float64(aggTimedOut) / (float64(aggDecodeMs) / 1000.0))
	}
	if aggTimedOut > 0 && aggE2EMs >= 200 {
		e2eTPS = round1(float64(aggTimedOut) / (float64(aggE2EMs) / 1000.0))
	} else {
		e2eTPS = decTPS
	}
	totals := map[string]any{
		"sessions": totSessions, "turns": totTurns, "inputTokens": totIn, "cacheReadTokens": totCache,
		"outputTokens": totOut, "thoughtsTokens": totThink, "totalTokens": totPrompt + totOut,
		"costUsd": round6(totCost), "cacheSavingsUsd": round6(totSave), "cacheHitPct": hitPct,
		"anomalies": totAnom, "decodeTokPerSec": decTPS, "e2eTokPerSec": e2eTPS, "ttftMedianMs": computeMedianInt64(aggTTFTs),
	}
	allPrompt := allIn + allCache
	allHit := 0.0
	if allPrompt > 0 {
		allHit = round1(float64(allCache) * 100.0 / float64(allPrompt))
	}
	allTotals := map[string]any{
		"sessions": allSessions, "turns": allTurns, "inputTokens": allIn, "cacheReadTokens": allCache,
		"outputTokens": allOut, "thoughtsTokens": allThink, "totalTokens": allPrompt + allOut,
		"costUsd": round6(allCost), "cacheSavingsUsd": round6(allSave), "cacheHitPct": allHit, "anomalies": allAnom,
	}

	accRows := make([]map[string]any, 0, len(byAccount))
	for em, a := range byAccount {
		pt := a.inTok + a.cacheTok
		hp := 0.0
		if pt > 0 {
			hp = round1(float64(a.cacheTok) * 100.0 / float64(pt))
		}
		accRows = append(accRows, map[string]any{
			"email": em, "displayEmail": a.display, "provider": a.provider, "sessions": len(a.sessions), "turns": a.turns,
			"inputTokens": a.inTok, "cacheReadTokens": a.cacheTok, "outputTokens": a.outTok, "thoughtsTokens": a.thinkTok,
			"totalTokens": pt + a.outTok, "cacheHitPct": hp, "costUsd": round6(a.costUsd), "cacheSavingsUsd": round6(a.saveUsd),
			"anomalies": a.anom, "models": finalizeModList(a.models),
		})
	}
	sort.Slice(accRows, func(i, j int) bool { return accRows[i]["totalTokens"].(int) > accRows[j]["totalTokens"].(int) })

	timeline := make([]map[string]any, 0, len(timelineMap))
	for _, sl := range timelineMap {
		sk := sl["slotKey"].(string)
		lbl, dayTitle := sk, sk
		if bounds.Mode == "hourly" && len(sk) >= 13 {
			if shortHourly {
				lbl = sk[11:13] + ":00"
			} else {
				lbl = sk[5:10] + " " + sk[11:13] + "h"
			}
			dayTitle = sk[0:10] + " " + sk[11:13] + ":00"
		} else if len(sk) > 5 {
			lbl = sk[5:]
		}
		sl["label"] = lbl
		sl["day"] = dayTitle
		sl["totalTokens"] = sl["inp"].(int) + sl["cache"].(int) + sl["out"].(int)
		sl["costUsd"] = round6(sl["costUsd"].(float64))
		delete(sl, "pairMap")
		timeline = append(timeline, sl)
	}
	sort.Slice(timeline, func(i, j int) bool { return timeline[i]["slotKey"].(string) < timeline[j]["slotKey"].(string) })
	maxBars := 60
	if bounds.Mode == "hourly" {
		maxBars = 73
	}
	if len(timeline) > maxBars {
		timeline = timeline[len(timeline)-maxBars:]
	}

	sort.Slice(recent, func(i, j int) bool { return recent[i]["updatedAt"].(int64) > recent[j]["updatedAt"].(int64) })
	if len(recent) > 30 {
		recent = recent[:30]
	}
	if len(anomalies) > 15 {
		anomalies = anomalies[len(anomalies)-15:]
	}
	availAccs := make([]string, 0, len(accountSet))
	for em := range accountSet {
		availAccs = append(availAccs, em)
	}
	sort.Strings(availAccs)

	finSp := func(sp splitAgg) map[string]any {
		pt := sp.inp + sp.cache
		hp := 0.0
		if pt > 0 {
			hp = round1(float64(sp.cache) * 100.0 / float64(pt))
		}
		return map[string]any{"sessions": sp.sessions, "turns": sp.turns, "totalTokens": pt + sp.out, "cacheHitPct": hp, "costUsd": round6(sp.cost)}
	}
	modelsList := finalizeModList(byModel)
	allModelsList := finalizeModList(allByModel)
	if rangeStr == "" {
		rangeStr = "7d"
	}
	return map[string]any{
		"ok":                  true,
		"range":               rangeStr,
		"from":                fromStr,
		"to":                  toStr,
		"timelineMode":        bounds.Mode,
		"timelineLabel":       "Timeline (" + bounds.Mode + ")",
		"accountFilter":       accountFilter,
		"availableAccounts":   availAccs,
		"totals":              totals,
		"allAccountsTotals":   allTotals,
		"allTotals":           allTotals,
		"accounts":            accRows,
		"byAccount":           accRows,
		"models":              modelsList,
		"allModels":           allModelsList,
		"byModel":             modelsList,
		"timelineSeries":      timeline,
		"dailySeries":         timeline,
		"timeline":            timeline,
		"orchestratorVsSwarm": map[string]any{"main": finSp(mainSp), "swarm": finSp(swarmSp)},
		"topTools":            sortNameCounts(toolsAgg, 15),
		"topSkills":           sortNameCounts(skillsAgg, 15),
		"topProjects":         sortNameCounts(projectsAgg, 12),
		"recentSessions":      recent,
		"anomalies":           anomalies,
		"turns":               turnsSnap,
		"pricingSource":       "embedded",
	}
}
