package gateway

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/anthropics/anthropic-sdk-go"
	"github.com/openai/openai-go"
	"github.com/openai/openai-go/responses"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func TestCompatAuthAndGoogleOAuthExclusion(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "goog@example.com.json"), []byte(`{"email":"goog@example.com","provider":"google_oauth","is_primary":true,"token":{"access_token":"ya29-goog"}}`), 0o600)
	accounts.InvalidateCache()

	var googleHits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Authorization"), "ya29-goog") {
			googleHits.Add(1)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		if strings.HasSuffix(r.URL.Path, "/messages") {
			_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"ok-anth\"}}\n\n")
			_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
			return
		}
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok-oai\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":3}}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{
		SessionToken: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		HTTPClient:   up.Client(),
	})
	h := d.Handler()
	tok := d.SessionToken()

	// 1. Unauthenticated /v1/models and /v1/chat/completions MUST fail closed with 403.
	for _, tc := range []struct {
		method string
		path   string
	}{{http.MethodGet, "/v1/models"}, {http.MethodPost, "/v1/chat/completions"}} {
		req := httptest.NewRequest(tc.method, "http://127.0.0.1:41999"+tc.path, strings.NewReader(`{}`))
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("%s %s without token expected 403, got %d", tc.method, tc.path, rr.Code)
		}
	}

	// 2. Only google_oauth in store -> MUST reject with 400 and never call upstream.
	rrNoByok := doDaemonReq(t, h, http.MethodPost, "/v1/chat/completions", tok, map[string]any{
		"model": "gpt-4o", "messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if rrNoByok.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when only google_oauth exists, got %d (%s)", rrNoByok.Code, rrNoByok.Body.String())
	}

	// 3. Add API/BYOK accounts (including custom_endpoint with enabled + disabled models).
	_ = os.WriteFile(filepath.Join(accDir, "oai@example.com.json"), []byte(`{"email":"oai@example.com","provider":"openai_api_key","label":"OpenAI Work","base_url":"`+up.URL+`/v1","api_key":"sk-oai-1","available_models":["gpt-4o","o3"]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "ep@example.com.json"), []byte(`{"email":"ep@example.com","provider":"custom_endpoint","label":"LocalLLM","api_format":"anthropic","base_url":"`+up.URL+`/v1","api_key":"sk-ant-1","discovered_models":[{"id":"claude-sonnet-4-6","enabled":true},{"id":"hidden-model","enabled":false}]}`), 0o600)
	accounts.InvalidateCache()

	// 4. Bearer session token works on GET /v1/models and excludes google_oauth & disabled models.
	reqMod := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/v1/models", nil)
	reqMod.Header.Set("Authorization", "Bearer "+tok)
	rrMod := httptest.NewRecorder()
	h.ServeHTTP(rrMod, reqMod)
	if rrMod.Code != http.StatusOK {
		t.Fatalf("GET /v1/models failed: %d %s", rrMod.Code, rrMod.Body.String())
	}
	var modResp struct {
		Object string         `json:"object"`
		Data   []openai.Model `json:"data"`
	}
	if err := json.Unmarshal(rrMod.Body.Bytes(), &modResp); err != nil {
		t.Fatalf("unmarshal /v1/models: %v", err)
	}
	if modResp.Object != "list" || len(modResp.Data) < 3 {
		t.Fatalf("unexpected /v1/models response: %+v", modResp)
	}
	for _, m := range modResp.Data {
		if m.ID == "hidden-model" || strings.Contains(m.ID, "gemini-4") {
			t.Fatalf("unexpected hidden or google_oauth model in /v1/models: %+v", m)
		}
	}

	// 5. Explicit X-Antigravity-Account pointing to google_oauth MUST be rejected.
	reqGoog := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1/chat/completions", strings.NewReader(`{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}`))
	reqGoog.Header.Set("Authorization", "Bearer "+tok)
	reqGoog.Header.Set("X-Antigravity-Account", "goog@example.com")
	rrGoog := httptest.NewRecorder()
	h.ServeHTTP(rrGoog, reqGoog)
	if rrGoog.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when selecting google_oauth, got %d (%s)", rrGoog.Code, rrGoog.Body.String())
	}

	// 6. x-api-key session token works on /v1/messages (non-streaming) and resolves custom_endpoint(anthropic).
	reqAnth := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1/messages", strings.NewReader(`{"model":"claude-sonnet-4-6","max_tokens":128,"messages":[{"role":"user","content":"hi"}]}`))
	reqAnth.Header.Set("x-api-key", tok)
	rrAnth := httptest.NewRecorder()
	h.ServeHTTP(rrAnth, reqAnth)
	if rrAnth.Code != http.StatusOK {
		t.Fatalf("/v1/messages with x-api-key session token failed: %d %s", rrAnth.Code, rrAnth.Body.String())
	}
	var anthMsg anthropic.Message
	if err := json.Unmarshal(rrAnth.Body.Bytes(), &anthMsg); err != nil {
		t.Fatalf("unmarshal anthropic.Message: %v (%s)", err, rrAnth.Body.String())
	}
	if len(anthMsg.Content) == 0 || anthMsg.Content[0].Text != "ok-anth" {
		t.Fatalf("unexpected anthropic.Message: %+v", anthMsg)
	}
	if googleHits.Load() != 0 {
		t.Fatalf("google_oauth must never be called on /v1/*, got %d hits", googleHits.Load())
	}
}

func TestCompatChatResponsesAnthropicStreamingAndNonStreaming(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	var capturedChat, capturedResp, capturedAnth map[string]any
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		switch {
		case strings.HasSuffix(r.URL.Path, "/chat/completions"):
			_ = json.NewDecoder(r.Body).Decode(&capturedChat)
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think1\",\"content\":\"hello \"}}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"tc_1\",\"function\":{\"name\":\"get_time\",\"arguments\":\"{\\\"tz\\\":\\\"UTC\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5}}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		case strings.HasSuffix(r.URL.Path, "/responses"):
			_ = json.NewDecoder(r.Body).Decode(&capturedResp)
			_, _ = io.WriteString(w, "event: response.reasoning_summary_text.delta\ndata: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"plan\"}\n\n")
			_, _ = io.WriteString(w, "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"world\"}\n\n")
			_, _ = io.WriteString(w, "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":8,\"output_tokens\":4}}}\n\n")
		case strings.HasSuffix(r.URL.Path, "/messages"):
			_ = json.NewDecoder(r.Body).Decode(&capturedAnth)
			_, _ = io.WriteString(w, "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":6}}}\n\n")
			_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n")
			_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"claude-hi\"}}\n\n")
			_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
			_, _ = io.WriteString(w, "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n")
			_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
		}
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{
		SessionToken: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		HTTPClient:   up.Client(),
	})
	h := d.Handler()
	tok := d.SessionToken()

	// 1. Non-streaming Chat Completions with multimodal content + tool_calls + tool message.
	rrChat := doDaemonReq(t, h, http.MethodPost, "/v1/chat/completions", tok, map[string]any{
		"model": "gpt-4o", "api_key": "sk-direct", "base_url": up.URL, "temperature": 0.2, "max_completion_tokens": 256,
		"tools": []any{map[string]any{"type": "function", "function": map[string]any{"name": "get_time", "parameters": map[string]any{"type": "object"}}}},
		"messages": []any{
			map[string]any{"role": "system", "content": "be brief"},
			map[string]any{"role": "user", "content": []any{
				map[string]any{"type": "text", "text": "check"},
				map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,AAAA"}},
			}},
		},
	}, nil)
	if rrChat.Code != http.StatusOK {
		t.Fatalf("non-stream chat failed: %d %s", rrChat.Code, rrChat.Body.String())
	}
	var comp openai.ChatCompletion
	if err := json.Unmarshal(rrChat.Body.Bytes(), &comp); err != nil {
		t.Fatalf("unmarshal openai.ChatCompletion: %v", err)
	}
	if comp.Object != "chat.completion" || len(comp.Choices) != 1 || comp.Choices[0].FinishReason != "tool_calls" || len(comp.Choices[0].Message.ToolCalls) != 1 {
		t.Fatalf("unexpected ChatCompletion: %+v", comp)
	}
	if comp.Usage.PromptTokens != 10 || comp.Usage.CompletionTokens != 5 {
		t.Fatalf("unexpected usage: %+v", comp.Usage)
	}
	if capturedChat["temperature"] != 0.2 || capturedChat["max_completion_tokens"] != float64(256) {
		t.Fatalf("expected temperature and max_completion_tokens forwarded, got %+v", capturedChat)
	}

	// 2. Streaming Chat Completions emits standard chat.completion.chunk + [DONE].
	rrChatStream := doDaemonReq(t, h, http.MethodPost, "/v1/chat/completions", tok, map[string]any{
		"model": "gpt-4o", "api_key": "sk-direct", "base_url": up.URL, "stream": true,
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if rrChatStream.Code != http.StatusOK || !strings.Contains(rrChatStream.Body.String(), `"object":"chat.completion.chunk"`) || !strings.Contains(rrChatStream.Body.String(), "data: [DONE]") {
		t.Fatalf("unexpected chat stream: %d %s", rrChatStream.Code, rrChatStream.Body.String())
	}
	for _, line := range strings.Split(rrChatStream.Body.String(), "\n") {
		if strings.HasPrefix(line, "data: {") {
			var chunk openai.ChatCompletionChunk
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err != nil {
				t.Fatalf("invalid ChatCompletionChunk %q: %v", line, err)
			}
		}
	}

	// 3. Non-streaming & Streaming /v1/responses.
	rrResp := doDaemonReq(t, h, http.MethodPost, "/v1/responses", tok, map[string]any{
		"model": "gpt-5", "api_key": "sk-direct", "base_url": up.URL, "instructions": "sys",
		"input": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if rrResp.Code != http.StatusOK {
		t.Fatalf("non-stream responses failed: %d %s", rrResp.Code, rrResp.Body.String())
	}
	var respObj responses.Response
	if err := json.Unmarshal(rrResp.Body.Bytes(), &respObj); err != nil {
		t.Fatalf("unmarshal responses.Response: %v", err)
	}
	if respObj.OutputText() != "world" || respObj.Usage.InputTokens != 8 {
		t.Fatalf("unexpected responses.Response: text=%q usage=%+v", respObj.OutputText(), respObj.Usage)
	}
	rrRespStream := doDaemonReq(t, h, http.MethodPost, "/v1/responses", tok, map[string]any{
		"model": "gpt-5", "api_key": "sk-direct", "base_url": up.URL, "input": "hi", "stream": true,
	}, nil)
	if rrRespStream.Code != http.StatusOK || !strings.Contains(rrRespStream.Body.String(), "event: response.output_text.delta") || !strings.Contains(rrRespStream.Body.String(), "event: response.completed") {
		t.Fatalf("unexpected responses stream: %d %s", rrRespStream.Code, rrRespStream.Body.String())
	}
	_ = capturedResp

	// 4. Streaming /v1/messages emits standard Anthropic SSE events.
	rrAnthStream := doDaemonReq(t, h, http.MethodPost, "/v1/messages", tok, map[string]any{
		"model": "claude-sonnet-4-6", "api_key": "sk-ant", "base_url": up.URL, "max_tokens": 512, "stream": true,
		"system":   []any{map[string]any{"type": "text", "text": "sys-arr"}},
		"messages": []any{map[string]any{"role": "user", "content": "hi"}},
	}, nil)
	if rrAnthStream.Code != http.StatusOK {
		t.Fatalf("anthropic stream failed: %d %s", rrAnthStream.Code, rrAnthStream.Body.String())
	}
	sBody := rrAnthStream.Body.String()
	for _, want := range []string{"event: message_start", "event: content_block_start", "event: content_block_delta", "event: content_block_stop", "event: message_delta", "event: message_stop"} {
		if !strings.Contains(sBody, want) {
			t.Fatalf("anthropic stream missing %q:\n%s", want, sBody)
		}
	}
	var acc anthropic.Message
	for _, line := range strings.Split(sBody, "\n") {
		if strings.HasPrefix(line, "data: {") {
			var ev anthropic.MessageStreamEventUnion
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev); err != nil {
				t.Fatalf("unmarshal anthropic event %q: %v", line, err)
			}
			_ = acc.Accumulate(ev)
		}
	}
	if len(acc.Content) == 0 || acc.Content[0].Text != "claude-hi" {
		t.Fatalf("anthropic SDK accumulate failed: %+v", acc.Content)
	}
	_ = capturedAnth
}

func TestAdapterFixesGeminiAnthropicOpenAI(t *testing.T) {
	// 1. GeminiBYOK: tool_result JSON array wrapped in {"result": [...]} + HTTPS image_url -> fileData.
	var gemPayload map[string]any
	gemSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gemPayload)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n")
	}))
	defer gemSrv.Close()

	gem := &GeminiBYOKAdapter{Client: gemSrv.Client()}
	_, err := gem.StreamGenerate(context.Background(), AccountRef{Provider: "gemini_api_key", BaseURL: gemSrv.URL, APIKey: "gk"}, GenerateRequest{
		Model: "gemini-2.5-flash",
		Messages: []Message{{
			Role: "user",
			Parts: []ContentPart{
				{Type: "tool_result", ID: "c1", Name: "list_items", Text: `[{"id":1},{"id":2}]`},
				{Type: "image_url", URL: "https://example.org/pic.png"},
				{Type: "image_url", URL: "http://127.0.0.1/blocked.png"},
			},
		}},
	}, func(StreamChunk) error { return nil })
	if err != nil {
		t.Fatalf("GeminiBYOK failed: %v", err)
	}
	rawGem, _ := json.Marshal(gemPayload)
	if !strings.Contains(string(rawGem), `"response":{"result":[{"id":1},{"id":2}]}`) {
		t.Fatalf("expected JSON array tool_result wrapped in {result:...}, got %s", rawGem)
	}
	if !strings.Contains(string(rawGem), `"fileUri":"https://example.org/pic.png"`) || strings.Contains(string(rawGem), "blocked.png") {
		t.Fatalf("expected https fileData and no http:// image_url, got %s", rawGem)
	}

	// 2. Anthropic: temperature forwarded, adaptive thinking for 4.6, signature cached & replayed, unsigned thinking rendered as text.
	var anthPayloads []map[string]any
	anthTurn := 0
	anthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		anthTurn++
		var doc map[string]any
		_ = json.NewDecoder(r.Body).Decode(&doc)
		anthPayloads = append(anthPayloads, doc)
		w.Header().Set("Content-Type", "text/event-stream")
		if anthTurn == 1 {
			_, _ = io.WriteString(w, "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n")
			_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"secret-plan\"}}\n\n")
			_, _ = io.WriteString(w, "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig-anth-999\"}}\n\n")
			_, _ = io.WriteString(w, "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n")
			_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
			return
		}
		_, _ = io.WriteString(w, "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n")
	}))
	defer anthSrv.Close()

	anth := &AnthropicAdapter{Client: anthSrv.Client()}
	temp := 0.35
	_, err = anth.StreamGenerate(context.Background(), AccountRef{Provider: "anthropic", BaseURL: anthSrv.URL, APIKey: "sk-ant"}, GenerateRequest{
		CascadeID: "cid-anth", Model: "claude-sonnet-4-6", Temperature: &temp, ReasoningEffort: "high",
		Messages: []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "go"}}}},
	}, func(StreamChunk) error { return nil })
	if err != nil {
		t.Fatalf("Anthropic turn 1 failed: %v", err)
	}
	if anthPayloads[0]["temperature"] != 0.35 {
		t.Fatalf("expected temperature=0.35 forwarded, got %v", anthPayloads[0]["temperature"])
	}
	thCfg, _ := anthPayloads[0]["thinking"].(map[string]any)
	if thCfg["type"] != "adaptive" {
		t.Fatalf("expected adaptive thinking for 4-6 model, got %+v", thCfg)
	}
	_, err = anth.StreamGenerate(context.Background(), AccountRef{Provider: "anthropic", BaseURL: anthSrv.URL, APIKey: "sk-ant"}, GenerateRequest{
		CascadeID: "cid-anth", Model: "claude-sonnet-4-5", ReasoningEffort: "low",
		Messages: []Message{{Role: "assistant", Parts: []ContentPart{
			{Type: "thinking", Text: "secret-plan"},
			{Type: "thinking", Text: "foreign-thought"},
		}}},
	}, func(StreamChunk) error { return nil })
	if err != nil {
		t.Fatalf("Anthropic turn 2 failed: %v", err)
	}
	rawAnth2, _ := json.Marshal(anthPayloads[1])
	anth2Msgs, _ := anthPayloads[1]["messages"].([]any)
	anth2Blocks, _ := anth2Msgs[0].(map[string]any)["content"].([]any)
	if len(anth2Blocks) != 2 ||
		anth2Blocks[0].(map[string]any)["type"] != "thinking" ||
		anth2Blocks[0].(map[string]any)["signature"] != "sig-anth-999" ||
		anth2Blocks[1].(map[string]any)["type"] != "text" ||
		anth2Blocks[1].(map[string]any)["text"] != "<thinking>\nforeign-thought\n</thinking>" {
		t.Fatalf("expected cached thinking signature replayed and unsigned thinking rendered as text: %s", rawAnth2)
	}
	if thCfg2, _ := anthPayloads[1]["thinking"].(map[string]any); thCfg2["type"] != "enabled" {
		t.Fatalf("expected enabled thinking for 4-5 model, got %+v", thCfg2)
	}

	// 3. OpenAI: unflushed pendingCalls flushed on [DONE]/EOF without finish_reason + max_completion_tokens -> max_tokens 400 fallback.
	var oaiAttempts int
	var secondOAI map[string]any
	oaiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		oaiAttempts++
		var doc map[string]any
		_ = json.NewDecoder(r.Body).Decode(&doc)
		if oaiAttempts == 1 {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":{"message":"Unrecognized request argument supplied: max_completion_tokens"}}`)
			return
		}
		secondOAI = doc
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_eof\",\"function\":{\"name\":\"ping\",\"arguments\":\"{\\\"x\\\":1}\"}}]}}]}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer oaiSrv.Close()

	oai := &OpenAIAdapter{Client: oaiSrv.Client(), Name: "openai"}
	var gotCalls []ContentPart
	_, err = oai.StreamGenerate(context.Background(), AccountRef{Provider: "openai", BaseURL: oaiSrv.URL, APIKey: "sk-1"}, GenerateRequest{
		Model: "legacy-model", MaxOutputTokens: 321,
		Messages: []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "go"}}}},
	}, func(ch StreamChunk) error {
		gotCalls = append(gotCalls, ch.ToolCalls...)
		return nil
	})
	if err != nil {
		t.Fatalf("OpenAI fallback/EOF flush failed: %v", err)
	}
	if secondOAI["max_tokens"] != float64(321) || secondOAI["max_completion_tokens"] != nil {
		t.Fatalf("expected max_completion_tokens -> max_tokens fallback, got %+v", secondOAI)
	}
	if len(gotCalls) != 1 || gotCalls[0].ID != "call_eof" || gotCalls[0].Name != "ping" {
		t.Fatalf("expected pendingCalls flushed on [DONE]/EOF without finish_reason, got %+v", gotCalls)
	}
}
