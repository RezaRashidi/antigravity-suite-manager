package sharegw

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestServerModeVoiceWebSocketSubprotocolAndCSP(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", t.TempDir())

	// 1. Verify Server Mode CSP permits AudioWorklet data: URI while Guest CSP keeps it blocked
	if !strings.Contains(serverHTMLCSP, "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data:;") {
		t.Fatalf("serverHTMLCSP must allow data: for AudioWorklet module: %s", serverHTMLCSP)
	}
	if !strings.Contains(serverHTMLCSP, "worker-src 'self' blob: data:;") {
		t.Fatalf("serverHTMLCSP worker-src must allow data: for AudioWorklet: %s", serverHTMLCSP)
	}
	if strings.Contains(gatewayHTMLCSP, "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: data:") ||
		strings.Contains(gatewayHTMLCSP, "worker-src 'self' blob: data:") {
		t.Fatalf("guest gatewayHTMLCSP must keep data: blocked in script-src/worker-src: %s", gatewayHTMLCSP)
	}

	// 2. Mock upstream LS WebSocket requiring "jetski-voice-proto" subprotocol and echoing binary PCM
	upgrader := websocket.Upgrader{
		CheckOrigin:  func(*http.Request) bool { return true },
		Subprotocols: []string{"jetski-voice-proto"},
	}
	upstreamLS := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/voice/ws" {
			http.Error(w, "unexpected path: "+r.URL.Path, http.StatusNotFound)
			return
		}
		if r.Header.Get("x-codeium-csrf-token") != "ls-csrf-voice" {
			http.Error(w, "missing csrf header", http.StatusForbidden)
			return
		}
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			mt, payload, err := c.ReadMessage()
			if err != nil {
				return
			}
			if err := c.WriteMessage(mt, payload); err != nil {
				return
			}
		}
	}))
	defer upstreamLS.Close()

	uLS, _ := url.Parse(upstreamLS.URL)
	lsPort, _ := strconv.Atoi(uLS.Port())

	srv := NewServer(DefaultConfig())
	en := true
	pw := "VoiceSubprotoPass!99"
	dom := "voice.example.org"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Enabled:  &en,
		Password: &pw,
		Domain:   &dom,
	}); err != nil {
		t.Fatalf("UpdateServerConfig: %v", err)
	}
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "ls-csrf-voice", UpdatedAt: time.Now().UnixMilli()})

	rawSID := "srv-voice-sid-0123456789abcdef0123456789"
	srv.mu.Lock()
	srv.srvSessions[hashServerSessionID(rawSID)] = ServerSessionInfo{
		ID:        hashServerSessionID(rawSID),
		ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
	}
	srv.mu.Unlock()

	gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		srv.serveGatewayHTTP(w, r, "server")
	}))
	defer gw.Close()

	uGW, _ := url.Parse(gw.URL)
	wsURL := "ws://" + uGW.Host + "/voice/ws?conversation_id=cid-voice&sample_rate=16000&voice=Fola"
	dialer := websocket.Dialer{
		Subprotocols:     []string{"jetski-voice-proto"},
		HandshakeTimeout: 5 * time.Second,
	}
	hdr := http.Header{
		"Host":   []string{dom},
		"Origin": []string{"https://" + dom},
		"Cookie": []string{serverSessionCookieName + "=" + rawSID},
	}
	conn, resp, err := dialer.Dial(wsURL, hdr)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		t.Fatalf("voice WebSocket dial failed (status=%d): %v", status, err)
	}
	defer conn.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Sec-WebSocket-Protocol"); got != "jetski-voice-proto" {
		t.Fatalf("Sec-WebSocket-Protocol header = %q, want jetski-voice-proto", got)
	}
	if conn.Subprotocol() != "jetski-voice-proto" {
		t.Fatalf("conn.Subprotocol() = %q, want jetski-voice-proto", conn.Subprotocol())
	}

	pcmFrame := []byte{0x01, 0x02, 0x7f, 0x80, 0xff}
	if err := conn.WriteMessage(websocket.BinaryMessage, pcmFrame); err != nil {
		t.Fatalf("write binary PCM: %v", err)
	}
	mt, echoed, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read echoed binary PCM: %v", err)
	}
	if mt != websocket.BinaryMessage || !bytes.Equal(echoed, pcmFrame) {
		t.Fatalf("PCM echo mismatch: mt=%d got=%v want=%v", mt, echoed, pcmFrame)
	}
}
