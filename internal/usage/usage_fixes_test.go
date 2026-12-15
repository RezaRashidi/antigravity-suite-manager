package usage

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMemTimingsDrainAndActiveCascadeE2EFallback(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	accDir := filepath.Join(tmp, "cfg", "accounts")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"cid-e2e":"user1@example.com"}`), 0o600)

	logsDir := filepath.Join(tmp, ".gemini", "antigravity", "brain", "cid-e2e", ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)
	now := time.Now().UTC()
	ts1 := now.Add(-10 * time.Second).Format(time.RFC3339)
	tLines := strings.Join([]string{
		`{"step_index":0,"type":"USER_INPUT","created_at":"` + ts1 + `","content":"first"}`,
		`{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"` + ts1 + `","model":"gemini-2.5-pro","input_tokens":100,"cache_read_tokens":200,"output_tokens":40}`,
	}, "\n") + "\n"
	_ = os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(tLines), 0o644)

	// Step 1 had genMs < 200ms (TokPerSec=0) so only E2ETokPerSec is populated.
	rt1 := `{"startedAt":` + strconvFormatInt(now.Add(-10*time.Second).UnixMilli()) + `,"endedAt":` + strconvFormatInt(now.Add(-10*time.Second).UnixMilli()+500) + `,"ts":` + strconvFormatInt(now.Add(-10*time.Second).UnixMilli()+500) + `,"model":"gemini-2.5-pro","account":"user1@example.com","inputTokens":100,"cacheReadTokens":200,"outputTokens":40,"ttftMs":400,"genMs":100,"totalMs":500,"tokPerSec":0,"e2eTokPerSec":80,"rateQuality":"buffered"}` + "\n"
	_ = os.WriteFile(filepath.Join(logsDir, "router_timings.jsonl"), []byte(rt1), 0o644)

	st := NewStore()
	act := st.ActiveCascade("cid-e2e")
	if act["tokPerSec"] != 80.0 {
		t.Fatalf("expected ActiveCascade to fall back to lt.E2ETokPerSec=80.0 when lt.TokPerSec==0, got %v", act["tokPerSec"])
	}

	// EndStream populates memTimings and appends to router_timings.jsonl; SyncSingleBrain must drain matched memTimings.
	st.BeginStream("cid-e2e", "user1@example.com", "google_oauth", "gemini-2.5-pro")
	time.Sleep(30 * time.Millisecond)
	st.UpdateStreamChunk("cid-e2e", 50, 0, false)
	st.EndStream("cid-e2e", "user1@example.com", "google_oauth", "gemini-2.5-pro", 300, 200, 20, 0, "")

	st.mu.Lock()
	memBefore := len(st.memTimings["cid-e2e"])
	st.mu.Unlock()
	if memBefore != 1 {
		t.Fatalf("expected 1 memTimings entry before sync, got %d", memBefore)
	}

	_ = st.ActiveCascade("cid-e2e")
	st.mu.Lock()
	memAfter := len(st.memTimings["cid-e2e"])
	st.mu.Unlock()
	if memAfter != 0 {
		t.Fatalf("expected matched memTimings drained after SyncSingleBrain, still got %d", memAfter)
	}
}

func TestGroupedUserStepIndexSpeedMathAndMissingStepIndex(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	accDir := filepath.Join(tmp, "cfg", "accounts")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	_ = os.MkdirAll(accDir, 0o700)

	logsDir := filepath.Join(tmp, ".gemini", "antigravity", "brain", "cid-grp", ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)
	base := time.Now().UTC().Add(-20 * time.Second)
	t1 := base.Format(time.RFC3339)
	t2 := base.Add(2 * time.Second).Format(time.RFC3339)
	t3 := base.Add(10 * time.Second).Format(time.RFC3339)

	// Two USER_INPUT rows WITHOUT step_index must remain distinct turns, and grouped planner steps must recompute speed & cache hit %.
	tLines := strings.Join([]string{
		`{"type":"USER_INPUT","created_at":"` + t1 + `","content":"turn A"}`,
		`{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"` + t1 + `","model":"gemini-2.5-pro","input_tokens":100,"cache_read_tokens":900,"output_tokens":40}`,
		`{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"` + t2 + `","model":"gemini-2.5-pro","input_tokens":300,"cache_read_tokens":700,"output_tokens":60}`,
		`{"type":"USER_INPUT","created_at":"` + t3 + `","content":"turn B"}`,
		`{"step_index":4,"type":"PLANNER_RESPONSE","created_at":"` + t3 + `","model":"gemini-2.5-pro","input_tokens":200,"cache_read_tokens":800,"output_tokens":20}`,
	}, "\n") + "\n"
	_ = os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(tLines), 0o644)

	rtLines := strings.Join([]string{
		`{"startedAt":` + strconvFormatInt(base.UnixMilli()) + `,"endedAt":` + strconvFormatInt(base.UnixMilli()+700) + `,"outputTokens":40,"genMs":500,"totalMs":700,"tokPerSec":80,"e2eTokPerSec":57.1}`,
		`{"startedAt":` + strconvFormatInt(base.Add(2*time.Second).UnixMilli()) + `,"endedAt":` + strconvFormatInt(base.Add(2*time.Second).UnixMilli()+800) + `,"outputTokens":60,"genMs":500,"totalMs":800,"tokPerSec":120,"e2eTokPerSec":75}`,
	}, "\n") + "\n"
	_ = os.WriteFile(filepath.Join(logsDir, "router_timings.jsonl"), []byte(rtLines), 0o644)

	st := NewStore()
	act := st.ActiveCascade("cid-grp")
	turns, _ := act["turnsList"].([]ScannedTurn)
	if len(turns) != 2 {
		t.Fatalf("expected 2 separate grouped user turns even when USER_INPUT lacks step_index, got %d (%+v)", len(turns), turns)
	}
	g0 := turns[0]
	if g0.OutputTokens != 100 || g0.InputTokens != 400 || g0.CacheReadTokens != 1600 {
		t.Fatalf("unexpected grouped turn totals (want cumulative in=400/cache=1600, out=100): %+v", g0)
	}
	if totIn, _ := act["promptTokens"].(int); totIn != 600 {
		t.Fatalf("expected cumulative session promptTokens=600, got %v", act["promptTokens"])
	}
	if g0.CacheHitPct != 80.0 {
		t.Fatalf("expected recomputed grouped CacheHitPct=80.0, got %v", g0.CacheHitPct)
	}
	if g0.TokPerSec != 100.0 || g0.E2ETokPerSec != 66.7 {
		t.Fatalf("expected recomputed grouped TokPerSec=100.0 & E2ETokPerSec=66.7, got tps=%v e2e=%v", g0.TokPerSec, g0.E2ETokPerSec)
	}
}

func TestDotInCascadeIDTimingsAndNoDoubleCounting(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	accDir := filepath.Join(tmp, "cfg", "accounts")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	_ = os.MkdirAll(accDir, 0o700)

	cid := "sess.dot.1"
	logsDir := filepath.Join(tmp, ".gemini", "antigravity", "brain", cid, ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)
	nowISO := time.Now().UTC().Format(time.RFC3339)
	tLine := `{"step_index":0,"type":"PLANNER_RESPONSE","created_at":"` + nowISO + `","model":"gemini-2.5-pro","input_tokens":500,"cache_read_tokens":2000,"output_tokens":100}` + "\n"
	_ = os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(tLine), 0o644)

	st := NewStore()
	st.BeginStream(cid, "user1@example.com", "google_oauth", "gemini-2.5-pro")
	time.Sleep(25 * time.Millisecond)
	st.UpdateStreamChunk(cid, 100, 0, false)
	// Gateway reports total promptTok=2500 (including 2000 cached).
	st.EndStream(cid, "user1@example.com", "google_oauth", "gemini-2.5-pro", 2500, 2000, 100, 0, "")
	st.RecordTurn(TurnRecord{
		CascadeID: cid, Account: "user1@example.com", Provider: "google_oauth",
		Model: "gemini-2.5-pro", PromptTok: 2500, CachedTok: 2000, OutputTok: 100, DurationMs: 500,
	})

	rtPath := filepath.Join(logsDir, "router_timings.jsonl")
	if _, err := os.Stat(rtPath); err != nil {
		t.Fatalf("expected router_timings.jsonl created for cascadeID containing dot (%q): %v", cid, err)
	}

	act := st.ActiveCascade(cid)
	if act["promptTokens"] != 500 || act["cachedTokens"] != 2000 {
		t.Fatalf("expected uncached promptTokens=500 & cachedTokens=2000 (no double-count), got prompt=%v cached=%v", act["promptTokens"], act["cachedTokens"])
	}
	aud := st.Audit(cid, 5)
	if len(aud) != 1 || aud[0].PromptTok != 500 || aud[0].CachedTok != 2000 {
		t.Fatalf("expected Audit uncached=500 cached=2000, got %+v", aud)
	}
}

func TestSearchTranscriptsBoundaryOverlapAndSyncIncrementalPartialLine(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	logsDir := filepath.Join(tmp, ".gemini", "antigravity", "brain", "cid-boundary", ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)

	needle := "boundary_needle_token"
	pad := strings.Repeat("x", 256*1024-8)
	_ = os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(pad+needle+strings.Repeat("y", 1024)), 0o644)

	st := NewStore()
	res := st.SearchTranscripts(needle, 5)
	if len(res) != 1 || res[0].CascadeID != "cid-boundary" {
		t.Fatalf("expected SearchTranscripts to match across 256KB chunk boundary, got %+v", res)
	}

	// SyncIncremental must not advance offset past an incomplete line lacking '\n'.
	turnLog := st.logFilePath
	_ = os.MkdirAll(filepath.Dir(turnLog), 0o700)
	line1 := `{"ts":1700000001000,"cascadeId":"c-part","account":"user1@example.com","provider":"google_oauth","model":"gemini-2.5-pro","promptTokens":1000,"cachedTokens":500,"outputTokens":50}` + "\n"
	line2PartA := `{"ts":1700000002000,"cascadeId":"c-part","account":"user1@example.com",`
	line2PartB := `"provider":"google_oauth","model":"gemini-2.5-pro","promptTokens":1200,"cachedTokens":600,"outputTokens":60}` + "\n"
	_ = os.WriteFile(turnLog, []byte(line1+line2PartA), 0o600)

	if _, err := st.SyncIncremental(); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	off1 := st.logOffset
	turns1 := len(st.turns)
	st.mu.Unlock()
	if off1 != int64(len(line1)) || turns1 != 1 {
		t.Fatalf("expected logOffset=%d and 1 turn before newline arrives, got off=%d turns=%d", len(line1), off1, turns1)
	}

	f, err := os.OpenFile(turnLog, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(line2PartB)
	_ = f.Close()

	if _, err := st.SyncIncremental(); err != nil {
		t.Fatal(err)
	}
	st.mu.Lock()
	turns2 := len(st.turns)
	st.mu.Unlock()
	if turns2 != 2 {
		t.Fatalf("expected 2 turns after trailing line completed, got %d", turns2)
	}
}

func TestUsageTraversalRejectConcurrentStreamsAndLivePricing(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, "cfg", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	_ = os.MkdirAll(filepath.Join(tmp, "cfg", "accounts"), 0o700)

	st := NewStore()

	// S11: Reject invalid / traversal cascade IDs before filepath.Join.
	for _, bad := range []string{"", ".", "..", "../etc", "a/b", `a\b`} {
		det := st.AuditSessionDetail(bad)
		if ok, _ := det["ok"].(bool); ok {
			t.Fatalf("expected AuditSessionDetail(%q) rejected, got %+v", bad, det)
		}
	}
	if m, b := st.SyncSingleBrain("../outside"); len(m) != 0 || len(b) != 0 {
		t.Fatalf("expected SyncSingleBrain traversal rejected, got meta=%d bindings=%d", len(m), len(b))
	}

	// P2: Concurrent streams on the same cascadeID must not overwrite or prematurely clear each other.
	s1 := st.BeginStreamWithID("cid-multi", "user1@example.com", "google_oauth", "gemini-2.5-pro")
	s2 := st.BeginStreamWithID("cid-multi", "user2@example.com", "codex_oauth", "gpt-5.4")
	if s1 == "" || s2 == "" || s1 == s2 {
		t.Fatalf("expected distinct stream IDs, got s1=%q s2=%q", s1, s2)
	}
	st.UpdateStreamChunkByID(s1, 64, 0, false)
	st.UpdateStreamChunkByID(s2, 0, 32, true)
	act1 := st.ActiveCascade("cid-multi")
	if act1["active"] != true || act1["activeStreamCount"] != 2 {
		t.Fatalf("expected 2 active concurrent streams, got active=%v count=%v", act1["active"], act1["activeStreamCount"])
	}

	st.EndStreamByID(s1, "cid-multi", "user1@example.com", "google_oauth", "gemini-2.5-pro", 100, 0, 20, 0, "")
	act2 := st.ActiveCascade("cid-multi")
	if act2["active"] != true || act2["activeStreamCount"] != 1 {
		t.Fatalf("expected s2 still active after s1 ended, got active=%v count=%v", act2["active"], act2["activeStreamCount"])
	}
	st.EndStreamByID(s2, "cid-multi", "user2@example.com", "codex_oauth", "gpt-5.4", 200, 0, 30, 0, "")
	act3 := st.ActiveCascade("cid-multi")
	if act3["active"] != false || act3["activeStreamCount"] != 0 {
		t.Fatalf("expected 0 active streams after both ended, got active=%v count=%v", act3["active"], act3["activeStreamCount"])
	}

	// LivePricingSync is a no-op during tests; loadRatesFile loads model_prices_live.json cleanly.
	if err := LivePricingSync(context.Background()); err != nil {
		t.Fatalf("LivePricingSync under ANTIGRAVITY_TEST=1 failed: %v", err)
	}
	liveFile := filepath.Join(tmp, "cfg", "model_prices_live.json")
	_ = os.WriteFile(liveFile, []byte(`{"models":{"live-test-model":{"name":"Live Test Model","input":1.5,"output":6.0,"cache_read":0.25,"context_limit":500000}}}`), 0o600)
	customRatesMu.Lock()
	customRatesAt = time.Time{}
	customRatesMu.Unlock()
	if rate, ok := ResolveRate("live-test-model"); !ok || rate.Input != 1.5 || rate.ContextLimit != 500000 {
		t.Fatalf("expected live-test-model loaded from model_prices_live.json, got %+v (ok=%v)", rate, ok)
	}
}

func TestDisplayModelNameOrchestratorAndNoPrefixHijack(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	_ = os.MkdirAll(cfgDir, 0o755)
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)

	// Simulate real model_prices.json containing generic "gemini-pro": "Gemini Pro Latest"
	// which previously hijacked "gemini-pro-orchestrator-neon" via prefix matching.
	_ = os.WriteFile(filepath.Join(cfgDir, "model_prices.json"), []byte(`{
		"models": {
			"gemini-pro": {"name": "Gemini Pro Latest", "input": 2.0, "output": 12.0, "cache_read": 0.2, "context_limit": 1048576}
		}
	}`), 0o600)
	_ = os.WriteFile(filepath.Join(cfgDir, "cached_available_models.json"), []byte(`{
		"models": {
			"gemini-pro-future-nova": {"displayName": "Gemini Nova Future", "model": "MODEL_PLACEHOLDER_M999"}
		}
	}`), 0o600)
	customRatesMu.Lock()
	customRatesAt = time.Time{}
	customRatesMu.Unlock()
	cachedCatalogNames.mu.Lock()
	cachedCatalogNames.path = ""
	cachedCatalogNames.mu.Unlock()

	cases := map[string]string{
		"gemini-pro-orchestrator-neon":  "Orchestrator (Neon)",
		"MODEL_PLACEHOLDER_M537":        "Orchestrator (Neon)",
		"gemini-pro-orchestrator":       "Orchestrator (Carbon)",
		"MODEL_PLACEHOLDER_M667":        "Orchestrator (Carbon)",
		"gemini-pro-orchestrator-argon": "Orchestrator (Argon)",
		"MODEL_PLACEHOLDER_M681":        "Orchestrator (Argon)",
		"gemini-flash-worker-agy":       "Gemini 4 Hydrogen (Orchestrator)",
		"MODEL_PLACEHOLDER_M669":        "Gemini 4 Hydrogen (Orchestrator)",
		"MODEL_PLACEHOLDER_M402":        "Claude Opus 5.5 High",
		"gemini-pro-future-nova":        "Gemini Nova Future",
		"MODEL_PLACEHOLDER_M999":        "Gemini Nova Future",
		"gemini-pro-unknown-variant":    "gemini-pro-unknown-variant",
		"gemini-pro":                    "Gemini Pro Latest",
	}
	for in, want := range cases {
		if got := DisplayModelName(in); got != want {
			t.Errorf("DisplayModelName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestV240PlaceholdersLiveCatalogOverrideAndTranscriptSystemMessage(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	_ = os.MkdirAll(cfgDir, 0o755)
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(cfgDir, "accounts"))
	_ = os.MkdirAll(filepath.Join(cfgDir, "accounts"), 0o700)

	// 1. Live cached_available_models.json overrides static PlaceholderNames for both MODEL_PLACEHOLDER_M* and MODEL_GOOGLE_*.
	_ = os.WriteFile(filepath.Join(cfgDir, "cached_available_models.json"), []byte(`{
		"models": {
			"gemini-3-flash-live": {"displayName": "Gemini 3 Flash Live", "model": "MODEL_PLACEHOLDER_M18"},
			"gemini-2.5-flash-live": {"displayName": "Gemini 2.5 Flash Live", "model": "MODEL_GOOGLE_GEMINI_2_5_FLASH"}
		}
	}`), 0o600)
	customRatesMu.Lock()
	customRatesAt = time.Time{}
	customRatesMu.Unlock()
	cachedCatalogNames.mu.Lock()
	cachedCatalogNames.path = ""
	cachedCatalogNames.mu.Unlock()

	if got := ResolvePlaceholderModel("MODEL_PLACEHOLDER_M18"); got != "gemini-3-flash-live" {
		t.Fatalf("expected live catalog override for M18, got %q", got)
	}
	if got := ResolvePlaceholderModel("MODEL_GOOGLE_GEMINI_2_5_FLASH"); got != "gemini-2.5-flash-live" {
		t.Fatalf("expected live catalog override for MODEL_GOOGLE_GEMINI_2_5_FLASH, got %q", got)
	}

	// Static fallback for all new v2.40.0 placeholders when absent from live catalog.
	staticCases := map[string]string{
		"MODEL_PLACEHOLDER_M19":                  "tab_flash_lite_preview",
		"MODEL_PLACEHOLDER_M21":                  "gemini-3.1-flash-image",
		"MODEL_PLACEHOLDER_M28":                  "tab_jump_flash_lite_preview",
		"MODEL_PLACEHOLDER_M50":                  "gemini-3.1-flash-lite",
		"MODEL_PLACEHOLDER_M198":                 "gemini-3.5-flash-lite",
		"MODEL_PLACEHOLDER_M322":                 "gemini-3.8-flash-tiered",
		"MODEL_PLACEHOLDER_M470":                 "gemini-nano-banana-3",
		"MODEL_PLACEHOLDER_M578":                 "gemini-4-hydrogen-sonar",
		"MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE":     "gemini-2.5-flash-lite",
		"MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING": "gemini-2.5-flash-thinking",
	}
	for in, want := range staticCases {
		if got := ResolvePlaceholderModel(in); got != want {
			t.Errorf("ResolvePlaceholderModel(%q) = %q, want %q", in, got, want)
		}
	}
	if _, ok := ResolveRate("MODEL_PLACEHOLDER_M578"); !ok {
		t.Fatalf("expected ResolveRate for MODEL_PLACEHOLDER_M578 (gemini-4-hydrogen-sonar)")
	}

	// 2. v2.40.0 subagent transcript with SYSTEM_MESSAGE (SessionStart + [Message]) + GENERIC (truncated_fields)
	// must group multi-step PLANNER_RESPONSE into 1 turn and extract clean title fallback.
	subCID := "v240-sub-1"
	subLogs := filepath.Join(tmp, ".gemini", "antigravity", "brain", subCID, ".system_generated", "logs")
	if err := os.MkdirAll(subLogs, 0o755); err != nil {
		t.Fatal(err)
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	subLines := strings.Join([]string{
		`{"step_index":0,"source":"SYSTEM_SDK","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"` + nowISO + `","content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n[agy-fast startup snapshot] Workspace: /repo\n</SYSTEM_MESSAGE>"}`,
		`{"step_index":1,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","created_at":"` + nowISO + `","content":"The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T20:06:00Z sender=parent-1 priority=MESSAGE_PRIORITY_HIGH content=Audit ShareGW & Usage v2.40.0 parity\n</SYSTEM_MESSAGE>","truncated_fields":["content"]}`,
		`{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"` + nowISO + `","model":"MODEL_PLACEHOLDER_M578","input_tokens":500,"cache_read_tokens":1500,"output_tokens":120}`,
		`{"step_index":3,"source":"MODEL","type":"GENERIC","status":"DONE","created_at":"` + nowISO + `","content":"tool output truncated","truncated_fields":["content"]}`,
		`{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"` + nowISO + `","model":"MODEL_PLACEHOLDER_M578","input_tokens":600,"cache_read_tokens":1800,"output_tokens":80}`,
	}, "\n") + "\n"
	tPath := filepath.Join(subLogs, "transcript.jsonl")
	if err := os.WriteFile(tPath, []byte(subLines), 0o644); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Stat(tPath)
	sess := scanTranscriptFile(subCID, tPath, "user1@example.com", fi.ModTime().UnixMilli(), fi.Size(), 0, map[string]AccountMeta{}, nil)
	if sess == nil {
		t.Fatalf("expected non-nil scanned session")
	}
	if sess.Title != "Audit ShareGW & Usage v2.40.0 parity" {
		t.Fatalf("expected clean [Message] title fallback, got %q", sess.Title)
	}
	if len(sess.Turns) != 1 || sess.Turns[0].Steps != 2 || sess.Turns[0].OutputTokens != 200 {
		t.Fatalf("expected 1 grouped turn with 2 steps and 200 output tokens, got %+v", sess.Turns)
	}
}

func TestSpeedTelemetryIncludesThinkingAndFiltersBufferedBursts(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	brainRoot := filepath.Join(tmp, ".gemini", "antigravity", "brain")
	cid := "cid-speed-think-buf"
	logsDir := filepath.Join(brainRoot, cid, ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)

	st := NewStore()
	now := time.Now().UnixMilli()
	// 1. Heavy thinking turn: 500 output + 2500 thinking over 10000ms activeGenMs => 300.0 tok/s (not 50.0).
	st.recordEndedStreamTimings(cid, "user1@example.com", "google_oauth", "gemini-4-hydrogen-high",
		now, now-12000, now-10000, now-2000, now, 10000, 0, 1000, 500, 500, 2500, "")
	// 2. Buffered CloudCode burst: 5000ms TTFT followed by 500ms flush of 300 tokens (600 > 220) => buffered (TokPerSec=0).
	st.recordEndedStreamTimings(cid, "user1@example.com", "google_oauth", "gemini-4-hydrogen-high",
		now+100, now-5400, now-400, now-400, now+100, 500, 0, 1000, 500, 160, 140, "")

	rts := readRouterTimings(logsDir)
	if len(rts) != 2 {
		t.Fatalf("expected 2 router timings, got %d", len(rts))
	}
	if rts[0].RateQuality != "ok" || rts[0].TokPerSec != 300.0 {
		t.Fatalf("expected thinking-inclusive TokPerSec=300.0 (ok), got tps=%v qual=%q", rts[0].TokPerSec, rts[0].RateQuality)
	}
	if rts[1].RateQuality != "buffered" || rts[1].TokPerSec != 0 || rts[1].E2ETokPerSec <= 0 {
		t.Fatalf("expected buffered burst quarantined with E2E fallback, got tps=%v e2e=%v qual=%q", rts[1].TokPerSec, rts[1].E2ETokPerSec, rts[1].RateQuality)
	}
}

func TestPauseAccountingNoLost2500MsAndPreTTFTBufferRepair(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	brainRoot := filepath.Join(tmp, ".gemini", "antigravity", "brain")
	cid := "cid-pause-pre-ttft"
	logsDir := filepath.Join(brainRoot, cid, ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)

	st := NewStore()
	sid := st.BeginStreamWithID(cid, "user1@example.com", "google_oauth", "gemini-4-neon-high")
	st.mu.Lock()
	// Simulate 4 thinking pauses (each 3800ms > 2500ms) inside a real stream without dropping 2500ms per pause.
	s := st.activeStreams[sid]
	now := time.Now().UnixMilli()
	s.StartMs = now - 22000
	s.FirstTokMs = now - 16000
	s.FirstAnswerMs = now - 15000
	s.LastChunkMs = now - 4000
	s.ActiveGenMs = 12000
	s.StallMs = 4 * (3800 - 2500)
	st.mu.Unlock()

	st.EndStreamByID(sid, cid, "user1@example.com", "google_oauth", "gemini-4-neon-high", 5000, 4000, 669, 1893, "")
	// Pre-TTFT buffered stream: 4682ms TTFT, 2225ms stream, 312 out + 598 think -> 409 t/s must quarantine as "buffered".
	st.recordEndedStreamTimings(cid, "user1@example.com", "google_oauth", "gemini-4-hydrogen-high",
		now+5000, now+5000-6907, now+5000-2225, now+5000-1200, now+5000, 2225, 0, 5000, 4000, 312, 598, "")

	rts := readRouterTimings(logsDir)
	if len(rts) != 2 {
		t.Fatalf("expected 2 timings, got %d", len(rts))
	}
	if rts[0].GenMs < 15000 || rts[0].TokPerSec > 200 || rts[0].TokPerSec < 140 {
		t.Fatalf("expected ~160 t/s across 16s stream (never 4510 t/s), got genMs=%d tps=%v", rts[0].GenMs, rts[0].TokPerSec)
	}
	if rts[1].RateQuality != "buffered" || rts[1].TokPerSec != 0 || rts[1].E2ETokPerSec < 120 {
		t.Fatalf("expected Pre-TTFT thought burst quarantined as buffered with E2E ~131.8, got %+v", rts[1])
	}

	// Verify legacy router_timings repair + pair guard + multi-step tool/wall/substep extraction.
	histRT := RouterTimingRecord{
		StartedAt: 1000, EndedAt: 23145, TS: 23145,
		Model: "gemini-4-neon-high", OutputTokens: 669, ThoughtsTokens: 1893,
		TTFTMs: 6188, GenMs: 568, TotalMs: 22145, StallMs: 5389, TokPerSec: 4510.6,
	}
	if eff := effectiveStreamDurationMs(histRT); eff != 22145-6188 {
		t.Fatalf("expected repaired stream duration %d, got %d", 22145-6188, eff)
	}
	if _, ok := timingPairScore(timingStepCandidate{RowModel: "gemini-4-hydrogen", RowOut: 500}, histRT); ok {
		t.Fatalf("expected timingPairScore to reject cross-family model mismatch")
	}
	if _, ok := timingPairScore(timingStepCandidate{RowModel: "gemini-4-neon-high", RowOut: 20}, histRT); ok {
		t.Fatalf("expected timingPairScore to reject extreme output token mismatch")
	}

	// Build multi-step transcript with 2 planner steps + tools + 1 timing record -> verify SubSteps, ToolsCount, PromptWallMs.
	tPath := filepath.Join(logsDir, "transcript.jsonl")
	trLines := strings.Join([]string{
		`{"type":"user_input","step_index":0,"created_at":"2026-12-15T10:00:00Z","user_input":"check speed"}`,
		`{"type":"planner_response","step_index":1,"created_at":"2026-12-15T10:00:08Z","model":"gemini-4-hydrogen-high","input_tokens":1000,"cache_read_tokens":20000,"output_tokens":300,"thoughts_tokens":400,"tool_calls":[{"name":"read_file"}]}`,
		`{"type":"planner_response","step_index":2,"created_at":"2026-12-15T10:00:24Z","model":"gemini-4-hydrogen-high","input_tokens":1200,"cache_read_tokens":25000,"output_tokens":500,"thoughts_tokens":300,"tool_calls":[{"name":"run_command"},{"name":"read_file"}]}`,
	}, "\n") + "\n"
	_ = os.WriteFile(tPath, []byte(trLines), 0o644)
	u0 := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC).UnixMilli()
	s1End := u0 + 8000
	s1Start := s1End - 7000
	_ = os.WriteFile(filepath.Join(logsDir, "router_timings.jsonl"), []byte(
		fmt.Sprintf(`{"startedAt":%d,"endedAt":%d,"ts":%d,"model":"gemini-4-hydrogen-high","outputTokens":300,"thoughtsTokens":400,"ttftMs":3000,"genMs":4000,"totalMs":7000,"tokPerSec":175.0,"rateQuality":"ok"}`, s1Start, s1End, s1End)+"\n",
	), 0o600)
	fi, _ := os.Stat(tPath)
	sess := scanTranscriptFile(cid, tPath, "user1@example.com", fi.ModTime().UnixMilli(), fi.Size(), 0, map[string]AccountMeta{}, nil)
	if sess == nil || len(sess.Turns) != 1 {
		t.Fatalf("expected 1 grouped turn, got %+v", sess)
	}
	turn := sess.Turns[0]
	if turn.ToolsCount != 3 || len(turn.ToolBreakdown) != 2 || len(turn.SubSteps) != 2 {
		t.Fatalf("expected 3 tools, 2 tool types, 2 subSteps; got tools=%d bd=%+v sub=%d", turn.ToolsCount, turn.ToolBreakdown, len(turn.SubSteps))
	}
	if turn.PromptWallMs < 20000 {
		t.Fatalf("expected PromptWallMs >= 20000ms from user_input->last step, got %d", turn.PromptWallMs)
	}
	// Crucial: Step 1 (700 tokens / 4s = 175 t/s) must NOT divide all 1500 tokens across both steps by 4s (=375 t/s)!
	if turn.TokPerSec != 175.0 {
		t.Fatalf("expected step-matched TokPerSec=175.0 (never dividing unmatched steps), got %v", turn.TokPerSec)
	}
}
