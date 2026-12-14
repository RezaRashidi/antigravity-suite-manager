package sharegw

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestSharePrefixConnectRPCPageAndCSRFBypassBlocked(t *testing.T) {
	isolateShareTestEnv(t)
	allowedCID := "11111111-2222-3333-4444-555555555555"
	otherCID := "99999999-8888-7777-6666-555555555555"

	mockLS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>LS</title><script>window.__APP_CONFIG__={"csrfToken":"super-secret-ls-csrf"};</script></head><body>OK</body></html>`)
	}))
	defer mockLS.Close()
	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: true})
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "real-ls-csrf"})
	srv.PutShare(ShareEntry{
		Token:        "tok-bypass",
		CascadeID:    allowedCID,
		Scope:        "chat",
		Mode:         "readonly",
		Interactive:  false,
		AllowFiles:   false,
		AccountEmail: "user1@example.com",
	})

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "chat")
	}))
	defer gw.Close()

	// 1. /s/<token>/exa... ConnectRPC must NOT bypass EvaluateRPCPermission
	resp, err := http.Post(gw.URL+"/s/tok-bypass/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage", "application/json", strings.NewReader(`{"cascadeId":"`+allowedCID+`"}`))
	if err != nil {
		t.Fatalf("post failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for readonly SendUserCascadeMessage via /s/<tok>/..., got %d", resp.StatusCode)
	}

	// 2. /s/<token>/exa... with cross-chat UUID must be blocked
	resp2, err := http.Post(gw.URL+"/s/tok-bypass/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", "application/json", strings.NewReader(`{"cascadeId":"`+otherCID+`"}`))
	if err != nil {
		t.Fatalf("post failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign UUID via /s/<tok>/..., got %d", resp2.StatusCode)
	}

	// 3. /s/<token>/settings and /s/<token>/api/multi-account/state must be blocked
	for _, p := range []string{"/s/tok-bypass/settings", "/s/tok-bypass/api/multi-account/state", "/s/tok-bypass/c/" + otherCID} {
		r, err := http.Get(gw.URL + p)
		if err != nil {
			t.Fatalf("get %s failed: %v", p, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 on %s, got %d", p, r.StatusCode)
		}
	}

	// 4. Cross-origin CSRF mutation via /s/<token>/... must be blocked 403
	reqCSRF, _ := http.NewRequest(http.MethodPost, gw.URL+"/s/tok-bypass/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", strings.NewReader(`{"cascadeId":"`+allowedCID+`"}`))
	reqCSRF.Header.Set("Content-Type", "application/json")
	reqCSRF.Header.Set("Origin", "https://evil.example")
	resCSRF, err := http.DefaultClient.Do(reqCSRF)
	if err != nil {
		t.Fatalf("csrf request failed: %v", err)
	}
	_ = resCSRF.Body.Close()
	if resCSRF.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin POST on /s/<tok>/..., got %d", resCSRF.StatusCode)
	}

	// 5. Guest HTML must NOT contain AccountEmail or upstream csrfToken
	rHTML, err := http.Get(gw.URL + "/s/tok-bypass/c/" + allowedCID)
	if err != nil {
		t.Fatalf("get html failed: %v", err)
	}
	bodyBytes, _ := io.ReadAll(rHTML.Body)
	_ = rHTML.Body.Close()
	bodyStr := string(bodyBytes)
	if strings.Contains(bodyStr, "user1@example.com") {
		t.Fatalf("guest HTML leaked AccountEmail")
	}
	if strings.Contains(bodyStr, "super-secret-ls-csrf") {
		t.Fatalf("guest HTML leaked upstream LS csrfToken")
	}

	// 6. EvaluateRPCPermission fails closed when single-chat allowedCID == ""
	emptyEntry := ShareEntry{Token: "empty", Scope: "chat", Interactive: true}
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", []byte(`{"cascadeId":"`+allowedCID+`"}`), &emptyEntry); d.Allowed {
		t.Fatalf("expected EvaluateRPCPermission to fail closed when allowedCID is empty")
	}
}

func TestSocketAllowCheckSharePasswordHashOneTimeAndDeviceBinding(t *testing.T) {
	cfgDir := isolateShareTestEnv(t)
	srv := NewServer(Config{AllowShare: true, TrustProxy: false})
	t.Cleanup(func() {
		srv.StopModeListener("chat")
		srv.StopModeListener("full")
		srv.StopModeListener("server")
	})
	if !strings.HasPrefix(sharesFilePath(), cfgDir) {
		t.Fatalf("expected isolated sharesFilePath inside %q, got %q", cfgDir, sharesFilePath())
	}
	convID := "11111111-2222-3333-4444-555555555555"

	// 1. isSocketAllowedForShare fails closed when LANIP is specific and request comes from different Host & non-loopback IP
	lanEntry := ShareEntry{Token: "lan-only", CascadeID: convID, Scope: "chat", LANIP: "192.168.50.10"}
	reqMismatch := httptest.NewRequest(http.MethodGet, "/s/lan-only", nil)
	reqMismatch.Host = "10.0.0.5:42999"
	reqMismatch.RemoteAddr = "10.0.0.99:5555"
	if isSocketAllowedForShare(lanEntry, reqMismatch, Config{}) {
		t.Fatalf("expected isSocketAllowedForShare to return false on mismatched LANIP and non-loopback client")
	}
	srv.PutShare(lanEntry)
	recMismatch := httptest.NewRecorder()
	srv.ServeHTTP(recMismatch, reqMismatch)
	if recMismatch.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for forbidden interface, got %d", recMismatch.Code)
	}

	// 2. X-Share-Password hashes plaintext with hashSharePassword before ConstantTimeCompare
	pwHash := hashSharePassword("secret-pass-42")
	srv.PutShare(ShareEntry{
		Token:        "pw-tok",
		CascadeID:    convID,
		Scope:        "chat",
		PasswordHash: pwHash,
		OneTime:      true,
		MaxViewers:   1,
	})

	// Sending raw hash instead of plaintext MUST fail 401
	reqRawHash := httptest.NewRequest(http.MethodGet, "/s/pw-tok", nil)
	reqRawHash.Header.Set("X-Share-Password", pwHash)
	recRawHash := httptest.NewRecorder()
	srv.ServeHTTP(recRawHash, reqRawHash)
	if recRawHash.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 when X-Share-Password is raw hash instead of plaintext, got %d", recRawHash.Code)
	}

	// Sending plaintext password MUST succeed 200
	reqPlain := httptest.NewRequest(http.MethodGet, "/s/pw-tok", nil)
	reqPlain.Header.Set("X-Share-Password", "secret-pass-42")
	recPlain := httptest.NewRecorder()
	srv.ServeHTTP(recPlain, reqPlain)
	if recPlain.Code != http.StatusOK {
		t.Fatalf("expected 200 with valid plaintext X-Share-Password, got %d", recPlain.Code)
	}

	// 3. OneTime + BoundIP/BoundUAHash enforced across ALL paths (even rest != "") and HandleAuthLogin
	srv.PutShare(ShareEntry{
		Token:        "ot-rest",
		CascadeID:    convID,
		Scope:        "chat",
		PasswordHash: pwHash,
		OneTime:      true,
		MaxViewers:   1,
	})
	sid := srv.IssueBoundedGuestSession("ot-rest", "203.0.113.10", "DeviceA/1.0")
	if sid == "" {
		t.Fatalf("failed to issue guest session")
	}

	// Different device accessing /s/ot-rest/exa... (rest != "") must be blocked (403 device lock or 410 one-time)
	reqEvilRest := httptest.NewRequest(http.MethodGet, "/s/ot-rest/c/"+convID, nil)
	reqEvilRest.RemoteAddr = "203.0.113.99:4444"
	reqEvilRest.Header.Set("User-Agent", "DeviceB/2.0")
	reqEvilRest.Header.Set("X-Share-Password", "secret-pass-42")
	recEvilRest := httptest.NewRecorder()
	srv.ServeHTTP(recEvilRest, reqEvilRest)
	if recEvilRest.Code != http.StatusForbidden && recEvilRest.Code != http.StatusGone {
		t.Fatalf("expected 403/410 on consumed one-time link with rest!='', got %d", recEvilRest.Code)
	}

	// Stolen cookie used from a different IP or UA must be rejected by resolveGuestFromCookie
	reqStolenCookie := httptest.NewRequest(http.MethodGet, "/c/"+convID, nil)
	reqStolenCookie.RemoteAddr = "203.0.113.99:4444"
	reqStolenCookie.Header.Set("User-Agent", "DeviceA/1.0")
	reqStolenCookie.AddCookie(&http.Cookie{Name: guestSessionCookieName, Value: "ot-rest:" + sid})
	if _, _, ok := srv.resolveGuestFromCookie(reqStolenCookie); ok {
		t.Fatalf("expected stolen guest cookie from wrong IP rejected")
	}

	reqWrongUA := httptest.NewRequest(http.MethodGet, "/c/"+convID, nil)
	reqWrongUA.RemoteAddr = "203.0.113.10:4444"
	reqWrongUA.Header.Set("User-Agent", "DeviceB/2.0")
	reqWrongUA.AddCookie(&http.Cookie{Name: guestSessionCookieName, Value: "ot-rest:" + sid})
	if _, _, ok := srv.resolveGuestFromCookie(reqWrongUA); ok {
		t.Fatalf("expected stolen guest cookie from wrong UA rejected")
	}

	// HandleAuthLogin must reject non-POST mutations (e.g., PUT) and consumed OneTime shares
	reqPut := httptest.NewRequest(http.MethodPut, "/_auth/login", nil)
	recPut := httptest.NewRecorder()
	srv.HandleAuthLogin(recPut, reqPut)
	if recPut.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 Method Not Allowed for PUT /_auth/login, got %d", recPut.Code)
	}

	loginForm := url.Values{"token": {"ot-rest"}, "password": {"secret-pass-42"}}.Encode()
	reqOTLogin := httptest.NewRequest(http.MethodPost, "/_auth/login", strings.NewReader(loginForm))
	reqOTLogin.RemoteAddr = "203.0.113.10:4444"
	reqOTLogin.Header.Set("User-Agent", "DeviceA/1.0")
	reqOTLogin.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	recOTLogin := httptest.NewRecorder()
	srv.HandleAuthLogin(recOTLogin, reqOTLogin)
	if recOTLogin.Code != http.StatusGone {
		t.Fatalf("expected 410 Gone in HandleAuthLogin for consumed one-time share without valid cookie, got %d", recOTLogin.Code)
	}
}

func TestSensitivePathDelimitersAndGuestAllowFilesIsolation(t *testing.T) {
	isolateShareTestEnv(t)
	cid := "11111111-2222-3333-4444-555555555555"
	for _, attempt := range []string{
		`{"path":"/.gemini/antigravity/brain/` + cid + `/ok#/etc/passwd"}`,
		`{"path":"/.gemini/antigravity/brain/` + cid + `/ok?next=/etc/shadow"}`,
		`{"path":"/.gemini/antigravity/brain/` + cid + `/ok[/home/victim/.ssh/id_rsa]"}`,
		`{"path":"/.gemini/antigravity/brain/` + cid + `/ok{/.codex/auth.json}"}`,
		`{"path":"/.gemini/antigravity/brain/` + cid + `/ok#/.gemini/antigravity/brain/99999999-8888-7777-6666-555555555555/plan.md"}`,
	} {
		if !HasSensitiveHostPath([]byte(attempt), true, cid) {
			t.Fatalf("expected delimiter smuggling payload blocked: %s", attempt)
		}
	}

	// Verify cfg.AllowFiles=true does NOT leak workspaces/projects in filterSummariesJSON for single-chat guest with entry.AllowFiles=false
	mockLS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/JetboxSubscribeToSummaries") {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"workspaces": []string{"/home/victim/secret-repo"},
				"trajectorySummaries": map[string]any{
					cid: map[string]any{"summary": "ok"},
				},
			})
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer mockLS.Close()
	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(Config{AllowShare: true, AllowFiles: true})
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "csrf"})
	srv.PutShare(ShareEntry{Token: "no-files", CascadeID: cid, Scope: "chat", AllowFiles: false})

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "chat")
	}))
	defer gw.Close()

	resp, err := http.Post(gw.URL+"/s/no-files/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("summaries post failed: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if strings.Contains(string(raw), "secret-repo") || strings.Contains(string(raw), "workspaces") {
		t.Fatalf("cfg.AllowFiles leaked workspaces to single-chat guest: %s", raw)
	}
}

func TestGuestAdminAPIFirewallAndServerModeWebSocketAndLogout(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mockLS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocket.IsWebSocketUpgrade(r) {
			c, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer func() { _ = c.Close() }()
			for {
				mt, msg, rErr := c.ReadMessage()
				if rErr != nil {
					return
				}
				_ = c.WriteMessage(mt, append([]byte("srv-ws:"), msg...))
			}
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer mockLS.Close()
	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(DefaultConfig())
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "real-csrf"})
	srv.SetLocalRouter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "panic-test") {
			panic("boom")
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), "internal-tok")

	// 1. Full Access guest must be blocked from all admin routes & aliases
	fullEntry := ShareEntry{Token: "full-guest", Scope: "full", Interactive: true, AllowFiles: true, AllowShare: true}
	srv.PutShare(fullEntry)
	gwFull := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "full")
	}))
	defer gwFull.Close()

	blockedRoutes := []struct{ method, path string }{
		{http.MethodPost, "/api/multi-account/primary"},
		{http.MethodPost, "/api/multi-account/order"},
		{http.MethodPost, "/api/multi-account/policy"},
		{http.MethodGet, "/api/multi-account/policy"},
		{http.MethodPost, "/api/multi-account/refresh"},
		{http.MethodGet, "/api/multi-account/proxy-status"},
		{http.MethodPost, "/api/usage/abort-stream"},
		{http.MethodGet, "/api/usage/audit"},
		{http.MethodGet, "/api/usage/search"},
		{http.MethodPost, "/api/share/ports"},
		{http.MethodGet, "/api/share/server/config"},
	}
	for _, rt := range blockedRoutes {
		req, _ := http.NewRequest(rt.method, gwFull.URL+"/s/full-guest"+rt.path, strings.NewReader(`{}`))
		if rt.method == http.MethodPost {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request %s %s failed: %v", rt.method, rt.path, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 on Full Access guest %s %s, got %d", rt.method, rt.path, res.StatusCode)
		}
	}

	// 2. Server Mode login + LockFirstDevice + LiveWSCount + RevokeServerSessions + Logout
	en := true
	lockDev := true
	pw := "server-secret-pass"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Enabled:         &en,
		Password:        &pw,
		LockFirstDevice: &lockDev,
	}); err != nil {
		t.Fatalf("UpdateServerConfig failed: %v", err)
	}

	// Invalid BindIP rejected
	badIP := "not-an-ip"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{BindIP: &badIP}); err == nil {
		t.Fatalf("expected invalid BindIP rejected")
	}

	gwSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer gwSrv.Close()

	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar}
	form := url.Values{"username": {"admin"}, "password": {pw}}.Encode()
	loginReq, _ := http.NewRequest(http.MethodPost, gwSrv.URL+"/_auth/login", strings.NewReader(form))
	loginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	loginReq.Header.Set("User-Agent", "SrvBrowser/1.0")
	loginRes, err := cli.Do(loginReq)
	if err != nil {
		t.Fatalf("server login failed: %v", err)
	}
	_ = loginRes.Body.Close()

	gwSrvURL, _ := url.Parse(gwSrv.URL)
	wsHdr := http.Header{}
	wsHdr.Set("User-Agent", "SrvBrowser/1.0")
	for _, ck := range jar.Cookies(gwSrvURL) {
		wsHdr.Add("Cookie", ck.Name+"="+ck.Value)
	}

	wsConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(gwSrv.URL, "http")+"/connect-websocket", wsHdr)
	if err != nil {
		t.Fatalf("Server Mode WS dial failed: %v", err)
	}
	defer func() { _ = wsConn.Close() }()

	if err := wsConn.WriteMessage(websocket.TextMessage, []byte("hello")); err != nil {
		t.Fatalf("write to Server WS failed: %v", err)
	}
	_, echo, err := wsConn.ReadMessage()
	if err != nil || string(echo) != "srv-ws:hello" {
		t.Fatalf("expected srv-ws:hello, got %q err=%v", string(echo), err)
	}

	view := srv.GetServerConfigView()
	if view.LiveWSCount != 1 {
		t.Fatalf("expected Server Mode LiveWSCount == 1, got %d", view.LiveWSCount)
	}

	// LockFirstDevice blocks same server cookie from different User-Agent
	reqDiffUA, _ := http.NewRequest(http.MethodGet, gwSrv.URL+"/api/share/server/config", nil)
	reqDiffUA.Header.Set("User-Agent", "AttackerUA/9.0")
	for _, ck := range jar.Cookies(gwSrvURL) {
		reqDiffUA.AddCookie(ck)
	}
	resDiffUA, err := http.DefaultClient.Do(reqDiffUA)
	if err != nil {
		t.Fatalf("diff UA request failed: %v", err)
	}
	_ = resDiffUA.Body.Close()
	if resDiffUA.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on LockFirstDevice UA mismatch, got %d", resDiffUA.StatusCode)
	}

	// Cross-origin /_auth/logout blocked 403; same-origin POST /_auth/logout revokes session & closes WS
	badLogout, _ := http.NewRequest(http.MethodPost, gwSrv.URL+"/_auth/logout", nil)
	badLogout.Header.Set("Origin", "https://evil.example")
	badLogoutRes, err := cli.Do(badLogout)
	if err != nil {
		t.Fatalf("bad logout failed: %v", err)
	}
	_ = badLogoutRes.Body.Close()
	if badLogoutRes.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on cross-origin logout, got %d", badLogoutRes.StatusCode)
	}

	okLogout, _ := http.NewRequest(http.MethodPost, gwSrv.URL+"/_auth/logout", nil)
	okLogout.Header.Set("Origin", gwSrv.URL)
	okLogoutRes, err := cli.Do(okLogout)
	if err != nil {
		t.Fatalf("logout failed: %v", err)
	}
	_ = okLogoutRes.Body.Close()
	if okLogoutRes.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on logout, got %d", okLogoutRes.StatusCode)
	}
	if got := srv.GetServerConfigView().ActiveSessions; got != 0 {
		t.Fatalf("expected 0 active server sessions after logout, got %d", got)
	}
	_, _, wsReadErr := wsConn.ReadMessage()
	if wsReadErr == nil {
		t.Fatalf("expected Server WS closed after logout")
	}
}

func TestReadShareUIJSValidSyntaxAndRateLimiterHardCap(t *testing.T) {
	srv := NewServer(DefaultConfig())
	js, ok := srv.ReadShareUIJS()
	if !ok || !strings.Contains(js, "openShareChatModal") || !strings.Contains(js, "(function (root)") {
		t.Fatalf("expected valid IIFE-wrapped Share UI bundle, ok=%v len=%d", ok, len(js))
	}

	// Verify /_suite/multi_account.js and /_suite/experiments.js assemble cleanly with IIFE wrappers
	recMA := httptest.NewRecorder()
	if !srv.ServeSuiteAsset(recMA, httptest.NewRequest(http.MethodGet, "/_suite/multi_account.js", nil), ShareEntry{Scope: "full"}, true) || recMA.Code != http.StatusOK {
		t.Fatalf("expected /_suite/multi_account.js 200")
	}
	if !strings.Contains(recMA.Body.String(), "(function initUI()") || !strings.Contains(recMA.Body.String(), "openShareChatModal") {
		t.Fatalf("multi_account.js missing initUI IIFE or share UI")
	}

	recExp := httptest.NewRecorder()
	if !srv.ServeSuiteAsset(recExp, httptest.NewRequest(http.MethodGet, "/_suite/experiments.js", nil), ShareEntry{Scope: "full"}, true) || recExp.Code != http.StatusOK {
		t.Fatalf("expected /_suite/experiments.js 200")
	}
	if !strings.Contains(recExp.Body.String(), "root.__antigravitySuiteFeatures") {
		t.Fatalf("experiments.js missing suite_features_parts")
	}

	if nodePath, err := exec.LookPath("node"); err == nil {
		for name, code := range map[string]string{
			"share_ui":         js,
			"multi_account.js": recMA.Body.String(),
			"experiments.js":   recExp.Body.String(),
		} {
			cmd := exec.Command(nodePath, "-e", "new Function(require('fs').readFileSync(0,'utf8'))")
			cmd.Stdin = strings.NewReader(code)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("node JS syntax check failed for %s: %v\n%s", name, err, string(out))
			}
		}
	}

	// RateLimiter hard cap even when all buckets are locked
	rl := NewRateLimiter(4, 1, time.Minute, 10*time.Minute)
	for i := 0; i < 25; i++ {
		rl.RecordFailure("198.51.100." + strconv.Itoa(i+1))
	}
	if len(rl.buckets) > 4 {
		t.Fatalf("expected RateLimiter buckets hard-capped at 4, got %d", len(rl.buckets))
	}

	// handlerRoundTripper panic must not deadlock
	rt := handlerRoundTripper{h: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic("handler panic")
	})}
	done := make(chan struct{})
	go func() {
		defer func() { _ = recover(); close(done) }()
		// Note: panic occurs inside RoundTrip's goroutine; RoundTrip itself should unblock cleanly.
		resp, _ := rt.RoundTrip(httptest.NewRequest(http.MethodGet, "/api/test", nil))
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatalf("handlerRoundTripper deadlocked on handler panic")
	}
}

func TestV4HardeningS1S3S8S10S13Regressions(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))

	allowedCID := "11111111-2222-3333-4444-555555555555"
	otherCID := "99999999-8888-7777-6666-555555555555"

	upstreamHits := 0
	mockLS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{}`)
	}))
	defer mockLS.Close()
	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: false})
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "real-csrf"})
	srv.PutShare(ShareEntry{
		Token:       "chat-rw",
		CascadeID:   allowedCID,
		Scope:       "chat",
		Mode:        "interactive",
		Interactive: true,
	})

	gwChat := httptest.NewServer(srv.buildModeEngine("chat"))
	defer gwChat.Close()

	// S1: GET/HEAD ConnectRPC with non-empty body (even if body has allowedCID and ?message= has foreign_cid) MUST fail 400
	reqGetBody, _ := http.NewRequest(
		http.MethodGet,
		gwChat.URL+"/s/chat-rw/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory?message="+url.QueryEscape(`{"cascadeId":"`+otherCID+`"}`),
		strings.NewReader(`{"cascadeId":"`+allowedCID+`"}`),
	)
	resGetBody, err := http.DefaultClient.Do(reqGetBody)
	if err != nil {
		t.Fatalf("GET with body failed: %v", err)
	}
	_ = resGetBody.Body.Close()
	if resGetBody.StatusCode != http.StatusBadRequest {
		t.Fatalf("S1: expected 400 Bad Request for GET ConnectRPC with non-empty body, got %d", resGetBody.StatusCode)
	}

	reqHeadBody, _ := http.NewRequest(
		http.MethodHead,
		gwChat.URL+"/s/chat-rw/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory",
		strings.NewReader(`{"cascadeId":"`+allowedCID+`"}`),
	)
	resHeadBody, err := http.DefaultClient.Do(reqHeadBody)
	if err != nil {
		t.Fatalf("HEAD with body failed: %v", err)
	}
	_ = resHeadBody.Body.Close()
	if resHeadBody.StatusCode != http.StatusBadRequest {
		t.Fatalf("S1: expected 400 Bad Request for HEAD ConnectRPC with non-empty body, got %d", resHeadBody.StatusCode)
	}

	// S1: GET ConnectRPC with ?message=<foreign_cid> (no body) MUST fail 403 and never hit upstream
	resGetForeign, err := http.Get(gwChat.URL + "/s/chat-rw/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory?message=" + url.QueryEscape(`{"cascadeId":"`+otherCID+`"}`))
	if err != nil {
		t.Fatalf("GET foreign message failed: %v", err)
	}
	_ = resGetForeign.Body.Close()
	if resGetForeign.StatusCode != http.StatusForbidden {
		t.Fatalf("S1: expected 403 for GET ?message=<foreign_cid>, got %d", resGetForeign.StatusCode)
	}
	if upstreamHits != 0 {
		t.Fatalf("S1: expected 0 upstream hits on blocked GET requests, got %d", upstreamHits)
	}

	// S3: Spoofed Host: 127.0.0.1 or Host: <LANIP> MUST NOT bypass LANIP pinning
	lanEntry := ShareEntry{Token: "lan-pin", CascadeID: allowedCID, Scope: "chat", LANIP: "192.168.50.10"}
	for _, spoofHost := range []string{"127.0.0.1:42999", "192.168.50.10:42999"} {
		req := httptest.NewRequest(http.MethodGet, "/s/lan-pin", nil)
		req.Host = spoofHost
		req.RemoteAddr = "10.0.0.99:5555"
		req = req.WithContext(context.WithValue(req.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.ParseIP("10.0.0.5"), Port: 42999}))
		if isSocketAllowedForShare(lanEntry, req, Config{}) {
			t.Fatalf("S3: Host=%s bypassed LANIP pinning on local socket 10.0.0.5", spoofHost)
		}
		// Missing LocalAddrContextKey also fails closed
		reqNoLocal := httptest.NewRequest(http.MethodGet, "/s/lan-pin", nil)
		reqNoLocal.Host = spoofHost
		reqNoLocal.RemoteAddr = "10.0.0.99:5555"
		if isSocketAllowedForShare(lanEntry, reqNoLocal, Config{}) {
			t.Fatalf("S3: Host=%s bypassed LANIP pinning when LocalAddrContextKey missing", spoofHost)
		}
	}
	// Matching LocalAddrContextKey is allowed
	reqLANOK := httptest.NewRequest(http.MethodGet, "/s/lan-pin", nil)
	reqLANOK.Host = "192.168.50.10:42999"
	reqLANOK.RemoteAddr = "192.168.50.25:5555"
	reqLANOK = reqLANOK.WithContext(context.WithValue(reqLANOK.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.ParseIP("192.168.50.10"), Port: 42999}))
	if !isSocketAllowedForShare(lanEntry, reqLANOK, Config{}) {
		t.Fatalf("S3: expected matching LocalAddrContextKey 192.168.50.10 allowed")
	}
	// Proxy-forwarded external client on loopback socket with Host: 127.0.0.1 must fail closed
	reqProxiedSpoof := httptest.NewRequest(http.MethodGet, "/s/lan-pin", nil)
	reqProxiedSpoof.Host = "127.0.0.1:42999"
	reqProxiedSpoof.RemoteAddr = "127.0.0.1:5555"
	reqProxiedSpoof.Header.Set("X-Forwarded-For", "203.0.113.5")
	reqProxiedSpoof = reqProxiedSpoof.WithContext(context.WithValue(reqProxiedSpoof.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 42999}))
	if isSocketAllowedForShare(lanEntry, reqProxiedSpoof, Config{TrustProxy: true}) {
		t.Fatalf("S3: proxied external client bypassed LANIP pinning via Host: 127.0.0.1")
	}

	// S8: Blocked slash commands in SendUserCascadeMessage over ConnectRPC
	for _, cmd := range []string{"/switch 2", "   /switch user2@example.com", "\t/accounts", "/whoami", "hello\n  /whoami"} {
		body, _ := json.Marshal(map[string]any{
			"cascadeId": allowedCID,
			"items":     []map[string]any{{"text": cmd}},
		})
		resCmd, err := http.Post(gwChat.URL+"/s/chat-rw/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage", "application/json", strings.NewReader(string(body)))
		if err != nil {
			t.Fatalf("POST SendUserCascadeMessage failed: %v", err)
		}
		_ = resCmd.Body.Close()
		if resCmd.StatusCode != http.StatusForbidden {
			t.Fatalf("S8: expected 403 for guest slash command %q, got %d", cmd, resCmd.StatusCode)
		}
	}
	if upstreamHits != 0 {
		t.Fatalf("S8: expected blocked slash commands never forwarded to upstream, got %d hits", upstreamHits)
	}
	// Normal chat message containing non-command text is allowed
	okBody, _ := json.Marshal(map[string]any{"cascadeId": allowedCID, "items": []map[string]any{{"text": "check /switchboard docs"}}})
	resOKCmd, err := http.Post(gwChat.URL+"/s/chat-rw/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage", "application/json", strings.NewReader(string(okBody)))
	if err != nil {
		t.Fatalf("POST allowed SendUserCascadeMessage failed: %v", err)
	}
	_ = resOKCmd.Body.Close()
	if resOKCmd.StatusCode != http.StatusOK {
		t.Fatalf("S8: expected 200 for non-command text, got %d", resOKCmd.StatusCode)
	}

	// S10: Cross-origin POST /_auth/login rejected 403 BEFORE rate-limiter RecordFailure
	for i := 0; i < 8; i++ {
		form := url.Values{"token": {"chat-rw"}, "password": {"wrong"}}.Encode()
		reqCSRF, _ := http.NewRequest(http.MethodPost, gwChat.URL+"/_auth/login", strings.NewReader(form))
		reqCSRF.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if i%2 == 0 {
			reqCSRF.Header.Set("Origin", "https://evil.example")
		} else {
			reqCSRF.Header.Set("Sec-Fetch-Site", "cross-site")
		}
		resCSRF, err := http.DefaultClient.Do(reqCSRF)
		if err != nil {
			t.Fatalf("cross-origin login POST failed: %v", err)
		}
		_ = resCSRF.Body.Close()
		if resCSRF.StatusCode != http.StatusForbidden {
			t.Fatalf("S10: expected 403 for cross-origin POST /_auth/login, got %d", resCSRF.StatusCode)
		}
	}
	if srv.limiter.IsBlocked("127.0.0.1") {
		t.Fatalf("S10: cross-origin POST /_auth/login must not burn rate limiter for 127.0.0.1")
	}

	// S13a: chat listener rejects full-scope token (both /s/<full> and guest cookie)
	fullSh, err := srv.CreateShare(CreateShareInput{
		Scope:      "full",
		AllowShare: true,
		Password:   "full-pw-123",
	})
	if err != nil {
		t.Fatalf("CreateShare full failed: %v", err)
	}
	resFullOnChat, err := http.Get(gwChat.URL + "/s/" + fullSh.Token)
	if err != nil {
		t.Fatalf("GET full token on chat listener failed: %v", err)
	}
	_ = resFullOnChat.Body.Close()
	if resFullOnChat.StatusCode != http.StatusForbidden {
		t.Fatalf("S13: expected 403 for full token on chat listener, got %d", resFullOnChat.StatusCode)
	}
	fullSID := srv.IssueBoundedGuestSession(fullSh.Token, "127.0.0.1", "TestUA/1.0")
	reqCookieOnChat, _ := http.NewRequest(http.MethodGet, gwChat.URL+"/api/share/list", nil)
	reqCookieOnChat.Header.Set("User-Agent", "TestUA/1.0")
	reqCookieOnChat.AddCookie(&http.Cookie{Name: guestSessionCookieName, Value: fullSh.Token + ":" + fullSID})
	resCookieOnChat, err := http.DefaultClient.Do(reqCookieOnChat)
	if err != nil {
		t.Fatalf("cookie on chat listener failed: %v", err)
	}
	_ = resCookieOnChat.Body.Close()
	if resCookieOnChat.StatusCode != http.StatusForbidden {
		t.Fatalf("S13: expected 403 for full-scope cookie on chat listener, got %d", resCookieOnChat.StatusCode)
	}

	// S13b: scrypt share password hashing + legacy SHA-256 compat
	h1 := hashSharePassword("share-secret-pw")
	h2 := hashSharePassword("share-secret-pw")
	if !strings.HasPrefix(h1, "scrypt$") || h1 == h2 {
		t.Fatalf("S13: expected distinct salted scrypt$ hashes, got %q and %q", h1, h2)
	}
	if !verifySharePasswordHash("share-secret-pw", h1) || verifySharePasswordHash("wrong-pw", h1) {
		t.Fatalf("S13: scrypt verifySharePasswordHash failed")
	}
	legacyHash := hashSharePasswordLegacy("legacy-pw-99")
	if !verifySharePasswordHash("legacy-pw-99", legacyHash) || verifySharePasswordHash("wrong-pw", legacyHash) {
		t.Fatalf("S13: legacy SHA-256 backwards compatibility failed")
	}

	// S13c: /api/share/history and /api/share/list history scoped to entry.Token only
	otherChatSh, err := srv.CreateShare(CreateShareInput{
		Scope:       "chat",
		CascadeID:   otherCID,
		Title:       "SiblingSecretTitle",
		Interactive: false,
	})
	if err != nil {
		t.Fatalf("CreateShare sibling failed: %v", err)
	}
	srv.mu.Lock()
	srv.recordHistoryUnlocked(ShareHistoryEvent{
		TS:         time.Now().UnixMilli(),
		Type:       "connected",
		TargetType: "server",
		Scope:      "server",
		Username:   "admin-secret-user",
		IP:         "198.51.100.77",
		Details:    "Server login succeeded",
	})
	srv.mu.Unlock()

	srv.SetLocalRouter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/share/history") {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "history": srv.History(200)})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	}), "internal-tok")

	gwFull := httptest.NewServer(srv.buildModeEngine("full"))
	defer gwFull.Close()

	jarFull, _ := cookiejar.New(nil)
	cliFull := &http.Client{Jar: jarFull}
	loginForm := url.Values{"token": {fullSh.Token}, "password": {"full-pw-123"}}.Encode()
	loginReq, _ := http.NewRequest(http.MethodPost, gwFull.URL+"/_auth/login", strings.NewReader(loginForm))
	loginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	loginRes, err := cliFull.Do(loginReq)
	if err != nil {
		t.Fatalf("full share login failed: %v", err)
	}
	_ = loginRes.Body.Close()

	resHist, err := cliFull.Get(gwFull.URL + "/api/share/history")
	if err != nil {
		t.Fatalf("GET /api/share/history failed: %v", err)
	}
	histRaw, _ := io.ReadAll(resHist.Body)
	_ = resHist.Body.Close()
	if resHist.StatusCode != http.StatusOK {
		t.Fatalf("S13: expected 200 on scoped /api/share/history, got %d", resHist.StatusCode)
	}
	var histDoc struct {
		OK      bool                `json:"ok"`
		History []ShareHistoryEvent `json:"history"`
	}
	if err := json.Unmarshal(histRaw, &histDoc); err != nil {
		t.Fatalf("unmarshal history failed: %v (%s)", err, histRaw)
	}
	if len(histDoc.History) != 1 || histDoc.History[0].TokenHint != fullSh.TokenHint {
		t.Fatalf("S13: expected exactly 1 history entry for fullSh (%s), got %+v", fullSh.TokenHint, histDoc.History)
	}
	histStr := string(histRaw)
	if strings.Contains(histStr, "admin-secret-user") || strings.Contains(histStr, "198.51.100.77") ||
		strings.Contains(histStr, "SiblingSecretTitle") || strings.Contains(histStr, otherChatSh.TokenHint) {
		t.Fatalf("S13: /api/share/history leaked host/server/sibling data: %s", histStr)
	}

	// Verify /api/share/list also scopes history
	resList, err := cliFull.Get(gwFull.URL + "/api/share/list")
	if err != nil {
		t.Fatalf("GET /api/share/list failed: %v", err)
	}
	listRaw, _ := io.ReadAll(resList.Body)
	_ = resList.Body.Close()
	var listDoc struct {
		OK      bool                `json:"ok"`
		History []ShareHistoryEvent `json:"history"`
	}
	if err := json.Unmarshal(listRaw, &listDoc); err != nil {
		t.Fatalf("unmarshal /api/share/list failed: %v (%s)", err, listRaw)
	}
	if len(listDoc.History) != 1 || listDoc.History[0].TokenHint != fullSh.TokenHint {
		t.Fatalf("S13: expected /api/share/list history scoped to %s, got %+v", fullSh.TokenHint, listDoc.History)
	}
	if len(srv.History(200)) < 3 {
		t.Fatalf("S13: expected admin srv.History(200) to retain all events")
	}
}

func TestV240ShareGWFirewallRPCConnectJSONSchemeRetryAndDiscovery(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))

	// 1. discoverLSAuthFallback reads v2.40.0 ~/.gemini/antigravity/daemon/hub_*.json with PID liveness check.
	daemonDir := filepath.Join(tmp, ".gemini", "antigravity", "daemon")
	if err := os.MkdirAll(daemonDir, 0o700); err != nil {
		t.Fatal(err)
	}
	deadHub := filepath.Join(daemonDir, "hub_dead.json")
	if err := os.WriteFile(deadHub, []byte(`{"port":41111,"csrfToken":"dead-tok","pid":99999999}`), 0o600); err != nil {
		t.Fatal(err)
	}
	liveHub := filepath.Join(daemonDir, "hub_live.json")
	if err := os.WriteFile(liveHub, []byte(`{"httpsPort":42222,"csrfToken":"live-hub-csrf","pid":`+strconv.Itoa(os.Getpid())+`}`), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	_ = os.Chtimes(deadHub, now, now)
	_ = os.Chtimes(liveHub, now.Add(-time.Second), now.Add(-time.Second))
	gotAuth := discoverLSAuthFallback()
	if gotAuth.Port != 42222 || gotAuth.CSRFToken != "live-hub-csrf" || gotAuth.PID != os.Getpid() {
		t.Fatalf("expected live hub_*.json discovery skipping dead PID, got %+v", gotAuth)
	}

	// 2. v2.40.0 RPC firewall: removed non-existent methods default-denied, new safe reads allowed, new blocked methods denied.
	allowedCID := "11111111-2222-3333-4444-555555555555"
	otherCID := "99999999-8888-7777-6666-555555555555"
	entryRW := ShareEntry{Token: "v240-rw", CascadeID: allowedCID, Scope: "chat", Mode: "interactive", Interactive: true}

	for _, removed := range []string{"GetExperiments", "ListExperiments", "GetFeatureFlags", "GetClientSettings", "GetUserPreferences"} {
		d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/"+removed, []byte(`{}`), &entryRW)
		if d.Allowed || !strings.HasPrefix(d.Reason, "unlisted_method:") {
			t.Fatalf("expected removed method %s unlisted/denied, got %+v", removed, d)
		}
	}
	for _, blocked := range []string{
		"AuthLogout", "UpdatePermissionSettings", "UpdateCustomizationPathsFile",
		"SetGeminiApiKey", "SaveRemoteUserCredential", "DeleteRemoteUserCredential",
		"GetRemotePluginAccessToken", "ClearNativeMemories", "DeleteNativeMemory",
		"PutNativeMemory", "SetDefaultRemotePlugin", "SetProjectArchived",
		"LaunchMcpApp", "DownloadBuildWithGooglePlugin", "RenewTriggerCredentials",
		"CopyBuiltinWorkflowToWorkspace", "UploadAgentRemoteSessionAttachment",
		"AppendAgentRemoteSessionMessage", "CancelAgentRemoteSessionMessage", "UpdateAgentRemoteSession",
	} {
		d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/"+blocked, []byte(`{"cascadeId":"`+allowedCID+`"}`), &entryRW)
		if d.Allowed || !strings.HasPrefix(d.Reason, "blocked_method:") {
			t.Fatalf("expected blocked method %s denied, got %+v", blocked, d)
		}
	}
	for _, safeRead := range []string{
		"GetUserQuotaSummary", "StreamModelResponse", "ListAgentSidecars", "GetAgent",
		"ListAgentParticipants", "GetAgentRemoteSession", "GetAgentRemoteSessionPresence",
		"GetAgentRemoteSessionUnreadStates", "WatchAgentRemoteSession", "LoadSharedTrajectory",
	} {
		d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/"+safeRead, []byte(`{"cascadeId":"`+allowedCID+`"}`), &entryRW)
		if !d.Allowed {
			t.Fatalf("expected v2.40.0 safe read %s allowed, got %+v", safeRead, d)
		}
	}
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/StreamModelResponse", []byte(`{"cascadeId":"`+otherCID+`"}`), &entryRW); d.Allowed {
		t.Fatalf("expected StreamModelResponse with foreign UUID blocked, got %+v", d)
	}

	// 3. Connect+JSON 5-byte envelope filtering, binary protobuf fail-closed, and concurrent HTTP->HTTPS retry.
	wrapConnectFrame := func(flags byte, payload []byte) []byte {
		var buf bytes.Buffer
		var hdr [5]byte
		hdr[0] = flags
		binary.BigEndian.PutUint32(hdr[1:5], uint32(len(payload)))
		buf.Write(hdr[:])
		buf.Write(payload)
		return buf.Bytes()
	}

	tlsLS := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/GetAllCascadeTrajectories"):
			ct := r.Header.Get("X-Test-Mode")
			if ct == "proto" {
				w.Header().Set("Content-Type", "application/connect+proto")
				_, _ = w.Write([]byte{0, 0, 0, 0, 4, 0x0a, 0x02, 'h', 'i'})
				return
			}
			w.Header().Set("Content-Type", "application/connect+json")
			dataJSON, _ := json.Marshal(map[string]any{
				"trajectorySummaries": map[string]any{
					allowedCID: map[string]any{"summary": "kept"},
					otherCID:   map[string]any{"summary": "secret"},
				},
			})
			_, _ = w.Write(wrapConnectFrame(0x00, dataJSON))
			_, _ = w.Write(wrapConnectFrame(0x02, []byte(`{}`)))
		case strings.HasSuffix(r.URL.Path, "/JetboxSubscribeToSummaries"):
			w.Header().Set("Content-Type", "application/connect+json")
			sumJSON, _ := json.Marshal(map[string]any{
				"workspaces": []string{"/home/victim/secret"},
				"sessions":   []map[string]any{{"sessionId": allowedCID}, {"sessionId": otherCID}},
			})
			_, _ = w.Write(wrapConnectFrame(0x00, sumJSON))
			_, _ = w.Write(wrapConnectFrame(0x02, []byte(`{}`)))
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}
	}))
	defer tlsLS.Close()
	tu, _ := url.Parse(tlsLS.URL)
	tlsPort, _ := strconv.Atoi(tu.Port())

	// Seed cache with "http" so ErrorHandler must retry "https" across concurrent requests.
	setLSSchemeCached(tlsPort, "http")
	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: false})
	srv.RegisterLS(LSAuthInfo{Port: tlsPort, CSRFToken: "tls-csrf"})
	srv.PutShare(ShareEntry{Token: "tls-chat", CascadeID: allowedCID, Scope: "chat", Mode: "readonly", AllowFiles: false})
	gw := httptest.NewServer(srv.buildModeEngine("chat"))
	defer gw.Close()

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := http.Post(gw.URL+"/s/tls-chat/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories", "application/json", strings.NewReader(`{}`))
			if err != nil {
				t.Errorf("concurrent connect+json post failed: %v", err)
				return
			}
			body, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK || !bytes.Contains(body, []byte(allowedCID)) || bytes.Contains(body, []byte(otherCID)) {
				t.Errorf("unexpected connect+json filtered response code=%d body=%q", res.StatusCode, string(body))
			}
		}()
	}
	wg.Wait()

	// JetboxSubscribeToSummaries connect+json strips workspaces and foreign sessionId.
	resSum, err := http.Post(gw.URL+"/s/tls-chat/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("summaries connect+json post failed: %v", err)
	}
	sumBody, _ := io.ReadAll(resSum.Body)
	_ = resSum.Body.Close()
	if resSum.StatusCode != http.StatusOK || bytes.Contains(sumBody, []byte("victim")) || bytes.Contains(sumBody, []byte(otherCID)) || !bytes.Contains(sumBody, []byte(allowedCID)) {
		t.Fatalf("unexpected connect+json summary response code=%d body=%q", resSum.StatusCode, string(sumBody))
	}

	// Binary protobuf response MUST fail closed to empty body.
	reqProto, _ := http.NewRequest(http.MethodPost, gw.URL+"/s/tls-chat/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories", strings.NewReader(`{}`))
	reqProto.Header.Set("Content-Type", "application/json")
	reqProto.Header.Set("X-Test-Mode", "proto")
	resProto, err := http.DefaultClient.Do(reqProto)
	if err != nil {
		t.Fatalf("proto post failed: %v", err)
	}
	protoBody, _ := io.ReadAll(resProto.Body)
	_ = resProto.Body.Close()
	if resProto.StatusCode != http.StatusOK || len(protoBody) != 0 {
		t.Fatalf("expected fail-closed empty body for binary proto, got code=%d len=%d", resProto.StatusCode, len(protoBody))
	}
	if bad := filterConnectJSONFrames([]byte{0x01, 0, 0, 0, 2, '{', '}'}, func(b []byte) []byte { return b }); len(bad) != 0 {
		t.Fatalf("expected compressed connect frame rejected fail-closed")
	}
}
