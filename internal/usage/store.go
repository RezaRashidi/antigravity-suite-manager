package usage

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const maxLiveTurns = 200

// Store maintains bounded live turn telemetry and an incremental offset JSONL + brain transcript scanner.
type Store struct {
	mu               sync.Mutex
	scanMu           sync.Mutex
	turns            []TurnRecord
	byCascade        map[string]*AuditSession
	logOffset        int64
	logFilePath      string
	logFileSize      int64
	scanned          map[string]*ScannedSession
	subagentIDs      map[string]bool
	parentOf         map[string]string
	brainCacheLoaded bool
	lastBrainScan    time.Time
	brainDirMtime    int64
	activeStreams    map[string]*ActiveStreamState
	cascadeStreams   map[string][]string
	streamSeq        atomic.Uint64
	auditLocks       [16]sync.Mutex
	lastAbortMap     map[string]string
	memTimings       map[string][]RouterTimingRecord
	forceRtRescan    map[string]bool
	stepCache        map[string]*transcriptStepCache
	auditCache       map[string]*auditDetailCache
	detailCache      map[string]*sessionDetailCache
}

type sessionDetailCache struct {
	mtimeMs  int64
	size     int64
	rtSize   int64
	accKey   string
	turns    []ScannedTurn
	ttfts    []int64
	lastUsed time.Time
}

// NewStore creates a usage Store tracking usage_turns.jsonl inside ConfigDir and ~/.gemini/antigravity/brain.
func NewStore() *Store {
	return &Store{
		byCascade:      map[string]*AuditSession{},
		logFilePath:    filepath.Join(paths.ConfigDir(), "logs", "usage_turns.jsonl"),
		scanned:        map[string]*ScannedSession{},
		subagentIDs:    map[string]bool{},
		parentOf:       map[string]string{},
		activeStreams:  map[string]*ActiveStreamState{},
		cascadeStreams: map[string][]string{},
		lastAbortMap:   map[string]string{},
		memTimings:     map[string][]RouterTimingRecord{},
		forceRtRescan:  map[string]bool{},
		stepCache:      map[string]*transcriptStepCache{},
		auditCache:     map[string]*auditDetailCache{},
		detailCache:    map[string]*sessionDetailCache{},
	}
}

func isValidCascadeID(cid string) bool {
	return cid != "" && cid != "." && cid != ".." && !strings.ContainsAny(cid, "/\\")
}

// RecordTurn records a completed request turn in memory (bounded to 200) and appends one JSONL line.
func (s *Store) RecordTurn(rec TurnRecord) {
	if rec.TS == 0 {
		rec.TS = time.Now().UnixMilli()
	}
	totalPrompt := rec.PromptTok + rec.CachedTok
	if !rec.InputNormalized {
		if rec.CachedTok > 0 && rec.PromptTok >= rec.CachedTok {
			totalPrompt = rec.PromptTok
			rec.PromptTok = rec.PromptTok - rec.CachedTok
		}
		rec.InputNormalized = true
	}
	if rec.CostUSD == 0 {
		rec.CostUSD = ComputeCostUSD(rec.Model, totalPrompt, rec.CachedTok, rec.OutputTok)
	}
	decodeTok := rec.OutputTok + rec.ThoughtTok
	if rec.DurationMs >= minQualifiedMs && decodeTok >= minQualifiedTok && rec.TokPerSec == 0 {
		cand := float64(decodeTok) / (float64(rec.DurationMs) / 1000.0)
		if cand <= maxPlausibleTPS {
			rec.TokPerSec = float64(int(cand*10+0.5)) / 10.0
		}
	}
	if rec.CacheStatus == "" && totalPrompt > 0 {
		switch {
		case rec.CachedTok > 0:
			rec.CacheStatus = "HIT"
		case totalPrompt < 1024:
			rec.CacheStatus = "BELOW_MIN"
		default:
			rec.CacheStatus = "MISS"
		}
	}

	cid := strings.TrimSpace(rec.CascadeID)
	resolvedTitle := ""
	if cid != "" {
		s.mu.Lock()
		_, hasSess := s.byCascade[cid]
		s.mu.Unlock()
		if !hasSess {
			resolvedTitle = ExtractCleanTitle(paths.HomeDir(), cid)
		}
	}

	s.mu.Lock()
	s.applyTurnUnlocked(rec, resolvedTitle)
	fp := s.logFilePath
	s.mu.Unlock()

	if fp != "" {
		if err := os.MkdirAll(filepath.Dir(fp), 0o700); err == nil {
			if line, mErr := json.Marshal(rec); mErr == nil {
				if f, oErr := os.OpenFile(fp, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); oErr == nil {
					_, _ = f.Write(append(line, '\n'))
					_ = f.Close()
				}
			}
		}
	}
}

func (s *Store) applyTurnUnlocked(rec TurnRecord, title string) {
	if len(s.turns) >= maxLiveTurns {
		copy(s.turns, s.turns[1:])
		s.turns[len(s.turns)-1] = rec
	} else {
		s.turns = append(s.turns, rec)
	}
	cid := strings.TrimSpace(rec.CascadeID)
	if cid == "" {
		return
	}
	sess, ok := s.byCascade[cid]
	if !ok {
		if len(s.byCascade) >= 500 {
			var oldestKey string
			var oldestTS int64
			for k, v := range s.byCascade {
				if oldestKey == "" || v.UpdatedAt < oldestTS {
					oldestKey = k
					oldestTS = v.UpdatedAt
				}
			}
			if oldestKey != "" {
				delete(s.byCascade, oldestKey)
			}
		}
		if title == "" {
			title = cid
		}
		sess = &AuditSession{CascadeID: cid, Title: title}
		s.byCascade[cid] = sess
	}
	sess.Turns++
	if rec.Account != "" {
		sess.Account = rec.Account
	}
	if rec.Model != "" {
		sess.Model = rec.Model
	}
	sess.PromptTok += rec.PromptTok
	sess.CachedTok += rec.CachedTok
	sess.OutputTok += rec.OutputTok
	sess.CostUSD += rec.CostUSD
	if rec.TS > sess.UpdatedAt {
		sess.UpdatedAt = rec.TS
	}
}

// SyncIncremental reads only newly appended usage_turns.jsonl bytes cleanly outside s.mu.
func (s *Store) SyncIncremental() (int64, error) {
	s.mu.Lock()
	logPath := s.logFilePath
	prevOffset := s.logOffset
	prevSize := s.logFileSize
	knownCids := make(map[string]bool, len(s.byCascade))
	for k := range s.byCascade {
		knownCids[k] = true
	}
	s.mu.Unlock()

	fi, err := os.Stat(logPath)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	reset := fi.Size() < prevSize
	startOffset := prevOffset
	if reset {
		startOffset = 0
		knownCids = map[string]bool{}
	}
	if fi.Size() == startOffset {
		return 0, nil
	}
	f, err := os.Open(logPath)
	if err != nil {
		return 0, err
	}
	if _, err := f.Seek(startOffset, io.SeekStart); err != nil {
		_ = f.Close()
		return 0, err
	}
	reader := bufio.NewReaderSize(f, 32*1024)
	var overflow bytes.Buffer
	var consumedBytes int64
	var parsed []TurnRecord
	needTitles := map[string]string{}
	for {
		line, complete, rErr := readLineReusable(reader, &overflow)
		if !complete {
			// Do not advance offset past an incomplete trailing line without newline.
			break
		}
		consumedBytes += int64(len(line))
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var rec TurnRecord
			if json.Unmarshal(trimmed, &rec) == nil {
				if !rec.InputNormalized {
					if rec.CachedTok > 0 && rec.PromptTok >= rec.CachedTok && rec.Provider != "" {
						rec.PromptTok -= rec.CachedTok
					}
					rec.InputNormalized = true
				}
				parsed = append(parsed, rec)
				if cid := strings.TrimSpace(rec.CascadeID); cid != "" && !knownCids[cid] {
					if _, seen := needTitles[cid]; !seen {
						needTitles[cid] = ""
					}
				}
			}
		}
		if rErr != nil {
			break
		}
	}
	_ = f.Close()

	home := paths.HomeDir()
	for cid := range needTitles {
		needTitles[cid] = ExtractCleanTitle(home, cid)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.logOffset != prevOffset || s.logFileSize != prevSize {
		return 0, nil
	}
	if reset {
		s.logOffset = 0
		s.turns = nil
		s.byCascade = map[string]*AuditSession{}
	}
	for _, rec := range parsed {
		s.applyTurnUnlocked(rec, needTitles[strings.TrimSpace(rec.CascadeID)])
	}
	s.logOffset += consumedBytes
	s.logFileSize = fi.Size()
	return consumedBytes, nil
}
