package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

func TestCodexJSONNoOriginatorAndLiveQuotaHeaders(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", dir)
	accounts.SetLocalDaemonActive(true)
	t.Cleanup(func() { accounts.SetLocalDaemonActive(false) })
	id := "codex-user1-example.com"
	_ = os.WriteFile(filepath.Join(dir, id+".json"), []byte(`{"email":"`+id+`","provider":"codex_oauth","license_status":"ok"}`), 0o600)
	accounts.InvalidateCache()

	var capturedBody map[string]any
	var capturedHeaders http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedHeaders = r.Header.Clone()
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &capturedBody)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("x-codex-primary-used-percent", "15")
		w.Header().Set("x-codex-secondary-used-percent", "35")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n"))
		_, _ = w.Write([]byte("data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":100,\"output_tokens\":12,\"input_tokens_details\":{\"cached_tokens\":80}}}}\n\n"))
	}))
	defer srv.Close()

	adapter := &OpenAIAdapter{Client: srv.Client(), Name: "codex"}
	acct := AccountRef{ID: id, Email: id, Provider: "codex", BaseURL: srv.URL, AccessToken: "tok-live", APIType: "codex"}
	req := GenerateRequest{CascadeID: "cid-codex-1", Model: "gpt-6.3-astra", SystemPrompt: "Be terse.", Messages: []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "hi"}}}}}

	var text string
	usage, err := adapter.StreamGenerate(context.Background(), acct, req, func(c StreamChunk) error {
		text += c.Text
		return nil
	})
	if err != nil {
		t.Fatalf("Codex StreamGenerate error: %v", err)
	}
	if text != "ok" || usage.CachedInputTokens != 80 {
		t.Fatalf("unexpected text=%q usage=%+v", text, usage)
	}
	if _, bad := capturedBody["originator"]; bad {
		t.Fatalf("originator MUST NOT be in Codex JSON body")
	}
	if _, bad := capturedBody["session_id"]; bad {
		t.Fatalf("session_id MUST NOT be in Codex JSON body")
	}
	if capturedBody["parallel_tool_calls"] != true {
		t.Fatalf("expected parallel_tool_calls: true in Codex JSON body, got %v", capturedBody["parallel_tool_calls"])
	}
	if capturedHeaders.Get("originator") != "codex_cli_rs" || capturedHeaders.Get("session_id") == "" {
		t.Fatalf("expected originator & session_id HTTP headers, got %v", capturedHeaders)
	}
	if capturedHeaders.Get("OpenAI-Beta") != "" {
		t.Fatalf("OpenAI-Beta header should be omitted for Codex, got %q", capturedHeaders.Get("OpenAI-Beta"))
	}
	cs := accounts.GetCachedStore()
	if len(cs.Snapshot.Accounts) == 0 || len(cs.Snapshot.Accounts[0].Quotas) != 2 || cs.Snapshot.Accounts[0].Quotas[0].Percent != 85 {
		t.Fatalf("expected live Codex header quotas persisted, got %+v", cs.Snapshot.Accounts)
	}
}

func TestAnthropicCacheAndGeminiGemmaAndCloudCodeParse(t *testing.T) {
	// 1. Anthropic cache metrics & adjacent user role coalesce & thinking
	var anthPayload map[string]any
	anthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&anthPayload)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":200,\"cache_read_input_tokens\":1800,\"cache_creation_input_tokens\":50}}}\n\n"))
		_, _ = w.Write([]byte("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"done\"}}\n\n"))
		_, _ = w.Write([]byte("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":25}}\n\n"))
	}))
	defer anthSrv.Close()

	anth := &AnthropicAdapter{Client: anthSrv.Client()}
	us, err := anth.StreamGenerate(context.Background(), AccountRef{Provider: "anthropic", BaseURL: anthSrv.URL, APIKey: "sk-ant"}, GenerateRequest{
		Model:           "claude-sonnet-4-6",
		ReasoningEffort: "high",
		Messages: []Message{
			{Role: "user", Parts: []ContentPart{{Type: "text", Text: "one"}}},
			{Role: "user", Parts: []ContentPart{{Type: "tool_result", ID: "t1", Text: "res"}}},
		},
	}, func(StreamChunk) error { return nil })
	if err != nil {
		t.Fatalf("Anthropic error: %v", err)
	}
	if us.CachedInputTokens != 1800 || us.InputTokens != 250 || us.OutputTokens != 25 {
		t.Fatalf("unexpected Anthropic usage: %+v", us)
	}
	if msgs, _ := anthPayload["messages"].([]any); len(msgs) != 1 {
		t.Fatalf("expected adjacent user messages coalesced to 1 message, got %d", len(msgs))
	}

	// 2. Gemini BYOK Gemma system prompt fold & no thinkingConfig
	var gemPayload map[string]any
	gemSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gemPayload)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"gemma ok\"}]},\"finishReason\":\"STOP\"}]}\n\n"))
	}))
	defer gemSrv.Close()
	gem := &GeminiBYOKAdapter{Client: gemSrv.Client()}
	_, err = gem.StreamGenerate(context.Background(), AccountRef{Provider: "gemini_api_key", BaseURL: gemSrv.URL, APIKey: "gk-1"}, GenerateRequest{
		Model:           "gemma-3-27b-it",
		SystemPrompt:    "sys prompt",
		ReasoningEffort: "high",
		Messages:        []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "hello"}}}},
	}, func(StreamChunk) error { return nil })
	if err != nil {
		t.Fatalf("Gemma error: %v", err)
	}
	if gemPayload["systemInstruction"] != nil {
		t.Fatalf("gemma must not receive systemInstruction, got %v", gemPayload["systemInstruction"])
	}

	// 3. parseCloudCodeRequest parametersJsonSchema (even with empty parameters:{}) & FIFO calls & buildCloudCodeSSEEnvelope non-null parts
	r := httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent?cascadeId=c-fifo", nil)
	parsed := parseCloudCodeRequest(r, map[string]any{
		"model": "gemini-3-flash",
		"request": map[string]any{
			"tools": []any{map[string]any{"functionDeclarations": []any{
				map[string]any{"name": "run", "parametersJsonSchema": map[string]any{"type": "OBJECT", "maxItems": "4"}},
				map[string]any{"name": "update_steps", "parameters": map[string]any{}, "parametersJsonSchema": `{"type":"OBJECT","properties":{"steps":{"type":"ARRAY","maxItems":"12"}}}`},
			}}},
			"contents": []any{
				map[string]any{"role": "model", "parts": []any{
					map[string]any{"functionCall": map[string]any{"name": "run", "args": map[string]any{"a": 1}}},
					map[string]any{"functionCall": map[string]any{"name": "run", "args": map[string]any{"a": 2}}},
				}},
				map[string]any{"role": "user", "parts": []any{
					map[string]any{"functionResponse": map[string]any{"name": "run", "response": map[string]any{"ok": true}}},
				}},
			},
		},
	})
	if len(parsed.Tools) != 2 || parsed.Tools[0].Parameters["type"] != "object" {
		t.Fatalf("expected parametersJsonSchema coerced, got %+v", parsed.Tools)
	}
	updProps, _ := parsed.Tools[1].Parameters["properties"].(map[string]any)
	updSteps, _ := updProps["steps"].(map[string]any)
	if updSteps["maxItems"] != int64(12) {
		t.Fatalf("expected update_steps maxItems coerced to int64(12) even when parameters is {}, got %#v", parsed.Tools[1].Parameters)
	}
	if parsed.Messages[0].Parts[0].ID != parsed.Messages[1].Parts[0].ID || parsed.Messages[0].Parts[0].ID == parsed.Messages[0].Parts[1].ID {
		t.Fatalf("expected distinct FIFO tool call IDs, got %+v", parsed.Messages)
	}
	env := buildCloudCodeSSEEnvelope(StreamChunk{Usage: &UsageStats{InputTokens: 10, ThinkingOutputToken: 5}})
	rawEnv, _ := json.Marshal(env)
	if !bytes.Contains(rawEnv, []byte(`"parts":[]`)) || !bytes.Contains(rawEnv, []byte(`"thoughtsTokenCount":5`)) {
		t.Fatalf("expected non-null empty parts and thoughtsTokenCount, got %s", rawEnv)
	}
}

func TestDaemonGinInternalGatewayAndEligibility(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", dir)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(dir, "cfg"))
	t.Setenv("REAL_HOME", dir)
	_ = os.WriteFile(filepath.Join(dir, "codex-user1.json"), []byte(`{"email":"codex-user1","provider":"codex_oauth","license_status":"ok"}`), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "bindings.json"), []byte(`{"__active_account":"codex-user1"}`), 0o600)
	_ = os.MkdirAll(filepath.Join(dir, ".gemini", "antigravity"), 0o700)
	_ = os.WriteFile(filepath.Join(dir, ".gemini", "antigravity", "custom_models.json"), []byte(`{"models":[{"name":"my-local-model","displayName":"My Local"}]}`), 0o600)
	accounts.InvalidateCache()

	d := NewDaemonServer(DaemonOptions{SessionToken: strings.Repeat("a", 32)})
	h := d.Handler()

	// Unsigned remote gateway spoofing MUST be rejected
	reqBad := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/api/multi-account/state", nil)
	reqBad.Header.Set("X-Agy-Session-Token", strings.Repeat("a", 32))
	reqBad.Header.Set("X-Agy-Remote-Gateway", "1")
	wBad := httptest.NewRecorder()
	h.ServeHTTP(wBad, reqBad)
	if wBad.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for forged remote gateway header, got %d", wBad.Code)
	}

	// Signed internal gateway header MUST pass
	reqGood := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/api/multi-account/state", nil)
	reqGood.Header.Set("X-Agy-Session-Token", strings.Repeat("a", 32))
	reqGood.Header.Set("X-Agy-Remote-Gateway", "1")
	reqGood.Header.Set("X-Agy-Gateway-Internal", d.internalGWToken)
	wGood := httptest.NewRecorder()
	h.ServeHTTP(wGood, reqGood)
	if wGood.Code != http.StatusOK {
		t.Fatalf("expected 200 for signed internal gateway, got %d (%s)", wGood.Code, wGood.Body.String())
	}

	// FetchAvailableModels on non-Google active account MUST return 200 OK (never 404 from Gin NoRoute)
	reqCat := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:fetchAvailableModels", strings.NewReader(`{}`))
	wCat := httptest.NewRecorder()
	h.ServeHTTP(wCat, reqCat)
	if wCat.Code != http.StatusOK || !strings.Contains(wCat.Body.String(), `"models"`) {
		t.Fatalf("expected 200 OK catalog for codex_oauth active account, got %d (%s)", wCat.Code, wCat.Body.String())
	}

	// Eligibility middleware for non-Google active account on :retrieveUserQuota
	reqElig := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:retrieveUserQuota", strings.NewReader(`{}`))
	wElig := httptest.NewRecorder()
	h.ServeHTTP(wElig, reqElig)
	if wElig.Code != http.StatusOK || !strings.Contains(wElig.Body.String(), "quotaGroups") {
		t.Fatalf("expected synthetic quotaGroups for codex_oauth, got %d (%s)", wElig.Code, wElig.Body.String())
	}

	specs := CollectInjectedCatalogSpecs(accounts.GetCachedStore())
	foundCustom := false
	for _, s := range specs {
		if s.ID == "my-local-model" {
			foundCustom = true
		}
	}
	if !foundCustom {
		t.Fatalf("expected my-local-model from custom_models.json in CollectInjectedCatalogSpecs, got %+v", specs)
	}
	_ = redact.Secret("")
}
