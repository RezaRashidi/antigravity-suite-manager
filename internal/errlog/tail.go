package errlog

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

// QueryOptions configures structured error log filtering.
type QueryOptions struct {
	Dir               string
	ErrorID           string
	CascadeID         string
	CorrID            string
	Search            string
	Model             string
	Category          string
	ExcludeCategories []string
	Limit             int
}

// ReadTailAppLogs reads redacted tail lines from Antigravity App/IDE logs or the Turbo daemon log.
func ReadTailAppLogs(target, filter string, maxLines int) []string {
	if maxLines <= 0 {
		maxLines = 40
	}
	home := paths.HomeDir()
	q := strings.ToLower(strings.TrimSpace(filter))
	tgt := strings.ToLower(strings.TrimSpace(target))

	var out []string
	if tgt == "daemon" || tgt == "all" {
		if dPath := dlog.ActiveFilePath(); dPath != "" {
			if tail := readFileTail(dPath, 512*1024, maxLines, q); tail != "" {
				out = append(out, "=== "+dPath+" ===\n"+redact.Text(tail))
			}
		}
		if tgt == "daemon" {
			return out
		}
	}

	var dirs []string
	switch tgt {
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
	for _, d := range dirs {
		for _, name := range []string{"language_server.log", "main.log"} {
			tail := readFileTail(filepath.Join(d, name), 256*1024, maxLines, q)
			if tail != "" {
				out = append(out, "=== "+d+"/"+name+" ===\n"+redact.Text(tail))
			}
		}
		if strings.Contains(d, "Antigravity IDE") {
			if sub := latestSessionSubdir(d); sub != "" {
				for _, name := range []string{"main.log", "cloudcode.log"} {
					tail := readFileTail(filepath.Join(sub, name), 256*1024, maxLines, q)
					if tail != "" {
						out = append(out, "=== "+sub+"/"+name+" ===\n"+redact.Text(tail))
					}
				}
			}
		}
	}
	return out
}

func latestSessionSubdir(baseDir string) string {
	ents, err := os.ReadDir(baseDir)
	if err != nil {
		return ""
	}
	best := ""
	for _, ent := range ents {
		if ent.IsDir() && ent.Name() > best && len(ent.Name()) >= 8 {
			best = ent.Name()
		}
	}
	if best == "" {
		return ""
	}
	return filepath.Join(baseDir, best)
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
	return ReadRecentFiltered(QueryOptions{
		ErrorID:  filterErrorID,
		Search:   search,
		Model:    model,
		Category: category,
		Limit:    limit,
	})
}

// ReadRecentFiltered scans recent structured error records with cascade, correlation, and category exclusions.
func ReadRecentFiltered(q QueryOptions) []Record {
	limit := q.Limit
	if limit <= 0 {
		limit = 50
	}
	dir := strings.TrimSpace(q.Dir)
	if dir == "" {
		dir = Dir()
	}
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

	idQ := strings.ToLower(strings.TrimSpace(q.ErrorID))
	casQ := strings.ToLower(strings.TrimSpace(q.CascadeID))
	corrQ := strings.ToLower(strings.TrimSpace(q.CorrID))
	searchQ := strings.ToLower(strings.TrimSpace(q.Search))
	modelQ := strings.ToLower(strings.TrimSpace(q.Model))
	catQ := strings.ToLower(strings.TrimSpace(q.Category))
	exclSet := make(map[string]struct{}, len(q.ExcludeCategories))
	for _, ex := range q.ExcludeCategories {
		if t := strings.ToLower(strings.TrimSpace(ex)); t != "" {
			exclSet[t] = struct{}{}
		}
	}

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
			if !matchesRecordFilters(rec, idQ, casQ, corrQ, searchQ, modelQ, catQ, exclSet) {
				continue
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

func matchesRecordFilters(rec Record, idQ, casQ, corrQ, searchQ, modelQ, catQ string, exclSet map[string]struct{}) bool {
	if idQ != "" && !strings.Contains(strings.ToLower(rec.ErrorID), idQ) {
		return false
	}
	if casQ != "" && !strings.Contains(strings.ToLower(rec.CascadeID), casQ) {
		return false
	}
	if corrQ != "" && !strings.Contains(strings.ToLower(rec.CorrID), corrQ) {
		return false
	}
	if modelQ != "" && !strings.Contains(strings.ToLower(rec.Model), modelQ) {
		return false
	}
	catLow := strings.ToLower(strings.TrimSpace(rec.Category))
	if catQ != "" && catLow != catQ {
		return false
	}
	if catQ == "" {
		if _, blocked := exclSet[catLow]; blocked {
			return false
		}
	}
	if searchQ != "" {
		hay := strings.ToLower(strings.Join([]string{
			rec.ErrorID, rec.CorrID, rec.CascadeID, rec.Model, rec.Account,
			rec.RequestedAccount, rec.ActualAccount, rec.Error, rec.Reason, rec.Path, rec.Category, rec.Phase,
		}, " "))
		if !strings.Contains(hay, searchQ) {
			return false
		}
	}
	return true
}
