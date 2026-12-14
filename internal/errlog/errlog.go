// Package errlog provides thread-safe, 200MB-bounded, 7-day-retained structured JSONL error logging and App/LS log tailing.
package errlog

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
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
	Attempt          int      `json:"attempt,omitempty"`
	Error            string   `json:"error"`
	BodySnippet      string   `json:"bodySnippet,omitempty"`
}

// Options configures retention/size bounds and target directory (useful for isolated tests).
type Options struct {
	Dir                string
	RetentionDays      int
	MaxSingleFileBytes int64
	Now                time.Time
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
	line, err := json.Marshal(rec)
	if err != nil {
		return rec, err
	}
	line = append(line, '\n')

	writeMu.Lock()
	defer writeMu.Unlock()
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

// ReadTailAppLogs reads redacted tail lines from Antigravity App/IDE main.log and language_server.log.
func ReadTailAppLogs(target, filter string, maxLines int) []string {
	if maxLines <= 0 {
		maxLines = 40
	}
	home := paths.HomeDir()
	var dirs []string
	switch strings.ToLower(strings.TrimSpace(target)) {
	case "ide":
		dirs = []string{filepath.Join(home, ".config", "Antigravity IDE", "logs")}
	case "app":
		dirs = []string{filepath.Join(home, ".config", "Antigravity", "logs")}
	default:
		dirs = []string{
			filepath.Join(home, ".config", "Antigravity", "logs"),
			filepath.Join(home, ".config", "Antigravity IDE", "logs"),
		}
	}
	q := strings.ToLower(strings.TrimSpace(filter))
	var out []string
	for _, d := range dirs {
		for _, name := range []string{"language_server.log", "main.log"} {
			tail := readFileTail(filepath.Join(d, name), 256*1024, maxLines, q)
			if tail != "" {
				out = append(out, "=== "+d+"/"+name+" ===\n"+redact.Text(tail))
			}
		}
	}
	return out
}

func readFileTail(filePath string, maxBytes int64, maxLines int, filterLower string) string {
	f, err := os.Open(filePath)
	if err != nil {
		return ""
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() <= 0 {
		return ""
	}
	offset := int64(0)
	if st.Size() > maxBytes {
		offset = st.Size() - maxBytes
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil || len(raw) == 0 {
		return ""
	}
	txt := string(raw)
	if offset > 0 {
		if nl := strings.IndexByte(txt, '\n'); nl >= 0 {
			txt = txt[nl+1:]
		}
	}
	var kept []string
	for _, ln := range strings.Split(strings.TrimSpace(txt), "\n") {
		if filterLower == "" || strings.Contains(strings.ToLower(ln), filterLower) {
			kept = append(kept, ln)
		}
	}
	if maxLines > 0 && len(kept) > maxLines {
		kept = kept[len(kept)-maxLines:]
	}
	return strings.Join(kept, "\n")
}

// ReadRecent scans recent structured error records from logs/errors*.jsonl newest-first.
func ReadRecent(filterErrorID, search, model, category string, limit int) []Record {
	if limit <= 0 {
		limit = 50
	}
	dir := Dir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []Record{}
	}
	type fileMeta struct {
		name     string
		isActive bool
		modTime  time.Time
	}
	var files []fileMeta
	for _, e := range entries {
		if e.IsDir() || !strings.HasPrefix(e.Name(), "errors") || !strings.HasSuffix(e.Name(), ".jsonl") {
			continue
		}
		var mod time.Time
		if info, iErr := e.Info(); iErr == nil {
			mod = info.ModTime()
		}
		files = append(files, fileMeta{
			name:     e.Name(),
			isActive: e.Name() == ActiveFilename,
			modTime:  mod,
		})
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].isActive != files[j].isActive {
			return files[i].isActive
		}
		if !files[i].modTime.Equal(files[j].modTime) {
			return files[i].modTime.After(files[j].modTime)
		}
		return files[i].name > files[j].name
	})

	idQ := strings.ToLower(strings.TrimSpace(filterErrorID))
	searchQ := strings.ToLower(strings.TrimSpace(search))
	modelQ := strings.ToLower(strings.TrimSpace(model))
	catQ := strings.ToLower(strings.TrimSpace(category))
	var out []Record
	for _, fm := range files {
		raw := readFileTail(filepath.Join(dir, fm.name), 2*1024*1024, 0, "")
		if raw == "" {
			continue
		}
		lines := strings.Split(raw, "\n")
		for idx := len(lines) - 1; idx >= 0; idx-- {
			t := strings.TrimSpace(lines[idx])
			if t == "" {
				continue
			}
			var rec Record
			if json.Unmarshal([]byte(t), &rec) != nil {
				continue
			}
			if idQ != "" && !strings.Contains(strings.ToLower(rec.ErrorID), idQ) {
				continue
			}
			if modelQ != "" && !strings.Contains(strings.ToLower(rec.Model), modelQ) {
				continue
			}
			if catQ != "" && !strings.EqualFold(strings.TrimSpace(rec.Category), catQ) {
				continue
			}
			if searchQ != "" {
				hay := strings.ToLower(strings.Join([]string{
					rec.ErrorID, rec.Model, rec.Account, rec.Error, rec.Reason, rec.Path, rec.Category,
				}, " "))
				if !strings.Contains(hay, searchQ) {
					continue
				}
			}
			out = append(out, rec)
		}
		if len(out) >= limit {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TS > out[j].TS })
	if len(out) > limit {
		out = out[:limit]
	}
	if out == nil {
		return []Record{}
	}
	return out
}
