package errlog

import (
	"strings"
	"time"
)

type dedupKey struct {
	dir        string
	category   string
	statusCode int
	reason     string
	path       string
}

type dedupEntry struct {
	windowStart time.Time
	lastRec     Record
	suppressed  int
}

const maxDedupEntries = 256

var dedupState = map[dedupKey]*dedupEntry{}

func dedupWindowForCategory(cat string) time.Duration {
	switch strings.ToLower(strings.TrimSpace(cat)) {
	case "security_block":
		return 5 * time.Minute
	case "http_error", "oauth_flow", "proxy_error", "gateway_error":
		return 30 * time.Second
	default:
		return 0
	}
}

// shouldCoalesceLocked suppresses identical noisy repeats inside the category's coalescing window.
// When the window expires, the next persisted event carries Repeated = priorSuppressed + 1.
func shouldCoalesceLocked(dir string, rec *Record, now time.Time, opts Options) (bool, Record) {
	if opts.DisableDedup || opts.DedupWindow < 0 {
		return false, Record{}
	}
	win := opts.DedupWindow
	if win == 0 {
		win = dedupWindowForCategory(rec.Category)
	}
	if win <= 0 {
		return false, Record{}
	}
	key := dedupKey{
		dir:        dir,
		category:   strings.ToLower(strings.TrimSpace(rec.Category)),
		statusCode: rec.StatusCode,
		reason:     strings.TrimSpace(rec.Reason),
		path:       strings.TrimSpace(rec.Path),
	}
	if entry := dedupState[key]; entry != nil {
		if now.Sub(entry.windowStart) < win && !now.Before(entry.windowStart) {
			entry.suppressed++
			out := entry.lastRec
			out.Repeated = entry.suppressed + 1
			return true, out
		}
		if entry.suppressed > 0 && rec.Repeated < entry.suppressed+1 {
			rec.Repeated = entry.suppressed + 1
		}
		entry.windowStart = now
		entry.suppressed = 0
		entry.lastRec = *rec
		return false, Record{}
	}
	if len(dedupState) >= maxDedupEntries {
		for k := range dedupState {
			delete(dedupState, k)
			break
		}
	}
	dedupState[key] = &dedupEntry{
		windowStart: now,
		lastRec:     *rec,
	}
	return false, Record{}
}

// ResetDedupForTest clears in-memory coalescing state for isolated unit tests.
func ResetDedupForTest() {
	writeMu.Lock()
	defer writeMu.Unlock()
	dedupState = map[dedupKey]*dedupEntry{}
}
