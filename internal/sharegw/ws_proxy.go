package sharegw

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxTrackedWSStreams   = 128
	maxServerWSConns      = 128
	maxServerWSPerSession = 16
	wsPongWait            = 90 * time.Second
	wsPingPeriod          = 30 * time.Second
	wsWriteWait           = 10 * time.Second
)

func (s *Server) canAcceptServerWS(sid string, maxPerSess, maxTotal int) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	total, perSess := 0, 0
	for _, lc := range s.liveConns {
		if !lc.isServer {
			continue
		}
		total++
		if sid != "" && lc.sessionID == sid {
			perSess++
		}
	}
	if maxTotal > 0 && total >= maxTotal {
		return false
	}
	if maxPerSess > 0 && sid != "" && perSess >= maxPerSess {
		return false
	}
	return true
}

func (s *Server) registerLiveWS(conn *websocket.Conn, entry *ShareEntry, sid, ip, ua string, isServer bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	tok := ""
	if entry != nil {
		tok = entry.Token
	}
	s.liveConns[conn] = &liveWSConn{
		conn:       conn,
		shareToken: tok,
		sessionID:  sid,
		isServer:   isServer,
		ip:         ip,
		ua:         ua,
	}
}

func (s *Server) unregisterLiveWS(conn *websocket.Conn) {
	s.mu.Lock()
	delete(s.liveConns, conn)
	s.mu.Unlock()
}

func (s *Server) closeShareWebSockets(token string) {
	s.mu.Lock()
	var targets []*websocket.Conn
	for c, lc := range s.liveConns {
		if !lc.isServer && lc.shareToken == token {
			targets = append(targets, c)
			delete(s.liveConns, c)
		}
	}
	s.mu.Unlock()
	for _, c := range targets {
		_ = c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "share revoked or expired"), time.Now().Add(time.Second))
		_ = c.Close()
	}
}

func (s *Server) closeGuestSessionWebSockets(token, sid string) {
	if token == "" || sid == "" {
		return
	}
	s.mu.Lock()
	var targets []*websocket.Conn
	for c, lc := range s.liveConns {
		if !lc.isServer && lc.shareToken == token && lc.sessionID == sid {
			targets = append(targets, c)
			delete(s.liveConns, c)
		}
	}
	s.mu.Unlock()
	for _, c := range targets {
		_ = c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "session logged out"), time.Now().Add(time.Second))
		_ = c.Close()
	}
}

func (s *Server) closeServerWebSockets(sessionID string) {
	s.mu.Lock()
	var targets []*websocket.Conn
	for c, lc := range s.liveConns {
		if lc.isServer && (sessionID == "" || lc.sessionID == sessionID) {
			targets = append(targets, c)
			delete(s.liveConns, c)
		}
	}
	s.mu.Unlock()
	for _, c := range targets {
		_ = c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "session revoked"), time.Now().Add(time.Second))
		_ = c.Close()
	}
}

func (s *Server) isShareStillValid(token string) (ShareEntry, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	sh, ok := s.shares[token]
	if !ok || sh.Revoked {
		return ShareEntry{}, false
	}
	if sh.ExpiresAt > 0 && time.Now().UnixMilli() >= sh.ExpiresAt {
		return ShareEntry{}, false
	}
	return sh, true
}

func (s *Server) isServerSessionStillValid(sid, clientIP, uaHash string) bool {
	if sid == "" {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.cfg.Enabled {
		return false
	}
	ss, ok := s.srvSessions[sid]
	if !ok {
		return false
	}
	if ss.ExpiresAt > 0 && time.Now().UnixMilli() >= ss.ExpiresAt {
		return false
	}
	if s.cfg.LockFirstDevice {
		if !matchesDeviceLock(ss.BoundIP, ss.UAHash, clientIP, uaHash, true) {
			return false
		}
	}
	return true
}

func (s *Server) bridgeGuestWebSocket(clientConn *websocket.Conn, r *http.Request, ls LSAuthInfo, entry ShareEntry, allowFiles bool) {
	upConn, ls, err := s.dialLSWebSocketWithFallback(r, ls)
	if err != nil || upConn == nil {
		_ = clientConn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "upstream unavailable"), time.Now().Add(time.Second))
		return
	}
	s.bridgeWebSocketWithUpstream(clientConn, upConn, r, ls, entry, allowFiles, false, "")
}

func (s *Server) bridgeServerWebSocket(clientConn *websocket.Conn, r *http.Request, ls LSAuthInfo, sid string) {
	upConn, ls, err := s.dialLSWebSocketWithFallback(r, ls)
	if err != nil || upConn == nil {
		_ = clientConn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "upstream unavailable"), time.Now().Add(time.Second))
		return
	}
	srvEntry := ShareEntry{Scope: "full", Interactive: true, AllowFiles: true, AllowFileWrite: true, AllowCommands: true, AllowShare: true}
	s.bridgeWebSocketWithUpstream(clientConn, upConn, r, ls, srvEntry, true, true, sid)
}

func dialLSWebSocket(r *http.Request, ls LSAuthInfo, upPath string) (*websocket.Conn, error) {
	var lastErr error
	subproto := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Protocol"))
	var subprotos []string
	if subproto != "" {
		cleanProto := strings.NewReplacer("\r", "", "\n", "", "\x00", "").Replace(subproto)
		for _, p := range strings.Split(cleanProto, ",") {
			if tp := strings.TrimSpace(p); tp != "" {
				subprotos = append(subprotos, tp)
			}
		}
	}
	for _, sc := range getLSSchemeOrder(ls.Port) {
		wsScheme, httpOrig := "ws", "http"
		if sc == "https" {
			wsScheme, httpOrig = "wss", "https"
		}
		dialer := websocket.Dialer{
			TLSClientConfig:  &tls.Config{InsecureSkipVerify: true},
			HandshakeTimeout: 8 * time.Second,
			Subprotocols:     subprotos,
		}
		hdr := http.Header{}
		hdr.Set("Origin", fmt.Sprintf("%s://127.0.0.1:%d", httpOrig, ls.Port))
		if ls.CSRFToken != "" {
			hdr.Set("x-codeium-csrf-token", ls.CSRFToken)
		}
		u := fmt.Sprintf("%s://127.0.0.1:%d%s", wsScheme, ls.Port, upPath)
		upConn, _, err := dialer.DialContext(r.Context(), u, hdr)
		if err == nil {
			setLSSchemeCached(ls.Port, sc)
			return upConn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

func (s *Server) bridgeWebSocketWithUpstream(clientConn, upConn *websocket.Conn, r *http.Request, ls LSAuthInfo, entry ShareEntry, allowFiles, isServer bool, serverSID string) {
	if upConn == nil {
		_ = clientConn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "upstream unavailable"), time.Now().Add(time.Second))
		return
	}
	clientConn.SetReadLimit(maxRPCBodyBytes)
	_ = clientConn.SetReadDeadline(time.Now().Add(wsPongWait))
	clientConn.SetPongHandler(func(string) error {
		return clientConn.SetReadDeadline(time.Now().Add(wsPongWait))
	})
	upConn.SetReadLimit(maxBufferedUpstreamSize)

	done := make(chan struct{})
	var closeOnce sync.Once
	stop := func() {
		closeOnce.Do(func() {
			close(done)
			_ = upConn.Close()
			_ = clientConn.Close()
		})
	}
	defer stop()

	var clientWriteMu, upWriteMu sync.Mutex
	writeClient := func(mt int, data []byte) error {
		clientWriteMu.Lock()
		defer clientWriteMu.Unlock()
		_ = clientConn.SetWriteDeadline(time.Now().Add(wsWriteWait))
		return clientConn.WriteMessage(mt, data)
	}
	writeClientControl := func(mt int, data []byte) error {
		clientWriteMu.Lock()
		defer clientWriteMu.Unlock()
		return clientConn.WriteControl(mt, data, time.Now().Add(wsWriteWait))
	}
	writeClientClose := func(code int, text string) {
		clientWriteMu.Lock()
		_ = clientConn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, text), time.Now().Add(time.Second))
		clientWriteMu.Unlock()
	}
	writeUpstream := func(mt int, data []byte) error {
		upWriteMu.Lock()
		defer upWriteMu.Unlock()
		_ = upConn.SetWriteDeadline(time.Now().Add(wsWriteWait))
		return upConn.WriteMessage(mt, data)
	}
	writeUpstreamClose := func(code int, text string) {
		upWriteMu.Lock()
		_ = upConn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, text), time.Now().Add(time.Second))
		upWriteMu.Unlock()
	}

	go func() {
		ticker := time.NewTicker(wsPingPeriod)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if err := writeClientControl(websocket.PingMessage, nil); err != nil {
					stop()
					return
				}
			}
		}
	}()

	wf := NewWSFilter(30 * time.Second)

	allowedCID := entry.CascadeID
	if allowedCID == "" {
		allowedCID = entry.ConversationID
	}

	// Upstream -> Client
	go func() {
		defer stop()
		for {
			mt, payload, rErr := upConn.ReadMessage()
			if rErr != nil {
				forwardWSCloseFromErr(rErr, writeClientClose)
				return
			}
			if !isServer && entry.Scope != "full" {
				if mt != websocket.TextMessage {
					writeClientClose(websocket.ClosePolicyViolation, "binary ws blocked")
					return
				}
				curAllowFiles := allowFiles
				if entry.Token != "" {
					if cur, ok := s.isShareStillValid(entry.Token); ok {
						curAllowFiles = effectiveAllowFiles(&cur)
					}
				}
				var msg map[string]any
				if json.Unmarshal(payload, &msg) == nil && msg != nil {
					sid, _ := msg["streamId"].(string)
					msgType, _ := msg["type"].(string)
					kind, tracked := wf.Kind(sid)
					if msgType == "end" || msgType == "error" {
						wf.Delete(sid)
					}
					if tracked && kind == "silent" {
						continue
					}
					if msgType == "data" && tracked && (kind == "list" || kind == "summary") {
						rawData, _ := json.Marshal(msg["payload"])
						var clean []byte
						if kind == "summary" {
							clean = filterSummariesJSON(rawData, allowedCID, curAllowFiles)
						} else {
							clean = filterTrajectoriesJSON(rawData, allowedCID)
						}
						if len(clean) == 0 {
							continue
						}
						var nextPayload any
						if json.Unmarshal(clean, &nextPayload) == nil {
							msg["payload"] = nextPayload
							if encoded, mErr := json.Marshal(msg); mErr == nil {
								payload = encoded
							}
						}
					}
				}
				// Upstream -> Client frames are filtered by WSFilter (including 30s post-cancel grace).
			}
			if wErr := writeClient(mt, payload); wErr != nil {
				return
			}
		}
	}()

	var srvClientIP, srvUAHash string
	if isServer {
		s.mu.RLock()
		trustProxy := s.cfg.TrustProxy
		s.mu.RUnlock()
		srvClientIP = ResolveClientIP(r, trustProxy)
		srvUAHash = hashUserAgent(r.Header.Get("User-Agent"))
	}

	// Client -> Upstream
	for {
		mt, payload, rErr := clientConn.ReadMessage()
		if rErr != nil {
			forwardWSCloseFromErr(rErr, writeUpstreamClose)
			return
		}
		_ = clientConn.SetReadDeadline(time.Now().Add(wsPongWait))
		if isServer {
			if !s.isServerSessionStillValid(serverSID, srvClientIP, srvUAHash) {
				writeClientClose(websocket.ClosePolicyViolation, "session expired or revoked")
				return
			}
		} else {
			if curEntry, ok := s.isShareStillValid(entry.Token); !ok {
				writeClientClose(websocket.ClosePolicyViolation, "share expired or revoked")
				return
			} else {
				entry = curEntry
				allowFiles = effectiveAllowFiles(&entry)
			}
		}

		if !isServer && entry.Scope != "full" {
			if mt != websocket.TextMessage {
				writeClientClose(websocket.ClosePolicyViolation, "binary ws blocked")
				return
			}
			var msg map[string]any
			if json.Unmarshal(payload, &msg) != nil || msg == nil {
				writeClientClose(websocket.ClosePolicyViolation, "invalid json ws frame")
				return
			}
			msgType, _ := msg["type"].(string)
			sidRaw, sidIsStr := msg["streamId"].(string)
			sid := strings.TrimSpace(sidRaw)
			switch msgType {
			case "ping":
				if !InspectGuestFrame(payload, allowedCID, allowFiles) {
					writeClientClose(websocket.ClosePolicyViolation, "blocked by share firewall")
					return
				}
			case "cancel":
				if !sidIsStr || sid == "" {
					continue
				}
				kind, _ := wf.Kind(sid)
				wf.MarkCanceled(sid)
				if kind == "silent" {
					continue
				}
			case "start":
				if !sidIsStr || sid == "" {
					errResp, _ := json.Marshal(map[string]any{"streamId": msg["streamId"], "type": "end", "statusCode": 400, "error": map[string]any{"code": "invalid_argument", "message": "Invalid or missing streamId"}})
					_ = writeClient(websocket.TextMessage, errResp)
					continue
				}
				msg["streamId"] = sid
				proc, _ := msg["procedure"].(string)
				if proc == "" || strings.Contains(proc, "%") || strings.Contains(proc, "..") || strings.ContainsRune(proc, '\\') {
					errResp, _ := json.Marshal(map[string]any{"streamId": sid, "type": "end", "statusCode": 403, "error": map[string]any{"code": "permission_denied", "message": "Invalid RPC procedure path"}})
					_ = writeClient(websocket.TextMessage, errResp)
					continue
				}
				bodyBytes, _ := json.Marshal(msg["payload"])
				decision := EvaluateRPCPermission(proc, bodyBytes, &entry)
				if !decision.Allowed {
					errResp, _ := json.Marshal(map[string]any{"streamId": sid, "type": "end", "statusCode": maxInt(403, decision.Status), "error": map[string]any{"code": "permission_denied", "message": "Blocked by share policy (" + decision.Reason + ")"}})
					_ = writeClient(websocket.TextMessage, errResp)
					continue
				}
				if decision.EmptySafeResponse {
					isStream, _ := msg["stream"].(bool)
					if isStream && !wf.TrackKind(sid, "silent", maxTrackedWSStreams) {
						errResp, _ := json.Marshal(map[string]any{"streamId": sid, "type": "end", "statusCode": 429, "error": map[string]any{"code": "resource_exhausted", "message": "Too many concurrent streams"}})
						_ = writeClient(websocket.TextMessage, errResp)
						continue
					}
					dataResp, _ := json.Marshal(map[string]any{"streamId": sid, "type": "data", "payload": map[string]any{}})
					_ = writeClient(websocket.TextMessage, dataResp)
					if !isStream {
						endResp, _ := json.Marshal(map[string]any{"streamId": sid, "type": "end", "statusCode": 200})
						_ = writeClient(websocket.TextMessage, endResp)
					}
					continue
				}
				kind := ""
				if decision.FilterSummaries {
					kind = "summary"
				} else if decision.FilterList {
					kind = "list"
				}
				if kind != "" {
					if !wf.TrackKind(sid, kind, maxTrackedWSStreams) {
						errResp, _ := json.Marshal(map[string]any{"streamId": sid, "type": "end", "statusCode": 429, "error": map[string]any{"code": "resource_exhausted", "message": "Too many concurrent streams"}})
						_ = writeClient(websocket.TextMessage, errResp)
						continue
					}
				} else {
					wf.Track(sid)
				}
				hdrs := map[string]any{}
				if inH, ok := msg["headers"].(map[string]any); ok {
					for hk, hv := range inH {
						lk := strings.ToLower(hk)
						if lk == "cookie" || lk == "authorization" || lk == "host" || lk == "origin" || lk == "x-forwarded-for" {
							continue
						}
						if sVal, isStr := hv.(string); isStr {
							hdrs[hk] = []string{sVal}
						} else {
							hdrs[hk] = hv
						}
					}
				}
				if ls.CSRFToken != "" {
					hdrs["x-codeium-csrf-token"] = []string{ls.CSRFToken}
				}
				msg["headers"] = hdrs
				if patched, mErr := json.Marshal(msg); mErr == nil {
					payload = patched
				}
			default:
				if !InspectGuestFrame(payload, allowedCID, allowFiles) || hasBlockedGuestSlashCommand(payload) {
					writeClientClose(websocket.ClosePolicyViolation, "blocked by share firewall")
					return
				}
			}
		}

		if wErr := writeUpstream(mt, payload); wErr != nil {
			return
		}
		select {
		case <-done:
			return
		default:
		}
	}
}
