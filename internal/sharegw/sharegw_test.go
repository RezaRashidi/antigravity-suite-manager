package sharegw

import (
	"net/http"
	"net/http/httptest"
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
