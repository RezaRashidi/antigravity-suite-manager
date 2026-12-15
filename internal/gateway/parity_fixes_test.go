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

	// Eligibility middleware for non-Google active account on :retrieveUserQuota and :retrieveUserQuotaSummary
	reqElig := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:retrieveUserQuota", strings.NewReader(`{}`))
	wElig := httptest.NewRecorder()
	h.ServeHTTP(wElig, reqElig)
	if wElig.Code != http.StatusOK || !strings.Contains(wElig.Body.String(), `"buckets"`) || strings.Contains(wElig.Body.String(), "quotaGroups") {
		t.Fatalf("expected synthetic RetrieveUserQuotaResponse buckets for codex_oauth, got %d (%s)", wElig.Code, wElig.Body.String())
	}

	reqSum := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:retrieveUserQuotaSummary", strings.NewReader(`{}`))
	wSum := httptest.NewRecorder()
	h.ServeHTTP(wSum, reqSum)
	if wSum.Code != http.StatusOK || !strings.Contains(wSum.Body.String(), `"groups"`) || !strings.Contains(wSum.Body.String(), `"buckets"`) {
		t.Fatalf("expected synthetic RetrieveUserQuotaSummaryResponse groups+buckets for codex_oauth, got %d (%s)", wSum.Code, wSum.Body.String())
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

func TestGatewayParityV240Fixes(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	homeDir := os.Getenv("REAL_HOME")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.MkdirAll(accDir, 0o700)

	// 1. Paths & allowed hosts & AiCode / Gen RPC classification
	if !isCloudCodeLSPath("/v1beta:fetchDefaultConfig") || !isCloudCodeLSPath("/v1beta:fetchLicenses") {
		t.Fatalf("expected /v1beta:* LS paths allowed")
	}
	if !isAllowedLSHost("businessaicode.googleapis.com", "") {
		t.Fatalf("expected businessaicode.googleapis.com allowed")
	}
	if !isAiCodeRPC("/v1beta:fetchDefaultConfig") {
		t.Fatalf("expected :fetchDefaultConfig routed to aicode origin")
	}
	for _, genPath := range []string{
		"/v1internal:streamGenerateChat",
		"/v1internal:generateChat",
		"/v1internal:internalAtomicAgenticChat",
		"/v1internal:completeCode",
		"/v1internal:tabChat",
	} {
		if !isCloudCodeGenRPC(genPath) {
			t.Fatalf("expected %s recognized as gen RPC", genPath)
		}
	}
	for _, nonGen := range []string{"/v1internal:fetchAvailableModels", "/v1internal:countTokens", "/v1internal:loadCodeAssist"} {
		if isCloudCodeGenRPC(nonGen) {
			t.Fatalf("expected %s NOT recognized as gen RPC", nonGen)
		}
	}

	// 2. forwardGoogleRaw preserves safe native LS headers while stripping local proxy/auth headers
	var gotUpHdrs http.Header
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUpHdrs = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"totalTokens":5}`))
	}))
	defer up.Close()

	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","provider":"google_oauth","access_token":"tok-1","is_primary":true,"license_status":"ok"}`), 0o600)
	accounts.InvalidateCache()
	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})

	reqHdr := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:countTokens", strings.NewReader(`{"model":"gemini-3-flash"}`))
	reqHdr.Header.Set("X-Goog-Api-Client", "gl-go/1.24")
	reqHdr.Header.Set("X-Goog-Request-Reason", "user-interactive")
	reqHdr.Header.Set("X-Cloudaicompanion-Trace-Id", "trace-123")
	reqHdr.Header.Set("X-Client-Protocol", "rest")
	reqHdr.Header.Set("X-Goog-User-Project", "proj-1")
	reqHdr.Header.Set("X-Vertex-AI-LLM-Shared-Request-Type", "shared")
	reqHdr.Header.Set("X-Goog-Ext-Custom-Trace", "ext-val")
	reqHdr.Header.Set("X-Agy-Session-Token", "secret-local-tok")
	reqHdr.Header.Set("Cookie", "session=secret")
	rrHdr := httptest.NewRecorder()
	d.Handler().ServeHTTP(rrHdr, reqHdr)
	if rrHdr.Code != http.StatusOK {
		t.Fatalf("countTokens failed: %d %s", rrHdr.Code, rrHdr.Body.String())
	}
	for k, want := range map[string]string{
		"X-Goog-Api-Client":                   "gl-go/1.24",
		"X-Goog-Request-Reason":               "user-interactive",
		"X-Cloudaicompanion-Trace-Id":         "trace-123",
		"X-Client-Protocol":                   "rest",
		"X-Goog-User-Project":                 "proj-1",
		"X-Vertex-AI-LLM-Shared-Request-Type": "shared",
		"X-Goog-Ext-Custom-Trace":             "ext-val",
	} {
		if gotUpHdrs.Get(k) != want {
			t.Fatalf("expected header %s=%q preserved, got %q", k, want, gotUpHdrs.Get(k))
		}
	}
	if gotUpHdrs.Get("X-Agy-Session-Token") != "" || gotUpHdrs.Get("Cookie") != "" {
		t.Fatalf("expected local auth/cookie headers stripped, got %+v", gotUpHdrs)
	}

	// 3. tryInterceptInChatCommand wraps SSE chunk in {"response":{"candidates":...}}
	cmdReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:streamGenerateContent?alt=sse", nil)
	cmdRec := httptest.NewRecorder()
	if !d.tryInterceptInChatCommand(cmdRec, cmdReq, map[string]any{
		"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "/whoami"}}}},
	}, "cid-whoami", accounts.GetCachedStore()) {
		t.Fatalf("expected /whoami intercepted")
	}
	if !strings.Contains(cmdRec.Body.String(), `"response":{"candidates"`) {
		t.Fatalf("expected CloudCode SSE response envelope, got %s", cmdRec.Body.String())
	}

	// 4. Eligibility synthetic payloads: fetchAdminControls & googleBypass loadCodeAssist
	admRec := httptest.NewRecorder()
	if !writeSyntheticEligibilityPayload(admRec, "/v1internal:fetchAdminControls", "proj-bp", true) {
		t.Fatalf("expected fetchAdminControls handled")
	}
	var admDoc map[string]any
	_ = json.Unmarshal(admRec.Body.Bytes(), &admDoc)
	admFC, _ := admDoc["adminControls"].(map[string]any)["featureControls"].(map[string]any)
	if admDoc["adminControlsApplicable"] != true || admDoc["secureModeEnabled"] != false || admFC["remoteControlEnabled"] != true || admFC["remoteAgentsEnabled"] != true {
		t.Fatalf("unexpected fetchAdminControls JSON: %s", admRec.Body.String())
	}
	if _, topLevel := admDoc["remoteControlEnabled"]; topLevel {
		t.Fatalf("remoteControlEnabled must not be top-level (proto has it under adminControls.featureControls): %s", admRec.Body.String())
	}

	onbRec := httptest.NewRecorder()
	if !writeSyntheticEligibilityPayload(onbRec, "/v1internal:onboardUser", "proj-bp", true) {
		t.Fatalf("expected onboardUser handled")
	}
	var onbDoc map[string]any
	_ = json.Unmarshal(onbRec.Body.Bytes(), &onbDoc)
	onbResp, _ := onbDoc["response"].(map[string]any)
	if onbDoc["done"] != true || onbResp["cloudaicompanionProject"] == nil || onbResp["status"] == nil || onbResp["releaseChannel"] == nil {
		t.Fatalf("expected OnboardUserResponse with project, status and releaseChannel: %s", onbRec.Body.String())
	}

	lcaRec := httptest.NewRecorder()
	if !writeSyntheticEligibilityPayload(lcaRec, "/v1internal:loadCodeAssist", "proj-bp", true) {
		t.Fatalf("expected loadCodeAssist handled")
	}
	var lcaDoc map[string]any
	_ = json.Unmarshal(lcaRec.Body.Bytes(), &lcaDoc)
	if _, hasTopTOS := lcaDoc["usesGcpTos"]; hasTopTOS {
		t.Fatalf("unexpected top-level usesGcpTos in LoadCodeAssistResponse: %s", lcaRec.Body.String())
	}
	if lcaDoc["currentTier"] == nil || lcaDoc["paidTier"] == nil || lcaDoc["g1Tier"] != "g1-pro-tier" {
		t.Fatalf("expected currentTier, paidTier, and string g1Tier in bypassed loadCodeAssist: %s", lcaRec.Body.String())
	}

	// 5. PlaceholderID range M1000..M1199 + catalog_resolve v2.40.0 mappings + stale list removal
	ph := PlaceholderID("Custom Model X")
	if n, ok := parsePlaceholderNum(ph); !ok || n < 1000 || n > 1199 {
		t.Fatalf("expected PlaceholderID in M1000..M1199, got %s", ph)
	}
	gemRec := &accounts.RawAccountRecord{Provider: "gemini_api_key"}
	for phID, wantSlug := range map[string]string{
		"MODEL_PLACEHOLDER_M18":                  "gemini-3-flash",
		"MODEL_PLACEHOLDER_M198":                 "gemini-3.5-flash-lite",
		"MODEL_PLACEHOLDER_M667":                 "gemini-pro-orchestrator",
		"MODEL_PLACEHOLDER_M669":                 "gemini-flash-worker-agy",
		"MODEL_PLACEHOLDER_M681":                 "gemini-pro-orchestrator-argon",
		"MODEL_PLACEHOLDER_M21":                  "gemini-3.1-flash-image",
		"MODEL_PLACEHOLDER_M400":                 "claude-opus-5-5-low",
		"MODEL_PLACEHOLDER_M405":                 "claude-sonnet-5-5-high",
		"MODEL_PLACEHOLDER_M470":                 "gemini-nano-banana-3",
		"MODEL_PLACEHOLDER_M578":                 "gemini-4-hydrogen-sonar",
		"MODEL_GOOGLE_GEMINI_2_5_FLASH":          "gemini-2.5-flash",
		"MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE":     "gemini-2.5-flash-lite",
		"MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING": "gemini-2.5-flash",
	} {
		got, _ := ResolveRequestedModelForAccount(phID, gemRec)
		if got != wantSlug {
			t.Fatalf("ResolveRequestedModelForAccount(%s) = %q, want %q", phID, got, wantSlug)
		}
	}

	codexRec := &accounts.RawAccountRecord{
		Email: "codex@example.com", Provider: "codex_oauth",
		RawDoc: map[string]any{"available_models": []any{"gpt-6.3-astra"}},
	}
	mergedRaw := MergeCloudCodeCatalogJSONForAccount([]byte(`{"models":{"gemini-3-flash":{"displayName":"G3"}},"tieredModelIds":{"flash":["gemini-3-flash"]},"tabModelIds":["x"],"commandModelIds":["x"],"commitMessageModelIds":["x"],"mqueryModelIds":["x"],"webSearchModelIds":["x"],"audioTranscriptionModelIds":["x"],"imageGenerationModelIds":["x"]}`), &accounts.CachedStore{Ordered: []*accounts.RawAccountRecord{codexRec}}, codexRec)
	var mergedDoc map[string]any
	_ = json.Unmarshal(mergedRaw, &mergedDoc)
	for _, removedKey := range []string{"defaultOverrideModelConfig", "tieredModelIds", "tabModelIds", "commandModelIds", "commitMessageModelIds", "mqueryModelIds", "webSearchModelIds", "audioTranscriptionModelIds", "imageGenerationModelIds"} {
		if _, exists := mergedDoc[removedKey]; exists {
			t.Fatalf("expected %s removed when non-Google catalog active, got %s", removedKey, string(mergedRaw))
		}
	}

	// 6. InjectModelsIntoGRPCWeb must not corrupt MapEntry wire layout (field 2 = nested proto message)
	var subMsg, mapEntry, mapBody []byte
	subMsg = append(subMsg, 0x0a, 0x04, 't', 'e', 's', 't')
	mapEntry = append(mapEntry, 0x0a, 0x03, 'k', 'e', 'y', 0x12, byte(len(subMsg)))
	mapEntry = append(mapEntry, subMsg...)
	mapBody = append(mapBody, 0x0a, byte(len(mapEntry)))
	mapBody = append(mapBody, mapEntry...)
	mapBody = append(mapBody, 0x0a, byte(len(mapEntry)))
	mapBody = append(mapBody, mapEntry...)
	mapFrame := make([]byte, 5+len(mapBody))
	mapFrame[4] = byte(len(mapBody))
	copy(mapFrame[5:], mapBody)
	gotGRPC := InjectModelsIntoGRPCWeb(mapFrame, []CatalogInjectSpec{{DisplayName: "Custom"}})
	if string(gotGRPC) != string(mapFrame) {
		t.Fatalf("expected MapEntry protobuf frame left uncorrupted")
	}

	// 7. handleGetAvailableModelsGRPC uses TLS InsecureSkipVerify and x-codeium-csrf-token from LS discovery
	daemonDir := filepath.Join(homeDir, ".gemini", "antigravity", "daemon")
	_ = os.MkdirAll(daemonDir, 0o700)
	_ = os.WriteFile(filepath.Join(daemonDir, "hub_99999.json"), []byte(`{"port":49999,"csrfToken":"csrf-hub-tok"}`), 0o600)
	ls := discoverLocalLS()
	if ls.Port != 49999 || ls.CSRF != "csrf-hub-tok" {
		t.Fatalf("expected discoverLocalLS to read hub json, got %+v", ls)
	}
	fakeLSBin := filepath.Join(homeDir, "language_server_fake")
	_ = os.WriteFile(fakeLSBin, []byte("bin"), 0o755)
	t.Setenv("ANTIGRAVITY_LS_BINARY", fakeLSBin)
	if discoverDefaultLSBinary() != fakeLSBin {
		t.Fatalf("expected discoverDefaultLSBinary to use CandidateLSBinaries, got %q", discoverDefaultLSBinary())
	}

	var gotCSRF string
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotCSRF = r.Header.Get("x-codeium-csrf-token")
		w.Header().Set("Content-Type", "application/grpc-web+proto")
		_, _ = w.Write([]byte{0, 0, 0, 0, 0})
	}))
	defer tlsSrv.Close()
	grpcReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/GetAvailableModels", strings.NewReader("body"))
	grpcReq.Header.Set("X-Antigravity-LS-URL", tlsSrv.URL+"/exa.language_server_pb.LanguageServerService/GetAvailableModels")
	grpcRec := httptest.NewRecorder()
	d.Handler().ServeHTTP(grpcRec, grpcReq)
	if grpcRec.Code != http.StatusOK || gotCSRF != "csrf-hub-tok" {
		t.Fatalf("expected TLS GetAvailableModels proxy 200 + csrf-hub-tok, got code=%d csrf=%q body=%s", grpcRec.Code, gotCSRF, grpcRec.Body.String())
	}
}

func TestTOSPersistence401HeaderFallbackAndFetchConfigScopePassThrough(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	dir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(dir, 0o700)
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "1071006060591-test."+"apps.googleusercontent.com")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "GOCSPX-"+"testonlysecret000000000000")

	em := "tosuser@example.com"
	doc := `{"email":"tosuser@example.com","provider":"google_oauth","is_primary":true,"license_status":"tos_violation","error_badge":"TOS DISABLED","unhealthy_source":"runtime_proxy","unhealthy_until":"2099-01-01T00:00:00Z","token":{"access_token":"ya29.stale-disk","expiry":"2099-01-01T00:00:00Z"}}`
	if err := os.WriteFile(filepath.Join(dir, em+".json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	accounts.InvalidateCache()

	var lcaAuths []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "fetchAvailableModels"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"models":{"gemini-2.5-flash":{"displayName":"G2.5"}}}`))
		case strings.Contains(r.URL.Path, "loadCodeAssist"):
			auth := r.Header.Get("Authorization")
			lcaAuths = append(lcaAuths, auth)
			if auth != "Bearer ya29.fresh-native-login" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":401,"message":"Invalid credentials"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"cloudaicompanionProject":"aicode-consumers"}`))
		case strings.Contains(r.URL.Path, "fetchConfig"):
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":403,"message":"Request had insufficient authentication scopes."}}`))
		case strings.Contains(r.URL.Path, "streamGenerateContent"):
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]}}]}}\n\n"))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})

	// 1. fetchAvailableModels 200 must NOT wipe tos_violation.
	mReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:fetchAvailableModels", strings.NewReader(`{}`))
	mRec := httptest.NewRecorder()
	d.Handler().ServeHTTP(mRec, mReq)
	if mRec.Code != http.StatusOK {
		t.Fatalf("fetchAvailableModels code=%d body=%s", mRec.Code, mRec.Body.String())
	}
	accounts.InvalidateCache()
	if snap := accounts.LoadSnapshot(); len(snap.Accounts) == 0 || snap.Accounts[0].LicenseStatus != "tos_violation" {
		t.Fatalf("fetchAvailableModels 200 must preserve tos_violation, got %+v", snap.Accounts)
	}

	// 2. loadCodeAssist 401 when refresh unavailable falls back to incoming Authorization header and succeeds.
	lReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:loadCodeAssist", strings.NewReader(`{}`))
	lReq.Header.Set("Authorization", "Bearer ya29.fresh-native-login")
	lRec := httptest.NewRecorder()
	d.Handler().ServeHTTP(lRec, lReq)
	if lRec.Code != http.StatusOK || len(lcaAuths) != 2 {
		t.Fatalf("expected loadCodeAssist fallback to native Authorization -> 200 in 2 tries, got code=%d auths=%v body=%s", lRec.Code, lcaAuths, lRec.Body.String())
	}

	// 3. /v1alpha:fetchConfig 403 insufficient scopes passes through without triggering pool cooldown.
	fReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1alpha:fetchConfig", strings.NewReader(`{}`))
	fRec := httptest.NewRecorder()
	d.Handler().ServeHTTP(fRec, fReq)
	if fRec.Code != http.StatusForbidden {
		t.Fatalf("expected fetchConfig 403 passthrough, got code=%d", fRec.Code)
	}
	if !d.pool.IsHealthy(strings.ToLower(em)) {
		t.Fatalf("expected account NOT put in pool cooldown by fetchConfig 403 scope error")
	}

	// 4. Actual streamGenerateContent 200 DOES clear tos_violation.
	sReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:streamGenerateContent", strings.NewReader(`{"model":"gemini-2.5-flash","request":{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}}`))
	sRec := httptest.NewRecorder()
	d.Handler().ServeHTTP(sRec, sReq)
	if sRec.Code != http.StatusOK {
		t.Fatalf("streamGenerateContent code=%d body=%s", sRec.Code, sRec.Body.String())
	}
	accounts.InvalidateCache()
	if snap := accounts.LoadSnapshot(); len(snap.Accounts) == 0 || snap.Accounts[0].LicenseStatus != "ok" {
		t.Fatalf("expected streamGenerateContent 200 to clear tos_violation, got %+v", snap.Accounts)
	}
}

func TestForwardNativeLSHeadersAndTurboRelaunchEndpoint(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	var seenHdrs http.Header
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenHdrs = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"cloudaicompanionProject":"aicode-consumers"}`))
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:loadCodeAssist", strings.NewReader(`{}`))
	req.Header.Set("Authorization", "Bearer ya29.native-onboard")
	req.Header.Set("X-Aicode-Account-Track", "personal")
	req.Header.Set("X-Aicode-Request-Id", "req-99")
	req.Header.Set("X-Goog-Api-Key", "AIza-native-key")
	req.Header.Set("X-Goog-User-Agent", "gl-node/20.0")
	req.Header.Set("Accept-Language", "en-US")
	req.Header.Set("X-Agy-Session-Token", "secret-session")
	req.Header.Set("Cookie", "sid=secret")
	rec := httptest.NewRecorder()
	d.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("loadCodeAssist failed: %d %s", rec.Code, rec.Body.String())
	}
	if seenHdrs.Get("X-Aicode-Account-Track") != "personal" ||
		seenHdrs.Get("X-Aicode-Request-Id") != "req-99" ||
		seenHdrs.Get("X-Goog-Api-Key") != "AIza-native-key" ||
		seenHdrs.Get("X-Goog-User-Agent") != "gl-node/20.0" ||
		seenHdrs.Get("Accept-Language") != "en-US" {
		t.Fatalf("expected native LS headers forwarded, got %+v", seenHdrs)
	}
	if seenHdrs.Get("X-Agy-Session-Token") != "" || seenHdrs.Get("Cookie") != "" {
		t.Fatalf("expected local auth headers stripped, got %+v", seenHdrs)
	}

	// Test /api/turbo/relaunch resets restartRequired in status file and returns ok in test mode.
	cacheDir := os.Getenv("ANTIGRAVITY_CACHE_DIR")
	_ = os.MkdirAll(cacheDir, 0o700)
	statusPath := filepath.Join(cacheDir, "updater_status_app.json")
	_ = os.WriteFile(statusPath, []byte(`{"updating":false,"stage":"done","restartRequired":true}`), 0o600)

	rRec := doDaemonReq(t, d.Handler(), http.MethodPost, "/api/turbo/relaunch", d.SessionToken(), map[string]any{"target": "app"}, nil)
	if rRec.Code != http.StatusOK || !strings.Contains(rRec.Body.String(), `"ok":true`) {
		t.Fatalf("expected /api/turbo/relaunch 200 ok, got %d %s", rRec.Code, rRec.Body.String())
	}
	stAfter, _ := os.ReadFile(statusPath)
	if !strings.Contains(string(stAfter), `"restartRequired": false`) {
		t.Fatalf("expected restartRequired reset to false, got %s", string(stAfter))
	}
}

func TestNativeOnboardingGeoBypassAndHardBlockIsolation(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	mode := "unsupported_location"
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch mode {
		case "unsupported_location":
			_, _ = w.Write([]byte(`{"ineligibleTiers":[{"reasonCode":"UNSUPPORTED_LOCATION","reasonMessage":"Your current account is not eligible for Antigravity, because it is not currently available in your location."}]}`))
		case "client_tos":
			_, _ = w.Write([]byte(`{"ineligibleTiers":[{"reasonCode":"GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT","reasonMessage":"Client is not eligible for Gemini Code Assist for individuals. Client does not support Google TOS."}]}`))
		case "tos_violation":
			_, _ = w.Write([]byte(`{"ineligibleTiers":[{"reasonCode":"TOS_VIOLATION","reasonMessage":"Account disabled"},{"reasonCode":"UNSUPPORTED_LOCATION","reasonMessage":"loc"}]}`))
		case "validation_required":
			_, _ = w.Write([]byte(`{"ineligibleTiers":[{"reasonCode":"VALIDATION_REQUIRED","reasonMessage":"Verify account"}]}`))
		case "http_412_geo":
			w.WriteHeader(http.StatusPreconditionFailed)
			_, _ = w.Write([]byte(`{"error":{"status":"FAILED_PRECONDITION","message":"UNSUPPORTED_REGION"}}`))
		case "http_403_tos":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"status":"PERMISSION_DENIED","message":"TOS_VIOLATION"}}`))
		}
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})
	doLCA := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:loadCodeAssist", strings.NewReader(`{"mode":"FULL_ELIGIBILITY_CHECK"}`))
		req.Header.Set("Authorization", "Bearer ya29.native-test")
		rec := httptest.NewRecorder()
		d.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. UNSUPPORTED_LOCATION recovers to synthetic allowedTiers/currentTier on empty accounts/.
	r1 := doLCA()
	if r1.Code != http.StatusOK || !strings.Contains(r1.Body.String(), `"allowedTiers"`) || !strings.Contains(r1.Body.String(), `"g1-pro-tier"`) {
		t.Fatalf("expected synthetic eligibility on UNSUPPORTED_LOCATION, got %d %s", r1.Code, r1.Body.String())
	}

	// 2. GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT also recovers cleanly.
	mode = "client_tos"
	r2 := doLCA()
	if r2.Code != http.StatusOK || !strings.Contains(r2.Body.String(), `"allowedTiers"`) {
		t.Fatalf("expected synthetic eligibility on GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT, got %d %s", r2.Code, r2.Body.String())
	}

	// 3. Hard blocks (TOS_VIOLATION, VALIDATION_REQUIRED) must NEVER be masked (fail closed).
	for _, m := range []string{"tos_violation", "validation_required"} {
		mode = m
		rHard := doLCA()
		if !strings.Contains(rHard.Body.String(), `"ineligibleTiers"`) || strings.Contains(rHard.Body.String(), `"allowedTiers"`) {
			t.Fatalf("mode %s must not bypass hard block, got %s", m, rHard.Body.String())
		}
	}

	// 4. HTTP 412 FAILED_PRECONDITION / UNSUPPORTED_REGION recovers even when cand == nil; HTTP 403 TOS_VIOLATION fails closed (502 error attribution).
	mode = "http_412_geo"
	r412 := doLCA()
	if r412.Code != http.StatusOK || !strings.Contains(r412.Body.String(), `"allowedTiers"`) {
		t.Fatalf("expected 412 geo recovery on cand==nil, got %d %s", r412.Code, r412.Body.String())
	}
	mode = "http_403_tos"
	r403 := doLCA()
	if r403.Code != http.StatusBadGateway || !strings.Contains(r403.Body.String(), "TOS_VIOLATION") || strings.Contains(r403.Body.String(), `"allowedTiers"`) {
		t.Fatalf("expected TOS_VIOLATION fail-closed error, got %d %s", r403.Code, r403.Body.String())
	}
}
