package sharegw

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/protobuf/encoding/protowire"
)

func TestProtobufVarintAndEscapedTraversalFirewall(t *testing.T) {
	// Construct a binary protobuf field whose length equals 50 (ASCII '2' = 0x32),
	// which previously defeated regex word-boundary checks!
	payload50 := "/etc/passwd;echo_bypass_attempt_padded_to_50_bytes!"
	for len(payload50) < 50 {
		payload50 += "x"
	}
	payload50 = payload50[:50]
	var pb []byte
	pb = protowire.AppendTag(pb, 1, protowire.BytesType)
	pb = protowire.AppendBytes(pb, []byte(payload50))

	if !HasSensitiveHostPath(pb, false, "") {
		t.Fatalf("expected binary protobuf /etc/passwd with 50-byte '2' varint length to be blocked")
	}

	// Encoded .. variants and semicolon bypasses must all be blocked
	for _, attempt := range []string{
		`{"path":"/tmp/%2e%2e/etc/shadow"}`,
		`{"path":"C:\\Users\\victim\\.ssh\\id_rsa"}`,
		`{"cmd":"echo ok;/etc/passwd;/safe/../x"}`,
		`{"path":"/home/u/\u002e\u002e/.gemini/antigravity/.model-credentials-key"}`,
	} {
		if !HasSensitiveHostPath([]byte(attempt), true, "conv-123") {
			t.Fatalf("expected traversal/sensitive payload blocked: %s", attempt)
		}
	}

	// Allowed conversation brain artifact WITHOUT traversal must pass when allowFiles=true.
	allowedBrain := `{"path":"/home/user/.gemini/antigravity/brain/conv-123/plan.md"}`
	if HasSensitiveHostPath([]byte(allowedBrain), true, "conv-123") {
		t.Fatalf("expected own conversation brain artifact allowed when allowFiles=true")
	}
	if !HasSensitiveHostPath([]byte(allowedBrain), false, "conv-123") {
		t.Fatalf("expected brain path blocked when allowFiles=false")
	}
}

func TestRateLimiterProtectsActiveLockoutFromEvictionAndDefaultsTrustProxyFalse(t *testing.T) {
	rl := NewRateLimiter(3, 2, time.Minute, 10*time.Minute)
	rl.RecordFailure("10.0.0.99")
	if !rl.RecordFailure("10.0.0.99") {
		t.Fatalf("expected 10.0.0.99 to lock after 2 failures")
	}

	// Flood map with 20 other IPs (exceeding maxEntries=3); active lock MUST NOT be evicted.
	for i := 1; i <= 20; i++ {
		rl.RecordFailure("10.0.1." + string(rune('a'+i)))
	}
	if !rl.IsBlocked("10.0.0.99") {
		t.Fatalf("active IP ban was evicted by FIFO attacker flood")
	}

	req := httptest.NewRequest(http.MethodGet, "/s/tok", nil)
	req.RemoteAddr = "192.168.1.50:5555"
	req.Header.Set("X-Forwarded-For", "1.2.3.4")
	req.Header.Set("X-Real-IP", "5.6.7.8")
	if ip := ResolveClientIP(req, false); ip != "192.168.1.50" {
		t.Fatalf("expected XFF/X-Real-IP ignored when trustProxy=false, got %q", ip)
	}
}

func TestWSFilterCancelGraceAndServerFailClosedDefaults(t *testing.T) {
	wf := NewWSFilter(200 * time.Millisecond)
	wf.Track("stream-42")
	wf.MarkCanceled("stream-42")
	if !wf.IsFiltered("stream-42") {
		t.Fatalf("expected in-flight canceled stream to remain filtered during grace window")
	}
	if InspectGuestFrame([]byte(`{"conv":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}`), "11111111-2222-3333-4444-555555555555", true) {
		t.Fatalf("expected foreign conversation UUID frame blocked")
	}

	srv := NewServer(DefaultConfig()) // AllowShare: false by default
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/s/abc", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected fail-closed 403 when allowShare=false, got %d", rec.Code)
	}

	srv.SetConfig(Config{AllowShare: true, TrustProxy: false})
	srv.PutShare(ShareEntry{Token: "tok1", ConversationID: "c1", Title: "Title $' <script>alert(1)</script>"})

	// GET ?message=... ConnectRPC smuggling blocked
	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/s/tok1?message=evil", nil))
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("expected GET ?message= smuggling blocked with 403, got %d", rec2.Code)
	}

	rec3 := httptest.NewRecorder()
	srv.ServeHTTP(rec3, httptest.NewRequest(http.MethodGet, "/s/tok1", nil))
	if rec3.Code != http.StatusOK || strings.Contains(rec3.Body.String(), "<script>") {
		t.Fatalf("expected safe HTML-escaped title response, got code=%d body=%s", rec3.Code, rec3.Body.String())
	}
}

func TestLiveWebSocketUpgradeAndFirewallBlocking(t *testing.T) {
	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: true})
	convID := "11111111-2222-3333-4444-555555555555"
	srv.PutShare(ShareEntry{Token: "ws-tok", ConversationID: convID, Title: "Live WS"})

	ts := httptest.NewServer(srv)
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/s/ws-tok/connect-websocket"
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("websocket dial failed: %v (%v)", err, resp)
	}
	defer func() { _ = conn.Close() }()

	// Allowed JSON frame echoes cleanly
	allowed := `{"type":"ping","streamId":"s-1","conv":"` + convID + `"}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(allowed)); err != nil {
		t.Fatalf("write allowed frame failed: %v", err)
	}
	_, echo, err := conn.ReadMessage()
	if err != nil || string(echo) != allowed {
		t.Fatalf("expected allowed echo %q, got %q (%v)", allowed, string(echo), err)
	}

	// Cancel frame is tracked cleanly and still allowed
	cancelMsg := `{"type":"cancel","streamId":"s-1"}`
	if err := conn.WriteMessage(websocket.TextMessage, []byte(cancelMsg)); err != nil {
		t.Fatalf("write cancel frame failed: %v", err)
	}
	_, _, err = conn.ReadMessage()
	if err != nil {
		t.Fatalf("read cancel ack failed: %v", err)
	}

	// Sensitive host path MUST be rejected with ClosePolicyViolation (1008)
	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"path":"/etc/passwd"}`)); err != nil {
		t.Fatalf("write malicious frame failed: %v", err)
	}
	_, _, err = conn.ReadMessage()
	if err == nil || !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
		t.Fatalf("expected ClosePolicyViolation (1008) for /etc/passwd, got %v", err)
	}

	// Cross-origin WebSocket handshake MUST fail with 403 Forbidden
	evilHdr := http.Header{}
	evilHdr.Set("Origin", "https://evil.example")
	evilConn, evilResp, evilErr := websocket.DefaultDialer.Dial(wsURL, evilHdr)
	if evilErr == nil || evilResp == nil || evilResp.StatusCode != http.StatusForbidden {
		if evilConn != nil {
			_ = evilConn.Close()
		}
		t.Fatalf("expected 403 Forbidden for cross-origin WebSocket upgrade, got err=%v resp=%v", evilErr, evilResp)
	}
}

func TestShareProxyHTMLRewriteTrajectoryFilterAndWSBridge(t *testing.T) {
	convID := "11111111-2222-3333-4444-555555555555"
	otherID := "99999999-8888-7777-6666-555555555555"
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	mockLS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-codeium-csrf-token") != "real-ls-csrf" {
			http.Error(w, "bad csrf", http.StatusForbidden)
			return
		}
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
				_ = c.WriteMessage(mt, append([]byte("ls-echo:"), msg...))
			}
		}
		if strings.HasSuffix(r.URL.Path, "/GetAllCascadeTrajectories") {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"trajectorySummaries": map[string]any{
					convID:  map[string]any{"summary": "shared"},
					otherID: map[string]any{"summary": "secret"},
				},
			})
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>Antigravity Hub</title></head><body><div id="root">hub-spa</div></body></html>`)
	}))
	defer mockLS.Close()

	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: true})
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "real-ls-csrf"})
	srv.PutShare(ShareEntry{
		Token:       "live-tok",
		CascadeID:   convID,
		Scope:       "chat",
		Title:       "Shared Debug Chat",
		Interactive: true,
	})

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "chat")
	}))
	defer gw.Close()

	jar, _ := cookiejar.New(nil)
	cli := &http.Client{Jar: jar}

	// 1. Opening /s/<tok> sets cookie & redirects -> Hub SPA HTML rewritten with title + guest config
	resp, err := cli.Get(gw.URL + "/s/live-tok")
	if err != nil {
		t.Fatalf("GET /s/live-tok failed: %v", err)
	}
	htmlBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(htmlBody), "hub-spa") || !strings.Contains(string(htmlBody), "__AGY_SHARE_GUEST__") || !strings.Contains(string(htmlBody), "Shared Debug Chat") {
		t.Fatalf("unexpected rewritten share HTML: status=%d finalURL=%s body=%s", resp.StatusCode, resp.Request.URL, htmlBody)
	}

	// 2. Trajectory summary RPC filters out foreign conversations cleanly
	rpcResp, err := cli.Post(gw.URL+"/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("trajectory RPC failed: %v", err)
	}
	rpcRaw, _ := io.ReadAll(rpcResp.Body)
	_ = rpcResp.Body.Close()
	if strings.Contains(string(rpcRaw), otherID) || !strings.Contains(string(rpcRaw), convID) {
		t.Fatalf("expected only shared convID in filtered trajectories, got: %s", rpcRaw)
	}

	// 3. Blocked routes on single-chat share MUST stay 403
	for _, blocked := range []string{"/c/" + otherID, "/settings", "/api/multi-account/state"} {
		bRes, bErr := cli.Get(gw.URL + blocked)
		if bErr != nil {
			t.Fatalf("request to %s errored: %v", blocked, bErr)
		}
		_ = bRes.Body.Close()
		if bRes.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 on %s, got %d", blocked, bRes.StatusCode)
		}
	}

	// 4. Live filtered WebSocket bridge forwards valid frames to mockLS and returns upstream echo
	gwURLObj, _ := url.Parse(gw.URL)
	hdr := http.Header{}
	for _, ck := range jar.Cookies(gwURLObj) {
		hdr.Add("Cookie", ck.Name+"="+ck.Value)
	}
	wsURL := "ws" + strings.TrimPrefix(gw.URL, "http") + "/connect-websocket"
	wsConn, _, err := websocket.DefaultDialer.Dial(wsURL, hdr)
	if err != nil {
		t.Fatalf("live WS bridge dial failed: %v", err)
	}
	defer func() { _ = wsConn.Close() }()
	validFrame := `{"conv":"` + convID + `","ping":1}`
	if err := wsConn.WriteMessage(websocket.TextMessage, []byte(validFrame)); err != nil {
		t.Fatalf("write to bridged WS failed: %v", err)
	}
	_, echoed, err := wsConn.ReadMessage()
	if err != nil || string(echoed) != "ls-echo:"+validFrame {
		t.Fatalf("expected ls-echo frame, got %q err=%v", echoed, err)
	}
}
