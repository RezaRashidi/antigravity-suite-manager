package sharegw

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestServerModeStealthNginxSessionHashAndTurboAccess(t *testing.T) {
	isolateShareTestEnv(t)

	srv := NewServer(DefaultConfig())
	if !srv.cfg.TrustProxy || srv.cfg.BindIP != "127.0.0.1" {
		t.Fatalf("expected Nginx-ready defaults (TrustProxy=true, BindIP=127.0.0.1), got %+v", srv.cfg)
	}

	srv.SetLocalRouter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"path":"`+r.URL.Path+`"}`)
	}), "internal-gw-tok")

	en := true
	pw := "InitialStrongPass!99"
	dom := "portal.example.org"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Enabled:  &en,
		Password: &pw,
		Domain:   &dom,
	}); err != nil {
		t.Fatalf("UpdateServerConfig failed: %v", err)
	}
	if srv.cfg.AllowShare {
		t.Fatalf("enabling Server Mode must not force AllowShare=true")
	}

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer gw.Close()

	// 1. Stealth login page & minimal /healthz contain zero Antigravity/Share fingerprints
	hzRes, err := http.Get(gw.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz failed: %v", err)
	}
	hzBody, _ := io.ReadAll(hzRes.Body)
	_ = hzRes.Body.Close()
	if strings.Contains(string(hzBody), "scope") || strings.Contains(strings.ToLower(string(hzBody)), "antigravity") {
		t.Fatalf("server /healthz leaked fingerprint: %s", string(hzBody))
	}

	loginGetReq, _ := http.NewRequest(http.MethodGet, gw.URL+"/_auth/login", nil)
	loginGetReq.Header.Set("X-Forwarded-Proto", "https")
	loginGetRes, err := http.DefaultClient.Do(loginGetReq)
	if err != nil {
		t.Fatalf("GET /_auth/login failed: %v", err)
	}
	loginHTMLBytes, _ := io.ReadAll(loginGetRes.Body)
	_ = loginGetRes.Body.Close()
	loginHTML := strings.ToLower(string(loginHTMLBytes))
	for _, leak := range []string{"antigravity", "share", "unlock", "agy"} {
		if strings.Contains(loginHTML, leak) {
			t.Fatalf("stealth login page leaked %q: %s", leak, string(loginHTMLBytes))
		}
	}
	if loginGetRes.Header.Get("Strict-Transport-Security") == "" {
		t.Fatalf("expected HSTS header on HTTPS login page")
	}

	// 2. Share routes (/s/*) are isolated off Server Mode listener
	srv.PutShare(ShareEntry{Token: "share-tok-isolated", CascadeID: "11111111-2222-3333-4444-555555555555", Scope: "chat"})
	sRes, err := http.Get(gw.URL + "/s/share-tok-isolated")
	if err != nil {
		t.Fatalf("GET /s/... on server port failed: %v", err)
	}
	_ = sRes.Body.Close()
	if sRes.StatusCode != http.StatusUnauthorized && sRes.StatusCode != http.StatusSeeOther {
		t.Fatalf("expected /s/* blocked behind server auth on server listener, got %d", sRes.StatusCode)
	}

	// 3. Login stores hashed session ID on disk (never raw cookie value) and sets Secure flag over X-Forwarded-Proto=https
	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar}
	form := url.Values{"username": {"admin"}, "password": {pw}}.Encode()
	loginReq, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(form))
	loginReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	loginReq.Header.Set("X-Forwarded-Proto", "https")
	loginReq.Header.Set("User-Agent", "SrvAdmin/1.0")
	loginRes, err := cli.Do(loginReq)
	if err != nil {
		t.Fatalf("POST /_auth/login failed: %v", err)
	}
	_ = loginRes.Body.Close()

	gwURL, _ := url.Parse(gw.URL)
	var rawSID string
	for _, ck := range jar.Cookies(gwURL) {
		if ck.Name == serverSessionCookieName {
			rawSID = ck.Value
		}
	}
	if rawSID == "" {
		t.Fatalf("expected %s cookie set on login", serverSessionCookieName)
	}
	diskRaw, err := os.ReadFile(sharesFilePath())
	if err != nil {
		t.Fatalf("read shares.json failed: %v", err)
	}
	if strings.Contains(string(diskRaw), rawSID) {
		t.Fatalf("shares.json must NOT store plaintext server session ID")
	}
	if !strings.Contains(string(diskRaw), hashServerSessionID(rawSID)) {
		t.Fatalf("shares.json missing hashed server session ID")
	}

	// Reloading from disk preserves hashed session validity
	srv2 := NewServer(DefaultConfig())
	if err := srv2.LoadFromDisk(); err != nil {
		t.Fatalf("LoadFromDisk failed: %v", err)
	}
	if !srv2.VerifyServerCookie(rawSID) {
		t.Fatalf("expected reloaded server to validate raw cookie against hashed store")
	}

	// 4. Server Mode HTML injection + /_suite/auto_updater.js + /api/turbo/* + /api/updater/* access
	inj := buildGuestHTMLInjection(nil, true, true, "boot-tok-123")
	for _, tag := range []string{"/_suite/multi_account.js", "/_suite/experiments.js", "/_suite/auto_updater.js", "/_suite/rtl.js"} {
		if !strings.Contains(inj, tag) {
			t.Fatalf("Server Mode HTML injection missing %s", tag)
		}
	}
	autoRes, err := cli.Get(gw.URL + "/_suite/auto_updater.js")
	if err != nil {
		t.Fatalf("GET /_suite/auto_updater.js failed: %v", err)
	}
	autoBody, _ := io.ReadAll(autoRes.Body)
	_ = autoRes.Body.Close()
	if autoRes.StatusCode != http.StatusOK || !strings.Contains(string(autoBody), "__antigravityOpenUpdaterModal") {
		t.Fatalf("expected /_suite/auto_updater.js 200 with Turbo modal, got code=%d", autoRes.StatusCode)
	}
	if nodePath, err := exec.LookPath("node"); err == nil {
		cmd := exec.Command(nodePath, "-e", "new Function(require('fs').readFileSync(0,'utf8'))")
		cmd.Stdin = strings.NewReader(string(autoBody))
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("node syntax check failed for /_suite/auto_updater.js: %v\n%s", err, string(out))
		}
	}

	for _, p := range []string{"/api/turbo/state", "/api/turbo/self-update", "/api/turbo/self-update?status=1", "/api/updater/check", "/api/share/server/config"} {
		res, err := cli.Get(gw.URL + p)
		if err != nil {
			t.Fatalf("GET %s failed: %v", p, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for Server Mode %s, got %d", p, res.StatusCode)
		}
	}

	// Server Mode must also allow POST /api/turbo/daemon-restart & POST /api/turbo/self-update (ANTIGRAVITY_TEST=1 dry-run)
	for _, p := range []string{"/api/turbo/self-update", "/api/turbo/daemon-restart"} {
		req, _ := http.NewRequest(http.MethodPost, gw.URL+p, strings.NewReader("{}"))
		req.Header.Set("Content-Type", "application/json")
		res, err := cli.Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", p, err)
		}
		_ = res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 for Server Mode POST %s, got %d", p, res.StatusCode)
		}
	}

	// Guest Full Share must STILL be denied /_suite/auto_updater.js and /api/turbo/self-update + /api/turbo/daemon-restart
	fullEntry := ShareEntry{Token: "full-only", Scope: "full", AllowShare: true}
	for _, p := range []string{"/api/turbo/self-update", "/api/turbo/daemon-restart"} {
		rrGuest := httptest.NewRecorder()
		if handled := srv.tryHandleGatewayAPI(rrGuest, httptest.NewRequest(http.MethodPost, p, strings.NewReader("{}")), p, fullEntry, false); !handled {
			t.Fatalf("expected %s to be handled (and rejected) for guest session", p)
		}
		if rrGuest.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for guest POST %s, got %d", p, rrGuest.Code)
		}
	}
	rrSuite := httptest.NewRecorder()
	srv.ServeSuiteAsset(rrSuite, httptest.NewRequest(http.MethodGet, "/_suite/auto_updater.js", nil), fullEntry, false)
	if rrSuite.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for /_suite/auto_updater.js on guest full share, got %d", rrSuite.Code)
	}

	// 5. Remote UpdateServerConfigWithAuth rejects password change without currentPassword and revokes sessions when updated
	newPW := "RotatedStrongPass!2026"
	if _, _, err := srv.UpdateServerConfigWithAuth(ServerUpdateInput{Password: &newPW}, true); err == nil {
		t.Fatalf("expected remote password change without currentPassword to fail")
	}
	if _, _, err := srv.UpdateServerConfigWithAuth(ServerUpdateInput{Password: &newPW, CurrentPassword: pw}, true); err != nil {
		t.Fatalf("expected remote password change with currentPassword to succeed: %v", err)
	}
	if srv.VerifyServerCookie(rawSID) {
		t.Fatalf("expected old server session revoked immediately on password change")
	}
}

func TestLockFirstDeviceBlocksSecondLoginAndEmptyWSUA(t *testing.T) {
	isolateShareTestEnv(t)

	srv := NewServer(DefaultConfig())
	en, lock := true, true
	pw := "LockedDevicePass!123"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{Enabled: &en, LockFirstDevice: &lock, Password: &pw}); err != nil {
		t.Fatalf("UpdateServerConfig failed: %v", err)
	}

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer gw.Close()

	// First device logs in
	form := url.Values{"username": {"admin"}, "password": {pw}}.Encode()
	req1, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(form))
	req1.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req1.Header.Set("User-Agent", "OwnerBrowser/1.0")
	req1.Header.Set("X-Forwarded-For", "198.51.100.10")
	res1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("first login failed: %v", err)
	}
	_ = res1.Body.Close()

	// Second device from different IP is blocked with 403 while first session is live
	req2, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(form))
	req2.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req2.Header.Set("User-Agent", "SecondBrowser/2.0")
	req2.Header.Set("X-Forwarded-For", "203.0.113.55")
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("second login failed: %v", err)
	}
	_ = res2.Body.Close()
	if res2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for second device login under LockFirstDevice, got %d", res2.StatusCode)
	}

	// WebSocket device lock must reject empty User-Agent when boundUAHash is non-empty
	if matchesDeviceLock("198.51.100.10", hashUserAgent("OwnerBrowser/1.0"), "198.51.100.10", "", true) {
		t.Fatalf("expected empty User-Agent on WebSocket rejected by device lock")
	}
}

func TestServerModeExperimentsBundleETagGzipAndSyntax(t *testing.T) {
	isolateShareTestEnv(t)
	suiteAssetCacheMu.Lock()
	suiteAssetCache = map[string]cachedSuiteAsset{}
	suiteAssetCacheMu.Unlock()

	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.WriteFile(filepath.Join(cfgDir, "experiments.json"), []byte(`{"flags":{"test-flag":true},"config":{"thinkingStallTimeoutSec":90}}`), 0o600)

	srv := NewServer(DefaultConfig())
	srv.cfg.Enabled = true
	entry := ShareEntry{Scope: "full", AllowShare: true}

	// Uncompressed fetch + ETag capture
	rr := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/_suite/experiments.js", nil)
	if !srv.ServeSuiteAsset(rr, req, entry, true) {
		t.Fatalf("expected ServeSuiteAsset to handle /_suite/experiments.js")
	}
	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rr.Code)
	}
	etag := rr.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag header on /_suite/experiments.js")
	}
	body := rr.Body.String()
	for _, want := range []string{"__antigravityMountAppExperiments", "__antigravityMountChatTools", "__antigravityMountContextCost", `"thinkingStallTimeoutSec":90`, `"test-flag":true`} {
		if !strings.Contains(body, want) {
			t.Fatalf("/_suite/experiments.js missing %q", want)
		}
	}
	if nodePath, err := exec.LookPath("node"); err == nil {
		cmd := exec.Command(nodePath, "-e", "new Function(require('fs').readFileSync(0,'utf8'))")
		cmd.Stdin = strings.NewReader(body)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("node syntax check failed for /_suite/experiments.js: %v\n%s", err, string(out))
		}
	}

	// Conditional 304 Not Modified
	rr304 := httptest.NewRecorder()
	req304 := httptest.NewRequest(http.MethodGet, "/_suite/experiments.js", nil)
	req304.Header.Set("If-None-Match", etag)
	if !srv.ServeSuiteAsset(rr304, req304, entry, true) || rr304.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified with matching ETag, got code=%d", rr304.Code)
	}

	// Gzip compressed response
	rrGz := httptest.NewRecorder()
	reqGz := httptest.NewRequest(http.MethodGet, "/_suite/experiments.js", nil)
	reqGz.Header.Set("Accept-Encoding", "gzip")
	if !srv.ServeSuiteAsset(rrGz, reqGz, entry, true) || rrGz.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip Content-Encoding on /_suite/experiments.js")
	}
	gr, err := gzip.NewReader(bytes.NewReader(rrGz.Body.Bytes()))
	if err != nil {
		t.Fatalf("gzip reader failed: %v", err)
	}
	defer func() { _ = gr.Close() }()
	unzipped, err := io.ReadAll(gr)
	if err != nil || string(unzipped) != body {
		t.Fatalf("gzipped payload mismatch (err=%v)", err)
	}
}

func TestServerModeLoginScopeHashScrubLargeStreamAndWSLimits(t *testing.T) {
	isolateShareTestEnv(t)

	srv := NewServer(DefaultConfig())
	en := true
	pw := "StrongPass!Scope99"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{Enabled: &en, Password: &pw}); err != nil {
		t.Fatalf("UpdateServerConfig failed: %v", err)
	}
	srv.PutShare(ShareEntry{Token: "guest-share-tok-1", CascadeID: "11111111-2222-3333-4444-555555555555", Scope: "full"})

	// 1. Scoped server login ignores ?token= guest share token
	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer gw.Close()
	noRedirCli := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := noRedirCli.Get(gw.URL + "/_auth/login?token=guest-share-tok-1")
	if err != nil {
		t.Fatalf("GET /_auth/login?token=... failed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected server login page (200) ignoring ?token=, got %d", res.StatusCode)
	}
	for _, ck := range res.Cookies() {
		if ck.Name == guestSessionCookieName {
			t.Fatalf("server login must never issue guest session cookie from ?token=")
		}
	}

	// 2. Boot token JS clears #t= once stored and waits for document.readyState === 'complete' before fallback scrub
	inj := buildGuestHTMLInjection(nil, true, true, "csrf-scrub-test")
	if !strings.Contains(inj, "_scrubTimer") || !strings.Contains(inj, "history.replaceState") || !strings.Contains(inj, "document.readyState === 'complete'") {
		t.Fatalf("expected #t= hash scrub script with readyState guard in Server Mode injection")
	}

	// 3. Large >16MB POST streams in Server Mode without 413
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, strconv.FormatInt(n, 10))
	}))
	defer upstream.Close()
	uUp, _ := url.Parse(upstream.URL)
	upPort, _ := strconv.Atoi(uUp.Port())
	srv.RegisterLS(LSAuthInfo{Port: upPort, CSRFToken: "ls-csrf"})

	bigLen := int(maxRPCBodyBytes) + 1024*1024 // 17 MiB > 16 MiB
	bigReq := httptest.NewRequest(http.MethodPost, "/api/upload", bytes.NewReader(make([]byte, bigLen)))
	bigRR := httptest.NewRecorder()
	srv.proxyToLSWithShare(bigRR, bigReq, LSAuthInfo{Port: upPort, CSRFToken: "ls-csrf"}, nil)
	if bigRR.Code != http.StatusOK || strings.TrimSpace(bigRR.Body.String()) != strconv.Itoa(bigLen) {
		t.Fatalf("expected 17MiB Server Mode POST streamed (200, len=%d), got code=%d body=%q", bigLen, bigRR.Code, bigRR.Body.String())
	}

	// 4. WebSocket connection limit returns 429 when session cap exceeded
	srv.mu.Lock()
	for i := 0; i < maxServerWSPerSession; i++ {
		srv.liveConns[&websocket.Conn{}] = &liveWSConn{isServer: true, sessionID: "sid-cap-1"}
	}
	srv.mu.Unlock()
	if srv.canAcceptServerWS("sid-cap-1", maxServerWSPerSession, maxServerWSConns) {
		t.Fatalf("expected canAcceptServerWS=false once per-session limit reached")
	}
	wsRR := httptest.NewRecorder()
	wsReq := httptest.NewRequest(http.MethodGet, "https://"+uUp.Host+"/connect-websocket", nil)
	wsReq.Host = uUp.Host
	wsReq.Header.Set("Origin", "https://"+uUp.Host)
	srv.serveServerWebSocket(wsRR, wsReq, "sid-cap-1", srv.cfg)
	if wsRR.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on WS limit exceeded, got %d", wsRR.Code)
	}
}

func TestServerModeLoginSameOriginBehindReverseProxyVariants(t *testing.T) {
	isolateShareTestEnv(t)

	srv := NewServer(DefaultConfig())
	en := true
	pw := "ProxyOriginPass!42"
	dom := "portal.example.org"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Enabled:  &en,
		Password: &pw,
		Domain:   &dom,
	}); err != nil {
		t.Fatalf("UpdateServerConfig failed: %v", err)
	}

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer gw.Close()

	noRedir := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	doLogin := func(host, origin, xfp, xfh, sfs string) int {
		form := url.Values{"username": {"admin"}, "password": {pw}}.Encode()
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(form))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if host != "" {
			req.Host = host
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if xfp != "" {
			req.Header.Set("X-Forwarded-Proto", xfp)
		}
		if xfh != "" {
			req.Header.Set("X-Forwarded-Host", xfh)
		}
		if sfs != "" {
			req.Header.Set("Sec-Fetch-Site", sfs)
		}
		res, err := noRedir.Do(req)
		if err != nil {
			t.Fatalf("POST /_auth/login failed: %v", err)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}

	// 1. Plain HTTP access when Domain is configured must succeed
	if code := doLogin("portal.example.org", "http://portal.example.org", "", "", "same-origin"); code != http.StatusSeeOther {
		t.Fatalf("expected HTTP same-origin login to succeed even with Domain configured, got %d", code)
	}
	// 2. HTTPS client behind proxy that omitted X-Forwarded-Proto or forwarded http
	if code := doLogin("portal.example.org", "https://portal.example.org", "http", "", "same-origin"); code != http.StatusSeeOther {
		t.Fatalf("expected HTTPS same-origin login behind Flexible SSL / missing XFP to succeed, got %d", code)
	}
	// 3. Default port in Host/X-Forwarded-Host (:443) vs browser Origin without :443
	if code := doLogin("portal.example.org:443", "https://portal.example.org", "https", "", "same-origin"); code != http.StatusSeeOther {
		t.Fatalf("expected login with :443 Host to match HTTPS Origin, got %d", code)
	}
	// 4. Reverse proxy without Host=$host but with X-Forwarded-Host even on non-domain host
	if code := doLogin("127.0.0.1:43001", "https://alt.example.org", "https", "alt.example.org", "same-origin"); code != http.StatusSeeOther {
		t.Fatalf("expected login with matching X-Forwarded-Host to succeed, got %d", code)
	}
	// 5. Downgrade CSRF (http Origin onto confirmed https proxy) and cross-site must still fail 403
	if code := doLogin("portal.example.org", "http://portal.example.org", "https", "", "same-origin"); code != http.StatusForbidden {
		t.Fatalf("expected HTTP Origin onto HTTPS proxy rejected 403, got %d", code)
	}
	if code := doLogin("portal.example.org", "https://evil.example.org", "https", "", "cross-site"); code != http.StatusForbidden {
		t.Fatalf("expected cross-site Origin rejected 403, got %d", code)
	}

	// 6. GET /_auth/login emits Referrer-Policy: same-origin + _csrf cookie/field, allowing Origin: null with valid _csrf while blocking forged Origin: null
	getRes, err := noRedir.Get(gw.URL + "/_auth/login")
	if err != nil {
		t.Fatalf("GET /_auth/login failed: %v", err)
	}
	getBytes, _ := io.ReadAll(getRes.Body)
	_ = getRes.Body.Close()
	if rp := getRes.Header.Get("Referrer-Policy"); rp != "same-origin" {
		t.Fatalf("expected Referrer-Policy=same-origin on login page, got %q", rp)
	}
	var csrfCookie *http.Cookie
	for _, c := range getRes.Cookies() {
		if c.Name == loginCSRFCookieName {
			csrfCookie = c
		}
	}
	if csrfCookie == nil || csrfCookie.Value == "" {
		t.Fatalf("expected %s cookie on GET /_auth/login", loginCSRFCookieName)
	}
	_, afterMarker, okMarker := strings.Cut(string(getBytes), `name="_csrf" value="`)
	csrfVal, _, okQuote := strings.Cut(afterMarker, `"`)
	if !okMarker || !okQuote || csrfVal != csrfCookie.Value {
		t.Fatalf("expected matching hidden _csrf field in login form")
	}

	postNullCSRF := func(includeCookie bool, csrfField, sfs string) int {
		form := url.Values{"username": {"admin"}, "password": {pw}, "_csrf": {csrfField}}.Encode()
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(form))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.Header.Set("Origin", "null")
		if sfs != "" {
			req.Header.Set("Sec-Fetch-Site", sfs)
		}
		if includeCookie {
			req.AddCookie(csrfCookie)
		}
		res, pErr := noRedir.Do(req)
		if pErr != nil {
			t.Fatalf("POST Origin:null failed: %v", pErr)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}
	if code := postNullCSRF(true, csrfVal, "same-origin"); code != http.StatusSeeOther {
		t.Fatalf("expected Origin: null with valid _csrf cookie+field to succeed (303), got %d", code)
	}
	if code := postNullCSRF(false, csrfVal, "same-origin"); code != http.StatusForbidden {
		t.Fatalf("expected Origin: null without _csrf cookie rejected 403, got %d", code)
	}
	if code := postNullCSRF(true, "forged-token", "same-origin"); code != http.StatusForbidden {
		t.Fatalf("expected Origin: null with mismatched _csrf field rejected 403, got %d", code)
	}
	if code := postNullCSRF(true, csrfVal, "cross-site"); code != http.StatusForbidden {
		t.Fatalf("expected Origin: null with Sec-Fetch-Site=cross-site rejected 403, got %d", code)
	}

	// 7. Lockout after 5 failed POST attempts clears immediately when credentials are updated via UpdateServerConfig
	for i := 0; i < 6; i++ {
		form := url.Values{"username": {"admin"}, "password": {"wrong-pass-" + strconv.Itoa(i)}}.Encode()
		req, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(form))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		res, _ := noRedir.Do(req)
		if res != nil {
			_ = res.Body.Close()
		}
	}
	// GET /_auth/login remains accessible even during lockout while POST returns 429
	if gRes, gErr := noRedir.Get(gw.URL + "/_auth/login"); gErr != nil || gRes.StatusCode != http.StatusOK {
		t.Fatalf("expected GET /_auth/login still 200 during POST lockout, got err=%v code=%v", gErr, gRes)
	} else {
		_ = gRes.Body.Close()
	}
	lockedForm := url.Values{"username": {"admin"}, "password": {pw}}.Encode()
	lockedReq, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(lockedForm))
	lockedReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	lockedRes, _ := noRedir.Do(lockedReq)
	_ = lockedRes.Body.Close()
	if lockedRes.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 during lockout, got %d", lockedRes.StatusCode)
	}

	nextPW := "ResetClearPass!99"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{Password: &nextPW}); err != nil {
		t.Fatalf("UpdateServerConfig reset failed: %v", err)
	}
	unblockedForm := url.Values{"username": {"admin"}, "password": {nextPW}}.Encode()
	unblockedReq, _ := http.NewRequest(http.MethodPost, gw.URL+"/_auth/login", strings.NewReader(unblockedForm))
	unblockedReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	unblockedRes, _ := noRedir.Do(unblockedReq)
	_ = unblockedRes.Body.Close()
	if unblockedRes.StatusCode != http.StatusSeeOther {
		t.Fatalf("expected credential reset to clear rate-limit lockout and allow login (303), got %d", unblockedRes.StatusCode)
	}

	// 8. Host lifecycle shutdown route (/api/turbo/host-exit) must always be blocked on remote gateway
	rrExit := httptest.NewRecorder()
	srv.tryHandleGatewayAPI(rrExit, httptest.NewRequest(http.MethodPost, "/api/turbo/host-exit", nil), "/api/turbo/host-exit", ShareEntry{Scope: "full"}, true)
	if rrExit.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for /api/turbo/host-exit on remote server gateway, got %d", rrExit.Code)
	}

	// 9. Embedded /_suite/multi_account.css must never style native .agy-toast (blocks clicks on toast-permission)
	cssRR := httptest.NewRecorder()
	cssReq := httptest.NewRequest(http.MethodGet, "/_suite/multi_account.css", nil)
	if !srv.ServeSuiteAsset(cssRR, cssReq, ShareEntry{}, true) || cssRR.Code != http.StatusOK {
		t.Fatalf("expected 200 for /_suite/multi_account.css, got %d", cssRR.Code)
	}
	cssBody := cssRR.Body.String()
	if strings.Contains(cssBody, ".agy-toast ") || strings.Contains(cssBody, ".agy-toast{") {
		t.Fatalf("multi_account.css must not match native .agy-toast class")
	}
	if !strings.Contains(cssBody, "#antigravity-account-toast") || !strings.Contains(cssBody, ".agy-suite-toast") {
		t.Fatalf("multi_account.css missing scoped suite toast selectors")
	}
}
