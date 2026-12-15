// Package errlog provides thread-safe, 200MB-bounded, 7-day-retained structured JSONL error logging and App/LS log tailing.
package errlog

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

const (
	// ActiveFilename is the active daily error JSONL file.
	ActiveFilename = "errors.jsonl"
	// RetentionDays controls how many days rotated error logs are kept on disk.
	RetentionDays = 7
	// MaxSingleFileBytes caps each error log file at 200 MiB before intra-day rotation.
	MaxSingleFileBytes int64 = 200 * 1024 * 1024
)

var (
	reRotatedName = regexp.MustCompile(`^errors-(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.jsonl$`)
	writeMu       sync.Mutex
	dirLogStates  = map[string]*dirLogState{}
)

type dirLogState struct {
	activeSize   int64
	activeDay    string
	lastPruneDay string
	initialized  bool
}

// Record mirrors the JSONL schema shared between Go daemon, router, CLI, and GUI.
type Record struct {
	ErrorID          string   `json:"errorId"`
	TS               string   `json:"ts"`
	LocalTime        string   `json:"localTime"`
	Source           string   `json:"source"`
	Category         string   `json:"category"`
	Model            string   `json:"model,omitempty"`
	CascadeID        string   `json:"cascadeId,omitempty"`
	Account          string   `json:"account,omitempty"`
	RequestedAccount string   `json:"requestedAccount,omitempty"`
	ActualAccount    string   `json:"actualAccount,omitempty"`
	FailoverChain    []string `json:"failoverChain,omitempty"`
	StatusCode       int      `json:"statusCode,omitempty"`
	Reason           string   `json:"reason,omitempty"`
	Path             string   `json:"path,omitempty"`
	Proxy            string   `json:"proxy,omitempty"`
	LatencyMs        *int64   `json:"latencyMs,omitempty"`
	DurationMs       *int64   `json:"durationMs,omitempty"`
	Attempt          int      `json:"attempt,omitempty"`
	Phase            string   `json:"phase,omitempty"`
	CorrID           string   `json:"corrId,omitempty"`
	Repeated         int      `json:"repeated,omitempty"`
	ProxySource      string   `json:"proxySource,omitempty"`
	LSVersion        string   `json:"lsVersion,omitempty"`
	AppVersion       string   `json:"appVersion,omitempty"`
	Error            string   `json:"error"`
	BodySnippet      string   `json:"bodySnippet,omitempty"`
}

// Options configures retention/size bounds, dedup policy, and target directory (useful for isolated tests).
type Options struct {
	Dir                string
	RetentionDays      int
	MaxSingleFileBytes int64
	Now                time.Time
	DedupWindow        time.Duration
	DisableDedup       bool
}

// Dir resolves the structured error log directory, respecting ANTIGRAVITY_ERROR_LOG_DIR.
func Dir() string {
	if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ERROR_LOG_DIR")); env != "" {
		return env
	}
	return filepath.Join(paths.ConfigDir(), "logs")
}

// GenerateID builds an ERR-YYYYMMDD-XXXXXX identifier.
func GenerateID(now time.Time) string {
	if now.IsZero() {
		now = time.Now()
	}
	var b [3]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("ERR-%s-%s", now.Format("20060102"), strings.ToUpper(hex.EncodeToString(b[:])))
}

// RotateIfNeeded performs daily + 200MB size rotation and prunes archives older than RetentionDays (7 days).
func RotateIfNeeded(opts Options) ([]string, error) {
	writeMu.Lock()
	defer writeMu.Unlock()
	return rotateIfNeededLocked(opts)
}

func getOrCreateDirLogStateLocked(dir string) *dirLogState {
	if st := dirLogStates[dir]; st != nil {
		return st
	}
	if len(dirLogStates) >= 32 {
		for k := range dirLogStates {
			delete(dirLogStates, k)
			break
		}
	}
	st := &dirLogState{}
	dirLogStates[dir] = st
	return st
}

func rotateIfNeededLocked(opts Options) ([]string, error) {
	dir, now, retDays, maxBytes := resolveRotateParams(opts)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	todayStr := now.Format("2006-01-02")
	activePath := filepath.Join(dir, ActiveFilename)
	st := getOrCreateDirLogStateLocked(dir)
	if fileInfo, err := os.Stat(activePath); err == nil {
		st.activeSize = fileInfo.Size()
		st.activeDay = fileInfo.ModTime().Format("2006-01-02")
		if fileInfo.Size() > 0 && (st.activeDay != todayStr || fileInfo.Size() >= maxBytes) {
			dst := nextArchivePath(dir, st.activeDay)
			if rErr := os.Rename(activePath, dst); rErr != nil {
				return nil, fmt.Errorf("rotate active error log: %w", rErr)
			}
			st.activeSize = 0
			st.activeDay = todayStr
		}
	} else {
		st.activeSize = 0
		st.activeDay = todayStr
	}
	st.initialized = true
	st.lastPruneDay = todayStr
	return pruneArchivesLocked(dir, now, retDays)
}

func resolveRotateParams(opts Options) (dir string, now time.Time, retDays int, maxBytes int64) {
	dir = strings.TrimSpace(opts.Dir)
	if dir == "" {
		dir = Dir()
	}
	now = opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	retDays = opts.RetentionDays
	if retDays <= 0 {
		retDays = RetentionDays
	}
	maxBytes = opts.MaxSingleFileBytes
	if maxBytes <= 0 {
		maxBytes = MaxSingleFileBytes
	}
	return dir, now, retDays, maxBytes
}

func prepareActiveWriteLocked(opts Options, incomingBytes int64) (string, error) {
	dir, now, retDays, maxBytes := resolveRotateParams(opts)
	todayStr := now.Format("2006-01-02")
	st := getOrCreateDirLogStateLocked(dir)

	// Fast path: directory already initialized today and active file stays below size cap.
	// When tests pass explicit Now or MaxSingleFileBytes, stat activePath so os.Chtimes/os.WriteFile fixtures are honored.
	needStat := !st.initialized || st.activeDay != todayStr || st.activeSize+incomingBytes > maxBytes || !opts.Now.IsZero() || opts.MaxSingleFileBytes > 0
	rotated := false
	if needStat {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", err
		}
		activePath := filepath.Join(dir, ActiveFilename)
		if fi, err := os.Stat(activePath); err == nil {
			st.activeSize = fi.Size()
			st.activeDay = fi.ModTime().Format("2006-01-02")
			if fi.Size() > 0 && (st.activeDay != todayStr || fi.Size() >= maxBytes) {
				dst := nextArchivePath(dir, st.activeDay)
				if rErr := os.Rename(activePath, dst); rErr != nil {
					return "", fmt.Errorf("rotate active error log: %w", rErr)
				}
				st.activeSize = 0
				st.activeDay = todayStr
				rotated = true
			}
		} else {
			st.activeSize = 0
			st.activeDay = todayStr
		}
	}
	if !st.initialized || rotated || st.lastPruneDay != todayStr {
		if _, err := pruneArchivesLocked(dir, now, retDays); err != nil {
			return "", err
		}
		st.lastPruneDay = todayStr
	}
	st.initialized = true
	return dir, nil
}

func pruneArchivesLocked(dir string, now time.Time, retDays int) ([]string, error) {
	cutoffDay := now.AddDate(0, 0, -retDays).Format("2006-01-02")
	var kept []string
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, ent := range ents {
		if ent.IsDir() {
			continue
		}
		m := reRotatedName.FindStringSubmatch(ent.Name())
		if m == nil {
			continue
		}
		p := filepath.Join(dir, ent.Name())
		fileDay := m[1]
		tooOld := fileDay <= cutoffDay
		if !tooOld {
			if st, sErr := ent.Info(); sErr == nil {
				age := now.Sub(st.ModTime())
				if age >= time.Duration(retDays)*24*time.Hour {
					tooOld = true
				}
			}
		}
		if tooOld {
			_ = os.Remove(p)
			continue
		}
		kept = append(kept, ent.Name())
	}
	slices.Sort(kept)
	return kept, nil
}

func nextArchivePath(dir, dateStr string) string {
	base := filepath.Join(dir, fmt.Sprintf("errors-%s.jsonl", dateStr))
	if _, err := os.Stat(base); os.IsNotExist(err) {
		return base
	}
	for idx := 1; idx < 1000; idx++ {
		cand := filepath.Join(dir, fmt.Sprintf("errors-%s.%d.jsonl", dateStr, idx))
		if _, err := os.Stat(cand); os.IsNotExist(err) {
			return cand
		}
	}
	return filepath.Join(dir, fmt.Sprintf("errors-%s.%d.jsonl", dateStr, time.Now().UnixNano()))
}

// Log sanitizes and appends a structured error record into errors.jsonl with 200MB rotation and 7-day retention.
func Log(rec Record, opts Options) (Record, error) {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	if rec.ErrorID == "" {
		rec.ErrorID = GenerateID(now)
	}
	if rec.TS == "" {
		rec.TS = now.UTC().Format(time.RFC3339Nano)
	}
	if rec.LocalTime == "" {
		rec.LocalTime = now.Format("2006-01-02 15:04:05")
	}
	if rec.Source == "" {
		rec.Source = "go_daemon"
	}
	if rec.Category == "" {
		rec.Category = "error"
	}
	rec.Error = redact.Text(rec.Error)
	rec.Reason = redact.Text(rec.Reason)
	rec.BodySnippet = truncateUTF8(redact.Text(rec.BodySnippet), 1500)
	rec.Path = redact.Text(rec.Path)
	rec.Proxy = redact.ProxyURL(rec.Proxy)

	dir := strings.TrimSpace(opts.Dir)
	if dir == "" {
		dir = Dir()
	}

	writeMu.Lock()
	defer writeMu.Unlock()
	if skip, prev := shouldCoalesceLocked(dir, &rec, now, opts); skip {
		return prev, nil
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return rec, err
	}
	line = append(line, '\n')
	activeDir, rErr := prepareActiveWriteLocked(Options{
		Dir:                dir,
		RetentionDays:      opts.RetentionDays,
		MaxSingleFileBytes: opts.MaxSingleFileBytes,
		Now:                now,
	}, int64(len(line)))
	if rErr != nil {
		return rec, rErr
	}
	f, err := os.OpenFile(filepath.Join(activeDir, ActiveFilename), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return rec, err
	}
	n, wErr := f.Write(line)
	cErr := f.Close()
	if n > 0 {
		if st := dirLogStates[activeDir]; st != nil {
			st.activeSize += int64(n)
		}
	}
	if wErr != nil {
		return rec, wErr
	}
	return rec, cErr
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
