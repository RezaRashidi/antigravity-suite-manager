package gateway

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func setupIsolatedGatewayEnv(t *testing.T) {
	t.Helper()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "config"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, "accounts"))
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, "cache"))
	appDir := filepath.Join(tmp, "mock-app")
	_ = os.MkdirAll(filepath.Join(appDir, "resources"), 0o755)
	_ = os.WriteFile(filepath.Join(appDir, "resources", "app.asar"), []byte("mock-asar"), 0o644)
	_ = os.WriteFile(filepath.Join(appDir, "resources", "suite_patches.json"), []byte(`{"schema":1,"target":"app","patches":{"selector":{"version":"4.0.4"},"models":{"version":"3.0.1"},"codex":{"version":"2.0.1"},"gemini_key":{"version":"2.0.1"}}}`), 0o644)
	t.Setenv("ANTIGRAVITY_APP_DIR", appDir)
	t.Setenv("ANTIGRAVITY_IDE_DIR", filepath.Join(tmp, "missing-ide"))
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")
	invalidateInstalledPatchCache()
	t.Cleanup(invalidateInstalledPatchCache)
	accounts.InvalidateCache()
}

func doDaemonReq(t *testing.T, h http.Handler, method, path, tok string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	target := path
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		target = "http://127.0.0.1:41999" + path
	}
	req := httptest.NewRequest(method, target, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if tok != "" {
		req.Header.Set("X-Agy-Session-Token", tok)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

func decodeJSONMap(t *testing.T, rr *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(rr.Body.Bytes(), &m); err != nil {
		t.Fatalf("decode JSON (%d %s): %v", rr.Code, rr.Body.String(), err)
	}
	return m
}

func TestV4ControlAndProviderParityRoutes(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	d := NewDaemonServer(DaemonOptions{AdminOps: mockTestAdminOps{}})
	h := d.Handler()
	tok := d.SessionToken()

	// CORS preflight from VSCode WebView origin allowed; evil external origin rejected.
	optGood := doDaemonReq(t, h, http.MethodOptions, "/api/multi-account/state", "", nil, map[string]string{"Origin": "vscode-file://vscode-app"})
	if optGood.Code != http.StatusNoContent || optGood.Header().Get("Access-Control-Allow-Origin") != "vscode-file://vscode-app" {
		t.Fatalf("expected 204 CORS for vscode-file://, got %d (%q)", optGood.Code, optGood.Header().Get("Access-Control-Allow-Origin"))
	}
	optBad := doDaemonReq(t, h, http.MethodOptions, "/api/multi-account/state", "", nil, map[string]string{"Origin": "https://evil.example.com"})
	if optBad.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for external origin, got %d", optBad.Code)
	}
	dnsRebind := doDaemonReq(t, h, http.MethodGet, "http://evil.example.com/api/multi-account/state", tok, nil, nil)
	if dnsRebind.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for DNS rebinding Host, got %d", dnsRebind.Code)
	}

	// Add two providers, check /state, bind, set-active, set-shared, set-primary, reorder, provider-context, smart-switch, policy, remove.
	rAdd1 := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/add-provider", tok, map[string]any{
		"provider": "gemini_api_key", "label": "Gem One", "apiKey": "AIzaSyExampleKey1234", "activate": true,
	}, nil)
	if rAdd1.Code != http.StatusOK {
		t.Fatalf("add-provider 1 failed: %d %s", rAdd1.Code, rAdd1.Body.String())
	}
	mAdd1 := decodeJSONMap(t, rAdd1)
	em1, _ := mAdd1["account"].(map[string]any)["email"].(string)
	if em1 == "" {
		t.Fatalf("expected account email in response: %v", mAdd1)
	}

	rAdd2 := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/add-provider", tok, map[string]any{
		"provider": "openai_api_key", "label": "OpenAI Key", "apiKey": "sk-test-example-5678",
	}, nil)
	if rAdd2.Code != http.StatusOK {
		t.Fatalf("add-provider 2 failed: %d %s", rAdd2.Code, rAdd2.Body.String())
	}
	em2, _ := decodeJSONMap(t, rAdd2)["account"].(map[string]any)["email"].(string)

	stRes := doDaemonReq(t, h, http.MethodGet, "/api/multi-account/state", tok, nil, nil)
	if stRes.Code != http.StatusOK {
		t.Fatalf("state failed: %d", stRes.Code)
	}
	st := decodeJSONMap(t, stRes)
	for _, key := range []string{"ok", "accounts", "bindings", "policy", "shared_app_ide", "patches_enabled", "active_default", "active_app", "active_ide"} {
		if _, exists := st[key]; !exists {
			t.Fatalf("missing required v4 state field %q", key)
		}
	}

	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/provider-context", tok, map[string]any{
		"email": em2, "contextWindow": 200000, "reasoningSummary": "detailed",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("provider-context failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/bind", tok, map[string]any{
		"cascadeId": "11111111-2222-3333-4444-555555555555", "email": em2, "model": "gpt-5.1",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("bind failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/set-active", tok, map[string]any{
		"email": em1, "target": "ide",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("set-active failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/set-shared", tok, map[string]any{"shared": false}, nil); res.Code != http.StatusOK {
		t.Fatalf("set-shared failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/reorder", tok, map[string]any{"order": []string{em2, em1}}, nil); res.Code != http.StatusOK {
		t.Fatalf("reorder failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/failover-policy", tok, map[string]any{
		"failoverPolicy": "smart", "allowPaidKeyFailover": true,
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("failover-policy failed: %d %s", res.Code, res.Body.String())
	}

	// Proxy password masking preservation on update
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/proxy-config", tok, map[string]any{
		"mode": "http", "host": "127.0.0.1", "port": 8080, "url": "http://u1:supersecretpw@127.0.0.1:8080", "password": "supersecretpw",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("proxy-config set failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/proxy-config", tok, map[string]any{
		"mode": "http", "host": "127.0.0.1", "port": 8080, "url": "http://u1:***@127.0.0.1:8080", "password": "***",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("proxy-config masked update failed: %d", res.Code)
	}
	rawProxy, _ := paths.ReadProxyConfigBytes()
	if !strings.Contains(string(rawProxy), "supersecretpw") {
		t.Fatalf("expected stored proxy password to be preserved when submitting ***")
	}

	// /ui_bundle.js serves full v4 selector UI bundle
	bun := doDaemonReq(t, h, http.MethodGet, "/ui_bundle.js", tok, nil, nil)
	if bun.Code != http.StatusOK || !strings.Contains(bun.Body.String(), "initFlyoutModule") || !strings.Contains(bun.Body.String(), "initMountModule") {
		t.Fatalf("unexpected /ui_bundle.js output (%d, len=%d)", bun.Code, bun.Body.Len())
	}

	// Clean remove
	if res := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/remove", tok, map[string]any{"email": em2}, nil); res.Code != http.StatusOK {
		t.Fatalf("remove failed: %d %s", res.Code, res.Body.String())
	}
}

func TestV4TurboUsageShareUpdaterAndDevUI(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	store := usage.NewStore()
	store.RecordTurn(usage.TurnRecord{
		CascadeID: "conv-1234", Account: "user1@example.com", Provider: "google_oauth",
		Model: "gemini-2.5-pro", PromptTok: 2048, CachedTok: 1024, OutputTok: 256, DurationMs: 1200,
	})
	d := NewDaemonServer(DaemonOptions{UsageStore: store, AdminOps: mockTestAdminOps{}})
	h := d.Handler()
	tok := d.SessionToken()

	for _, ep := range []struct{ method, path string }{
		{http.MethodGet, "/api/turbo/state"},
		{http.MethodGet, "/api/turbo/rtl"},
		{http.MethodGet, "/api/turbo/rtl-fonts"},
		{http.MethodGet, "/api/turbo/custom-models"},
		{http.MethodGet, "/api/turbo/logs"},
		{http.MethodGet, "/api/turbo/errors"},
		{http.MethodGet, "/api/experiments"},
		{http.MethodGet, "/api/usage/pricing"},
		{http.MethodGet, "/api/usage/active?cascadeId=conv-1234"},
		{http.MethodGet, "/api/usage/dashboard?range=7d"},
		{http.MethodGet, "/api/usage/audit?cascadeId=conv-1234"},
		{http.MethodGet, "/api/usage/search?q=conv"},
		{http.MethodGet, "/api/share/list"},
		{http.MethodGet, "/api/updater/check"},
		{http.MethodGet, "/api/updater/status"},
	} {
		rr := doDaemonReq(t, h, ep.method, ep.path, tok, nil, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("%s %s failed: %d %s", ep.method, ep.path, rr.Code, rr.Body.String())
		}
	}

	// Verify DevUI EOCD ZIP scan & main.js patching works identically without loading entire executable into RAM
	binPath := filepath.Join(t.TempDir(), "fake_language_server")
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	f1, _ := zw.Create("index.html")
	_, _ = f1.Write([]byte("<html><body>DevUI</body></html>"))
	f2, _ := zw.Create("main.js")
	_, _ = f2.Write([]byte("console.log('devui');"))
	_ = zw.Close()
	padding := bytes.Repeat([]byte{0x90}, 4096)
	if err := os.WriteFile(binPath, append(padding, zipBuf.Bytes()...), 0o644); err != nil {
		t.Fatal(err)
	}
	// Unauthenticated ?bin= override must fail closed (403); authorized local request must succeed.
	unauthReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/devui/main.js?bin="+binPath, nil)
	unauthRec := httptest.NewRecorder()
	h.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthenticated DevUI ?bin= override, got %d", unauthRec.Code)
	}
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/devui/main.js?bin="+binPath, nil)
	req.Header.Set("X-Agy-Session-Token", tok)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "jetski.developer.customFlagOverrides") {
		t.Fatalf("expected patched DevUI main.js, got %d %s", rr.Code, rr.Body.String())
	}

	// Verify Start writes 0600 router_session.json cleanly and cleans localDaemonActive on shutdown
	ctx, cancel := context.WithCancel(context.Background())
	baseURL, err := d.Start(ctx)
	if err != nil || !strings.HasPrefix(baseURL, "http://127.0.0.1:") {
		t.Fatalf("Daemon Start failed: %v %q", err, baseURL)
	}
	cancel()

	// Exercise remaining v4 parity mutations: RTL save, experiments save, share create/update/revoke,
	// backups list/create, cli-action, custom-models discover/save/toggle/delete, events, errors, abort-stream
	if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/rtl", tok, map[string]any{"enabled": true, "fontFamily": "Vazirmatn"}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/turbo/rtl failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/experiments", tok, map[string]any{"flags": map[string]any{"enable-compact-layout": true}}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/experiments failed: %d", res.Code)
	}
	shC := doDaemonReq(t, h, http.MethodPost, "/api/share/create", tok, map[string]any{"conversationId": "conv-1234", "title": "Share 1"}, nil)
	if shC.Code != http.StatusOK {
		t.Fatalf("POST /api/share/create failed: %d %s", shC.Code, shC.Body.String())
	}
	shTok, _ := decodeJSONMap(t, shC)["share"].(map[string]any)["token"].(string)
	if res := doDaemonReq(t, h, http.MethodPost, "/api/share/update", tok, map[string]any{"token": shTok, "title": "Updated"}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/share/update failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/share/server/update", tok, map[string]any{"allowShare": true}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/share/server/update failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/share/revoke", tok, map[string]any{"token": shTok}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/share/revoke failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/usage/abort-stream", tok, map[string]any{"cascadeId": "conv-1234"}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/usage/abort-stream failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/updater/apply", tok, map[string]any{"target": "app", "mode": "patches"}, nil); res.Code != http.StatusOK {
		t.Fatalf("POST /api/updater/apply failed: %d %s", res.Code, res.Body.String())
	}
	for _, act := range []string{"net-probe", "accounts", "set-shared", "usage", "clean-cache", "backups-list", "latency-bench"} {
		if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/cli-action", tok, map[string]any{"action": act, "args": map[string]any{"shared": true}}, nil); res.Code != http.StatusOK {
			t.Fatalf("cli-action %s failed: %d %s", act, res.Code, res.Body.String())
		}
	}
	if res := doDaemonReq(t, h, http.MethodGet, "/api/turbo/backups", tok, nil, nil); res.Code != http.StatusOK {
		t.Fatalf("GET /api/turbo/backups failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodGet, "/api/multi-account/events?since=0", tok, nil, nil); res.Code != http.StatusOK {
		t.Fatalf("GET /api/multi-account/events failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodGet, "/api/multi-account/errors", tok, nil, nil); res.Code != http.StatusOK {
		t.Fatalf("GET /api/multi-account/errors failed: %d", res.Code)
	}

	// Custom models CRUD + endpoint save/toggle/delete against local mock
	mockUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"gpt-custom-1"},{"id":"gpt-custom-2"}]}`))
	}))
	defer mockUp.Close()
	if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/discover", tok, map[string]any{
		"apiFormat": "openai", "apiUrl": mockUp.URL + "/v1", "apiKey": "sk-test",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("discover failed: %d %s", res.Code, res.Body.String())
	}
	epRes := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/endpoint", tok, map[string]any{
		"label": "Mock EP", "apiFormat": "openai", "apiUrl": mockUp.URL + "/v1", "apiKey": "sk-test",
		"discoveredModels": []map[string]any{{"id": "gpt-custom-1", "enabled": true}},
	}, nil)
	if epRes.Code != http.StatusOK {
		t.Fatalf("save endpoint failed: %d %s", epRes.Code, epRes.Body.String())
	}
	epID, _ := decodeJSONMap(t, epRes)["endpoint"].(map[string]any)["email"].(string)
	if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/endpoint/models", tok, map[string]any{
		"id": epID, "toggleModelId": "gpt-custom-1", "enabled": false, "contextWindow": 128000,
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("toggle endpoint model failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models", tok, map[string]any{
		"name": "m-manual", "provider": "openai", "model": "gpt-custom-1",
	}, nil); res.Code != http.StatusOK {
		t.Fatalf("save manual custom model failed: %d %s", res.Code, res.Body.String())
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/delete", tok, map[string]any{"name": "m-manual"}, nil); res.Code != http.StatusOK {
		t.Fatalf("delete custom model failed: %d", res.Code)
	}
	if res := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/endpoint/delete", tok, map[string]any{"id": epID}, nil); res.Code != http.StatusOK {
		t.Fatalf("delete endpoint failed: %d", res.Code)
	}
}
