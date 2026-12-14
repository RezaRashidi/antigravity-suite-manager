package gateway

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func TestDSMLMultiChunkStreamingAndTranslators(t *testing.T) {
	// 1. Multi-chunk DSML across 4 SSE chunks + OpenAI reasoning_content replay
	var capturedOAI map[string]any
	oaiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&capturedOAI)
		w.Header().Set("Content-Type", "text/event-stream")
		chunks := []string{
			`{"choices":[{"delta":{"content":"Hi <｜DSML｜func"}}]}`,
			`{"choices":[{"delta":{"content":"tion_calls><｜DSML｜invoke name=\"read_file\">"}}]}`,
			`{"choices":[{"delta":{"content":"<｜DSML｜parameter name=\"path\">a.go</｜DSML｜parameter>"}}]}`,
			`{"choices":[{"delta":{"content":"</｜DSML｜invoke></｜DSML｜function_calls> done"},"finish_reason":"stop"}]}`,
		}
		for _, c := range chunks {
			_, _ = io.WriteString(w, "data: "+c+"\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer oaiSrv.Close()

	ad := &OpenAIAdapter{Client: oaiSrv.Client(), Name: "openai"}
	var gotText strings.Builder
	var gotCalls []ContentPart
	_, err := ad.StreamGenerate(context.Background(), AccountRef{Provider: "openai", BaseURL: oaiSrv.URL, APIKey: "sk-1"}, GenerateRequest{
		Model: "deepseek-reasoner",
		Messages: []Message{
			{Role: "user", Parts: []ContentPart{{Type: "text", Text: "go"}}},
			{Role: "assistant", Parts: []ContentPart{
				{Type: "thinking", Text: "step 1"},
				{Type: "tool_use", ID: "c1", Name: "read_file", ArgsJSON: `{"path":"a.go"}`},
			}},
			{Role: "user", Parts: []ContentPart{{Type: "tool_result", ID: "c1", Name: "read_file", Text: "ok"}}},
		},
	}, func(ch StreamChunk) error {
		gotText.WriteString(ch.Text)
		gotCalls = append(gotCalls, ch.ToolCalls...)
		return nil
	})
	if err != nil {
		t.Fatalf("DSML stream failed: %v", err)
	}
	if len(gotCalls) != 1 || gotCalls[0].Name != "read_file" || !strings.Contains(gotCalls[0].ArgsJSON, "a.go") {
		t.Fatalf("expected multi-chunk DSML tool call parsed, got %+v", gotCalls)
	}
	if gotText.String() != "Hi  done" {
		t.Fatalf("expected surrounding text preserved, got %q", gotText.String())
	}
	msgs, _ := capturedOAI["messages"].([]any)
	foundRC := false
	for _, m := range msgs {
		mm, _ := m.(map[string]any)
		if mm["reasoning_content"] == "step 1" {
			foundRC = true
		}
	}
	if !foundRC {
		t.Fatalf("expected reasoning_content replayed on assistant tool-call message: %+v", msgs)
	}

	// 2. Anthropic cache_control on system, tools, and last history block
	var anthBody map[string]any
	anthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&anthBody)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer anthSrv.Close()
	anth := &AnthropicAdapter{Client: anthSrv.Client()}
	_, _ = anth.StreamGenerate(context.Background(), AccountRef{Provider: "anthropic", BaseURL: anthSrv.URL, APIKey: "sk-ant"}, GenerateRequest{
		Model:        "claude-sonnet-4-6",
		SystemPrompt: "sys",
		Tools:        []ToolDecl{{Name: "t1"}, {Name: "t2"}},
		Messages:     []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "hi"}}}},
	}, func(StreamChunk) error { return nil })
	sysArr, _ := anthBody["system"].([]any)
	toolsArr, _ := anthBody["tools"].([]any)
	aMsgs, _ := anthBody["messages"].([]any)
	if len(sysArr) != 1 || sysArr[0].(map[string]any)["cache_control"] == nil {
		t.Fatalf("expected cache_control on Anthropic system: %+v", anthBody["system"])
	}
	if len(toolsArr) != 2 || toolsArr[1].(map[string]any)["cache_control"] == nil {
		t.Fatalf("expected cache_control on last Anthropic tool: %+v", anthBody["tools"])
	}
	lastBlocks, _ := aMsgs[0].(map[string]any)["content"].([]any)
	if lastBlocks[0].(map[string]any)["cache_control"] == nil {
		t.Fatalf("expected cache_control on last Anthropic history block: %+v", aMsgs)
	}

	// 3. Codex per-account reasoning_summary
	codexBody := map[string]any{"reasoning": map[string]any{"effort": "high"}}
	decorateCodexPayload(AccountRef{ReasoningSummary: "concise"}, GenerateRequest{Model: "gpt-6.3-astra"}, codexBody)
	if codexBody["reasoning"].(map[string]any)["summary"] != "concise" {
		t.Fatalf("expected reasoning.summary=concise, got %+v", codexBody["reasoning"])
	}

	// 4. Gemini BYOK thoughtSignature replay + functionCall.id preservation
	var gemCaptured map[string]any
	gemTurn := 0
	gemSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gemTurn++
		_ = json.NewDecoder(r.Body).Decode(&gemCaptured)
		w.Header().Set("Content-Type", "text/event-stream")
		if gemTurn == 1 {
			_, _ = io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"id\":\"fc-99\",\"name\":\"read\",\"args\":{\"p\":\"x\"}},\"thoughtSignature\":\"sig-xyz\"}]},\"finishReason\":\"STOP\"}]}\n\n")
			return
		}
		_, _ = io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"done\"}]},\"finishReason\":\"STOP\"}]}\n\n")
	}))
	defer gemSrv.Close()
	gem := &GeminiBYOKAdapter{Client: gemSrv.Client()}
	var fcPart ContentPart
	_, _ = gem.StreamGenerate(context.Background(), AccountRef{Provider: "gemini_api_key", BaseURL: gemSrv.URL, APIKey: "gk"}, GenerateRequest{
		CascadeID: "cid-gem-sig", Model: "gemini-2.5-pro",
		Messages: []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "go"}}}},
	}, func(c StreamChunk) error {
		if len(c.ToolCalls) > 0 {
			fcPart = c.ToolCalls[0]
		}
		return nil
	})
	_, _ = gem.StreamGenerate(context.Background(), AccountRef{Provider: "gemini_api_key", BaseURL: gemSrv.URL, APIKey: "gk"}, GenerateRequest{
		CascadeID: "cid-gem-sig", Model: "gemini-2.5-pro",
		Messages: []Message{
			{Role: "assistant", Parts: []ContentPart{fcPart}},
			{Role: "user", Parts: []ContentPart{{Type: "tool_result", ID: fcPart.ID, Name: fcPart.Name, Text: "res"}}},
		},
	}, func(StreamChunk) error { return nil })
	rawGemCap, _ := json.Marshal(gemCaptured)
	if !strings.Contains(string(rawGemCap), `"thoughtSignature":"sig-xyz"`) || !strings.Contains(string(rawGemCap), `"id":"fc-99"`) {
		t.Fatalf("expected thoughtSignature and functionCall.id replayed: %s", rawGemCap)
	}

	// 5. Deflate body decoding
	var zBuf bytes.Buffer
	zw := zlib.NewWriter(&zBuf)
	_, _ = zw.Write([]byte("hello deflate"))
	_ = zw.Close()
	dec, err := OpenDecodedBody(&http.Response{
		Header: http.Header{"Content-Encoding": []string{"deflate"}},
		Body:   io.NopCloser(bytes.NewReader(zBuf.Bytes())),
	})
	if err != nil {
		t.Fatal(err)
	}
	decOut, _ := io.ReadAll(dec)
	_ = dec.Close()
	if string(decOut) != "hello deflate" {
		t.Fatalf("expected deflate decoded, got %q", decOut)
	}
}

func TestWatchdogLoopExperimentsEligibilityAndConcurrentStreams(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.MkdirAll(accDir, 0o700)

	// 1. ThinkingLoopMonitor 4x detection (newline + inline)
	mon := &ThinkingLoopMonitor{}
	for i := 0; i < 3; i++ {
		if mon.Observe("I should inspect the exact same config block again.\n") {
			t.Fatal("should not trip before 4x repetition")
		}
	}
	if !mon.Observe("I should inspect the exact same config block again.\n") {
		t.Fatal("expected ThinkingLoopMonitor to trip on 4th identical block")
	}
	inlineMon := &ThinkingLoopMonitor{}
	phrase := "repeating thought loop phrase check! "
	if inlineMon.Observe(strings.Repeat(phrase, 3)) {
		t.Fatal("should not trip at 3x inline")
	}
	if !inlineMon.Observe(phrase) {
		t.Fatal("expected ThinkingLoopMonitor to trip on 4x inline repetition")
	}

	// 2. Watchdog config reading & active stream scaling (+15s per concurrent stream up to +45s)
	_ = os.WriteFile(filepath.Join(cfgDir, "experiments.json"), []byte(`{"flags":{"enable-thinking-stall-watchdog":true,"enable-cost-accumulator":true},"config":{"thinkingStallTimeoutSec":180}}`), 0o600)
	w1 := readWatchdogConfig(1)
	w5 := readWatchdogConfig(5)
	if w1.ZeroTimeout != 75*time.Second || w1.IdleTimeout != 90*time.Second || w1.ThinkingCap != 180*time.Second {
		t.Fatalf("unexpected base watchdog config: %+v", w1)
	}
	if w5.ZeroTimeout != 120*time.Second || w5.ThinkingCap != 225*time.Second {
		t.Fatalf("expected +45s cap scaling on 5 concurrent streams, got %+v", w5)
	}

	// 3. Experiments injection (:listExperiments) & bypassed Google 403 recovery
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "listExperiments") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"experiments":[{"name":"enable-cost-accumulator","boolValue":false}]}`))
			return
		}
		if strings.Contains(r.URL.Path, "fetchLicenses") {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"unsupported_region"}`))
			return
		}
	}))
	defer up.Close()

	_ = os.WriteFile(filepath.Join(accDir, "bp@example.com.json"), []byte(`{"email":"bp@example.com","provider":"google_oauth","is_bypassed":true,"cloudaicompanion_project":"proj-bp","is_primary":true,"license_status":"ok"}`), 0o600)
	accounts.InvalidateCache()
	us := usage.NewStore()
	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL, UsageStore: us})

	expRes := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:listExperiments", "", map[string]any{}, nil)
	if expRes.Code != http.StatusOK || !strings.Contains(expRes.Body.String(), `"boolValue":true`) {
		t.Fatalf("expected experiments overrides injected, got %d %s", expRes.Code, expRes.Body.String())
	}
	licRes := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1alpha:fetchLicenses", "", map[string]any{}, nil)
	if licRes.Code != http.StatusOK || !strings.Contains(licRes.Body.String(), "g1-pro-tier") {
		t.Fatalf("expected bypassed Google 403 recovery on fetchLicenses, got %d %s", licRes.Code, licRes.Body.String())
	}

	// 4. BackgroundModelRouting (google mode + heuristic utility classifier)
	_ = os.WriteFile(filepath.Join(accDir, "codex-a.json"), []byte(`{"email":"codex-a","provider":"codex_oauth","license_status":"ok"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "router_policy.json"), []byte(`{"failoverPolicy":"smart","backgroundModelRouting":{"mode":"google","modelId":"gemini-2.5-flash-lite"}}`), 0o600)
	accounts.InvalidateCache()
	cs := accounts.GetCachedStore()
	pickedRec, pickedMod := resolveSubagentOrBackgroundRoute(
		httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent", nil),
		cs,
		GenerateRequest{Model: "gemini-2.5-flash-lite"},
		cs.ByID["codex-a"],
	)
	if pickedRec == nil || pickedRec.Email != "bp@example.com" || pickedMod != "gemini-2.5-flash-lite" {
		t.Fatalf("expected utility background route to google_oauth bp@example.com, got rec=%+v mod=%q", pickedRec, pickedMod)
	}

	// 5. Concurrent subagent streams on same cascadeID do not overwrite each other
	c1Ctx, c1Cancel := context.WithCancel(context.Background())
	c2Ctx, c2Cancel := context.WithCancel(context.Background())
	defer c1Cancel()
	defer c2Cancel()
	s1 := d.registerActiveStream("cid-same", c1Cancel)
	s2 := d.registerActiveStream("cid-same", c2Cancel)
	if s1 == s2 || d.activeStreamCount() != 2 {
		t.Fatalf("expected 2 distinct active streams, got s1=%q s2=%q count=%d", s1, s2, d.activeStreamCount())
	}
	d.unregisterActiveStream(s1, "cid-same")
	if d.activeStreamCount() != 1 || c2Ctx.Err() != nil {
		t.Fatalf("unregistering s1 must keep s2 active: count=%d c2Err=%v", d.activeStreamCount(), c2Ctx.Err())
	}
	if n := d.abortStreams("cid-same"); n != 1 || c2Ctx.Err() == nil || c1Ctx.Err() != nil {
		t.Fatalf("expected abortStreams to cancel remaining s2 only: n=%d", n)
	}
}
