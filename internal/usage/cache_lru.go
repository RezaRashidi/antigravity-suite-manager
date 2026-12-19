package usage

import (
	"os"
	"path/filepath"
	"runtime/debug"
	"time"
)

const (
	maxAuditCacheEntries  = 2
	maxDetailCacheEntries = 3
)

func putDetailCacheUnlocked(s *Store, cid string, parsed *ScannedSession) {
	if s == nil || parsed == nil || cid == "" {
		return
	}
	if s.detailCache == nil {
		s.detailCache = map[string]*sessionDetailCache{}
	}
	if _, exists := s.detailCache[cid]; !exists && len(s.detailCache) >= maxDetailCacheEntries {
		var oldestK string
		var oldestAt time.Time
		for k, v := range s.detailCache {
			if oldestK == "" || v == nil || v.lastUsed.Before(oldestAt) {
				oldestK = k
				if v != nil {
					oldestAt = v.lastUsed
				}
			}
		}
		if oldestK != "" {
			delete(s.detailCache, oldestK)
		}
	}
	s.detailCache[cid] = &sessionDetailCache{
		mtimeMs:  parsed.MtimeMs,
		size:     parsed.Size,
		rtSize:   parsed.RtSize,
		accKey:   parsed.AccKey,
		turns:    append([]ScannedTurn(nil), parsed.Turns...),
		ttfts:    append([]int64(nil), parsed.TTFTs...),
		lastUsed: time.Now(),
	}
}

// loadSessionTurns retrieves full per-turn breakdown rows on demand via a small LRU cache (cap 3)
// instead of holding full turn arrays across hundreds of inactive sessions in RAM.
func (s *Store) loadSessionTurns(cid string, scanned *ScannedSession, metaMap map[string]AccountMeta, bindings map[string]string) ([]ScannedTurn, []int64) {
	if cid == "" {
		return nil, nil
	}
	if scanned != nil && len(scanned.Turns) > 0 {
		return scanned.Turns, scanned.TTFTs
	}

	s.mu.Lock()
	if cur := s.scanned[cid]; cur != nil {
		scanned = cur
	}
	if dc := s.detailCache[cid]; dc != nil {
		match := scanned == nil || (dc.mtimeMs == scanned.MtimeMs && dc.size == scanned.Size && dc.rtSize == scanned.RtSize && dc.accKey == scanned.AccKey)
		if match {
			dc.lastUsed = time.Now()
			turns := append([]ScannedTurn(nil), dc.turns...)
			ttfts := append([]int64(nil), dc.ttfts...)
			s.mu.Unlock()
			return turns, ttfts
		}
	}
	if scanned != nil && len(scanned.Turns) > 0 {
		turns := append([]ScannedTurn(nil), scanned.Turns...)
		ttfts := append([]int64(nil), scanned.TTFTs...)
		s.mu.Unlock()
		return turns, ttfts
	}
	memRT := append([]RouterTimingRecord(nil), s.memTimings[cid]...)
	prevStep := s.stepCache[cid]
	s.mu.Unlock()

	tPath := filepath.Join(brainDirPath(), cid, ".system_generated", "logs", "transcript.jsonl")
	st, err := os.Stat(tPath)
	if err != nil {
		if scanned != nil {
			return nil, scanned.TTFTs
		}
		return nil, nil
	}
	var rtSize int64
	if rSt, rErr := os.Stat(filepath.Join(filepath.Dir(tPath), "router_timings.jsonl")); rErr == nil {
		rtSize = rSt.Size()
	}
	s.mu.Lock()
	parentSnap := make(map[string]string, len(s.parentOf))
	for k, v := range s.parentOf {
		parentSnap[k] = v
	}
	s.mu.Unlock()
	bound := resolveBoundAccount(cid, bindings, parentSnap)
	if bound == "unbound" && scanned != nil && scanned.AccountEmail != "" {
		bound = scanned.AccountEmail
	}

	s.scanMu.Lock()
	parsed, nextStep, _ := scanTranscriptFileWithMemCached(cid, tPath, bound, st.ModTime().UnixMilli(), st.Size(), rtSize, metaMap, readSubagentIDs(filepath.Join(brainDirPath(), cid)), memRT, prevStep)
	s.scanMu.Unlock()
	if parsed == nil {
		if scanned != nil {
			return nil, scanned.TTFTs
		}
		return nil, nil
	}

	s.mu.Lock()
	if nextStep != nil {
		putStepCacheUnlocked(s, cid, nextStep)
	}
	putDetailCacheUnlocked(s, cid, parsed)
	turns := append([]ScannedTurn(nil), parsed.Turns...)
	ttfts := append([]int64(nil), parsed.TTFTs...)
	s.mu.Unlock()

	if st.Size() >= (2 << 20) {
		debug.FreeOSMemory()
	}
	return turns, ttfts
}

func putStepCacheUnlocked(s *Store, cid string, sc *transcriptStepCache) {
	if s == nil || sc == nil || cid == "" {
		return
	}
	if s.stepCache == nil {
		s.stepCache = map[string]*transcriptStepCache{}
	}
	if sc.lastUsed.IsZero() {
		sc.lastUsed = time.Now()
	}
	if _, exists := s.stepCache[cid]; !exists && len(s.stepCache) >= maxStepCacheEntries {
		var oldestK string
		var oldestAt time.Time
		for k, v := range s.stepCache {
			if oldestK == "" || v == nil || v.lastUsed.Before(oldestAt) {
				oldestK = k
				if v != nil {
					oldestAt = v.lastUsed
				}
			}
		}
		if oldestK != "" {
			delete(s.stepCache, oldestK)
		}
	}
	s.stepCache[cid] = sc
}

// EvictIdleCaches trims inactive step, audit, and full-turn detail caches older than maxIdle
// and releases unused heap spans back to the OS.
func (s *Store) EvictIdleCaches(maxIdle time.Duration) int {
	if s == nil || maxIdle <= 0 {
		return 0
	}
	cutoff := time.Now().Add(-maxIdle)
	evicted := 0

	s.mu.Lock()
	for k, v := range s.stepCache {
		if v == nil || v.lastUsed.IsZero() || v.lastUsed.Before(cutoff) {
			delete(s.stepCache, k)
			evicted++
		}
	}
	for k, v := range s.detailCache {
		if v == nil || v.lastUsed.IsZero() || v.lastUsed.Before(cutoff) {
			delete(s.detailCache, k)
			evicted++
		}
	}
	s.mu.Unlock()

	s.scanMu.Lock()
	for k, v := range s.auditCache {
		if v == nil || v.lastUsed.IsZero() || v.lastUsed.Before(cutoff) {
			delete(s.auditCache, k)
			evicted++
		}
	}
	s.scanMu.Unlock()

	if evicted > 0 {
		debug.FreeOSMemory()
	}
	return evicted
}
