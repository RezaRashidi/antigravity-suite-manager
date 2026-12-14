package accounts

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

func TestRouterPolicyAndProviderAccounts(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "59997")

	def := ReadRouterPolicy()
	if def.AllowPaidKeyFailover || def.BackgroundModelRouting.Mode != "google" {
		t.Fatalf("unexpected default router policy: %+v", def)
	}

	want := RouterPolicy{
		FailoverPolicy:       "manual",
		AllowPaidKeyFailover: true,
		BackgroundModelRouting: BackgroundModelRouting{
			Mode:      "custom",
			ModelID:   "gpt-5-codex",
			AccountID: "codex-user1@example.com",
			ByProvider: map[string]BackgroundProviderRule{
				"codex_oauth":    {Mode: "google", ModelID: "gemini-2.5-flash-lite"},
				"gemini_api_key": {Mode: "active"},
			},
			ByAccount: map[string]BackgroundProviderRule{
				"custom-gw1": {Mode: "custom", AccountID: "custom-gw1", ModelID: "gw1-small"},
				"custom-gw2": {Mode: "active"},
			},
		},
	}
	if err := WriteRouterPolicy(want); err != nil {
		t.Fatalf("WriteRouterPolicy failed: %v", err)
	}
	got := ReadRouterPolicy()
	if got.FailoverPolicy != "manual" || !got.AllowPaidKeyFailover || got.BackgroundModelRouting.ModelID != "gpt-5-codex" || got.BackgroundModelRouting.ByProvider["codex_oauth"].Mode != "google" || got.BackgroundModelRouting.ByAccount["custom-gw1"].ModelID != "gw1-small" || got.BackgroundModelRouting.ByAccount["custom-gw2"].Mode != "active" {
		t.Fatalf("policy roundtrip mismatch: %+v", got)
	}

	acc, err := SaveProviderAccount("gemini_api_key", "Work Key: Test", "AQ.test-key-9999", "", true)
	if err != nil {
		t.Fatalf("SaveProviderAccount failed: %v", err)
	}
	if acc.KeySuffix != "9999" || !acc.PaidMetered || acc.Provider != "gemini_api_key" {
		t.Fatalf("unexpected saved provider account: %+v", acc)
	}

	// Verify JWT claim extraction for ~/.codex/auth.json
	codexHome := filepath.Join(tmp, ".codex")
	_ = os.MkdirAll(codexHome, 0o700)
	t.Setenv("CODEX_HOME", codexHome)
	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"email":"codexuser@example.com","https://api.openai.com/auth":{"chatgpt_account_id":"acct_go_777"}}`))
	jwtTok := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "." + claims + ".sig"
	_ = os.WriteFile(filepath.Join(codexHome, "auth.json"), []byte(`{"tokens":{"access_token":"`+jwtTok+`","refresh_token":"rt_go","id_token":"`+jwtTok+`"}}`), 0o600)

	cAcc, err := ImportCodexCLIAuth()
	if err != nil {
		t.Fatalf("ImportCodexCLIAuth failed: %v", err)
	}
	if cAcc.Provider != "codex_oauth" || cAcc.ChatGPTAccountID != "acct_go_777" || cAcc.Email != "codex-codexuser-example.com" || cAcc.Label != "codexuser@example.com" {
		t.Fatalf("unexpected imported Codex account: %+v", cAcc)
	}
}

func TestNativeGeminiApiKeyRpc(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	_ = os.MkdirAll(cfgDir, 0o700)

	configured := false
	masked := ""
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-codeium-csrf-token") != "csrf-go-test" {
			http.Error(w, "bad csrf", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/exa.language_server_pb.LanguageServerService/GetGeminiApiKeyStatus":
			_ = json.NewEncoder(w).Encode(map[string]any{"hasSavedKey": configured, "active": configured, "savedKeySuffix": masked})
		case "/exa.language_server_pb.LanguageServerService/SetGeminiApiKey":
			var body struct {
				APIKey string `json:"apiKey"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			configured = body.APIKey != ""
			if len(body.APIKey) >= 4 {
				masked = body.APIKey[len(body.APIKey)-4:]
			} else {
				masked = ""
			}
			_ = json.NewEncoder(w).Encode(map[string]any{})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	_ = os.WriteFile(filepath.Join(cfgDir, "ls_runtime.json"), []byte(`{"port":`+strconv.Itoa(port)+`,"csrf":"csrf-go-test"}`), 0o600)

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	if err := SetNativeGeminiApiKey(ctx, "AQ.test-key-4321"); err != nil {
		t.Fatalf("SetNativeGeminiApiKey failed: %v", err)
	}
	st, err := GetNativeGeminiApiKeyStatus(ctx)
	if err != nil || !st.HasSavedKey || st.SavedKeySuffix != "4321" {
		t.Fatalf("unexpected GetNativeGeminiApiKeyStatus: st=%+v err=%v", st, err)
	}
	if err := SetNativeGeminiApiKey(ctx, ""); err != nil {
		t.Fatalf("clear SetNativeGeminiApiKey failed: %v", err)
	}
	if st2, err := GetNativeGeminiApiKeyStatus(ctx); err != nil || st2.HasSavedKey {
		t.Fatalf("expected cleared key, got st=%+v err=%v", st2, err)
	}

	// Verify v2.40.0 daemon/hub_*.json HTTP-only discovery and HTTPS->HTTP fallback on ls_runtime.json.
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-codeium-csrf-token") != "csrf-http-test" {
			http.Error(w, "bad csrf", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"supported": true, "hasSavedKey": true, "active": true, "savedKeySuffix": "9876"})
	}))
	defer httpSrv.Close()
	hu, _ := url.Parse(httpSrv.URL)
	hPort, _ := strconv.Atoi(hu.Port())

	daemonDir := filepath.Join(tmp, ".gemini", "antigravity", "daemon")
	_ = os.MkdirAll(daemonDir, 0o700)
	hubFile := filepath.Join(daemonDir, "hub_test.json")
	_ = os.WriteFile(hubFile, []byte(`{"httpPort":`+strconv.Itoa(hPort)+`,"csrfToken":"csrf-http-test","pid":`+strconv.Itoa(os.Getpid())+`}`), 0o600)

	stHTTP, err := GetNativeGeminiApiKeyStatus(ctx)
	if err != nil || !stHTTP.HasSavedKey || stHTTP.SavedKeySuffix != "9876" || stHTTP.LSPort != hPort {
		t.Fatalf("expected daemon hub_test.json HTTP RPC to succeed, got st=%+v err=%v", stHTTP, err)
	}

	// Remove daemon hub file and write legacy ls_runtime.json pointing at HTTP-only port -> verifies HTTPS->HTTP retry.
	_ = os.Remove(hubFile)
	_ = os.WriteFile(filepath.Join(cfgDir, "ls_runtime.json"), []byte(`{"port":`+strconv.Itoa(hPort)+`,"csrf":"csrf-http-test"}`), 0o600)
	stFallback, err := GetNativeGeminiApiKeyStatus(ctx)
	if err != nil || !stFallback.HasSavedKey || stFallback.SavedKeySuffix != "9876" {
		t.Fatalf("expected HTTPS->HTTP fallback on ls_runtime.json to succeed, got st=%+v err=%v", stFallback, err)
	}
}

func TestLoginCodexOAuthPKCE(t *testing.T) {
	defer netprobe.EnableTestLoopback()()
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "59996")

	if _, err := LoginCodexOAuth(context.Background(), CodexOAuthOptions{Port: -1}); err == nil {
		t.Fatal("expected ANTIGRAVITY_TEST guard error when OpenBrowser is nil")
	}

	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"email":"primary@example.com","https://api.openai.com/auth":{"chatgpt_account_id":"acct_pkce_555","chatgpt_plan_type":"pro"}}`))
	jwtTok := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "." + claims + ".sig"

	tokSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if r.Form.Get("grant_type") != "authorization_code" || r.Form.Get("code") != "mock-code-xyz" || r.Form.Get("code_verifier") == "" {
			http.Error(w, "invalid token exchange form", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  jwtTok,
			"refresh_token": "rt_pkce_123",
			"id_token":      jwtTok,
			"expires_in":    3600,
		})
	}))
	defer tokSrv.Close()

	acc, err := LoginCodexOAuth(context.Background(), CodexOAuthOptions{
		Port:     -1,
		Timeout:  5 * time.Second,
		TokenURL: tokSrv.URL,
		Activate: true,
		OpenBrowser: func(authURL string) error {
			u, err := url.Parse(authURL)
			if err != nil {
				return err
			}
			cbURL := u.Query().Get("redirect_uri") + "?code=mock-code-xyz&state=" + url.QueryEscape(u.Query().Get("state"))
			go func() {
				resp, gerr := (&http.Client{Timeout: 3 * time.Second}).Get(cbURL)
				if gerr == nil {
					resp.Body.Close()
				}
			}()
			return nil
		},
	})
	if err != nil {
		t.Fatalf("LoginCodexOAuth failed: %v", err)
	}
	if acc.Provider != "codex_oauth" || acc.ChatGPTAccountID != "acct_pkce_555" || acc.Label != "primary@example.com (pro)" {
		t.Fatalf("unexpected codex oauth account: %+v", acc)
	}
	savedPath := filepath.Join(AccountsDir(), sanitizeAccountFilename(acc.Email)+".json")
	if _, statErr := os.Stat(savedPath); statErr != nil {
		t.Fatalf("expected persisted account file at %s: %v", savedPath, statErr)
	}
}

func TestWriteRouterPolicyUsesFailoverPolicyKeyAndOfflineEndpointCollisionFreeID(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	var captured map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/multi-account/failover-policy" && r.Method == http.MethodPost {
			_ = json.NewDecoder(r.Body).Decode(&captured)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", u.Port())

	if err := WriteRouterPolicy(RouterPolicy{
		FailoverPolicy:       "manual",
		AllowPaidKeyFailover: true,
		BackgroundModelRouting: BackgroundModelRouting{
			Mode:      "google",
			AccountID: "user1@example.com",
			ModelID:   "gemini-2.5-flash-lite",
		},
	}); err != nil {
		t.Fatalf("WriteRouterPolicy failed: %v", err)
	}
	if captured["failoverPolicy"] != "manual" {
		t.Fatalf("expected failoverPolicy=manual in payload, got %#v", captured)
	}
	if _, legacyKey := captured["policy"]; legacyKey {
		t.Fatalf("legacy 'policy' key must not be sent, got %#v", captured)
	}

	// Offline collision-free custom endpoint ID creation
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")
	ep1, err := SaveCustomEndpoint(context.Background(), CustomEndpointInput{
		Label:  "My Gateway",
		APIURL: "https://api.example.org/v1",
		DiscoveredModels: []DiscoveredModel{
			{ID: "model-one", DisplayName: "Model One", Enabled: true, Manual: true},
		},
	})
	if err != nil {
		t.Fatalf("SaveCustomEndpoint #1 failed: %v", err)
	}
	ep2, err := SaveCustomEndpoint(context.Background(), CustomEndpointInput{
		Label:  "My Gateway",
		APIURL: "https://api2.example.org/v1",
		DiscoveredModels: []DiscoveredModel{
			{ID: "model-two", DisplayName: "Model Two", Enabled: true},
		},
	})
	if err != nil {
		t.Fatalf("SaveCustomEndpoint #2 failed: %v", err)
	}
	if ep1.Email != "custom-my-gateway" || ep2.Email != "custom-my-gateway-2" {
		t.Fatalf("expected collision-free IDs custom-my-gateway & custom-my-gateway-2, got %q and %q", ep1.Email, ep2.Email)
	}
}
