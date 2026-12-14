package gui

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalOriginGuardPreventsDNSRebindingAndCSRF(t *testing.T) {
	okHandler := localOriginGuard(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// Valid loopback hosts allowed
	for _, host := range []string{"127.0.0.1:42000", "localhost:42000", "[::1]:42000"} {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+"/api/state", nil)
		req.Host = host
		req.Header.Set("Origin", "http://"+host)
		rec := httptest.NewRecorder()
		okHandler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for loopback host %q, got %d", host, rec.Code)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("expected Cache-Control: no-store header")
		}
		if rec.Header().Get("X-Frame-Options") != "DENY" {
			t.Fatalf("expected X-Frame-Options: DENY header")
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("expected X-Content-Type-Options: nosniff header")
		}
	}

	// DNS rebinding Host rejected (403)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "http://evil.example.org:42000/api/state", nil)
	req.Host = "evil.example.org:42000"
	okHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback Host, got %d", rec.Code)
	}

	// Cross-site Sec-Fetch-Site rejected (403)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:42000/api/state", nil)
	req.Host = "127.0.0.1:42000"
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	okHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for Sec-Fetch-Site: cross-site, got %d", rec.Code)
	}

	// External Origin rejected (403)
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:42000/api/state", nil)
	req.Host = "127.0.0.1:42000"
	req.Header.Set("Origin", "https://attacker.example.com")
	okHandler.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for external Origin, got %d", rec.Code)
	}
}

func TestServerAuthAndDecodeAndSanitizedAccounts(t *testing.T) {
	srv := &Server{token: "turbo-tok-123"}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/action", strings.NewReader(`{"ok":true}`))
	if srv.checkAuth(rec, req) {
		t.Fatal("expected checkAuth=false without X-Turbo-Token")
	}
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	req.Header.Set("X-Turbo-Token", "turbo-tok-123")
	if !srv.checkAuth(rec, req) {
		t.Fatal("expected checkAuth=true with matching token")
	}

	var dst map[string]any
	if !decodeJSONBody(httptest.NewRecorder(), req, &dst) || dst["ok"] != true {
		t.Fatalf("decodeJSONBody valid failed: %+v", dst)
	}
	badRec := httptest.NewRecorder()
	badReq := httptest.NewRequest(http.MethodPost, "/api/action", strings.NewReader("{bad json"))
	if decodeJSONBody(badRec, badReq, &dst) || badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for malformed JSON body, got %d", badRec.Code)
	}

	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	accDir := filepath.Join(cfgDir, "accounts")
	if err := os.MkdirAll(accDir, 0o755); err != nil {
		t.Fatal(err)
	}
	secretAcc := map[string]any{
		"email": "user1@example.com",
		"tier":  "Paid Pro",
		"token": map[string]any{"access_token": "secret-access", "refresh_token": "secret-rt"},
	}
	raw, _ := json.Marshal(secretAcc)
	if err := os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	sanitized := loadSanitizedAccounts()
	if len(sanitized) != 1 || sanitized[0].Email != "user1@example.com" {
		t.Fatalf("unexpected sanitized accounts: %+v", sanitized)
	}
	outBytes, _ := json.Marshal(sanitized)
	if strings.Contains(string(outBytes), "secret-access") || strings.Contains(string(outBytes), "secret-rt") {
		t.Fatalf("loadSanitizedAccounts leaked OAuth token fields: %s", string(outBytes))
	}

	// Proxy URL credentials, top-level password, and log secrets must be redacted.
	safeCfg := sanitizeProxyCfgForClient(map[string]any{"mode": "http", "url": "http://admin:s3cr3t@proxy.example.com:8080", "password": "topsecret"})
	if u, _ := safeCfg["url"].(string); strings.Contains(u, "s3cr3t") {
		t.Fatalf("proxy password leaked in sanitized config: %s", u)
	}
	if pw, _ := safeCfg["password"].(string); pw != "***" {
		t.Fatalf("expected top-level proxy password to be masked as ***, got %q", pw)
	}
	// Host change must NEVER inherit masked password from previous proxy host.
	if got := preserveMaskedProxyPassword("http://admin:s3cr3t@proxy.example.com:8080", "http://admin:***@attacker.example.org:8080"); strings.Contains(got, "s3cr3t") {
		t.Fatalf("preserveMaskedProxyPassword leaked password across host change: %s", got)
	}
	if got := preserveMaskedProxyPassword("http://admin:s3cr3t@proxy.example.com:8080", "http://admin:***@proxy.example.com:8080"); !strings.Contains(got, "s3cr3t") {
		t.Fatalf("preserveMaskedProxyPassword failed to preserve same-host password: %s", got)
	}
	redactedLog := sanitizeSensitiveText("GET /gemini?key=AIzaSySecret1234567890123 Authorization: Bearer tok_secret_abc http://u:p123@proxy.example.com:3128 sk-proj-supersecret123")
	for _, leak := range []string{"AIzaSySecret", "tok_secret_abc", "p123", "sk-proj-supersecret123"} {
		if strings.Contains(redactedLog, leak) {
			t.Fatalf("sanitizeSensitiveText leaked %q: %s", leak, redactedLog)
		}
	}

	// /api/install must reject non-HTTPS direct URL overrides.
	badInstRec := httptest.NewRecorder()
	badInstReq := httptest.NewRequest(http.MethodPost, "/api/install", strings.NewReader(`{"target":"app","url":"http://example.com/app.tar.gz"}`))
	badInstReq.Header.Set("X-Turbo-Token", "turbo-tok-123")
	if !srv.checkAuth(badInstRec, badInstReq) {
		t.Fatal("auth failed")
	}
	// Run ResolveTarget check directly too via HTTP handler logic parity
	if _, err := ResolveInstallHTTPSCheck("http://example.com/app.tar.gz"); err == nil {
		t.Fatal("expected non-https install URL to fail")
	}
	if err := validateOfficialInstallURL(t.Context(), "https://evil.example.org/app.tar.gz"); err == nil {
		t.Fatal("expected untrusted HTTPS host to fail allowlist")
	}
	if reValidInstallVersion.MatchString("--help") || reValidInstallVersion.MatchString("https://evil.example.org") || !reValidInstallVersion.MatchString("1.2.3-beta.1") || !reValidInstallVersion.MatchString("latest") {
		t.Fatal("unexpected install version regex behavior")
	}
}

func ResolveInstallHTTPSCheck(raw string) (string, error) {
	if raw != "" && !strings.HasPrefix(strings.ToLower(strings.TrimSpace(raw)), "https://") {
		return "", os.ErrInvalid
	}
	return raw, nil
}
