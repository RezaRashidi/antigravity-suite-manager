package usage

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

const (
	brainCacheVersion   = 4
	cleanTitleReadBytes = 64 * 1024
	scanWorkers         = 1
	maxStepCacheEntries = 2
)

type brainCacheFile struct {
	Version int                        `json:"version"`
	Entries map[string]*ScannedSession `json:"entries"`
}

func (s *Store) cacheFilePath() string {
	if s.logFilePath == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(s.logFilePath), "usage_brain_cache.json")
}

func (s *Store) ensureDiskCacheLoaded() {
	s.mu.Lock()
	loaded := s.brainCacheLoaded
	if !loaded {
		s.brainCacheLoaded = true
	}
	cp := s.cacheFilePath()
	s.mu.Unlock()
	if loaded || cp == "" {
		return
	}
	f, err := os.Open(cp)
	if err != nil {
		return
	}
	var doc brainCacheFile
	decErr := json.NewDecoder(bufio.NewReaderSize(f, 32*1024)).Decode(&doc)
	_ = f.Close()
	if decErr != nil || doc.Version != brainCacheVersion || len(doc.Entries) == 0 {
		return
	}
	s.mu.Lock()
	if s.parentOf == nil {
		s.parentOf = map[string]string{}
	}
	for cid, ss := range doc.Entries {
		if ss == nil || ss.CascadeID == "" {
			continue
		}
		if ss.Tools == nil {
			ss.Tools = map[string]int{}
		}
		if ss.Skills == nil {
			ss.Skills = map[string]int{}
		}
		if ss.Projects == nil {
			ss.Projects = map[string]int{}
		}
		ss.Turns = nil
		if _, exists := s.scanned[cid]; !exists {
			s.scanned[cid] = ss
		}
		for _, sc := range ss.SubCIDs {
			if sc != "" && sc != cid {
				s.parentOf[sc] = cid
			}
		}
	}
	s.mu.Unlock()
}

func (s *Store) saveDiskCache(entries map[string]*ScannedSession) {
	cp := s.cacheFilePath()
	if cp == "" || len(entries) == 0 {
		return
	}
	_ = os.MkdirAll(filepath.Dir(cp), 0o700)
	_ = safefs.WriteAtomicStream(cp, 0o600, func(w io.Writer) error {
		bw := bufio.NewWriterSize(w, 32*1024)
		if err := json.NewEncoder(bw).Encode(brainCacheFile{Version: brainCacheVersion, Entries: entries}); err != nil {
			return err
		}
		return bw.Flush()
	})
}

type brainScanTask struct {
	cid      string
	tPath    string
	bound    string
	mtimeMs  int64
	size     int64
	rtSize   int64
	subCIDs  []string
	prevStep *transcriptStepCache
}

func resolveBoundAccount(cid string, bindings, parentOf map[string]string) string {
	if b := strings.TrimSpace(bindings[cid]); b != "" && !strings.EqualFold(b, "unbound") {
		return b
	}
	seen := map[string]bool{cid: true}
	cur := cid
	for depth := 0; depth < 16; depth++ {
		parent := parentOf[cur]
		if parent == "" || seen[parent] {
			break
		}
		seen[parent] = true
		if b := strings.TrimSpace(bindings[parent]); b != "" && !strings.EqualFold(b, "unbound") {
			return b
		}
		cur = parent
	}
	return "unbound"
}

type brainDirCandidate struct {
	cid     string
	tPath   string
	mtimeMs int64
	size    int64
	rtSize  int64
	subCIDs []string
}

func timingPresentOnDisk(disk []RouterTimingRecord, mt RouterTimingRecord) bool {
	for _, existing := range disk {
		if (mt.StartedAt > 0 && existing.StartedAt == mt.StartedAt) ||
			(mt.TS > 0 && existing.TS == mt.TS && existing.OutputTokens == mt.OutputTokens) {
			return true
		}
	}
	return false
}

func filterUndrainedTimings(memRT, diskRT []RouterTimingRecord) []RouterTimingRecord {
	if len(memRT) == 0 || len(diskRT) == 0 {
		return memRT
	}
	var rem []RouterTimingRecord
	for _, mt := range memRT {
		if !timingPresentOnDisk(diskRT, mt) {
			rem = append(rem, mt)
		}
	}
	return rem
}

// SyncBrain refreshes changed ~/.gemini/antigravity/brain transcripts in parallel outside s.mu.
func (s *Store) SyncBrain() (map[string]AccountMeta, map[string]string) {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()

	s.ensureDiskCacheLoaded()
	metaMap, bindings := loadAccountsMetaAndBindings()
	bDir := brainDirPath()
	st, err := os.Stat(bDir)
	if err != nil {
		return metaMap, bindings
	}
	dirMtime := st.ModTime().UnixMilli()

	s.mu.Lock()
	recentOK := time.Since(s.lastBrainScan) < 3*time.Second && len(s.scanned) > 0 && len(s.forceRtRescan) == 0
	prevSnap := make(map[string]*ScannedSession, len(s.scanned))
	for k, v := range s.scanned {
		prevSnap[k] = v
	}
	forceCopy := make(map[string]bool, len(s.forceRtRescan))
	for k, v := range s.forceRtRescan {
		forceCopy[k] = v
	}
	stepSnap := make(map[string]*transcriptStepCache, len(s.stepCache))
	for k, v := range s.stepCache {
		stepSnap[k] = v
	}
	s.mu.Unlock()
	if recentOK {
		return metaMap, bindings
	}

	entries, err := os.ReadDir(bDir)
	if err != nil {
		return metaMap, bindings
	}

	seen := make(map[string]bool, len(entries))
	kept := make(map[string]*ScannedSession, len(entries))
	cands := make([]brainDirCandidate, 0, len(entries))
	parentOf := make(map[string]string, len(entries))

	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		cid := ent.Name()
		tPath := filepath.Join(bDir, cid, ".system_generated", "logs", "transcript.jsonl")
		tSt, tErr := os.Stat(tPath)
		if tErr != nil {
			continue
		}
		seen[cid] = true
		var rtSize int64
		if rSt, rErr := os.Stat(filepath.Join(bDir, cid, ".system_generated", "logs", "router_timings.jsonl")); rErr == nil {
			rtSize = rSt.Size()
		}
		mtimeMs := tSt.ModTime().UnixMilli()
		size := tSt.Size()
		cur := prevSnap[cid]
		var subCIDs []string
		if !forceCopy[cid] && cur != nil && cur.MtimeMs == mtimeMs && cur.Size == size && cur.RtSize == rtSize {
			subCIDs = cur.SubCIDs
		} else {
			subCIDs = readSubagentIDs(filepath.Join(bDir, cid))
		}
		for _, sc := range subCIDs {
			if sc != "" && sc != cid {
				parentOf[sc] = cid
			}
		}
		cands = append(cands, brainDirCandidate{
			cid: cid, tPath: tPath, mtimeMs: mtimeMs, size: size, rtSize: rtSize, subCIDs: subCIDs,
		})
	}

	var tasks []brainScanTask
	for _, c := range cands {
		bound := resolveBoundAccount(c.cid, bindings, parentOf)
		accMeta := lookupAccountMeta(metaMap, bound)
		accKey := strings.ToLower(bound) + ":" + accMeta.Provider
		cur := prevSnap[c.cid]
		if !forceCopy[c.cid] && cur != nil && cur.MtimeMs == c.mtimeMs && cur.Size == c.size && cur.RtSize == c.rtSize && cur.AccKey == accKey {
			kept[c.cid] = cur
			continue
		}
		tasks = append(tasks, brainScanTask{
			cid: c.cid, tPath: c.tPath, bound: bound, mtimeMs: c.mtimeMs, size: c.size, rtSize: c.rtSize,
			subCIDs:  c.subCIDs,
			prevStep: stepSnap[c.cid],
		})
	}

	updatedSteps := map[string]*transcriptStepCache{}
	updatedDetails := map[string]*ScannedSession{}
	diskTimingsByCID := map[string][]RouterTimingRecord{}
	if len(tasks) > 0 {
		ch := make(chan brainScanTask, len(tasks))
		for _, t := range tasks {
			ch <- t
		}
		close(ch)
		workers := scanWorkers
		if len(tasks) < workers {
			workers = len(tasks)
		}
		var resMu sync.Mutex
		var wg sync.WaitGroup
		wg.Add(workers)
		for i := 0; i < workers; i++ {
			go func() {
				defer wg.Done()
				for task := range ch {
					parsed, nextStep, dTimings := scanTranscriptFileWithMemCached(task.cid, task.tPath, task.bound, task.mtimeMs, task.size, task.rtSize, metaMap, task.subCIDs, nil, task.prevStep)
					if parsed != nil {
						compact := parsed.compactSummary()
						resMu.Lock()
						kept[task.cid] = compact
						updatedDetails[task.cid] = parsed
						if nextStep != nil {
							updatedSteps[task.cid] = nextStep
						}
						if len(dTimings) > 0 {
							diskTimingsByCID[task.cid] = dTimings
						}
						resMu.Unlock()
					}
				}
			}()
		}
		wg.Wait()
	}

	subSet := map[string]bool{}
	for _, sess := range kept {
		for _, sc := range sess.SubCIDs {
			subSet[sc] = true
		}
	}
	for cid, sess := range kept {
		wantSub := subSet[sess.CascadeID]
		if sess.IsSubagent != wantSub {
			cp := *sess
			cp.IsSubagent = wantSub
			kept[cid] = &cp
		}
	}

	s.mu.Lock()
	s.scanned = kept
	s.subagentIDs = subSet
	s.parentOf = parentOf
	s.brainDirMtime = dirMtime
	s.lastBrainScan = time.Now()
	if s.stepCache == nil {
		s.stepCache = map[string]*transcriptStepCache{}
	}
	for cid, sc := range updatedSteps {
		putStepCacheUnlocked(s, cid, sc)
	}
	for cid, fullSess := range updatedDetails {
		putDetailCacheUnlocked(s, cid, fullSess)
	}
	for _, task := range tasks {
		delete(s.forceRtRescan, task.cid)
		if dTimings := diskTimingsByCID[task.cid]; len(dTimings) > 0 && len(s.memTimings[task.cid]) > 0 {
			rem := filterUndrainedTimings(s.memTimings[task.cid], dTimings)
			if len(rem) == 0 {
				delete(s.memTimings, task.cid)
			} else {
				s.memTimings[task.cid] = rem
			}
		}
	}
	s.mu.Unlock()

	if len(tasks) > 0 {
		s.saveDiskCache(kept)
		debug.FreeOSMemory()
	}
	return metaMap, bindings
}

// SyncSingleBrain refreshes only one cascade directory (plus subagent links) without scanning all 500+ brain folders.
func (s *Store) SyncSingleBrain(cascadeID string) (map[string]AccountMeta, map[string]string) {
	cid := strings.TrimSpace(cascadeID)
	if cid == "" {
		return s.SyncBrain()
	}
	if !isValidCascadeID(cid) {
		return map[string]AccountMeta{}, map[string]string{}
	}
	s.scanMu.Lock()
	defer s.scanMu.Unlock()

	s.ensureDiskCacheLoaded()
	metaMap, bindings := loadAccountsMetaAndBindings()
	bDir := brainDirPath()
	tPath := filepath.Join(bDir, cid, ".system_generated", "logs", "transcript.jsonl")
	tSt, err := os.Stat(tPath)
	if err != nil {
		return metaMap, bindings
	}
	var rtSize int64
	if rSt, rErr := os.Stat(filepath.Join(bDir, cid, ".system_generated", "logs", "router_timings.jsonl")); rErr == nil {
		rtSize = rSt.Size()
	}
	s.mu.Lock()
	parentSnap := make(map[string]string, len(s.parentOf))
	for k, v := range s.parentOf {
		parentSnap[k] = v
	}
	s.mu.Unlock()
	bound := resolveBoundAccount(cid, bindings, parentSnap)
	accMeta := lookupAccountMeta(metaMap, bound)
	accKey := strings.ToLower(bound) + ":" + accMeta.Provider
	mtimeMs := tSt.ModTime().UnixMilli()
	size := tSt.Size()

	s.mu.Lock()
	cur := s.scanned[cid]
	memRT := append([]RouterTimingRecord(nil), s.memTimings[cid]...)
	forceRt := s.forceRtRescan[cid]
	prevStep := s.stepCache[cid]
	upToDate := !forceRt && cur != nil && cur.MtimeMs == mtimeMs && cur.Size == size && cur.RtSize == rtSize && cur.AccKey == accKey && len(memRT) == 0
	s.mu.Unlock()
	if upToDate {
		return metaMap, bindings
	}

	subCIDs := readSubagentIDs(filepath.Join(bDir, cid))
	parsed, nextStep, diskTimings := scanTranscriptFileWithMemCached(cid, tPath, bound, mtimeMs, size, rtSize, metaMap, subCIDs, memRT, prevStep)
	if parsed != nil {
		compact := parsed.compactSummary()
		s.mu.Lock()
		compact.IsSubagent = s.subagentIDs[cid]
		s.scanned[cid] = compact
		delete(s.forceRtRescan, cid)
		if nextStep != nil {
			putStepCacheUnlocked(s, cid, nextStep)
		}
		putDetailCacheUnlocked(s, cid, parsed)
		if len(diskTimings) > 0 && len(s.memTimings[cid]) > 0 {
			rem := filterUndrainedTimings(s.memTimings[cid], diskTimings)
			if len(rem) == 0 {
				delete(s.memTimings, cid)
			} else {
				s.memTimings[cid] = rem
			}
		}
		s.mu.Unlock()
		if size >= (2 << 20) {
			debug.FreeOSMemory()
		}
	}
	return metaMap, bindings
}

// ExtractCleanTitle extracts a clean title from the first 64KB of transcript.jsonl without loading huge files.
func ExtractCleanTitle(homeDir, cascadeID string) string {
	const openTag = "<USER_REQUEST>"
	const closeTag = "</USER_REQUEST>"
	brainFile := filepath.Join(homeDir, ".gemini", "antigravity", "brain", filepath.Base(cascadeID), ".system_generated", "logs", "transcript.jsonl")
	f, err := os.Open(brainFile)
	if err != nil {
		return CleanTagText(cascadeID)
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, cleanTitleReadBytes))
	if err != nil {
		return CleanTagText(cascadeID)
	}
	txt := string(raw)
	up := strings.ToUpper(txt)
	if idx := strings.Index(up, openTag); idx >= 0 {
		rest := txt[idx+len(openTag):]
		if endIdx := strings.Index(strings.ToUpper(rest), closeTag); endIdx >= 0 {
			rest = rest[:endIdx]
		}
		if clean := strings.TrimSpace(strings.ReplaceAll(rest, `\n`, " ")); clean != "" {
			runes := []rune(clean)
			if len(runes) > 80 {
				return string(runes[:80])
			}
			return clean
		}
	}
	return cascadeID
}

// CleanTagText strips unclosed USER_REQUEST tags in O(N) time without backtracking.
func CleanTagText(s string) string {
	low := strings.ToLower(s)
	const o = "<user_request>"
	const c = "</user_request>"
	if idx := strings.Index(low, o); idx >= 0 {
		rest := s[idx+len(o):]
		if eIdx := strings.Index(strings.ToLower(rest), c); eIdx >= 0 {
			rest = rest[:eIdx]
		}
		return strings.TrimSpace(rest)
	}
	return strings.TrimSpace(s)
}
