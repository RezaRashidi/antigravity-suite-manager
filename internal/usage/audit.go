package usage

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strings"
	"time"
)

// Audit returns sorted conversation summaries matching optional query substring.
func (s *Store) Audit(query string, limit int) []AuditSession {
	_, _ = s.SyncIncremental()
	_, _ = s.SyncBrain()
	s.mu.Lock()

	q := strings.ToLower(strings.TrimSpace(query))
	merged := map[string]AuditSession{}
	for cid, ss := range s.scanned {
		merged[cid] = AuditSession{
			CascadeID: cid, Title: ss.Title, Account: ss.AccountEmail, Model: DisplayModelName(ss.LastModel),
			Turns: ss.turnCount(), PromptTok: ss.TotalInput, CachedTok: ss.TotalCache, OutputTok: ss.TotalOutput,
			CostUSD: round6(ss.TotalCost), UpdatedAt: ss.MtimeMs,
		}
	}
	for cid, as := range s.byCascade {
		if _, exists := merged[cid]; !exists {
			merged[cid] = *as
		}
	}
	s.mu.Unlock()

	out := make([]AuditSession, 0, len(merged))
	for _, sess := range merged {
		if q != "" {
			if !strings.Contains(strings.ToLower(sess.CascadeID), q) &&
				!strings.Contains(strings.ToLower(sess.Title), q) &&
				!strings.Contains(strings.ToLower(sess.Account), q) &&
				!strings.Contains(strings.ToLower(sess.Model), q) {
				continue
			}
		}
		out = append(out, sess)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// AuditSessionDetail returns deep single-session forensics payload expected by the Session Audit tab.
func (s *Store) AuditSessionDetail(cascadeID string) map[string]any {
	cid := strings.TrimSpace(cascadeID)
	if !isValidCascadeID(cid) {
		return map[string]any{"ok": false, "error": "invalid cascadeId"}
	}
	_, _ = s.SyncIncremental()
	metaMap, bindings := s.SyncSingleBrain(cid)
	s.mu.Lock()
	scanned := s.scanned[cid]
	var memSess *AuditSession
	if ms := s.byCascade[cid]; ms != nil {
		cp := *ms
		memSess = &cp
	}
	var memTurns []TurnRecord
	for _, t := range s.turns {
		if cid == "" || t.CascadeID == cid {
			memTurns = append(memTurns, t)
		}
	}
	scannedSnap := make(map[string]*ScannedSession, len(s.scanned))
	for k, v := range s.scanned {
		scannedSnap[k] = v
	}
	s.mu.Unlock()
	subagents := resolveBrainSubagents(brainDirPath(), cid, scannedSnap, bindings)

	tPath := filepath.Join(brainDirPath(), cid, ".system_generated", "logs", "transcript.jsonl")
	lockSlot := auditLockSlot(cid)
	s.auditLocks[lockSlot].Lock()
	s.scanMu.Lock()
	prevAudit := s.auditCache[cid]
	s.scanMu.Unlock()

	det := readAuditDetailIncremental(prevAudit, tPath)

	s.scanMu.Lock()
	if det != nil {
		if s.auditCache == nil {
			s.auditCache = map[string]*auditDetailCache{}
		}
		if _, exists := s.auditCache[cid]; !exists && len(s.auditCache) >= maxAuditCacheEntries {
			var oldestK string
			var oldestAt time.Time
			for k, v := range s.auditCache {
				if oldestK == "" || v == nil || v.lastUsed.Before(oldestAt) {
					oldestK = k
					if v != nil {
						oldestAt = v.lastUsed
					}
				}
			}
			if oldestK != "" {
				delete(s.auditCache, oldestK)
			}
		}
		s.auditCache[cid] = det
	}
	var toolMap, skillMap, projMap map[string]int
	var readMap map[string]*FileReadEntry
	var editMap map[string]*FileEditEntry
	var commands []*CommandEntry
	var errorsList []ErrorEntry
	var createdAt, updatedAt string
	if det != nil {
		createdAt = det.createdAt
		updatedAt = det.updatedAt
		toolMap = cloneStringIntMap(det.toolMap)
		skillMap = cloneStringIntMap(det.skillMap)
		projMap = cloneStringIntMap(det.projMap)
		readMap = det.readMap
		editMap = det.editMap
		commands = append([]*CommandEntry(nil), det.commands...)
		errorsList = append([]ErrorEntry(nil), det.errorsList...)
	} else {
		toolMap, skillMap, projMap = map[string]int{}, map[string]int{}, map[string]int{}
		readMap, editMap = map[string]*FileReadEntry{}, map[string]*FileEditEntry{}
	}
	fileReads := make([]FileReadEntry, 0, len(readMap))
	var repeatedReads []FileReadEntry
	redundantCount := 0
	for _, fr := range readMap {
		frCopy := *fr
		frCopy.Ranges = append([]string(nil), fr.Ranges...)
		fileReads = append(fileReads, frCopy)
		if frCopy.Count >= 2 {
			repeatedReads = append(repeatedReads, frCopy)
			redundantCount += frCopy.Count - 1
		}
	}
	fileEdits := make([]FileEditEntry, 0, len(editMap))
	for _, fe := range editMap {
		feCopy := *fe
		feCopy.Tools = append([]string(nil), fe.Tools...)
		fileEdits = append(fileEdits, feCopy)
	}
	s.scanMu.Unlock()
	s.auditLocks[lockSlot].Unlock()

	sort.Slice(fileReads, func(i, j int) bool { return fileReads[i].Count > fileReads[j].Count })
	sort.Slice(repeatedReads, func(i, j int) bool { return repeatedReads[i].Count > repeatedReads[j].Count })
	sort.Slice(fileEdits, func(i, j int) bool { return fileEdits[i].Count > fileEdits[j].Count })
	cmdOut := make([]CommandEntry, 0, len(commands))
	failedCmds := 0
	for i := len(commands) - 1; i >= 0 && len(cmdOut) < 50; i-- {
		c := *commands[i]
		if c.DurationMs < 0 {
			c.DurationMs = 0
		}
		if c.ExitCode != nil && *c.ExitCode != 0 {
			failedCmds++
		}
		cmdOut = append(cmdOut, c)
	}
	cmdCount := len(commands)

	title, model, account, ctxLimit, isSub := cid, "unknown", "", 1048576, false
	var turnsCount, inTok, crTok, outTok, thTok, peakCtx, curCtx, quarCnt int
	var decTPS, e2eTPS, hitPct, costUSD, saveUSD float64
	var ttftMed int64
	var anomalies []CacheAnomaly
	var turnRows []ScannedTurn

	if scanned != nil {
		var ttfts []int64
		turnRows, ttfts = s.loadSessionTurns(cid, scanned, metaMap, bindings)
		title, model, account, isSub = scanned.Title, scanned.LastModel, scanned.AccountEmail, scanned.IsSubagent
		inTok, crTok, outTok, thTok = scanned.TotalInput, scanned.TotalCache, scanned.TotalOutput, scanned.TotalThoughts
		costUSD, saveUSD = scanned.TotalCost, scanned.TotalSavings
		ctxLimit, curCtx, quarCnt = scanned.ContextLimit, scanned.LastContext, scanned.QuarantinedCnt
		anomalies = scanned.Anomalies
		turnsCount = scanned.turnCount()
		if len(turnRows) > turnsCount {
			turnsCount = len(turnRows)
		}
		for _, t := range turnRows {
			if t.InputTokens+t.CacheReadTokens > peakCtx {
				peakCtx = t.InputTokens + t.CacheReadTokens
			}
		}
		if peakCtx == 0 && curCtx > 0 {
			peakCtx = curCtx
		}
		if len(ttfts) == 0 {
			ttfts = scanned.TTFTs
		}
		ttftMed = computeMedianInt64(ttfts)
		if scanned.TimedOut > 0 && scanned.DecodeMs >= 200 {
			decTPS = round1(float64(scanned.TimedOut) / (float64(scanned.DecodeMs) / 1000.0))
		}
		if scanned.TimedOut > 0 && scanned.E2EMs >= 200 {
			e2eTPS = round1(float64(scanned.TimedOut) / (float64(scanned.E2EMs) / 1000.0))
		}
		if scanned.Size >= (2 << 20) {
			debug.FreeOSMemory()
		}
	} else if memSess != nil {
		title, model, account, turnsCount = memSess.Title, memSess.Model, memSess.Account, memSess.Turns
		inTok, crTok, outTok, costUSD = memSess.PromptTok, memSess.CachedTok, memSess.OutputTok, memSess.CostUSD
		peakCtx = inTok + crTok
		curCtx = peakCtx
		for i, mt := range memTurns {
			pt := mt.PromptTok + mt.CachedTok
			if pt > peakCtx {
				peakCtx = pt
			}
			hp := 0.0
			if pt > 0 {
				hp = round1(float64(mt.CachedTok) * 100.0 / float64(pt))
			}
			turnRows = append(turnRows, ScannedTurn{
				StepIndex: i, UserStepIndex: i, TSMs: mt.TS, AccountEmail: mt.Account,
				Model: DisplayModelName(mt.Model), InputTokens: mt.PromptTok, CacheReadTokens: mt.CachedTok,
				OutputTokens: mt.OutputTok, ThoughtsTokens: mt.ThoughtTok, CacheHitPct: hp,
				CacheStatus: strings.ToLower(mt.CacheStatus), TokPerSec: round1(mt.TokPerSec), DurationMs: mt.DurationMs, CostUSD: mt.CostUSD,
			})
		}
	}
	_ = metaMap
	if pt := inTok + crTok; pt > 0 {
		hitPct = round1(float64(crTok) * 100.0 / float64(pt))
	}
	peakPct := 0.0
	if ctxLimit > 0 {
		peakPct = round1(float64(peakCtx) * 100.0 / float64(ctxLimit))
		if peakPct > 100 {
			peakPct = 100
		}
	}
	if anomalies == nil {
		anomalies = []CacheAnomaly{}
	}
	if turnRows == nil {
		turnRows = []ScannedTurn{}
	}
	if errorsList == nil {
		errorsList = []ErrorEntry{}
	}
	toolsList := sortNameCounts(toolMap, 50)
	toolTotal := 0
	for _, tl := range toolsList {
		toolTotal += tl.Count
	}
	var buckets []ScannedBucket
	if scanned != nil {
		buckets = scanned.Buckets
	}
	bd := BuildSessionBreakdowns(turnRows, buckets, account, model, metaMap, memTurns, subagents)
	totTok := bd.TotalTokens
	if totTok == 0 {
		totTok = inTok + crTok + outTok
	}
	accDisplay := ""
	if strings.TrimSpace(account) != "" {
		_, accDisplay, _ = resolveSessionAccountMeta(metaMap, account)
	}
	return map[string]any{
		"ok": true, "cascadeId": cid, "title": title, "accountEmail": account, "accountDisplayEmail": accDisplay, "isSubagent": isSub,
		"model": model, "displayModel": DisplayModelName(model), "createdAt": createdAt, "updatedAt": updatedAt,
		"session": memSess,
		"summary": map[string]any{
			"turns": turnsCount, "steps": turnsCount, "inputTokens": inTok, "cacheReadTokens": crTok,
			"outputTokens": outTok, "thoughtsTokens": thTok, "totalTokens": totTok, "cacheHitPct": hitPct,
			"sessionCostUsd": round6(costUSD), "cacheSavingsUsd": round6(saveUSD),
			"accountsCount": len(bd.Accounts), "modelsCount": len(bd.Models),
			"subagentsCount": bd.SubagentRollup.Count, "subagentTokens": bd.SubagentRollup.TotalTokens, "subagentCostUsd": bd.SubagentRollup.CostUSD,
			"combinedTokens": bd.CombinedTokens, "combinedCostUsd": bd.CombinedCostUSD,
			"contextLimit": ctxLimit, "currentContextTokens": curCtx, "peakContextTokens": peakCtx, "peakContextPct": peakPct,
			"decodeTokPerSec": decTPS, "e2eTokPerSec": e2eTPS, "ttftMedianMs": ttftMed, "quarantinedCount": quarCnt,
			"toolCallsCount": toolTotal, "uniqueFilesRead": len(fileReads), "repeatedReadsCount": redundantCount,
			"filesEditedCount": len(fileEdits), "commandsCount": cmdCount, "failedCommandsCount": failedCmds,
			"errorsCount": len(errorsList), "anomaliesCount": len(anomalies),
		},
		"accounts": bd.Accounts, "models": bd.Models, "subagentSummary": bd.SubagentRollup,
		"tools": toolsList, "skills": sortNameCounts(skillMap, 30), "projects": sortNameCounts(projMap, 30),
		"fileReads": fileReads, "repeatedFileReads": repeatedReads, "fileEdits": fileEdits,
		"commands": cmdOut, "errors": errorsList, "cacheAnomalies": anomalies, "turns": turnRows, "subagents": subagents,
	}
}

// SearchTranscripts searches recent transcript.jsonl logs and live session metadata without ReDoS risk.
func (s *Store) SearchTranscripts(query string, limit int) []SearchResult {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return []SearchResult{}
	}
	if limit <= 0 || limit > 50 {
		limit = 25
	}
	_, bindings := loadAccountsMetaAndBindings()
	bDir := brainDirPath()
	type cand struct {
		cid, tPath string
		mtime      int64
		size       int64
	}
	var cands []cand
	if entries, err := os.ReadDir(bDir); err == nil {
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			tp := filepath.Join(bDir, ent.Name(), ".system_generated", "logs", "transcript.jsonl")
			if st, sErr := os.Stat(tp); sErr == nil {
				cands = append(cands, cand{cid: ent.Name(), tPath: tp, mtime: st.ModTime().UnixMilli(), size: st.Size()})
			}
		}
	}
	sort.Slice(cands, func(i, j int) bool { return cands[i].mtime > cands[j].mtime })

	var results []SearchResult
	seen := map[string]bool{}
	var scannedBytes int64
	const maxBytes = 60 * 1024 * 1024
	const perFileCap = 8 * 1024 * 1024
	homeRoot := filepath.Dir(filepath.Dir(bDir))
	s.mu.Lock()
	cachedTitles := make(map[string]string, len(s.scanned))
	for k, v := range s.scanned {
		if v != nil && v.Title != "" {
			cachedTitles[k] = v.Title
		}
	}
	s.mu.Unlock()
	qBytes := []byte(q)
	for i := 0; i < len(cands) && i < 150 && len(results) < limit && scannedBytes < maxBytes; i++ {
		c := cands[i]
		idx := -1
		var matchBuf []byte
		if f, err := os.Open(c.tPath); err == nil {
			const chunkSz = 256 * 1024
			overlap := len(qBytes) - 1
			if overlap > 64*1024 {
				overlap = 64 * 1024
			}
			buf := make([]byte, chunkSz+overlap)
			carry := 0
			var readHere int64
			for readHere < perFileCap {
				n, rErr := f.Read(buf[carry : carry+chunkSz])
				tot := carry + n
				if tot > 0 {
					scannedBytes += int64(n)
					readHere += int64(n)
					lowChunk := bytes.ToLower(buf[:tot])
					if pos := bytes.Index(lowChunk, qBytes); pos >= 0 {
						idx = pos
						matchBuf = append([]byte(nil), buf[:tot]...)
						break
					}
					if overlap > 0 {
						if tot > overlap {
							copy(buf[:overlap], buf[tot-overlap:tot])
							carry = overlap
						} else {
							carry = tot
						}
					}
				}
				if rErr != nil {
					break
				}
			}
			_ = f.Close()
		}
		if idx < 0 && !strings.Contains(strings.ToLower(c.cid), q) {
			continue
		}
		snippet := ""
		if idx >= 0 && len(matchBuf) > 0 {
			start := maxInt(0, idx-40)
			end := idx + len(qBytes) + 80
			if end > len(matchBuf) {
				end = len(matchBuf)
			}
			snippet = strings.Join(strings.Fields(CleanTagText(string(matchBuf[start:end]))), " ")
		}
		title := cachedTitles[c.cid]
		if title == "" {
			title = ExtractCleanTitle(homeRoot, c.cid)
		}
		results = append(results, SearchResult{
			CascadeID: c.cid, Title: title,
			Account: bindings[c.cid], AccountEmail: bindings[c.cid], Snippet: snippet, UpdatedAt: c.mtime,
		})
		seen[c.cid] = true
	}
	for _, as := range s.Audit(query, limit) {
		if len(results) >= limit {
			break
		}
		if !seen[as.CascadeID] {
			results = append(results, SearchResult{
				CascadeID: as.CascadeID, Title: as.Title, Account: as.Account, AccountEmail: as.Account, UpdatedAt: as.UpdatedAt,
			})
		}
	}
	return results
}

func containsStr(arr []string, target string) bool {
	for _, x := range arr {
		if x == target {
			return true
		}
	}
	return false
}

func auditLockSlot(cid string) int {
	var h uint32 = 2166136261
	for i := 0; i < len(cid); i++ {
		h ^= uint32(cid[i])
		h *= 16777619
	}
	return int(h % 16)
}
