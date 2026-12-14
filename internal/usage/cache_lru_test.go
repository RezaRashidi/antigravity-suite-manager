package usage

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestTieredCacheLRUEvictionAndOnDemandReload(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, "acc"))

	bDir := filepath.Join(tmp, ".gemini", "antigravity", "brain")
	for _, cid := range []string{"cid-a", "cid-b", "cid-c", "cid-d"} {
		logsDir := filepath.Join(bDir, cid, ".system_generated", "logs")
		if err := os.MkdirAll(logsDir, 0o755); err != nil {
			t.Fatal(err)
		}
		tr := `{"type":"user_input","step_index":0,"user_input":"hello ` + cid + `","created_at":"2026-12-14T10:00:00Z"}` + "\n" +
			`{"type":"planner_response","step_index":1,"model":"gemini-3-flash","input_tokens":2000,"cache_read_tokens":1500,"output_tokens":300,"created_at":"2026-12-14T10:00:02Z"}` + "\n"
		if err := os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(tr), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	st := NewStore()
	_, _ = st.SyncBrain()

	st.mu.Lock()
	for _, cid := range []string{"cid-a", "cid-b", "cid-c", "cid-d"} {
		ss := st.scanned[cid]
		if ss == nil {
			st.mu.Unlock()
			t.Fatalf("missing scanned session %s", cid)
		}
		if len(ss.Turns) != 0 {
			st.mu.Unlock()
			t.Fatalf("expected compacted summary Turns==nil in s.scanned[%s], got %d", cid, len(ss.Turns))
		}
		if ss.TurnsCount != 1 {
			st.mu.Unlock()
			t.Fatalf("expected TurnsCount=1 for %s, got %d", cid, ss.TurnsCount)
		}
	}
	if len(st.detailCache) > maxDetailCacheEntries {
		st.mu.Unlock()
		t.Fatalf("detailCache exceeded LRU cap %d: got %d", maxDetailCacheEntries, len(st.detailCache))
	}
	if len(st.stepCache) > maxStepCacheEntries {
		st.mu.Unlock()
		t.Fatalf("stepCache exceeded LRU cap %d: got %d", maxStepCacheEntries, len(st.stepCache))
	}
	st.mu.Unlock()

	// Evicted oldest session (cid-a) must seamlessly reload on demand for ActiveCascade & AuditSessionDetail.
	act := st.ActiveCascade("cid-a")
	if act["turns"] != 1 {
		t.Fatalf("expected ActiveCascade(cid-a) turns=1 after lazy reload, got %v", act["turns"])
	}
	det := st.AuditSessionDetail("cid-b")
	sm, _ := det["summary"].(map[string]any)
	if sm["turns"] != 1 {
		t.Fatalf("expected AuditSessionDetail(cid-b) turns=1 after lazy reload, got %v", sm["turns"])
	}

	// Age all caches past 5 minutes and verify EvictIdleCaches frees them cleanly.
	old := time.Now().Add(-10 * time.Minute)
	st.mu.Lock()
	for _, v := range st.detailCache {
		v.lastUsed = old
	}
	for _, v := range st.stepCache {
		v.lastUsed = old
	}
	st.mu.Unlock()
	st.scanMu.Lock()
	for _, v := range st.auditCache {
		v.lastUsed = old
	}
	st.scanMu.Unlock()

	if evicted := st.EvictIdleCaches(2 * time.Minute); evicted == 0 {
		t.Fatalf("expected EvictIdleCaches to evict aged entries")
	}
	st.mu.Lock()
	remDet, remStep := len(st.detailCache), len(st.stepCache)
	st.mu.Unlock()
	if remDet != 0 || remStep != 0 {
		t.Fatalf("expected 0 cached detail/step entries after eviction, got detail=%d step=%d", remDet, remStep)
	}
}
