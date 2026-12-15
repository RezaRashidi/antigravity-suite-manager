package sharegw

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	_ "modernc.org/sqlite"
)

type convStateSnapshot struct {
	Status       string
	NotFullyIdle int
}

type convWatcher struct {
	dbPath     string
	pushMgr    *pushManager
	lastModKey string
	seeded     bool
	prev       map[string]convStateSnapshot
	lastNotif  map[string]time.Time
}

func defaultConvDBPath() string {
	return filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "conversation_summaries.db")
}

func newConvWatcher(pm *pushManager, dbPath string) *convWatcher {
	if dbPath == "" {
		dbPath = defaultConvDBPath()
	}
	return &convWatcher{
		dbPath:    dbPath,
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

	rows, err := db.QueryContext(ctx,
		`SELECT conversation_id, COALESCE(title,''), COALESCE(preview,''), COALESCE(status,''), COALESCE(not_fully_idle,0)
		 FROM conversation_summaries`)
	if err != nil {
		return 0, err
	}
	defer rows.Close()

	var msgs []PushMessage
	seen := make(map[string]convStateSnapshot)
	now := time.Now()
	for rows.Next() {
		var cid, title, preview, status string
		var notIdle int
		if err := rows.Scan(&cid, &title, &preview, &status, &notIdle); err != nil || cid == "" {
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
			if last, ok := w.lastNotif[cid]; ok && now.Sub(last) < 5*time.Second {
				continue
			}
			w.lastNotif[cid] = now
			t := title
			if t == "" {
				t = "Antigravity Task Complete"
			}
			b := preview
			if b == "" {
				b = "Agent finished responding or needs your input."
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
