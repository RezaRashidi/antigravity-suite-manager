package sharegw

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"google.golang.org/protobuf/encoding/protowire"
)

func TestShareV3PostSecurityFirewallAndDefaults(t *testing.T) {
	allowedCID := "11111111-2222-3333-4444-555555555555"
	otherCID := "99999999-8888-7777-6666-555555555555"
	traceUUID := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"

	entryRO := ShareEntry{Token: "ro", CascadeID: allowedCID, Scope: "chat", Mode: "readonly", Interactive: false, AllowFiles: false}
	entryRW := ShareEntry{Token: "rw", CascadeID: allowedCID, Scope: "chat", Mode: "interactive", Interactive: true, AllowFiles: true, AllowFileWrite: false, AllowCommands: false}

	// 1. Default-deny unlisted RPC methods and always-blocked dangerous methods
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/CustomEvilRPC", []byte(`{}`), &entryRW); d.Allowed || d.Status != 403 {
		t.Fatalf("expected unlisted RPC denied 403, got %+v", d)
	}
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/ForkConversation", []byte(`{}`), &entryRW); d.Allowed {
		t.Fatalf("expected ForkConversation blocked even in interactive mode")
	}

	// 2. Interactive chat + audio RPCs permitted ONLY when interactive=true
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/SendAudioChunk", []byte(`{"cascadeId":"`+allowedCID+`"}`), &entryRO); d.Allowed {
		t.Fatalf("expected SendAudioChunk denied in readonly mode")
	}
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/SendAudioChunk", []byte(`{"cascadeId":"`+allowedCID+`"}`), &entryRW); !d.Allowed {
		t.Fatalf("expected SendAudioChunk allowed in interactive mode: %+v", d)
	}

	// 3. SAFE_EPHEMERAL_UUID_KEYS (requestId/traceId) allowed when allowedCID present, foreign cascadeId blocked
	ephemBody := `{"cascadeId":"` + allowedCID + `","requestId":"` + traceUUID + `"}`
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", []byte(ephemBody), &entryRO); !d.Allowed {
		t.Fatalf("expected ephemeral requestId allowed alongside own cascadeId: %+v", d)
	}
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", []byte(`{"cascadeId":"`+otherCID+`"}`), &entryRO); d.Allowed {
		t.Fatalf("expected foreign cascadeId blocked")
	}
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", []byte(`{}`), &entryRO); d.Allowed {
		t.Fatalf("expected STRICT_UUID_REQUIRED empty body blocked")
	}

	// 4. 5-byte Connect/gRPC-Web envelope framing + sensitive paths
	var pb []byte
	pb = protowire.AppendTag(pb, 1, protowire.BytesType)
	pb = protowire.AppendBytes(pb, []byte("/home/user/.codex/auth.json"))
	framed := append([]byte{0, byte(len(pb) >> 24), byte(len(pb) >> 16), byte(len(pb) >> 8), byte(len(pb))}, pb...)
	if !HasSensitiveHostPath(framed, true, allowedCID) {
		t.Fatalf("expected 5-byte Connect/gRPC-Web framed .codex/auth.json blocked")
	}
	if !HasSensitiveHostPath([]byte(`{"path":"/home/u/.gemini/antigravity/brain"}`), true, allowedCID) {
		t.Fatalf("expected root brain dir listing blocked (cross_chat_dir_root)")
	}

	// 5. GET ?message= base64 decode on ConnectRPC allowed for safe read, blocked for blocked method
	msgB64 := base64.RawURLEncoding.EncodeToString([]byte(`{"cascadeId":"` + allowedCID + `"}`))
	decBuf := ExtractConnectGetMessageBuf("/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory?base64=1&message=" + msgB64)
	if d := EvaluateRPCPermission("/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory", decBuf, &entryRO); !d.Allowed {
		t.Fatalf("expected valid GET ?message= GetCascadeTrajectory allowed: %+v", d)
	}

	// 6. ResolveClientIP uses rightmost non-loopback XFF ONLY from loopback peer when trustProxy=true
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "127.0.0.1:4444"
	req.Header.Set("X-Forwarded-For", "198.51.100.1, 203.0.113.9, 127.0.0.1")
	if got := ResolveClientIP(req, true); got != "203.0.113.9" {
		t.Fatalf("expected rightmost non-loopback XFF IP 203.0.113.9, got %q", got)
	}
	req.RemoteAddr = "192.168.1.9:4444"
	if got := ResolveClientIP(req, true); got != "192.168.1.9" {
		t.Fatalf("expected non-loopback peer to ignore spoofed XFF, got %q", got)
	}
}

func TestShareOneTimeDeviceLockSuiteAssetsAndWSFirewall(t *testing.T) {
	convID := "11111111-2222-3333-4444-555555555555"
	otherID := "99999999-8888-7777-6666-555555555555"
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
				var m map[string]any
				if json.Unmarshal(msg, &m) == nil && m["type"] == "start" {
					// Verify server-side CSRF injection inside WS JSON RPC frame as []string (Go http.Header shape)
					hdr, _ := m["headers"].(map[string]any)
					vals, okArr := hdr["x-codeium-csrf-token"].([]any)
					if !okArr || len(vals) == 0 || vals[0] != "real-ls-csrf" {
						return
					}
					if proc, _ := m["procedure"].(string); strings.Contains(proc, "GetMendelFlags") {
						mendelResp, _ := json.Marshal(map[string]any{
							"streamId": m["streamId"],
							"type":     "data",
							"payload": map[string]any{
								"stepUuid":    "77777777-8888-9999-aaaa-bbbbbbbbbbbb",
								"experiments": []map[string]any{{"key": "demo", "enabled": true}},
							},
						})
						_ = c.WriteMessage(mt, mendelResp)
						continue
					}
					resp, _ := json.Marshal(map[string]any{
						"streamId": m["streamId"],
						"type":     "data",
						"payload": map[string]any{
							"trajectorySummaries": map[string]any{
								convID:  map[string]any{"summary": "kept"},
								otherID: map[string]any{"summary": "leaked"},
							},
						},
					})
					_ = c.WriteMessage(mt, resp)
				}
			}
		}
		if r.URL.Path == "/auth/mint" && r.Method == http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"bootstrapToken":"minted-boot-tok"}`)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><html><head><title>Antigravity Hub</title></head><body>OK</body></html>`)
	}))
	defer mockLS.Close()

	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: true})
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "real-ls-csrf"})
	srv.PutShare(ShareEntry{
		Token: "ot-tok", CascadeID: convID, Scope: "chat", Mode: "readonly",
		Title: "OneTime Share", OneTime: true, MaxViewers: 1, ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
	})

	// Use real Gin mode engine so NoRoute 404 regression on /_suite/rtl.js & EmptySafeResponse is covered
	gw := httptest.NewServer(srv.buildModeEngine("chat"))
	defer gw.Close()

	// Device 1 consumes OneTime link + gets locked
	jar1, _ := cookiejar.New(nil)
	cli1 := &http.Client{Jar: jar1}
	r1, err := cli1.Get(gw.URL + "/s/ot-tok")
	if err != nil {
		t.Fatalf("first visit failed: %v", err)
	}
	b1, _ := io.ReadAll(r1.Body)
	_ = r1.Body.Close()
	if r1.StatusCode != http.StatusOK || !strings.Contains(string(b1), "/_suite/rtl.js") || !strings.Contains(string(b1), "agy-guest-share-banner") {
		t.Fatalf("expected guest HTML with /_suite/rtl.js and banner, got code=%d", r1.StatusCode)
	}

	// Device 2 from different UA/cookie blocked by 1-Device Lock & OneTime
	cli2 := &http.Client{}
	req2, _ := http.NewRequest(http.MethodGet, gw.URL+"/s/ot-tok", nil)
	req2.Header.Set("User-Agent", "OtherDevice/2.0")
	r2, err := cli2.Do(req2)
	if err != nil {
		t.Fatalf("second visit request failed: %v", err)
	}
	_ = r2.Body.Close()
	if r2.StatusCode != http.StatusGone && r2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected second visitor blocked (403/410), got %d", r2.StatusCode)
	}

	// /_suite/rtl.js served cleanly on guest share, while /_suite/multi_account.js blocked 403
	sRtl, _ := cli1.Get(gw.URL + "/_suite/rtl.js")
	_ = sRtl.Body.Close()
	if sRtl.StatusCode != http.StatusOK {
		t.Fatalf("expected /_suite/rtl.js 200, got %d", sRtl.StatusCode)
	}
	sMa, _ := cli1.Get(gw.URL + "/_suite/multi_account.js")
	_ = sMa.Body.Close()
	if sMa.StatusCode != http.StatusForbidden {
		t.Fatalf("expected /_suite/multi_account.js 403 on single-chat share, got %d", sMa.StatusCode)
	}

	// ConnectRPC JSON WS frame filters GetAllCascadeTrajectories summaries and enforces readonly
	gwURL, _ := url.Parse(gw.URL)
	wsHdr := http.Header{}
	for _, ck := range jar1.Cookies(gwURL) {
		wsHdr.Add("Cookie", ck.Name+"="+ck.Value)
	}
	wsConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(gw.URL, "http")+"/connect-websocket", wsHdr)
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer func() { _ = wsConn.Close() }()
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st1","procedure":"/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories","payload":{}}`))
	_, frame1, err := wsConn.ReadMessage()
	if err != nil || strings.Contains(string(frame1), otherID) || !strings.Contains(string(frame1), convID) {
		t.Fatalf("expected filtered trajectorySummaries WS frame without %s, got %q err=%v", otherID, string(frame1), err)
	}
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st-mendel","procedure":"/exa.language_server_pb.LanguageServerService/GetMendelFlags","payload":{}}`))
	_, frameMendel, err := wsConn.ReadMessage()
	if err != nil || !strings.Contains(string(frameMendel), "77777777-8888-9999-aaaa-bbbbbbbbbbbb") {
		t.Fatalf("expected upstream non-conversation UUID metadata frame delivered intact, got %q err=%v", string(frameMendel), err)
	}
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st2","procedure":"/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage","payload":{"cascadeId":"`+convID+`"}}`))
	_, frame2, err := wsConn.ReadMessage()
	if err != nil || !strings.Contains(string(frame2), "permission_denied") {
		t.Fatalf("expected readonly Share policy rejection for SendUserCascadeMessage, got %q err=%v", string(frame2), err)
	}
}

func TestWSHardeningS2PostCancelGraceS5InvalidStreamIDS8SlashCommands(t *testing.T) {
	convID := "11111111-2222-3333-4444-555555555555"
	otherID := "99999999-8888-7777-6666-555555555555"
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	var mu sync.Mutex
	var upstreamStarts []string
	var upstreamFrames []string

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
				mu.Lock()
				upstreamFrames = append(upstreamFrames, string(msg))
				mu.Unlock()
				var m map[string]any
				if json.Unmarshal(msg, &m) != nil {
					continue
				}
				switch m["type"] {
				case "start":
					proc, _ := m["procedure"].(string)
					sid, _ := m["streamId"].(string)
					mu.Lock()
					upstreamStarts = append(upstreamStarts, sid+":"+proc)
					mu.Unlock()
					if strings.Contains(proc, "GetMendelFlags") {
						// Also emit an unsolicited frame for canceled silent stream st-silent BEFORE sending mendel response
						silentLeak, _ := json.Marshal(map[string]any{
							"streamId": "st-silent",
							"type":     "data",
							"payload":  map[string]any{"secretHostProject": "should-never-reach-guest"},
						})
						_ = c.WriteMessage(mt, silentLeak)

						mendelResp, _ := json.Marshal(map[string]any{
							"streamId": sid,
							"type":     "data",
							"payload":  map[string]any{"ok": true},
						})
						_ = c.WriteMessage(mt, mendelResp)
					}
				case "cancel":
					sid, _ := m["streamId"].(string)
					// Simulate race: upstream still emits an in-flight data frame AFTER receiving cancel
					if sid == "st-list" {
						inFlight, _ := json.Marshal(map[string]any{
							"streamId": sid,
							"type":     "data",
							"payload": map[string]any{
								"trajectorySummaries": map[string]any{
									convID:  map[string]any{"summary": "kept-post-cancel"},
									otherID: map[string]any{"summary": "leaked-post-cancel"},
								},
							},
						})
						_ = c.WriteMessage(mt, inFlight)
					} else if sid == "st-sum" {
						inFlight, _ := json.Marshal(map[string]any{
							"streamId": sid,
							"type":     "data",
							"payload": map[string]any{
								"workspaces": []string{"/home/victim/leaked-ws"},
								"trajectorySummaries": map[string]any{
									convID:  map[string]any{"summary": "kept-sum"},
									otherID: map[string]any{"summary": "leaked-sum"},
								},
							},
						})
						_ = c.WriteMessage(mt, inFlight)
					}
				}
			}
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer mockLS.Close()

	u, _ := url.Parse(mockLS.URL)
	lsPort, _ := strconv.Atoi(u.Port())

	srv := NewServer(Config{AllowShare: true, TrustProxy: false, AllowFiles: false})
	srv.RegisterLS(LSAuthInfo{Port: lsPort, CSRFToken: "real-ls-csrf"})
	srv.PutShare(ShareEntry{
		Token: "ws-rw", CascadeID: convID, Scope: "chat", Mode: "interactive", Interactive: true,
		ExpiresAt: time.Now().Add(time.Hour).UnixMilli(),
	})

	gw := httptest.NewServer(srv.buildModeEngine("chat"))
	defer gw.Close()

	sidCookie := srv.IssueBoundedGuestSession("ws-rw", "127.0.0.1", "TestWS/1.0")
	wsHdr := http.Header{}
	wsHdr.Set("User-Agent", "TestWS/1.0")
	wsHdr.Add("Cookie", guestSessionCookieName+"=ws-rw:"+sidCookie)

	wsURL := "ws" + strings.TrimPrefix(gw.URL, "http") + "/connect-websocket"
	wsConn, _, err := websocket.DefaultDialer.Dial(wsURL, wsHdr)
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer func() { _ = wsConn.Close() }()

	// S5: empty, whitespace, missing, and numeric streamId on "start" MUST fail-closed and NEVER reach upstream
	for _, badStart := range []string{
		`{"type":"start","procedure":"/exa.language_server_pb.LanguageServerService/GetMendelFlags","payload":{}}`,
		`{"type":"start","streamId":"","procedure":"/exa.language_server_pb.LanguageServerService/GetMendelFlags","payload":{}}`,
		`{"type":"start","streamId":"   ","procedure":"/exa.language_server_pb.LanguageServerService/GetMendelFlags","payload":{}}`,
		`{"type":"start","streamId":123,"procedure":"/exa.language_server_pb.LanguageServerService/GetMendelFlags","payload":{}}`,
	} {
		if err := wsConn.WriteMessage(websocket.TextMessage, []byte(badStart)); err != nil {
			t.Fatalf("write badStart failed: %v", err)
		}
		_, resp, err := wsConn.ReadMessage()
		if err != nil || !strings.Contains(string(resp), "invalid_argument") {
			t.Fatalf("S5: expected invalid_argument rejection for %s, got %q err=%v", badStart, string(resp), err)
		}
	}

	// S2: Post-cancel in-flight frames for GetAllCascadeTrajectories and JetboxSubscribeToSummaries MUST still be filtered!
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st-list","procedure":"/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories","payload":{}}`))
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"cancel","streamId":"st-list"}`))
	_, listFrame, err := wsConn.ReadMessage()
	if err != nil {
		t.Fatalf("S2: read post-cancel list frame failed: %v", err)
	}
	if strings.Contains(string(listFrame), otherID) || !strings.Contains(string(listFrame), convID) {
		t.Fatalf("S2: expected post-cancel GetAllCascadeTrajectories filtered without %s, got %s", otherID, string(listFrame))
	}

	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st-sum","procedure":"/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries","payload":{}}`))
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"cancel","streamId":"st-sum"}`))
	_, sumFrame, err := wsConn.ReadMessage()
	if err != nil {
		t.Fatalf("S2: read post-cancel summary frame failed: %v", err)
	}
	if strings.Contains(string(sumFrame), "leaked-ws") || strings.Contains(string(sumFrame), otherID) || !strings.Contains(string(sumFrame), convID) {
		t.Fatalf("S2: expected post-cancel JetboxSubscribeToSummaries filtered without workspaces/%s, got %s", otherID, string(sumFrame))
	}

	// S2: Post-cancel silent stream (ProjectUpdatesStream) frames MUST be dropped silently during grace window
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st-silent","stream":true,"procedure":"/exa.language_server_pb.LanguageServerService/ProjectUpdatesStream","payload":{}}`))
	_, silentInit, err := wsConn.ReadMessage()
	if err != nil || !strings.Contains(string(silentInit), "st-silent") {
		t.Fatalf("expected initial empty data for st-silent, got %q err=%v", string(silentInit), err)
	}
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"cancel","streamId":"st-silent"}`))
	// Trigger GetMendelFlags which causes mockLS to emit st-silent data BEFORE st-mendel-ok data
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st-mendel-ok","procedure":"/exa.language_server_pb.LanguageServerService/GetMendelFlags","payload":{}}`))
	_, mendelFrame, err := wsConn.ReadMessage()
	if err != nil {
		t.Fatalf("read mendel frame failed: %v", err)
	}
	if strings.Contains(string(mendelFrame), "st-silent") || strings.Contains(string(mendelFrame), "should-never-reach-guest") {
		t.Fatalf("S2: post-cancel silent stream leaked to guest: %s", string(mendelFrame))
	}
	if !strings.Contains(string(mendelFrame), "st-mendel-ok") {
		t.Fatalf("expected st-mendel-ok frame, got %s", string(mendelFrame))
	}

	// S8: WS "start" for SendUserCascadeMessage with /switch blocked fail-closed without hitting upstream
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"start","streamId":"st-slash","procedure":"/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage","payload":{"cascadeId":"`+convID+`","items":[{"text":"  /switch 2"}]}}`))
	_, slashResp, err := wsConn.ReadMessage()
	if err != nil || !strings.Contains(string(slashResp), "permission_denied") {
		t.Fatalf("S8: expected permission_denied for WS SendUserCascadeMessage /switch, got %q err=%v", string(slashResp), err)
	}

	mu.Lock()
	for _, s := range upstreamStarts {
		if strings.Contains(s, "GetMendelFlags") && !strings.HasPrefix(s, "st-mendel-ok:") {
			mu.Unlock()
			t.Fatalf("S5: invalid streamId start reached upstream: %v", upstreamStarts)
		}
		if strings.HasPrefix(s, "st-slash:") {
			mu.Unlock()
			t.Fatalf("S8: blocked slash command start reached upstream: %v", upstreamStarts)
		}
	}
	mu.Unlock()

	// S8: WS non-start "send" frame containing /accounts MUST close with ClosePolicyViolation (1008)
	_ = wsConn.WriteMessage(websocket.TextMessage, []byte(`{"type":"send","streamId":"st-ok","payload":{"text":"\t/accounts"}}`))
	_, _, closeErr := wsConn.ReadMessage()
	if closeErr == nil || !websocket.IsCloseError(closeErr, websocket.ClosePolicyViolation) {
		t.Fatalf("S8: expected ClosePolicyViolation (1008) on WS send /accounts frame, got %v", closeErr)
	}
}
