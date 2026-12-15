package usage

import (
	"strings"
	"time"
)

// BeginStream marks a cascade stream active for live Speed & Telemetry UI polling.
func (s *Store) BeginStream(cascadeID, account, provider, model string) {
	_ = s.BeginStreamWithID(cascadeID, account, provider, model)
}

// BeginStreamWithID registers a unique concurrent stream under cascadeID and returns its streamID.
func (s *Store) BeginStreamWithID(cascadeID, account, provider, model string) string {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" {
		return ""
	}
	seq := s.streamSeq.Add(1)
	streamID := cid + "#" + itoaUint64(seq)
	now := time.Now().UnixMilli()
	s.mu.Lock()
	if s.activeStreams == nil {
		s.activeStreams = map[string]*ActiveStreamState{}
	}
	if s.cascadeStreams == nil {
		s.cascadeStreams = map[string][]string{}
	}
	s.activeStreams[streamID] = &ActiveStreamState{
		StreamID:  streamID,
		CascadeID: cid,
		Account:   account,
		Provider:  provider,
		Model:     model,
		StartMs:   now,
		Phase:     "waiting",
	}
	s.cascadeStreams[cid] = append(s.cascadeStreams[cid], streamID)
	delete(s.lastAbortMap, cid)
	s.mu.Unlock()
	return streamID
}

// UpdateStreamChunk records incoming SSE byte progress and TTFT/phase transitions for the latest active stream on cascadeID.
func (s *Store) UpdateStreamChunk(cascadeID string, outBytes, thinkBytes int64, isThinking bool) {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" {
		return
	}
	s.mu.Lock()
	ids := s.cascadeStreams[cid]
	var targetID string
	if len(ids) > 0 {
		targetID = ids[len(ids)-1]
	} else if s.activeStreams[cid] != nil {
		targetID = cid
	}
	s.mu.Unlock()
	if targetID != "" {
		s.UpdateStreamChunkByID(targetID, outBytes, thinkBytes, isThinking)
	}
}

// UpdateStreamChunkByID records incoming SSE byte progress for a specific streamID.
func (s *Store) UpdateStreamChunkByID(streamID string, outBytes, thinkBytes int64, isThinking bool) {
	sid := strings.TrimSpace(streamID)
	if sid == "" {
		return
	}
	now := time.Now().UnixMilli()
	s.mu.Lock()
	st := s.activeStreams[sid]
	if st == nil {
		s.mu.Unlock()
		return
	}
	if st.FirstTokMs == 0 && (outBytes > 0 || thinkBytes > 0) {
		st.FirstTokMs = now
	}
	if st.FirstAnswerMs == 0 && !isThinking && outBytes > 0 {
		st.FirstAnswerMs = now
	}
	if st.LastChunkMs > 0 {
		gap := now - st.LastChunkMs
		if gap > 0 {
			// Always accumulate full elapsed chunk gap into ActiveGenMs (never drop 2500ms per pause).
			st.ActiveGenMs += gap
			if gap > 2500 {
				st.StallMs += gap - 2500
			}
		}
	}
	st.LastChunkMs = now
	st.OutBytes += outBytes
	st.ThinkBytes += thinkBytes
	if isThinking {
		st.Phase = "thinking"
	} else {
		st.Phase = "streaming"
	}
	s.mu.Unlock()
}

// EndStream finalizes live stream telemetry for the oldest active stream on cascadeID.
func (s *Store) EndStream(cascadeID, account, provider, model string, promptTok, cacheTok, outTok, thinkTok int, abortReason string) {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" {
		return
	}
	s.mu.Lock()
	var targetID string
	if ids := s.cascadeStreams[cid]; len(ids) > 0 {
		targetID = ids[0]
	}
	s.mu.Unlock()
	s.EndStreamByID(targetID, cid, account, provider, model, promptTok, cacheTok, outTok, thinkTok, abortReason)
}

// EndStreamByID finalizes telemetry for one specific streamID without disturbing sibling streams on the same cascadeID.
func (s *Store) EndStreamByID(streamID, cascadeID, account, provider, model string, promptTok, cacheTok, outTok, thinkTok int, abortReason string) {
	sid := strings.TrimSpace(streamID)
	cid := strings.TrimSpace(cascadeID)
	if cid == "" && sid == "" {
		return
	}
	now := time.Now().UnixMilli()
	s.mu.Lock()
	var st *ActiveStreamState
	if sid != "" {
		st = s.activeStreams[sid]
		delete(s.activeStreams, sid)
	}
	if cid == "" && st != nil {
		cid = st.CascadeID
	}
	if cid != "" && sid != "" {
		if ids := s.cascadeStreams[cid]; len(ids) > 0 {
			filtered := ids[:0]
			for _, id := range ids {
				if id != sid {
					filtered = append(filtered, id)
				}
			}
			if len(filtered) == 0 {
				delete(s.cascadeStreams, cid)
			} else {
				s.cascadeStreams[cid] = filtered
			}
		}
	}
	cleanAbort := FormatAbortReason(abortReason)
	if cleanAbort != "" && cid != "" {
		if len(s.lastAbortMap) >= 200 {
			for k := range s.lastAbortMap {
				delete(s.lastAbortMap, k)
				break
			}
		}
		s.lastAbortMap[cid] = cleanAbort
	} else if cleanAbort == "" && cid != "" {
		delete(s.lastAbortMap, cid)
	}
	var startMs, firstTokMs, firstAnswerMs, lastChunkMs, activeGenMs, stallMs int64
	if st != nil {
		startMs = st.StartMs
		firstTokMs = st.FirstTokMs
		firstAnswerMs = st.FirstAnswerMs
		lastChunkMs = st.LastChunkMs
		activeGenMs = st.ActiveGenMs
		stallMs = st.StallMs
		if account == "" {
			account = st.Account
		}
		if provider == "" {
			provider = st.Provider
		}
		if model == "" {
			model = st.Model
		}
	}
	if cid != "" {
		if s.forceRtRescan == nil {
			s.forceRtRescan = map[string]bool{}
		}
		s.forceRtRescan[cid] = true
	}
	s.mu.Unlock()

	if cid == "" {
		return
	}
	s.recordEndedStreamTimings(cid, account, provider, model, now, startMs, firstTokMs, firstAnswerMs, lastChunkMs, activeGenMs, stallMs, promptTok, cacheTok, outTok, thinkTok, cleanAbort)
}

func (s *Store) recordEndedStreamTimings(cid, account, provider, model string, now, startMs, firstTokMs, firstAnswerMs, lastChunkMs, activeGenMs, stallMs int64, promptTok, cacheTok, outTok, thinkTok int, abortReason string) {
	if startMs <= 0 {
		startMs = now
	}
	if lastChunkMs > 0 && now > lastChunkMs {
		tail := now - lastChunkMs
		activeGenMs += tail
		if tail > 2500 {
			stallMs += tail - 2500
		}
	}
	totalMs := now - startMs
	if totalMs < 0 {
		totalMs = 0
	}
	ttftBase := firstTokMs
	if firstAnswerMs > 0 && ttftBase == 0 {
		ttftBase = firstAnswerMs
	}
	ttftMs := int64(0)
	if ttftBase > startMs {
		ttftMs = ttftBase - startMs
	}
	genMs := activeGenMs
	if ttftBase > startMs && (now-ttftBase) > genMs {
		genMs = now - ttftBase
	} else if genMs < minQualifiedMs {
		if ttftBase > startMs {
			genMs = now - ttftBase
		} else {
			genMs = totalMs - ttftMs
		}
	}
	if genMs < 0 {
		genMs = 0
	}
	var tps, e2eTps float64
	rateQuality := "short"
	decodeTok := outTok + thinkTok
	// Detect server-side buffered bursts: long pre-chunk wait (e.g. Pre-TTFT thinking) followed by brief wire flush.
	if genMs >= minQualifiedMs && decodeTok >= minQualifiedTok {
		cand := float64(decodeTok) / (float64(genMs) / 1000.0)
		isShortBurst := genMs < 900 && ttftMs > genMs*3 && cand > 220.0
		isPreTTFTBuffered := thinkTok > 0 && ttftMs > 2000 && float64(ttftMs) > float64(genMs)*1.5 && genMs < 3500 && cand > 320.0
		if isShortBurst || isPreTTFTBuffered {
			rateQuality = "buffered"
		} else if cand <= maxPlausibleTPS {
			tps = float64(int(cand*10+0.5)) / 10.0
			rateQuality = "ok"
		} else {
			rateQuality = "outlier"
		}
	}
	if totalMs >= 150 && decodeTok >= 3 {
		candE2E := float64(decodeTok) / (float64(totalMs) / 1000.0)
		if candE2E <= maxPlausibleTPS {
			e2eTps = float64(int(candE2E*10+0.5)) / 10.0
			if tps == 0 && rateQuality == "short" {
				rateQuality = "buffered"
			}
		}
	}
	if outTok > 0 || thinkTok > 0 || promptTok > 0 || abortReason != "" {
		uncachedInp := promptTok
		inputNorm := false
		if provider != "" {
			inputNorm = true
			if cacheTok > 0 && promptTok >= cacheTok {
				uncachedInp = promptTok - cacheTok
			}
		}
		rec := RouterTimingRecord{
			StartedAt:       startMs,
			EndedAt:         now,
			TS:              now,
			CascadeID:       cid,
			Account:         account,
			Provider:        provider,
			Model:           model,
			InputTokens:     uncachedInp,
			CacheReadTokens: cacheTok,
			OutputTokens:    outTok,
			ThoughtsTokens:  thinkTok,
			TTFTMs:          ttftMs,
			GenMs:           genMs,
			TotalMs:         totalMs,
			StallMs:         stallMs,
			TokPerSec:       tps,
			E2ETokPerSec:    e2eTps,
			RateQuality:     rateQuality,
			AbortReason:     abortReason,
			InputNormalized: inputNorm,
		}
		s.mu.Lock()
		if s.memTimings == nil {
			s.memTimings = map[string][]RouterTimingRecord{}
		}
		if _, exists := s.memTimings[cid]; !exists && len(s.memTimings) >= 100 {
			for k := range s.memTimings {
				delete(s.memTimings, k)
				break
			}
		}
		mt := append(s.memTimings[cid], rec)
		if len(mt) > 32 {
			mt = mt[len(mt)-32:]
		}
		s.memTimings[cid] = mt
		s.mu.Unlock()
		appendRouterTimingIfBrainExists(brainDirPath(), cid, rec)
	}
}

func itoaUint64(v uint64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
