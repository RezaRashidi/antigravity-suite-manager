package accounts

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiscoverEndpointModelsAllFormatsAndSaveToggleDelete(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")
	t.Setenv("ANTIGRAVITY_TEST", "1")

	// 1. OpenAI-compatible mock server
	oaiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"gpt-4o-mini","object":"model","created":1700000000,"owned_by":"openai"},{"id":"deepseek-r1","object":"model","created":1700000001,"owned_by":"deepseek"}]}`))
	}))
	defer oaiSrv.Close()

	oaiModels, err := DiscoverEndpointModels(context.Background(), CustomEndpointInput{
		Provider:  "openai",
		APIFormat: "openai",
		APIURL:    oaiSrv.URL + "/v1",
		APIKey:    "sk-test-123",
	})
	if err != nil || len(oaiModels) != 2 {
		t.Fatalf("OpenAI DiscoverEndpointModels failed: len=%d err=%v", len(oaiModels), err)
	}

	respModels, err := DiscoverEndpointModels(context.Background(), CustomEndpointInput{
		Provider:  "openai-responses",
		APIFormat: "responses",
		APIURL:    oaiSrv.URL + "/v1/responses",
		APIKey:    "sk-test-123",
	})
	if err != nil || len(respModels) != 2 {
		t.Fatalf("OpenAI Responses DiscoverEndpointModels failed: len=%d err=%v", len(respModels), err)
	}
	foundRespPreset := false
	for _, pr := range DefaultCustomPresets() {
		if pr.ID == "openai-responses" && pr.APIFormat == "responses" {
			foundRespPreset = true
		}
	}
	if !foundRespPreset {
		t.Fatalf("expected openai-responses preset with APIFormat=responses in DefaultCustomPresets()")
	}

	// 2. Anthropic mock server
	anthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"claude-sonnet-4-20250514","display_name":"Claude Sonnet 4","type":"model","created_at":"2025-05-14T00:00:00Z"}],"has_more":false}`))
	}))
	defer anthSrv.Close()

	anthModels, err := DiscoverEndpointModels(context.Background(), CustomEndpointInput{
		Provider:  "anthropic",
		APIFormat: "anthropic",
		APIURL:    anthSrv.URL + "/v1",
		APIKey:    "sk-ant-test-123",
	})
	if err != nil || len(anthModels) != 1 || anthModels[0].ID != "claude-sonnet-4-20250514" {
		t.Fatalf("Anthropic DiscoverEndpointModels failed: %+v err=%v", anthModels, err)
	}

	// 3. Google Gemini mock server
	gemSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro","inputTokenLimit":1048576,"supportedGenerationMethods":["generateContent"]},{"name":"models/embedding-001","displayName":"Embedding","supportedGenerationMethods":["embedContent"]}]}`))
	}))
	defer gemSrv.Close()

	gemModels, err := DiscoverEndpointModels(context.Background(), CustomEndpointInput{
		Provider:  "google",
		APIFormat: "google",
		APIURL:    gemSrv.URL + "/v1beta",
		APIKey:    "test-gemini-key-placeholder",
	})
	if err != nil || len(gemModels) != 1 || gemModels[0].ID != "gemini-2.5-pro" {
		t.Fatalf("Google Gemini DiscoverEndpointModels failed: %+v err=%v", gemModels, err)
	}

	// 4. Pre-seed custom_models.json with a stale synced endpoint entry + manual entry
	cmPath := filepath.Join(tmp, ".gemini", "antigravity", "custom_models.json")
	_ = os.MkdirAll(filepath.Dir(cmPath), 0o755)
	_ = os.WriteFile(cmPath, []byte(`{"models":[{"name":"models/stale-sync","endpointId":"custom-stale","enabled":true},{"name":"models/manual-keep","displayName":"Manual Keep","enabled":true}]}`), 0o600)

	// Save, Toggle, and Delete Custom Endpoint + verify custom_models.json stays isolated
	acc, err := SaveCustomEndpoint(context.Background(), CustomEndpointInput{
		Label:            "Team Gateway",
		Provider:         "openai",
		APIFormat:        "openai",
		APIURL:           oaiSrv.URL + "/v1",
		APIKey:           "sk-test-123",
		Activate:         false,
		DiscoveredModels: oaiModels,
	})
	if err != nil || acc.Provider != "custom_endpoint" || acc.ModelCount != 2 {
		t.Fatalf("SaveCustomEndpoint unexpected result: %+v err=%v", acc, err)
	}

	rawCM, err := os.ReadFile(cmPath)
	if err != nil {
		t.Fatalf("expected custom_models.json readable after save: %v", err)
	}
	var cmDoc struct {
		Models []map[string]any `json:"models"`
	}
	if err := json.Unmarshal(rawCM, &cmDoc); err != nil || len(cmDoc.Models) != 1 || cmDoc.Models[0]["name"] != "models/manual-keep" {
		t.Fatalf("expected custom_endpoint models isolated from global custom_models.json, got: %s (%v)", string(rawCM), err)
	}

	// Toggle one model off -> ModelCount should drop from 2 to 1
	if err := ToggleCustomEndpointModel(acc.Email, "deepseek-r1", false); err != nil {
		t.Fatalf("ToggleCustomEndpointModel failed: %v", err)
	}
	snap := LoadSnapshot()
	var found Account
	for _, item := range snap.Accounts {
		if item.Email == acc.Email {
			found = item
		}
	}
	if found.ModelCount != 1 {
		t.Fatalf("expected ModelCount=1 after disabling deepseek-r1, got %d", found.ModelCount)
	}

	// Batch-update endpoint models (e.g. Enable/Disable Shown) -> ModelCount should reflect updated count
	for i := range oaiModels {
		oaiModels[i].Enabled = i == 0
	}
	if err := SaveCustomEndpointModels(acc.Email, oaiModels); err != nil {
		t.Fatalf("SaveCustomEndpointModels failed: %v", err)
	}
	snapBatch := LoadSnapshot()
	var foundBatch Account
	for _, item := range snapBatch.Accounts {
		if item.Email == acc.Email {
			foundBatch = item
		}
	}
	if foundBatch.ModelCount != 1 {
		t.Fatalf("expected ModelCount=1 after batch SaveCustomEndpointModels, got %d", foundBatch.ModelCount)
	}

	// Delete custom endpoint -> removed cleanly without touching manual custom models
	if err := DeleteCustomEndpoint(acc.Email); err != nil {
		t.Fatalf("DeleteCustomEndpoint failed: %v", err)
	}
	rawCM2, _ := os.ReadFile(cmPath)
	var cmDoc2 struct {
		Models []map[string]any `json:"models"`
	}
	_ = json.Unmarshal(rawCM2, &cmDoc2)
	if len(cmDoc2.Models) != 1 || cmDoc2.Models[0]["name"] != "models/manual-keep" {
		t.Fatalf("expected manual custom model preserved after delete, got %s", string(rawCM2))
	}

	// readRawAccountAPIKey must reject traversal and honor ANTIGRAVITY_ACCOUNTS_DIR.
	secretOutside := filepath.Join(tmp, "outside.json")
	_ = os.WriteFile(secretOutside, []byte(`{"api_key":"leak-secret"}`), 0o600)
	if got := readRawAccountAPIKey("../../outside"); got != "" {
		t.Fatalf("expected path traversal blocked in readRawAccountAPIKey, got %q", got)
	}
	if err := os.WriteFile(filepath.Join(tmp, ".config", "antigravity", "accounts", "custom-local.json"), []byte(`{"api_key":"scoped-key"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readRawAccountAPIKey("custom-local"); got != "scoped-key" {
		t.Fatalf("expected custom-local key under ANTIGRAVITY_ACCOUNTS_DIR, got %q", got)
	}

	// S7: DiscoverEndpointModels MUST fail closed if stored ID's BaseURL differs from caller APIURL.
	_ = os.WriteFile(filepath.Join(tmp, ".config", "antigravity", "accounts", "custom-pinned.json"), []byte(`{"email":"custom-pinned","provider":"custom_endpoint","base_url":"https://trusted.example.com/v1","api_key":"secret-token-123"}`), 0o600)
	if _, err := DiscoverEndpointModels(context.Background(), CustomEndpointInput{
		ID:     "custom-pinned",
		APIURL: "https://evil.example.org/v1",
	}); err == nil || !strings.Contains(err.Error(), "different endpoint URL") {
		t.Fatalf("expected DiscoverEndpointModels to fail closed on mismatched URL, got %v", err)
	}
	if comparableEndpointURL("HTTPS://Trusted.Example.COM:443/v1/") != comparableEndpointURL("https://trusted.example.com/v1") {
		t.Fatalf("expected comparableEndpointURL to normalize case, default port, and trailing slash")
	}
}
