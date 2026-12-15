package sharegw

import (
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func isolateShareCovEnv(t *testing.T) {
	t.Helper()
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "config"))
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, "cache"))
}

func TestGatewayCookieVerificationAndPruning(t *testing.T) {
	isolateShareCovEnv(t)
	srv := NewServer(Config{AllowShare: true, BindIP: "127.0.0.1"})
	sh, err := srv.CreateShare(CreateShareInput{
		Scope:     "chat",
		CascadeID: "11111111-2222-3333-4444-555555555555",
	})
	if err != nil {
		t.Fatalf("CreateShare failed: %v", err)
	}
	sid := srv.IssueBoundedGuestSession(sh.Token, "127.0.0.1", "TestAgent/1.0")
	if sid == "" {
		t.Fatalf("expected IssueBoundedGuestSession to succeed")
	}

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/s/"+sh.Token, nil)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("User-Agent", "TestAgent/1.0")
	if !srv.VerifyGuestCookieForRequest(sh.Token, sid, req) {
		t.Fatalf("expected valid guest cookie for matching client")
	}
	if srv.VerifyGuestCookieForRequest(sh.Token, "bad-sid", req) || srv.VerifyGuestCookieForRequest("", sid, req) {
		t.Fatalf("expected invalid sid/token rejected")
	}

	// Force-expire and verify pruneExpiredSharesNow clears expired share cleanly.
	srv.mu.Lock()
	e := srv.shares[sh.Token]
	e.ExpiresAt = time.Now().UnixMilli() - 1000
	srv.shares[sh.Token] = e
	srv.mu.Unlock()

	if srv.VerifyGuestCookieForRequest(sh.Token, sid, req) {
		t.Fatalf("expected expired share cookie rejected")
	}
	srv.pruneExpiredSharesNow()
	if len(srv.ListSharesScoped("", sh.Token)) != 0 {
		t.Fatalf("expected pruneExpiredSharesNow to remove expired share")
	}

	if srv.VerifyServerCookie("") || srv.VerifyServerCookie("missing-srv-sid") {
		t.Fatalf("expected missing server cookie rejected")
	}
	srv.mu.Lock()
	srvHash := hashServerSessionID("srv-live-1")
	srv.srvSessions[srvHash] = ServerSessionInfo{ID: srvHash, ExpiresAt: time.Now().Add(time.Hour).UnixMilli()}
	srv.mu.Unlock()
	if !srv.VerifyServerCookie("srv-live-1") {
		t.Fatalf("expected valid active server cookie accepted")
	}
	if h1, h2 := hashServerPasswordWithSalt("secret", "s1"), hashServerPasswordWithSalt("secret", "s2"); h1 == "" || h1 == h2 {
		t.Fatalf("expected distinct salted password hashes")
	}
}

func TestGatewayAPIProxyAndFirewallFilters(t *testing.T) {
	isolateShareCovEnv(t)
	srv := NewServer(Config{AllowShare: true, BindIP: "127.0.0.1"})
	localHit := false
	srv.SetLocalRouter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localHit = true
		if r.Header.Get("X-Agy-Gateway-Internal") != "internal-gw-secret" {
			http.Error(w, "missing internal token", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"scope":"` + r.Header.Get("X-Agy-Share-Scope") + `"}`))
	}), "internal-gw-secret")

	if !isAdminOnlyGatewayRoute("/api/multi-account/login", http.MethodPost) {
		t.Fatalf("expected login route admin-only")
	}
	entryNoShare := ShareEntry{Token: "t1", Scope: "full", AllowShare: false}
	rrAdmin := httptest.NewRecorder()
	srv.tryHandleGatewayAPI(rrAdmin, httptest.NewRequest(http.MethodPost, "/api/turbo/apply", nil), "/api/turbo/apply", entryNoShare, false)
	if rrAdmin.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for /api/turbo/apply, got %d", rrAdmin.Code)
	}
	rrNoShare := httptest.NewRecorder()
	srv.tryHandleGatewayAPI(rrNoShare, httptest.NewRequest(http.MethodGet, "/api/share/list", nil), "/api/share/list", entryNoShare, false)
	if rrNoShare.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when AllowShare is false, got %d", rrNoShare.Code)
	}

	entryShare := ShareEntry{Token: "t2", Scope: "full", AllowShare: true, CascadeID: "11111111-2222-3333-4444-555555555555"}
	for _, p := range []string{"/api/share/list", "/api/share/history"} {
		rr := httptest.NewRecorder()
		if !srv.tryHandleGatewayAPI(rr, httptest.NewRequest(http.MethodGet, p, nil), p, entryShare, false) || rr.Code != http.StatusOK {
			t.Fatalf("expected %s 200 OK, got %d", p, rr.Code)
		}
	}
	rrBlockedPost := httptest.NewRecorder()
	srv.tryHandleGatewayAPI(rrBlockedPost, httptest.NewRequest(http.MethodPost, "/api/multi-account/login", nil), "/api/multi-account/login", entryShare, false)
	if rrBlockedPost.Code != http.StatusForbidden {
		t.Fatalf("expected host admin route blocked on full-access link, got %d", rrBlockedPost.Code)
	}

	rrUsage := httptest.NewRecorder()
	handled := srv.tryHandleGatewayAPI(rrUsage, httptest.NewRequest(http.MethodGet, "/api/usage/active", nil), "/api/usage/active", entryShare, true)
	if !handled || !localHit || rrUsage.Code != http.StatusOK || !strings.Contains(rrUsage.Body.String(), `"scope":"server"`) {
		t.Fatalf("expected server-scoped /api/usage/active proxy ok, got handled=%v code=%d body=%s", handled, rrUsage.Code, rrUsage.Body.String())
	}

	if _, err := ParseRegisterLS(strings.NewReader(`{"port":0,"csrfToken":""}`)); err == nil {
		t.Fatalf("expected invalid LS payload rejected")
	}
	lsInfo, err := ParseRegisterLS(strings.NewReader(`{"port":42100,"csrf":"tok-abc","pid":99}`))
	if err != nil || lsInfo.Port != 42100 || lsInfo.CSRFToken != "tok-abc" {
		t.Fatalf("ParseRegisterLS failed: %+v err=%v", lsInfo, err)
	}

	if !isTrajectoryListRPC("/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories") {
		t.Fatalf("expected GetAllCascadeTrajectories detected")
	}
	if !isSummaryStreamRPC("/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries") {
		t.Fatalf("expected JetboxSubscribeToSummaries detected")
	}
	cidA := "11111111-2222-3333-4444-555555555555"
	cidB := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	rawList, _ := json.Marshal(map[string]any{
		"trajectorySummaries": map[string]any{cidA: "keep", cidB: "drop"},
		"conversations":       []any{map[string]any{"cascadeId": cidA}, map[string]any{"conversationId": cidB}},
	})
	filtered := filterTrajectoriesJSON(rawList, cidA)
	if !strings.Contains(string(filtered), cidA) || strings.Contains(string(filtered), cidB) {
		t.Fatalf("expected filterTrajectoriesJSON to keep only %s: %s", cidA, string(filtered))
	}
	if bad := filterTrajectoriesJSON([]byte("not-json"), cidA); len(bad) != 0 {
		t.Fatalf("expected non-JSON fail-closed empty slice, got %q", string(bad))
	}
}

func TestLANHelpersWSOriginAndWSFilterDelete(t *testing.T) {
	if !isRFC1918_172("172.16.0.1") || isRFC1918_172("172.32.0.1") || isRFC1918_172("10.0.0.1") {
		t.Fatalf("unexpected isRFC1918_172 check")
	}
	_ = GetLanAddresses()
	if NormalizeModePort(999, 42999) != 42999 || NormalizeModePort(43005, 42999) != 43005 || NormalizeModePort(80, 80) != DefaultChatPort {
		t.Fatalf("unexpected NormalizeModePort result")
	}
	if formatDomainPublicURL("https://example.org/path") != "https://example.org" {
		t.Fatalf("unexpected public URL formatting")
	}
	if formatDomainPublicURL("127.0.0.1:42999") != "http://127.0.0.1:42999" {
		t.Fatalf("unexpected localhost URL formatting")
	}

	reqEmpty := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:42999/ws", nil)
	if !checkWSOrigin(reqEmpty) {
		t.Fatalf("empty origin should be allowed")
	}
	reqLoop := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:42999/ws", nil)
	reqLoop.Host = "127.0.0.1:42999"
	reqLoop.Header.Set("Origin", "http://localhost:3000")
	if !checkWSOrigin(reqLoop) {
		t.Fatalf("loopback origin should be allowed")
	}
	reqEvil := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:42999/ws", nil)
	reqEvil.Host = "127.0.0.1:42999"
	reqEvil.Header.Set("Origin", "https://evil.example.com")
	if checkWSOrigin(reqEvil) {
		t.Fatalf("external origin must be rejected")
	}

	wf := NewWSFilter(time.Second)
	wf.TrackKind("s1", "summary", 4)
	if !wf.IsFiltered("s1") {
		t.Fatalf("expected s1 filtered before delete")
	}
	wf.Delete("s1")
	if wf.IsFiltered("s1") {
		t.Fatalf("expected s1 unfiltered after delete")
	}
}

func TestSecurityHostHTTPSSameOriginAndScopedRPC(t *testing.T) {
	isolateShareCovEnv(t)
	reqTLS := httptest.NewRequest(http.MethodGet, "https://example.org/app", nil)
	reqTLS.TLS = &tls.ConnectionState{}
	if !IsRequestOverHTTPS(reqTLS, false) {
		t.Fatalf("expected TLS request over HTTPS")
	}
	reqXFP := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/app", nil)
	reqXFP.RemoteAddr = "127.0.0.1:4444"
	reqXFP.Header.Set("X-Forwarded-Proto", "https")
	if !IsRequestOverHTTPS(reqXFP, true) || IsRequestOverHTTPS(reqXFP, false) {
		t.Fatalf("expected X-Forwarded-Proto trusted only on loopback when trustProxy=true")
	}

	cfgStrict := Config{Domain: "https://share.example.org", StrictDomainOnly: true, TrustProxy: true}
	reqHostOK := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/", nil)
	reqHostOK.RemoteAddr = "127.0.0.1:1234"
	reqHostOK.Host = "127.0.0.1"
	reqHostOK.Header.Set("X-Forwarded-Host", "proxy.local, share.example.org")
	if !IsAllowedGatewayHostHeader(reqHostOK, cfgStrict, true) {
		t.Fatalf("expected matching rightmost X-Forwarded-Host allowed")
	}
	reqHostBad := httptest.NewRequest(http.MethodGet, "http://evil.example.com/", nil)
	reqHostBad.RemoteAddr = "203.0.113.5:1234"
	if IsAllowedGatewayHostHeader(reqHostBad, cfgStrict, true) {
		t.Fatalf("expected untrusted host rejected under StrictDomainOnly")
	}

	reqCSRF := httptest.NewRequest(http.MethodPost, "https://share.example.org/api/x", nil)
	reqCSRF.Host = "share.example.org"
	reqCSRF.Header.Set("Sec-Fetch-Site", "cross-site")
	if IsSameOriginGatewayRequest(reqCSRF, cfgStrict) {
		t.Fatalf("expected cross-site Sec-Fetch-Site rejected")
	}
	reqSame := httptest.NewRequest(http.MethodPost, "http://share.example.org/api/x", nil)
	reqSame.Host = "share.example.org"
	reqSame.Header.Set("Origin", "http://share.example.org")
	if !IsSameOriginGatewayRequest(reqSame, cfgStrict) {
		t.Fatalf("expected matching HTTP origin allowed")
	}
	reqHTTPSDomain := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/api/x", nil)
	reqHTTPSDomain.RemoteAddr = "127.0.0.1:4444"
	reqHTTPSDomain.Host = "127.0.0.1"
	reqHTTPSDomain.Header.Set("X-Forwarded-Proto", "https")
	reqHTTPSDomain.Header.Set("Origin", "https://share.example.org")
	if IsSameOriginGatewayRequest(reqHTTPSDomain, cfgStrict) {
		t.Fatalf("expected reverse-proxy Origin without matching X-Forwarded-Host rejected fail-closed")
	}
	reqHTTPSDomain.Header.Set("X-Forwarded-Host", "share.example.org")
	if !IsSameOriginGatewayRequest(reqHTTPSDomain, cfgStrict) {
		t.Fatalf("expected configured domain origin allowed over HTTPS proxy when X-Forwarded-Host matches")
	}
	if IsSameOriginGatewayRequest(nil, cfgStrict) || IsAllowedGatewayHostHeader(nil, cfgStrict, true) || IsRequestOverHTTPS(nil, true) {
		t.Fatalf("expected nil requests rejected fail-closed")
	}
	srvNoHook := NewServer(Config{AllowShare: true, BindIP: "127.0.0.1"})
	rr503 := httptest.NewRecorder()
	srvNoHook.tryHandleGatewayAPI(rr503, httptest.NewRequest(http.MethodGet, "/api/usage/active", nil), "/api/usage/active", ShareEntry{Token: "t", Scope: "full"}, true)
	if rr503.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when local router hook unset, got %d", rr503.Code)
	}

	cidA := "11111111-2222-3333-4444-555555555555"
	cidB := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	if dec := verifyScopedRPCBody("GetCascadeTrajectorySteps", []byte(`{"cascadeId":"`+cidA+`"}`), cidA); !dec.Allowed {
		t.Fatalf("expected matching cascadeId allowed: %+v", dec)
	}
	if dec := verifyScopedRPCBody("GetCascadeTrajectorySteps", []byte(`{"cascadeId":"`+cidB+`"}`), cidA); dec.Allowed {
		t.Fatalf("expected cross-chat cascadeId rejected")
	}
	if dec := verifyScopedRPCBody("SendUserCascadeMessage", []byte(`{"text":"hello"}`), cidA); dec.Allowed {
		t.Fatalf("expected missing UUID rejected for strict method")
	}
	if dec := verifyScopedRPCBody("GetCascadeTrajectorySteps", []byte("raw-"+cidB), cidA); dec.Allowed {
		t.Fatalf("expected raw protobuf/text foreign UUID rejected")
	}

	// Suite assets & cloneRequestWithPath & RevokeServerSessions
	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.WriteFile(filepath.Join(cfgDir, "rtl_config.json"), []byte(`{"isRTL":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(cfgDir, "experiments.json"), []byte(`{"flags":{"test":true}}`), 0o600)
	if rtl, _ := readRTLConfigJSON(); rtl["isRTL"] != true {
		t.Fatalf("expected readRTLConfigJSON content, got %+v", rtl)
	}
	if exp, _ := readExperimentsPayloadJSON(); exp["flags"] == nil || exp["flags"].(map[string]any)["test"] != true {
		t.Fatalf("expected readExperimentsPayloadJSON content, got %+v", exp)
	}
	cloned := cloneRequestWithPath(reqSame, "/sub/path")
	if cloned.URL.Path != "/sub/path" {
		t.Fatalf("expected cloned path /sub/path, got %s", cloned.URL.Path)
	}
	srv := NewServer(Config{AllowShare: true, BindIP: "127.0.0.1"})
	srv.mu.Lock()
	srv.srvSessions["s1"] = ServerSessionInfo{ID: "s1"}
	srv.mu.Unlock()
	srv.RevokeServerSessions("")
	if srv.VerifyServerCookie("s1") {
		t.Fatalf("expected RevokeServerSessions to clear sessions")
	}
}
