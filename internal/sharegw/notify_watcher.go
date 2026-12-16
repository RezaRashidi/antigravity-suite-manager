package sharegw

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	_ "modernc.org/sqlite"
)

type convStateSnapshot struct {
	Status       string
	NotFullyIdle int
}

type convWatcher struct {
	dbPath     string
	brainDir   string
	pushMgr    *pushManager
	lastModKey string
	seeded     bool
	prev       map[string]convStateSnapshot
	lastNotif  map[string]time.Time
}

func defaultConvDBPath() string {
	return filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "conversation_summaries.db")
}

func defaultBrainDir() string {
	return filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "brain")
}

func newConvWatcher(pm *pushManager, dbPath string) *convWatcher {
	if dbPath == "" {
		dbPath = defaultConvDBPath()
	}
	return &convWatcher{
		dbPath:    dbPath,
		brainDir:  defaultBrainDir(),
		pushMgr:   pm,
		prev:      map[string]convStateSnapshot{},
		lastNotif: map[string]time.Time{},
	}
}

func (s *Server) ensureNotificationWatcherLocked() {
	if s.notifyOnceStarted {
		return
	}
	s.notifyOnceStarted = true
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	if s.pushMgr == nil {
		s.pushMgr = newPushManager()
	}
	w := newConvWatcher(s.pushMgr, "")
	go w.runLoop(s.pruneStop)
}

func dbModStamp(dbPath string) string {
	var mainMod, walMod int64
	if st, err := os.Stat(dbPath); err == nil {
		mainMod = st.ModTime().UnixNano() + st.Size()
	}
	if st, err := os.Stat(dbPath + "-wal"); err == nil {
		walMod = st.ModTime().UnixNano() + st.Size()
	}
	if mainMod == 0 {
		return ""
	}
	return fmt.Sprintf("%d:%d", mainMod, walMod)
}

func (w *convWatcher) runLoop(stop <-chan struct{}) {
	// Prime state early without sending old historical notifications.
	_, _ = w.pollOnce(context.Background())

	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			if w.pushMgr.SubscriptionCount() == 0 && w.seeded {
				continue
			}
			_, _ = w.pollOnce(context.Background())
		}
	}
}

var (
	mdLinkRe     = regexp.MustCompile(`\[([^\]]+)\]\([^)]+\)`)
	mdNoiseRe    = regexp.MustCompile("(?m)^#{1,6}\\s*|```[^`]*```|`+|[*_~>|]+")
	wsCollapseRe = regexp.MustCompile(`\s+`)
)

func cleanPushText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	s := mdLinkRe.ReplaceAllString(raw, "$1")
	s = mdNoiseRe.ReplaceAllString(s, " ")
	s = redact.Text(s)
	s = strings.TrimSpace(wsCollapseRe.ReplaceAllString(s, " "))
	if maxRunes > 0 {
		rs := []rune(s)
		if len(rs) > maxRunes {
			s = strings.TrimSpace(string(rs[:maxRunes-1])) + "…"
		}
	}
	return s
}

func isSafeConvSegment(cid string) bool {
	return cid != "" && !strings.ContainsAny(cid, `/\`) && !strings.Contains(cid, "..")
}

func readTranscriptTailReply(brainDir, appDataDir, cid string) string {
	if !isSafeConvSegment(cid) {
		return ""
	}
	candidates := make([]string, 0, 2)
	if strings.TrimSpace(appDataDir) != "" {
		candidates = append(candidates, filepath.Join(appDataDir, "brain", cid, ".system_generated", "logs", "transcript.jsonl"))
	}
	if strings.TrimSpace(brainDir) != "" {
		candidates = append(candidates, filepath.Join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl"))
	}
	for _, p := range candidates {
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		const maxTail = 32 * 1024
		if st, sErr := f.Stat(); sErr == nil && st.Size() > maxTail {
			_, _ = f.Seek(st.Size()-maxTail, io.SeekStart)
		}
		raw, rErr := io.ReadAll(io.LimitReader(f, maxTail+4096))
		_ = f.Close()
		if rErr != nil || len(raw) == 0 {
			continue
		}
		lines := bytes.Split(raw, []byte("\n"))
		for i := len(lines) - 1; i >= 0; i-- {
			line := bytes.TrimSpace(lines[i])
			if len(line) == 0 {
				continue
			}
			// Never leak a previous turn's reply when the newest prompt has not produced a response yet.
			if bytes.Contains(line, []byte("USER_INPUT")) {
				var uRow struct {
					Type string `json:"type"`
				}
				if json.Unmarshal(line, &uRow) == nil && uRow.Type == "USER_INPUT" {
					break
				}
			}
			if !bytes.Contains(line, []byte("PLANNER_RESPONSE")) {
				continue
			}
			var row struct {
				Type    string `json:"type"`
				Content string `json:"content"`
			}
			if json.Unmarshal(line, &row) == nil && row.Type == "PLANNER_RESPONSE" {
				if txt := cleanPushText(row.Content, 140); txt != "" {
					return txt
				}
			}
		}
	}
	return ""
}

func detectConvColumns(ctx context.Context, db *sql.DB) (hasParent, hasDepth, hasAppDir, hasKilled, hasRawSummary bool) {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(conversation_summaries)`)
	if err != nil {
		return false, false, false, false, false
	}
	defer rows.Close()
	for rows.Next() {
		var cidInt, notNull, pk int
		var name, typ string
		var dflt sql.NullString
		if rows.Scan(&cidInt, &name, &typ, &notNull, &dflt, &pk) == nil {
			switch name {
			case "parent_conversation_id":
				hasParent = true
			case "nesting_depth":
				hasDepth = true
			case "app_data_dir":
				hasAppDir = true
			case "killed":
				hasKilled = true
			case "raw_summary":
				hasRawSummary = true
			}
		}
	}
	return hasParent, hasDepth, hasAppDir, hasKilled, hasRawSummary
}

func (w *convWatcher) pollOnce(ctx context.Context) (int, error) {
	stamp := dbModStamp(w.dbPath)
	if stamp == "" {
		return 0, nil
	}
	if w.seeded && stamp == w.lastModKey {
		return 0, nil
	}

	dsn := "file:" + filepath.ToSlash(w.dbPath) + "?mode=ro&_busy_timeout=2000"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return 0, err
	}
	defer db.Close()

	hasParent, hasDepth, hasAppDir, hasKilled, hasRawSummary := detectConvColumns(ctx, db)
	appCol := "''"
	if hasAppDir {
		appCol = "COALESCE(app_data_dir,'')"
	}
	killedCol := "0"
	if hasKilled {
		killedCol = "COALESCE(killed,0)"
	}
	rawCol := "NULL"
	if hasRawSummary {
		rawCol = "raw_summary"
	}
	var conds []string
	if hasParent {
		conds = append(conds, "COALESCE(parent_conversation_id,'') = ''")
	}
	if hasDepth {
		conds = append(conds, "COALESCE(nesting_depth,0) = 0")
	}
	whereSQL := ""
	if len(conds) > 0 {
		whereSQL = " WHERE " + strings.Join(conds, " AND ")
	}
	query := fmt.Sprintf(
		`SELECT conversation_id, COALESCE(title,''), COALESCE(preview,''), COALESCE(status,''), COALESCE(not_fully_idle,0), %s, %s, %s FROM conversation_summaries%s`,
		appCol, killedCol, rawCol, whereSQL,
	)

	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return 0, err
	}
	defer rows.Close()

	var msgs []PushMessage
	seen := make(map[string]convStateSnapshot)
	now := time.Now()
	for rows.Next() {
		var cid, title, preview, status, appDir string
		var notIdle, killed int
		var rawSummary []byte
		if err := rows.Scan(&cid, &title, &preview, &status, &notIdle, &appDir, &killed, &rawSummary); err != nil || cid == "" {
			continue
		}
		cur := convStateSnapshot{Status: status, NotFullyIdle: notIdle}
		seen[cid] = cur

		if !w.seeded {
			continue
		}
		old, had := w.prev[cid]
		wasActive := had && (old.Status == "CASCADE_RUN_STATUS_RUNNING" || old.NotFullyIdle == 1)
		nowIdle := status == "CASCADE_RUN_STATUS_IDLE" && notIdle == 0
		if wasActive && nowIdle {
			sumKilled, sumInterrupted, termReason := extractSummaryTerminationFlags(rawSummary)
			if killed != 0 || sumKilled || sumInterrupted || termReason == userCanceledTerminationReason || IsCascadeUserCanceled(cid, 30*time.Second) {
				continue
			}
			if last, ok := w.lastNotif[cid]; ok && now.Sub(last) < 15*time.Second {
				continue
			}
			w.lastNotif[cid] = now
			t := cleanPushText(title, 72)
			if t == "" {
				// Skip unnamed internal/background threads instead of pushing generic duplicate banners.
				continue
			}
			b := readTranscriptTailReply(w.brainDir, appDir, cid)
			if b == "" {
				pv := cleanPushText(preview, 140)
				if pv != "" && !strings.EqualFold(pv, t) {
					b = pv
				} else {
					b = "Agent finished responding or needs your input."
				}
			}
			msgs = append(msgs, PushMessage{
				Title: t,
				Body:  b,
				URL:   "/c/" + url.PathEscape(cid),
				Tag:   "agy-conv-" + cid,
			})
		}
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}

	w.prev = seen
	w.lastModKey = stamp
	w.seeded = true

	if len(msgs) == 0 || w.pushMgr.SubscriptionCount() == 0 {
		return 0, nil
	}
	totalSent := 0
	for _, msg := range msgs {
		sent, _, _ := w.pushMgr.SendAll(ctx, msg)
		totalSent += sent
	}
	return totalSent, nil
}
