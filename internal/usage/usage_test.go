package usage

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPricingBoundaryMatching(t *testing.T) {
	rate51, ok := ResolveRate("gpt-5.1-codex")
	if !ok || rate51.Name != "GPT-5.1 Codex" || rate51.Input != 1.25 {
		t.Fatalf("expected GPT-5.1 Codex rate ($1.25), got %+v ok=%v", rate51, ok)
	}
	// gpt-5.1 MUST NOT match gpt-5-mini
	if r, _ := ResolveRate("gpt-5.1"); strings.Contains(strings.ToLower(r.Name), "mini") {
		t.Fatalf("gpt-5.1 falsely matched mini rate: %+v", r)
	}
	// Prefix collision test: custom-gpt-5.1-mini vs gpt-5-mini
	rHyd, ok := ResolveRate("MODEL_PLACEHOLDER_M525")
	if !ok || rHyd.Name != "Gemini 4 Hydrogen" {
		t.Fatalf("expected placeholder M525 -> Gemini 4 Hydrogen, got %+v ok=%v", rHyd, ok)
	}
	cost := ComputeCostUSD("gpt-5-mini", 1000, 0, 1000)
	if cost <= 0 {
		t.Fatalf("expected positive cost, got %v", cost)
	}
}

func TestIncrementalStoreAndNoReDoS(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	st := NewStore()
	st.RecordTurn(TurnRecord{
		CascadeID: "cid-1",
		Account:   "user1@example.com",
		Provider:  "codex",
		Model:     "gpt-5.3-codex",
		PromptTok: 2000,
		CachedTok: 1500,
		OutputTok: 250,
	})
	st2 := NewStore()
	n1, err := st2.SyncIncremental()
	if err != nil || n1 == 0 {
		t.Fatalf("expected first incremental scan to read >0 bytes, n=%d err=%v", n1, err)
	}
	n2, err := st2.SyncIncremental()
	if err != nil || n2 != 0 {
		t.Fatalf("expected second unchanged scan to read 0 bytes, got n=%d err=%v", n2, err)
	}
	aud := st2.Audit("gpt-5.3", 10)
	if len(aud) != 1 || aud[0].CachedTok != 1500 {
		t.Fatalf("unexpected audit result: %+v", aud)
	}

	// ReDoS regression guard: malformed unclosed tag with 30,000 spaces must finish instantaneously (<10ms).
	start := time.Now()
	malformed := "<USER_REQUEST>" + strings.Repeat(" ", 30000) + "hello"
	cleaned := CleanTagText(malformed)
	if elapsed := time.Since(start); elapsed > 20*time.Millisecond {
		t.Fatalf("CleanTagText took too long (%v)", elapsed)
	}
	if cleaned != "hello" {
		t.Fatalf("unexpected CleanTagText result: %q", cleaned)
	}

	models, compact := ExportRates()
	if len(models) == 0 || len(compact) == 0 {
		t.Fatalf("expected non-empty ExportRates")
	}
	act := st2.ActiveCascade("cid-1")
	if act["turns"] != 1 || act["account"] != "user1@example.com" {
		t.Fatalf("unexpected ActiveCascade: %+v", act)
	}
	dash := st2.Dashboard("7d", "user1@example.com", "", "")
	if dash["ok"] != true {
		t.Fatalf("unexpected Dashboard result: %+v", dash)
	}
	todayStr := time.Now().UTC().Format("2006-01-02")
	dashCustom := st2.Dashboard("custom", "all", todayStr, todayStr)
	if dashCustom["ok"] != true {
		t.Fatalf("unexpected custom Dashboard result: %+v", dashCustom)
	}
	audDet := st2.AuditSessionDetail("cid-1")
	if audDet["ok"] != true {
		t.Fatalf("unexpected AuditSessionDetail: %+v", audDet)
	}
}

func TestBrainTranscriptScanDashboardAuditAndSearch(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	accDir := filepath.Join(tmp, "cfg", "accounts")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"sess-main-1":"codex-user1@example.com"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "codex-user1@example.com.json"), []byte(`{"email":"codex-user1@example.com","provider":"codex_oauth","context_window":272000}`), 0o600)

	mainLogs := filepath.Join(tmp, ".gemini", "antigravity", "brain", "sess-main-1", ".system_generated", "logs")
	subDir := filepath.Join(tmp, ".gemini", "antigravity", "brain", "sess-main-1", ".system_generated", "subagents")
	subLogs := filepath.Join(tmp, ".gemini", "antigravity", "brain", "sess-sub-1", ".system_generated", "logs")
	for _, d := range []string{mainLogs, subDir, subLogs} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	tLines := strings.Join([]string{
		`{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"` + nowISO + `","content":"<USER_REQUEST>\nFix Codex catalog and usage dashboard\n</USER_REQUEST>"}`,
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","created_at":"` + nowISO + `","model":"gpt-5.3-codex","input_tokens":500,"cache_read_tokens":2000,"output_tokens":320,"thoughts_tokens":40,"tool_calls":[{"name":"read_file","args":{"Path":"/home/dev/projects/myrepo/skills/caveman/SKILL.md","StartLine":1,"EndLine":50}},{"name":"read_file","args":{"Path":"/home/dev/projects/myrepo/skills/caveman/SKILL.md","StartLine":51,"EndLine":100}},{"name":"run_command","args":{"CommandLine":"go test ./..."}}]}`,
		`{"step_index":2,"source":"MODEL","type":"RUN_COMMAND","created_at":"` + nowISO + `","content":"Command exited with code 0"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filepath.Join(mainLogs, "transcript.jsonl"), []byte(tLines), 0o644); err != nil {
		t.Fatal(err)
	}
	rtLine := `{"ts":` + strconvFormatInt(time.Now().UnixMilli()) + `,"model":"gpt-5.3-codex","account":"codex-user1@example.com","inputTokens":500,"cacheReadTokens":2000,"outputTokens":320,"ttftMs":420,"genMs":2000,"totalMs":2420,"tokPerSec":160,"e2eTokPerSec":132.2,"rateQuality":"ok"}` + "\n"
	_ = os.WriteFile(filepath.Join(mainLogs, "router_timings.jsonl"), []byte(rtLine), 0o644)
	_ = os.WriteFile(filepath.Join(subDir, "sess-sub-1.json"), []byte(`{"subagentDescriptor":{"role":"Auditor"},"state":"DONE"}`), 0o644)
	_ = os.WriteFile(filepath.Join(subLogs, "transcript.jsonl"), []byte(`{"step_index":0,"type":"PLANNER_RESPONSE","created_at":"`+nowISO+`","model":"gemini-2.5-flash","input_tokens":300,"cache_read_tokens":0,"output_tokens":90}`+"\n"), 0o644)

	st := NewStore()
	dash := st.Dashboard("7d", "all", "", "")
	if dash["ok"] != true {
		t.Fatalf("expected ok=true, got %+v", dash)
	}
	tot, _ := dash["totals"].(map[string]any)
	if tot["turns"] != 2 || tot["sessions"] != 2 {
		t.Fatalf("expected 2 turns across 2 sessions (main+subagent), got totals=%+v", tot)
	}
	tools, _ := dash["topTools"].([]NameCount)
	if len(tools) == 0 || tools[0].Name != "read_file" {
		t.Fatalf("expected read_file top tool, got %+v", tools)
	}
	skills, _ := dash["topSkills"].([]NameCount)
	if len(skills) == 0 || skills[0].Name != "caveman" {
		t.Fatalf("expected caveman skill, got %+v", skills)
	}

	// ActiveCascade live stream + EndStream timing append
	st.BeginStream("sess-main-1", "codex-user1@example.com", "codex_oauth", "gpt-5.3-codex")
	st.UpdateStreamChunk("sess-main-1", 120, 0, false)
	live := st.ActiveCascade("sess-main-1")
	if live["isStreaming"] != true || live["contextTargetApplicable"] != false || live["contextLimit"] != 272000 {
		t.Fatalf("unexpected live ActiveCascade: %+v", live)
	}
	st.EndStream("sess-main-1", "codex-user1@example.com", "codex_oauth", "gpt-5.3-codex", 400, 1200, 200, 0, "")

	aud := st.AuditSessionDetail("sess-main-1")
	sm, _ := aud["summary"].(map[string]any)
	if sm["repeatedReadsCount"] != 1 || sm["commandsCount"] != 1 {
		t.Fatalf("unexpected AuditSessionDetail summary: %+v", sm)
	}
	res := st.SearchTranscripts("codex catalog", 10)
	if len(res) != 1 || res[0].CascadeID != "sess-main-1" {
		t.Fatalf("unexpected SearchTranscripts results: %+v", res)
	}
}

func strconvFormatInt(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func TestSpeedTelemetrySlidingWindowAndGrouping(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	accDir := filepath.Join(tmp, "cfg", "accounts")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"sess-long":"codex-user1-example.com"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "codex-user1-example.com.json"), []byte(`{"email":"codex-user1-example.com","provider":"codex_oauth","label":"user1@example.com","available_models":["gpt-5.4","gpt-5.3-codex"]}`), 0o600)

	logsDir := filepath.Join(tmp, ".gemini", "antigravity", "brain", "sess-long", ".system_generated", "logs")
	_ = os.MkdirAll(logsDir, 0o755)
	now := time.Now().UTC()
	var lines strings.Builder
	step := 0
	for u := 0; u < 210; u++ {
		ts := now.Add(-time.Duration(210-u) * time.Second).Format(time.RFC3339)
		lines.WriteString(`{"step_index":` + strconvFormatInt(int64(step)) + `,"type":"USER_INPUT","created_at":"` + ts + `","content":"turn ` + strconvFormatInt(int64(u)) + `"}` + "\n")
		uStep := step
		step++
		// Two planner responses in same user turn, WITHOUT model key on row (must resolve from Codex metadata, not "unknown")
		lines.WriteString(`{"step_index":` + strconvFormatInt(int64(step)) + `,"type":"PLANNER_RESPONSE","created_at":"` + ts + `","input_tokens":1000,"cache_read_tokens":8000,"output_tokens":50}` + "\n")
		step++
		lines.WriteString(`{"step_index":` + strconvFormatInt(int64(step)) + `,"type":"PLANNER_RESPONSE","created_at":"` + ts + `","input_tokens":1200,"cache_read_tokens":8500,"output_tokens":99}` + "\n")
		step++
		_ = uStep
	}
	_ = os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(lines.String()), 0o644)

	st := NewStore()
	// Record short/buffered stream in memory (not even waiting for router_timings.jsonl to pre-exist)
	st.BeginStream("sess-long", "codex-user1-example.com", "codex_oauth", "")
	time.Sleep(180 * time.Millisecond)
	st.UpdateStreamChunk("sess-long", 400, 0, false)
	time.Sleep(80 * time.Millisecond)
	st.EndStream("sess-long", "codex-user1-example.com", "codex_oauth", "", 1200, 8500, 99, 0, "")

	act := st.ActiveCascade("sess-long")
	turnsList, _ := act["turnsList"].([]ScannedTurn)
	if len(turnsList) != 200 {
		t.Fatalf("expected sliding window of last 200 visible turns, got %d", len(turnsList))
	}
	last := turnsList[len(turnsList)-1]
	if last.OutputTokens != 149 {
		t.Fatalf("expected grouped planner steps (50+99=149 out), got %d", last.OutputTokens)
	}
	if last.Model == "" || strings.EqualFold(last.Model, "unknown") {
		t.Fatalf("expected resolved model (not unknown), got %q", last.Model)
	}
	if last.E2ETokPerSec <= 0 && last.TokPerSec <= 0 {
		t.Fatalf("expected non-zero TokPerSec or E2ETokPerSec for short/buffered response, got tps=%v e2e=%v", last.TokPerSec, last.E2ETokPerSec)
	}
}
