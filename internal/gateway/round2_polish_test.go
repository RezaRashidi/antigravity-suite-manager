package gateway

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

type round2DoerFunc func(*http.Request) (*http.Response, error)

func (f round2DoerFunc) Do(r *http.Request) (*http.Response, error) { return f(r) }

func TestHandleProxyTestValidationAndSavedPasswordIsolation(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	invalidateProxyConfigCache()

	savedCfg := map[string]any{
		"mode":     "manual",
		"enabled":  true,
		"protocol": "socks5",
		"host":     "127.0.0.1",
		"port":     1080,
		"username": "alice",
		"password": "s3cr3t-proxy-password",
		"url":      "socks5://alice:s3cr3t-proxy-password@127.0.0.1:1080",
	}
	rawSaved, _ := json.Marshal(savedCfg)
	if err := os.WriteFile(paths.ProxyConfigPath(), rawSaved, 0o600); err != nil {
		t.Fatal(err)
	}

	d := NewDaemonServer(DaemonOptions{
		SessionToken: "test-token",
		HTTPClient: round2DoerFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       http.NoBody,
				Header:     make(http.Header),
			}, nil
		}),
	})

	// 1. Unsupported protocols rejected
	for _, body := range []string{
		`{"url":"file:///etc/passwd"}`,
		`{"url":"ftp://127.0.0.1:21"}`,
		`{"protocol":"gopher","host":"127.0.0.1","port":70}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-test", strings.NewReader(body))
		rec := httptest.NewRecorder()
		d.handleProxyTest(rec, req)
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode response for %s: %v", body, err)
		}
		if okVal, _ := out["ok"].(bool); okVal {
			t.Fatalf("expected ok=false for unsupported protocol %s, got %+v", body, out)
		}
		if errMsg, _ := out["error"].(string); !strings.Contains(strings.ToLower(errMsg), "unsupported proxy protocol") {
			t.Fatalf("expected unsupported proxy protocol error for %s, got %q", body, errMsg)
		}
	}

	// 2. Cloud metadata & link-local hosts rejected
	for _, body := range []string{
		`{"url":"http://169.254.169.254:80"}`,
		`{"url":"http://169.254.170.2:80"}`,
		`{"url":"http://metadata.google.internal:80"}`,
		`{"url":"http://[fd00:ec2::254]:80"}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-test", strings.NewReader(body))
		rec := httptest.NewRecorder()
		d.handleProxyTest(rec, req)
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode response for %s: %v", body, err)
		}
		if okVal, _ := out["ok"].(bool); okVal {
			t.Fatalf("expected ok=false for metadata host %s, got %+v", body, out)
		}
		if errMsg, _ := out["error"].(string); !strings.Contains(strings.ToLower(errMsg), "metadata") {
			t.Fatalf("expected metadata refusal error for %s, got %q", body, errMsg)
		}
	}

	// 3. Matching host:port preserves saved password when masked or blank
	for _, m := range []map[string]any{
		{"protocol": "socks5", "host": "127.0.0.1", "port": float64(1080), "username": "alice", "password": "***"},
		{"protocol": "socks5", "host": "127.0.0.1", "port": float64(1080), "username": "alice", "password": ""},
		{"url": "socks5://alice:***@127.0.0.1:1080"},
		{"protocol": "socks5", "host": "127.0.0.1", "port": float64(1080), "hasPassword": true},
	} {
		u, err := validateProxyTestURL(buildProxyURLFromMap(m))
		if err != nil {
			t.Fatalf("unexpected validation err for %+v: %v", m, err)
		}
		merged := mergeSavedProxyPasswordForTest(u, m)
		if !strings.Contains(merged, "s3cr3t-proxy-password") {
			t.Fatalf("expected saved password merged for matching host/port %+v, got %q", m, merged)
		}
	}

	// 4. Mismatched host OR mismatched port must NEVER receive saved password (fail-closed)
	for _, m := range []map[string]any{
		{"protocol": "socks5", "host": "127.0.0.1", "port": float64(1081), "username": "alice", "password": "***"},
		{"protocol": "socks5", "host": "proxy.example.com", "port": float64(1080), "username": "alice", "password": "***"},
		{"url": "socks5://alice:***@proxy.example.com:1080"},
		{"protocol": "socks5", "host": "proxy.example.com", "port": float64(1080), "hasPassword": true},
	} {
		u, err := validateProxyTestURL(buildProxyURLFromMap(m))
		if err != nil {
			t.Fatalf("unexpected validation err for %+v: %v", m, err)
		}
		merged := mergeSavedProxyPasswordForTest(u, m)
		if strings.Contains(merged, "s3cr3t-proxy-password") || strings.Contains(merged, "***") {
			t.Fatalf("saved password or mask leaked to mismatched target %+v: %q", m, merged)
		}
		parsed, _ := url.Parse(merged)
		if parsed != nil && parsed.User != nil {
			if p, ok := parsed.User.Password(); ok && p != "" {
				t.Fatalf("unexpected non-empty password on mismatched target %+v: %q", m, p)
			}
		}
	}
}

func TestExtractThoughtTextFromChunkPartialJSON(t *testing.T) {
	validChunk := []byte("data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"analyzing plan\"}]}}]}}\n\n")
	if got := extractThoughtTextFromChunk(validChunk); got != "analyzing plan" {
		t.Fatalf("expected extracted thought text, got %q", got)
	}

	partialChunk := []byte("data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"thought\":true,\"text\":\"truncated")
	if got := extractThoughtTextFromChunk(partialChunk); got != "" {
		t.Fatalf("expected empty string on partial/truncated JSON chunk, got %q", got)
	}

	nonThoughtChunk := []byte("data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hello\"}]}}]}}\n\n")
	if got := extractThoughtTextFromChunk(nonThoughtChunk); got != "" {
		t.Fatalf("expected empty string on non-thought chunk, got %q", got)
	}
}

func TestReasoningReplayCacheBoundedCap(t *testing.T) {
	cache := &ReasoningReplayCache{entries: map[string]string{}}
	total := maxReplayEntries + 88
	for i := 0; i < total; i++ {
		cache.Store("cid-1", fmt.Sprintf("call-%04d", i), fmt.Sprintf("sig-%04d", i))
	}
	if len(cache.entries) != maxReplayEntries {
		t.Fatalf("expected cache bounded at %d entries, got %d", maxReplayEntries, len(cache.entries))
	}
	if got := cache.Lookup("cid-1", "call-0000"); got != "" {
		t.Fatalf("expected oldest entry evicted, got %q", got)
	}
	lastKey := fmt.Sprintf("call-%04d", total-1)
	if got := cache.Lookup("cid-1", lastKey); got != fmt.Sprintf("sig-%04d", total-1) {
		t.Fatalf("expected newest entry retained, got %q", got)
	}
}

func TestIsCascadeInActiveShareSkipsRevokedAndExpired(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)

	futureMs := time.Now().Add(time.Hour).UnixMilli()
	pastMs := time.Now().Add(-time.Hour).UnixMilli()
	doc := map[string]any{
		"shares": map[string]any{
			"tok-revoked": map[string]any{"cascadeId": "cid-revoked", "expiresAt": futureMs, "revoked": true},
			"tok-expired": map[string]any{"cascadeId": "cid-expired", "expiresAt": pastMs, "revoked": false},
			"tok-active":  map[string]any{"cascadeId": "cid-active", "expiresAt": futureMs, "revoked": false},
		},
	}
	raw, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(tmp, "shares.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	d := NewDaemonServer(DaemonOptions{SessionToken: "test-token"})
	if d.isCascadeInActiveShare("cid-revoked") {
		t.Fatal("revoked share must not be considered active")
	}
	if d.isCascadeInActiveShare("cid-expired") {
		t.Fatal("expired share must not be considered active")
	}
	if !d.isCascadeInActiveShare("cid-active") {
		t.Fatal("active share must be recognized as active")
	}
}

func TestExperimentsConfigCacheIsolationAndInvalidation(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	invalidateExperimentsConfigCache()

	first := readExperimentsConfigMap()
	flags := first["flags"].(map[string]any)
	flags["enable-thinking-stall-watchdog"] = false

	second := readExperimentsConfigMap()
	flags2 := second["flags"].(map[string]any)
	if v, exists := flags2["enable-thinking-stall-watchdog"]; exists && v == false {
		t.Fatal("mutating returned experiments map polluted internal cache")
	}

	d := NewDaemonServer(DaemonOptions{SessionToken: "test-token"})
	body := bytes.NewBufferString(`{"flags":{"enable-thinking-stall-watchdog":false},"config":{"thinkingStallTimeoutSec":180}}`)
	req := httptest.NewRequest(http.MethodPost, "/api/experiments", body)
	rec := httptest.NewRecorder()
	d.handleExperiments(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/experiments status = %d: %s", rec.Code, rec.Body.String())
	}

	wdCfg := readWatchdogConfig(1)
	if wdCfg.Enabled {
		t.Fatal("expected cached readWatchdogConfig to pick up invalidated experiments.json update (Enabled=false)")
	}
	if wdCfg.ThinkingCap != 180*time.Second {
		t.Fatalf("expected ThinkingCap=180s, got %v", wdCfg.ThinkingCap)
	}
}

func TestHandleProxyConfigRejectsInvalidAndMetadataURL(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	d := NewDaemonServer(DaemonOptions{SessionToken: "test-token"})

	for _, badBody := range []string{
		`{"mode":"custom","url":"file:///etc/passwd"}`,
		`{"mode":"http","host":"169.254.169.254","port":80}`,
		`{"mode":"custom","url":"http://metadata.google.internal:80"}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-config", strings.NewReader(badBody))
		rec := httptest.NewRecorder()
		d.handleProxyConfig(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 Bad Request for %s, got %d: %s", badBody, rec.Code, rec.Body.String())
		}
	}

	okReq := httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-config", strings.NewReader(`{"mode":"socks5","host":"127.0.0.1","port":1080}`))
	okRec := httptest.NewRecorder()
	d.handleProxyConfig(okRec, okReq)
	if okRec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for valid local proxy, got %d: %s", okRec.Code, okRec.Body.String())
	}
}

func TestHandleProxyConfigRebuildsURLOnPortChangeAndClearsOnAuto(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	d := NewDaemonServer(DaemonOptions{SessionToken: "test-token"})

	// 1. Save initial SOCKS5 proxy on port 1075 with credentials
	r1 := httptest.NewRecorder()
	d.handleProxyConfig(r1, httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-config",
		strings.NewReader(`{"mode":"socks5","protocol":"socks5","host":"127.0.0.1","port":1075,"username":"alice","password":"secret"}`)))
	if r1.Code != http.StatusOK {
		t.Fatalf("save 1075 failed: %d %s", r1.Code, r1.Body.String())
	}

	// 2. Change port 1075 -> 2070 WITHOUT sending url field: URL MUST update to 2070 and NOT carry old password!
	r2 := httptest.NewRecorder()
	d.handleProxyConfig(r2, httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-config",
		strings.NewReader(`{"mode":"socks5","protocol":"socks5","host":"127.0.0.1","port":2070,"username":"alice"}`)))
	if r2.Code != http.StatusOK {
		t.Fatalf("save 2070 failed: %d %s", r2.Code, r2.Body.String())
	}
	var out2 map[string]any
	_ = json.Unmarshal(r2.Body.Bytes(), &out2)
	probe2, _ := out2["probeResult"].(map[string]any)
	if red, _ := probe2["redactedProxy"].(string); !strings.Contains(red, ":2070") || strings.Contains(red, ":1075") {
		t.Fatalf("expected saved proxy URL rebuilt for port 2070, got %+v", probe2)
	}
	if active := readActiveProxyURL(); !strings.Contains(active, ":2070") || strings.Contains(active, "secret") {
		t.Fatalf("expected active URL on port 2070 without leaked old password, got %q", active)
	}

	// 3. Switch mode back to auto WITHOUT sending url: URL MUST clear to ""
	r3 := httptest.NewRecorder()
	d.handleProxyConfig(r3, httptest.NewRequest(http.MethodPost, "/api/multi-account/proxy-config",
		strings.NewReader(`{"mode":"auto"}`)))
	if r3.Code != http.StatusOK {
		t.Fatalf("save auto failed: %d %s", r3.Code, r3.Body.String())
	}
	if active := readActiveProxyURL(); active != "" {
		t.Fatalf("expected active URL cleared in auto mode, got %q", active)
	}
}
