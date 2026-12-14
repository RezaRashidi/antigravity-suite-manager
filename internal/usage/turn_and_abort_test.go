package usage

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFormatAbortReasonAndHTTP(t *testing.T) {
	truncatedGoogle429 := `{ "error": { "code": 429, "message": "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h11m41s.", "status": "RESOURCE_EXHAUSTED", "details": [ { "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "QUOTA_EXHAUSTED", "domain": "cloudcode-pa.googleapis.com", "metadata": { "uiMes`
	got := FormatAbortReason(truncatedGoogle429)
	if !strings.HasPrefix(got, "HTTP 429: Individual quota reached.") {
		t.Fatalf("expected clean HTTP 429 summary, got %q", got)
	}
	if strings.ContainsAny(got, "{}\"") {
		t.Fatalf("expected zero raw JSON syntax in formatted abort reason, got %q", got)
	}
	if len(got) > maxAbortReasonLen {
		t.Fatalf("expected formatted reason <= %d chars, got %d: %q", maxAbortReasonLen, len(got), got)
	}

	fullJSON := `{"error":{"code":503,"message":"Service temporarily overloaded.\nPlease retry.","status":"UNAVAILABLE"}}`
	gotFull := FormatHTTPAbortReason(503, []byte(fullJSON))
	if gotFull != "HTTP 503: Service temporarily overloaded. Please retry." {
		t.Fatalf("unexpected full JSON format: %q", gotFull)
	}

	htmlErr := `<!DOCTYPE html><html><head><title>Error 502 (Bad Gateway)!!1</title></head><body>oops</body></html>`
	gotHTML := FormatHTTPAbortReason(502, []byte(htmlErr))
	if gotHTML != "Error 502 (Bad Gateway)" {
		t.Fatalf("unexpected HTML format: %q", gotHTML)
	}

	if keep := FormatAbortReason("thinking_stall_watchdog"); keep != "thinking_stall_watchdog" {
		t.Fatalf("expected snake_case watchdog reason preserved verbatim, got %q", keep)
	}
}

func TestLastAbortClearedAfterCleanStream(t *testing.T) {
	s := NewStore()
	cid := "cid-abort-clear-1"
	sid1 := s.BeginStreamWithID(cid, "alice@example.com", "google_oauth", "gemini-4-neon")
	s.EndStreamByID(sid1, cid, "alice@example.com", "google_oauth", "gemini-4-neon", 0, 0, 0, 0, `{"error":{"code":429,"message":"Quota exceeded"}}`)

	s.mu.Lock()
	ab1 := s.lastAbortMap[cid]
	s.mu.Unlock()
	if ab1 != "HTTP 429: Quota exceeded" {
		t.Fatalf("expected sanitized abort stored in lastAbortMap, got %q", ab1)
	}

	// Next stream succeeds cleanly -> must delete lastAbortMap entry.
	sid2 := s.BeginStreamWithID(cid, "bob@example.com", "google_oauth", "gemini-4-neon")
	s.EndStreamByID(sid2, cid, "bob@example.com", "google_oauth", "gemini-4-neon", 1000, 800, 120, 20, "")

	s.mu.Lock()
	ab2, exists := s.lastAbortMap[cid]
	s.mu.Unlock()
	if exists || ab2 != "" {
		t.Fatalf("expected clean stream to clear lastAbortMap, got exists=%v val=%q", exists, ab2)
	}

	// accumulateSessionTimings must also clear sess.LastAbort once a later clean record arrives.
	sess := &ScannedSession{CascadeID: cid}
	accumulateSessionTimings(sess, []RouterTimingRecord{
		{StartedAt: 1000, EndedAt: 1500, TotalMs: 500, AbortReason: `{"error":{"code":429,"message":"Quota reached"}}`},
		{StartedAt: 2000, EndedAt: 3500, TotalMs: 1500, GenMs: 1000, InputTokens: 500, OutputTokens: 100},
	})
	if sess.LastAbort != "" {
		t.Fatalf("expected later clean timing record to clear sess.LastAbort, got %q", sess.LastAbort)
	}

	// When the latest timing record IS an abort, it must be formatted cleanly.
	sess2 := &ScannedSession{CascadeID: cid}
	accumulateSessionTimings(sess2, []RouterTimingRecord{
		{StartedAt: 1000, EndedAt: 2000, TotalMs: 1000, OutputTokens: 50},
		{StartedAt: 3000, EndedAt: 3200, TotalMs: 200, AbortReason: `{"error":{"code":429,"message":"Quota reached"}}`},
	})
	if sess2.LastAbort != "HTTP 429: Quota reached" {
		t.Fatalf("expected formatted latest abort, got %q", sess2.LastAbort)
	}
}

func TestTurnModelBreakdownAndCumulativeCost(t *testing.T) {
	tmp := t.TempDir()
	cid := "cid-orch-breakdown"
	logsDir := filepath.Join(tmp, cid, ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	tPath := filepath.Join(logsDir, "transcript.jsonl")
	lines := []string{
		`{"step_index":0,"source":"USER","type":"USER_INPUT","created_at":"2026-12-14T08:00:00Z","content":"plan and execute"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-14T08:00:05Z","model":"gemini-pro-orchestrator-neon","input_tokens":50000,"cache_read_tokens":40000,"output_tokens":2000,"thoughts_tokens":500}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-14T08:00:12Z","model":"gemini-4-hydrogen-high","input_tokens":80000,"cache_read_tokens":60000,"output_tokens":4000,"thoughts_tokens":1000}`,
		`{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-14T08:00:18Z","model":"gemini-pro-orchestrator-neon","input_tokens":60000,"cache_read_tokens":55000,"output_tokens":1500,"thoughts_tokens":200}`,
		`{"step_index":4,"source":"USER","type":"USER_INPUT","created_at":"2026-12-14T08:01:00Z","content":"follow up"}`,
		`{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"2026-12-14T08:01:04Z","model":"gemini-pro-orchestrator-neon","input_tokens":20000,"cache_read_tokens":18000,"output_tokens":1000}`,
	}
	if err := os.WriteFile(tPath, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(tPath)
	if err != nil {
		t.Fatal(err)
	}

	sess := scanTranscriptFile(cid, tPath, "alice@example.com", fi.ModTime().UnixMilli(), fi.Size(), 0, map[string]AccountMeta{}, nil)
	if sess == nil || len(sess.Turns) != 2 {
		t.Fatalf("expected 2 scanned turns, got %+v", sess)
	}

	turn0 := sess.Turns[0]
	if turn0.Steps != 3 {
		t.Fatalf("expected turn0.Steps=3, got %d", turn0.Steps)
	}
	if turn0.Model != "Orchestrator (Neon)" {
		t.Fatalf("expected turn0.Model=Orchestrator (Neon), got %q", turn0.Model)
	}
	if len(turn0.ModelBreakdown) != 2 {
		t.Fatalf("expected 2 models in turn0.ModelBreakdown, got %+v", turn0.ModelBreakdown)
	}
	byModel := map[string]TurnModelBreakdown{}
	for _, mb := range turn0.ModelBreakdown {
		byModel[mb.Model] = mb
	}
	neon, okN := byModel["Orchestrator (Neon)"]
	if !okN || neon.Steps != 2 || neon.OutputTokens != 3500 {
		t.Fatalf("unexpected Orchestrator (Neon) breakdown: %+v", neon)
	}
	wantHyd := DisplayModelName("gemini-4-hydrogen-high")
	if !strings.Contains(wantHyd, "Hydrogen") {
		t.Fatalf("expected Hydrogen display name, got %q", wantHyd)
	}
	hyd, okH := byModel[wantHyd]
	if !okH || hyd.Steps != 1 || hyd.OutputTokens != 4000 {
		t.Fatalf("unexpected %s breakdown (all=%+v): %+v", wantHyd, turn0.ModelBreakdown, hyd)
	}
	if turn0.ModelBreakdown[0].CostUSD < turn0.ModelBreakdown[1].CostUSD {
		t.Fatalf("expected ModelBreakdown sorted by CostUSD descending: %+v", turn0.ModelBreakdown)
	}

	turn1 := sess.Turns[1]
	if turn1.CumulativeCostUSD <= turn0.CumulativeCostUSD {
		t.Fatalf("expected cumulative cost to increase across turns: t0=%f t1=%f", turn0.CumulativeCostUSD, turn1.CumulativeCostUSD)
	}
	diff := (turn0.CostUSD + turn1.CostUSD) - turn1.CumulativeCostUSD
	if diff < -1e-9 || diff > 1e-9 {
		t.Fatalf("expected turn1.CumulativeCostUSD == sum of turn costs, got diff=%g", diff)
	}
}
