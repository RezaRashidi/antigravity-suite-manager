package gateway

import (
	"bytes"
	"encoding/binary"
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
	"google.golang.org/protobuf/encoding/protowire"
)

func TestInjectModelsIntoGRPCWebAndMergeJSON(t *testing.T) {
	// Build a minimal gRPC-web frame with two repeated model message fields on tag 1
	var entry1, entry2 []byte
	entry1 = protowire.AppendTag(entry1, 1, protowire.BytesType)
	entry1 = protowire.AppendString(entry1, "models/gemini-4-neon-high")
	entry1 = protowire.AppendTag(entry1, 2, protowire.BytesType)
	entry1 = protowire.AppendString(entry1, "Gemini 4 Neon")
	entry2 = protowire.AppendTag(entry2, 1, protowire.BytesType)
	entry2 = protowire.AppendString(entry2, "models/gemini-4-argon")
	entry2 = protowire.AppendTag(entry2, 2, protowire.BytesType)
	entry2 = protowire.AppendString(entry2, "Gemini 4 Argon")

	var body []byte
	body = protowire.AppendTag(body, 1, protowire.BytesType)
	body = protowire.AppendBytes(body, entry1)
	body = protowire.AppendTag(body, 1, protowire.BytesType)
	body = protowire.AppendBytes(body, entry2)

	frame := make([]byte, 5+len(body))
	frame[0] = 0
	binary.BigEndian.PutUint32(frame[1:5], uint32(len(body)))
	copy(frame[5:], body)

	out := InjectModelsIntoGRPCWeb(frame, []CatalogInjectSpec{
		{DisplayName: "Custom GPT 5.3", ContextWindow: 272000},
	})
	if !bytes.Contains(out, []byte("Custom GPT 5.3")) || !bytes.Contains(out, []byte("MODEL_PLACEHOLDER_M")) {
		t.Fatalf("expected injected custom model in gRPC-web frame")
	}

	// Verify MergeCloudCodeCatalogJSON strips -disabled when healthy paid exists
	inJSON := []byte(`{"models":{"gemini-4-neon-high":{"displayName":"Neon"},"gemini-4-neon-disabled":{"disabled":true}}}`)
	merged := MergeCloudCodeCatalogJSON(inJSON, &accounts.CachedStore{
		Ordered: []*accounts.RawAccountRecord{
			{
				Provider: "custom_endpoint",
				RawDoc: map[string]any{
					"discovered_models": []any{
						map[string]any{"id": "subq-savant-1.4", "displayName": "SubQ Savant", "enabled": true, "contextWindow": float64(256000)},
					},
				},
			},
		},
	})
	s := string(merged)
	if strings.Contains(s, "disabled") || !strings.Contains(s, "subq-savant-1.4") {
		t.Fatalf("unexpected MergeCloudCodeCatalogJSON output: %s", s)
	}
}

func TestCoerceProtobufSchemaTypesAndPreservesParameters(t *testing.T) {
	schema := map[string]any{
		"type": 6,
		"properties": map[string]any{
			"count":   map[string]any{"type": 3},
			"maximum": map[string]any{"type": "TYPE_INTEGER"},
		},
	}
	res := CoerceProtobufSchemaTypes(schema).(map[string]any)
	if res["type"] != "object" {
		t.Fatalf("expected object, got %v", res["type"])
	}
	props := res["properties"].(map[string]any)
	if props["count"].(map[string]any)["type"] != "integer" {
		t.Fatalf("expected count type integer, got %v", props["count"])
	}
	if props["maximum"].(map[string]any)["type"] != "integer" {
		t.Fatalf("expected parameter named 'maximum' preserved, got %v", props["maximum"])
	}

	// Verify stringified integer schema bounds (update_steps "maxItems": "12") & anyOf + type:0 (read_file)
	updateSteps := map[string]any{
		"$schema": "http://json-schema.org/draft-07/schema#",
		"type":    "OBJECT",
		"properties": map[string]any{
			"steps": map[string]any{
				"type":     "ARRAY",
				"maxItems": "12",
				"minItems": "1",
				"items":    map[string]any{"type": "OBJECT"},
			},
			"startLine": map[string]any{
				"type": 0,
				"anyOf": []any{
					map[string]any{"type": 3},
					map[string]any{"type": "NULL"},
				},
			},
		},
	}
	san := CoerceProtobufSchemaTypes(updateSteps).(map[string]any)
	if _, hasSchema := san["$schema"]; hasSchema {
		t.Fatalf("expected $schema removed")
	}
	sProps := san["properties"].(map[string]any)
	stepsNode := sProps["steps"].(map[string]any)
	if stepsNode["maxItems"] != int64(12) || stepsNode["minItems"] != int64(1) {
		t.Fatalf("expected maxItems=12 (int64) and minItems=1, got %#v", stepsNode)
	}
	slNode := sProps["startLine"].(map[string]any)
	if _, hasType := slNode["type"]; hasType {
		t.Fatalf("expected unspecified type alongside anyOf removed, got %#v", slNode)
	}
	if slNode["anyOf"].([]any)[0].(map[string]any)["type"] != "integer" {
		t.Fatalf("expected anyOf[0] coerced to integer, got %#v", slNode["anyOf"])
	}
}

func TestDaemonCloudCodeFailoverAndProxyRedaction(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	accounts.InvalidateCache()

	exp := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	for i, em := range []string{"user1@example.com", "user2@example.com"} {
		doc := map[string]any{
			"email":          em,
			"provider":       "google_oauth",
			"is_primary":     i == 0,
			"license_status": "ok",
			"token":          map[string]any{"access_token": "tok-" + em, "expiry": exp},
		}
		raw, _ := json.Marshal(doc)
		_ = os.WriteFile(filepath.Join(accDir, em+".json"), raw, 0o600)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if strings.Contains(auth, "user1@example.com") {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":"quota exceeded"}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok-from-u2\"}]}}]}}\n\n")
	}))
	defer upstream.Close()

	d := NewDaemonServer(DaemonOptions{
		SessionToken:   "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		HTTPClient:     upstream.Client(),
		UpstreamOrigin: upstream.URL,
	})
	ts := httptest.NewServer(d.Handler())
	defer ts.Close()

	// CloudCode failover from user1 (429) -> user2 (200)
	res, err := http.Post(ts.URL+"/v1internal:streamGenerateContent?alt=sse", "application/json", strings.NewReader(`{"model":"gemini-4-neon-high","cascadeId":"c-1","request":{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != 200 || !strings.Contains(string(raw), "ok-from-u2") {
		t.Fatalf("expected failover to user2, status=%d body=%s", res.StatusCode, raw)
	}

	// Admin proxy-config preserves existing password when client saves "***"
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"enabled":true,"mode":"custom","url":"http://alice:realpw99@127.0.0.1:8080"}`), 0o600)
	pReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/multi-account/proxy-config", strings.NewReader(`{"enabled":true,"mode":"custom","url":"http://alice:***@127.0.0.1:8080"}`))
	pReq.Header.Set("Content-Type", "application/json")
	pReq.Header.Set("X-Agy-Session-Token", d.SessionToken())
	pRes, err := ts.Client().Do(pReq)
	if err != nil {
		t.Fatal(err)
	}
	pRaw, _ := io.ReadAll(pRes.Body)
	_ = pRes.Body.Close()
	if strings.Contains(string(pRaw), "realpw99") {
		t.Fatalf("proxy-config response leaked real password: %s", pRaw)
	}
	diskProxy, _ := os.ReadFile(filepath.Join(cfgDir, "proxy.json"))
	if !strings.Contains(string(diskProxy), "realpw99") {
		t.Fatalf("masked save clobbered real password on disk: %s", diskProxy)
	}
}

func TestDaemonACLCORSv1AlphaAndDevUIScopes(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"path":"` + r.URL.Path + `"}`))
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: up.URL, SessionToken: "tok-acl-test-0123456789abcdef"})
	ts := httptest.NewServer(d.Handler())
	defer ts.Close()

	// 1. /v1alpha:fetchConfig and /v1internal/cascadeNuxes must pass as ScopeLocalLS without session token.
	for _, lsPath := range []string{"/v1alpha:fetchConfig", "/v1alpha:fetchLicenses", "/v1internal/cascadeNuxes"} {
		res, err := ts.Client().Post(ts.URL+lsPath, "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("LS request %s failed: %v", lsPath, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("expected HTTP 200 on LS route %s, got %d", lsPath, res.StatusCode)
		}
	}

	// 2. CORS preflight OPTIONS from Electron vscode-file://vscode-app succeeds with 204; external origin is 403.
	optReq, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/multi-account/state", nil)
	optReq.Header.Set("Origin", "vscode-file://vscode-app")
	optRes, err := ts.Client().Do(optReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = optRes.Body.Close()
	if optRes.StatusCode != http.StatusNoContent || optRes.Header.Get("Access-Control-Allow-Origin") != "vscode-file://vscode-app" {
		t.Fatalf("expected 204 CORS preflight for vscode-file://vscode-app, got %d (%q)", optRes.StatusCode, optRes.Header.Get("Access-Control-Allow-Origin"))
	}

	evilOpt, _ := http.NewRequest(http.MethodOptions, ts.URL+"/api/multi-account/state", nil)
	evilOpt.Header.Set("Origin", "https://evil.example.org")
	evilRes, err := ts.Client().Do(evilOpt)
	if err != nil {
		t.Fatal(err)
	}
	_ = evilRes.Body.Close()
	if evilRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on external origin preflight, got %d", evilRes.StatusCode)
	}

	// 3. Packaged Electron Origin with valid capability token accesses admin state, without token gets 403.
	admReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/multi-account/state", nil)
	admReq.Header.Set("Origin", "vscode-file://vscode-app")
	admReq.Header.Set("X-Agy-Session-Token", d.SessionToken())
	admRes, err := ts.Client().Do(admReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = admRes.Body.Close()
	if admRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with vscode-file origin + valid token, got %d", admRes.StatusCode)
	}

	unauthReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/api/multi-account/state", nil)
	unauthReq.Header.Set("Origin", "vscode-file://vscode-app")
	unauthRes, err := ts.Client().Do(unauthReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthRes.Body.Close()
	if unauthRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without session token, got %d", unauthRes.StatusCode)
	}

	// 4. DevUI root & static ZIP asset routes are ScopeLocalLS (never 403 on loopback).
	for _, devPath := range []string{"/", "/jetbox.css", "/compiled_tailwind.css", "/prism_bundle.js"} {
		devReq, _ := http.NewRequest(http.MethodGet, ts.URL+devPath, nil)
		devRes, err := ts.Client().Do(devReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = devRes.Body.Close()
		if devRes.StatusCode == http.StatusForbidden {
			t.Fatalf("expected DevUI %s not blocked with 403 on loopback", devPath)
		}
	}
}

func TestCodexGeminiBYOKCustomCatalogsAndToolStreaming(t *testing.T) {
	// 1. Codex OAuth catalog & placeholder resolution
	codexRec := &accounts.RawAccountRecord{
		Email:            "codex-user@example.com",
		Provider:         "codex_oauth",
		ChatGPTAccountID: "acct-codex-123",
		RawDoc: map[string]any{
			"available_models": []any{"gpt-6.3-astra", "gpt-6.2-sol"},
			"quotas":           []any{map[string]any{"window": "5h", "fraction": 0.85}},
		},
	}
	codexMerged := MergeCloudCodeCatalogJSONForAccount([]byte(`{"models":{"gemini-4-neon-high":{"displayName":"Neon","recommended":true}}}`), &accounts.CachedStore{Ordered: []*accounts.RawAccountRecord{codexRec}}, codexRec)
	var codexDoc map[string]any
	if err := json.Unmarshal(codexMerged, &codexDoc); err != nil {
		t.Fatal(err)
	}
	cMods, _ := codexDoc["models"].(map[string]any)
	highEnt, _ := cMods["gpt-6.3-astra-high"].(map[string]any)
	if highEnt == nil || highEnt["recommended"] != true || highEnt["model"] != "MODEL_PLACEHOLDER_M1452" {
		t.Fatalf("unexpected codex catalog entry: %+v", highEnt)
	}
	neonEnt, _ := cMods["gemini-4-neon-high"].(map[string]any)
	if neonEnt == nil || neonEnt["recommended"] != false {
		t.Fatalf("expected Google model preserved as recommended=false when Codex active: %+v", neonEnt)
	}
	resCodexMod, resCodexEff := ResolveRequestedModelForAccount("MODEL_PLACEHOLDER_M1452", codexRec)
	if resCodexMod != "gpt-6.3-astra" || resCodexEff != "high" {
		t.Fatalf("unexpected Codex placeholder resolution: model=%q effort=%q", resCodexMod, resCodexEff)
	}

	// 2. Gemini BYOK catalog & placeholder resolution
	gemRec := &accounts.RawAccountRecord{
		Email:    "gemini-key-work",
		Provider: "gemini_api_key",
		RawDoc:   map[string]any{"available_models": []any{"gemini-2.5-pro", "gemini-2.5-flash", "imagen-3.0"}},
	}
	gemMerged := MergeCloudCodeCatalogJSONForAccount([]byte(`{"models":{"claude-sonnet-4-6":{"displayName":"Claude","recommended":true}}}`), &accounts.CachedStore{Ordered: []*accounts.RawAccountRecord{gemRec}}, gemRec)
	var gemDoc map[string]any
	_ = json.Unmarshal(gemMerged, &gemDoc)
	gMods, _ := gemDoc["models"].(map[string]any)
	if gMods["imagen-3.0"] != nil {
		t.Fatalf("expected non-chat imagen model filtered out of Gemini BYOK catalog")
	}
	if claudeObj, _ := gMods["claude-sonnet-4-6"].(map[string]any); claudeObj == nil || claudeObj["recommended"] != false {
		t.Fatalf("expected foreign Claude model demoted to recommended=false for Gemini BYOK: %+v", claudeObj)
	}
	resGemMod, resGemEff := ResolveRequestedModelForAccount("MODEL_PLACEHOLDER_M1532", gemRec)
	if resGemMod != "gemini-2.5-pro" || resGemEff != "high" {
		t.Fatalf("unexpected Gemini BYOK placeholder resolution: model=%q effort=%q", resGemMod, resGemEff)
	}

	// 3. Codex Responses streaming: verifies instructions, ChatGPT-Account-Id, tools, and tool_use output
	var gotInstr, gotAcctHdr string
	var gotToolsLen int
	codexSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAcctHdr = r.Header.Get("ChatGPT-Account-Id")
		var payload map[string]any
		rawB, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(rawB, &payload)
		gotInstr, _ = payload["instructions"].(string)
		if tools, ok := payload["tools"].([]any); ok {
			gotToolsLen = len(tools)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_1\",\"name\":\"read_file\",\"arguments\":\"{\\\"Path\\\":\\\"a.go\\\"}\"}}\n\n")
		_, _ = io.WriteString(w, "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\n")
		_, _ = io.WriteString(w, "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":100,\"output_tokens\":20}}}\n\n")
	}))
	defer codexSrv.Close()

	adapter := &OpenAIAdapter{Client: codexSrv.Client(), Name: "codex"}
	acctRef := AccountRef{
		Email: "codex-user@example.com", Provider: "codex", APIType: "codex",
		BaseURL: codexSrv.URL, AccessToken: "tok-codex", CustomHeaders: map[string]string{"ChatGPT-Account-Id": "acct-codex-123"},
	}
	var toolSeen string
	_, err := adapter.StreamGenerate(rCtx(t), acctRef, GenerateRequest{
		Model:    "gpt-6.3-astra",
		Messages: []Message{{Role: "user", Parts: []ContentPart{{Type: "text", Text: "hi"}}}},
		Tools:    []ToolDecl{{Name: "read_file", Parameters: map[string]any{"type": 6}}},
	}, func(ch StreamChunk) error {
		if len(ch.ToolCalls) > 0 {
			toolSeen = ch.ToolCalls[0].Name
		}
		return nil
	})
	if err != nil {
		t.Fatalf("Codex StreamGenerate failed: %v", err)
	}
	if gotInstr == "" || gotAcctHdr != "acct-codex-123" || gotToolsLen != 1 || toolSeen != "read_file" {
		t.Fatalf("unexpected Codex payload/stream: instr=%q hdr=%q tools=%d toolSeen=%q", gotInstr, gotAcctHdr, gotToolsLen, toolSeen)
	}
}

func rCtx(t *testing.T) (ctx interface {
	Deadline() (time.Time, bool)
	Done() <-chan struct{}
	Err() error
	Value(key any) any
}) {
	t.Helper()
	return t.Context()
}

func TestGoogleOAuthInferredProviderAndNoCrossProviderPinball(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	accounts.InvalidateCache()

	// Legacy Google OAuth JSON WITHOUT "provider" field MUST infer "google_oauth"
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","is_primary":true,"license_status":"ok"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "gemini-key-k1.json"), []byte(`{"email":"gemini-key-k1","provider":"gemini_api_key","api_key":"AIzaDummy111"}`), 0o600)

	cs := accounts.GetCachedStore()
	if cs.ByID["user1@example.com"] == nil || cs.ByID["user1@example.com"].Provider != "google_oauth" {
		t.Fatalf("expected inferred provider=google_oauth, got %+v", cs.ByID["user1@example.com"])
	}
	pool := NewRouterPool()
	if pool.IsFailoverCompatible(rawRecordToAccountRef(cs.ByID["user1@example.com"]), rawRecordToAccountRef(cs.ByID["gemini-key-k1"])) {
		t.Fatalf("google_oauth must NOT implicitly failover to gemini_api_key")
	}

	// /api/multi-account/events must return both "seq" and "latestSeq" and deduplicate rapid failover events
	d := NewDaemonServer(DaemonOptions{})
	d.EmitUIEvent(UIEvent{Type: "failover", FromAccount: "user1@example.com", ToAccount: "user2@example.com", Reason: "upstream_retry", CascadeID: "c1"})
	d.EmitUIEvent(UIEvent{Type: "failover", FromAccount: "user1@example.com", ToAccount: "user2@example.com", Reason: "upstream_retry", CascadeID: "c1"})
	rr := doDaemonReq(t, d.Handler(), http.MethodGet, "/api/multi-account/events", d.SessionToken(), nil, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("events GET failed: %d", rr.Code)
	}
	var evResp map[string]any
	_ = json.Unmarshal(rr.Body.Bytes(), &evResp)
	if evResp["seq"] != float64(1) || evResp["latestSeq"] != float64(1) {
		t.Fatalf("expected deduplicated seq=1 and latestSeq=1, got %+v", evResp)
	}
}

func TestSSEStreamDisablesGzipBufferingAndSetsNoAccelBuffering(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	var sseAcceptEnc, unaryAcceptEnc string
	upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "streamGenerateContent") {
			sseAcceptEnc = r.Header.Get("Accept-Encoding")
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}}\n\n")
			return
		}
		unaryAcceptEnc = r.Header.Get("Accept-Encoding")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"currentTier":{"id":"g1-pro-tier"}}`)
	}))
	defer upSrv.Close()

	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","is_primary":true,"license_status":"ok","access_token":"tok-1","expiry":4102444800000,"project_id":"proj-1"}`), 0o600)
	accounts.InvalidateCache()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: upSrv.URL, HTTPClient: upSrv.Client()})
	h := d.Handler()

	sseRes := doDaemonReq(t, h, http.MethodPost, "/v1internal:streamGenerateContent?alt=sse", "", map[string]any{
		"model":   "gemini-2.5-pro",
		"request": map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "hi"}}}}},
	}, nil)
	if sseRes.Code != http.StatusOK {
		t.Fatalf("SSE stream request failed: %d %s", sseRes.Code, sseRes.Body.String())
	}
	if sseAcceptEnc != "identity" {
		t.Fatalf("expected SSE upstream Accept-Encoding=identity to prevent gzip buffering, got %q", sseAcceptEnc)
	}
	if sseRes.Header().Get("X-Accel-Buffering") != "no" {
		t.Fatalf("expected X-Accel-Buffering=no on SSE response, got %q", sseRes.Header().Get("X-Accel-Buffering"))
	}

	unaryRes := doDaemonReq(t, h, http.MethodPost, "/v1internal:loadCodeAssist", "", map[string]any{"metadata": map[string]any{}}, nil)
	if unaryRes.Code != http.StatusOK {
		t.Fatalf("unary RPC failed: %d %s", unaryRes.Code, unaryRes.Body.String())
	}
	if !strings.Contains(unaryAcceptEnc, "gzip") {
		t.Fatalf("expected unary JSON RPC to retain gzip Accept-Encoding, got %q", unaryAcceptEnc)
	}
}

func TestSSELargeRequestCompressesOutboundAndFallsBackOn415(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	var seenEncs []string
	var seenUncompressedLen int
	upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ce := r.Header.Get("Content-Encoding")
		seenEncs = append(seenEncs, ce)
		if ce == "gzip" {
			// Reject gzip on first call to verify automatic uncompressed fallback.
			w.WriteHeader(http.StatusUnsupportedMediaType)
			_, _ = io.WriteString(w, `{"error":"gzip unsupported"}`)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		seenUncompressedLen = len(raw)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}}\n\n")
	}))
	defer upSrv.Close()

	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","is_primary":true,"license_status":"ok","access_token":"tok-1","expiry":4102444800000,"project_id":"proj-1"}`), 0o600)
	accounts.InvalidateCache()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: upSrv.URL, HTTPClient: upSrv.Client()})
	bigText := strings.Repeat("hello world context ", 1200)
	res := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:streamGenerateContent?alt=sse", "", map[string]any{
		"model":   "gemini-2.5-pro",
		"request": map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": bigText}}}}},
	}, nil)
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 after gzip->raw fallback, got %d: %s", res.Code, res.Body.String())
	}
	if len(seenEncs) != 2 || seenEncs[0] != "gzip" || seenEncs[1] != "" {
		t.Fatalf("expected [\"gzip\", \"\"], got %#v", seenEncs)
	}
	if seenUncompressedLen < 20000 {
		t.Fatalf("expected full uncompressed fallback payload, got %d bytes", seenUncompressedLen)
	}
}
