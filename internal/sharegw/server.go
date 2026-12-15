package sharegw

import (
	"encoding/json"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/gorilla/websocket"
	"golang.org/x/sync/singleflight"
)

type wsStreamState struct {
	expiresAt time.Time
	kind      string
}

// WSFilter tracks active and canceling WebSocket streams so post-cancel frames NEVER leak unredacted.
type WSFilter struct {
	mu            sync.Mutex
	activeStreams map[string]wsStreamState
	grace         time.Duration
}

// NewWSFilter constructs a WSFilter with a post-cancel grace window preventing in-flight leaks.
func NewWSFilter(cancelGrace time.Duration) *WSFilter {
	if cancelGrace <= 0 {
		cancelGrace = 5 * time.Second
	}
	return &WSFilter{
		activeStreams: map[string]wsStreamState{},
		grace:         cancelGrace,
	}
}

func (f *WSFilter) sweepExpiredLocked(now time.Time) {
	for id, st := range f.activeStreams {
		if !st.expiresAt.IsZero() && now.After(st.expiresAt) {
			delete(f.activeStreams, id)
		}
	}
}

// Track registers a streamID for active firewall filtering.
func (f *WSFilter) Track(streamID string) {
	_ = f.TrackKind(streamID, "", 0)
}

// TrackKind registers a streamID with its stream classification ("", "list", "summary", "silent")
// and an optional cap on active classified streams.
func (f *WSFilter) TrackKind(streamID, kind string, maxClassified int) bool {
	if streamID == "" {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sweepExpiredLocked(time.Now())
	if kind != "" && maxClassified > 0 {
		if _, exists := f.activeStreams[streamID]; !exists {
			count := 0
			for _, st := range f.activeStreams {
				if st.kind == kind {
					count++
				}
			}
			if count >= maxClassified {
				return false
			}
		}
	}
	f.activeStreams[streamID] = wsStreamState{kind: kind}
	return true
}

// MarkCanceled transitions streamID into delayed grace cleanup instead of removing filtering early.
func (f *WSFilter) MarkCanceled(streamID string) {
	if streamID == "" {
		return
	}
	f.mu.Lock()
	if st, ok := f.activeStreams[streamID]; ok {
		st.expiresAt = time.Now().Add(f.grace)
		f.activeStreams[streamID] = st
	}
	f.mu.Unlock()
}

// Delete removes streamID once upstream terminates the stream cleanly.
func (f *WSFilter) Delete(streamID string) {
	if streamID == "" {
		return
	}
	f.mu.Lock()
	delete(f.activeStreams, streamID)
	f.mu.Unlock()
}

// Kind returns the tracked classification for streamID if active or within cancel grace.
func (f *WSFilter) Kind(streamID string) (string, bool) {
	if streamID == "" {
		return "", false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	st, ok := f.activeStreams[streamID]
	if !ok {
		return "", false
	}
	if !st.expiresAt.IsZero() && time.Now().After(st.expiresAt) {
		delete(f.activeStreams, streamID)
		return "", false
	}
	return st.kind, true
}

// IsFiltered reports whether streamID still requires filtering (including post-cancel in-flight grace).
func (f *WSFilter) IsFiltered(streamID string) bool {
	_, ok := f.Kind(streamID)
	return ok
}

// InspectGuestFrame applies fail-closed firewall rules to an upstream/downstream WebSocket frame.
func InspectGuestFrame(payload []byte, allowedConvID string, allowFiles bool) bool {
	if HasSensitiveHostPath(payload, allowFiles, allowedConvID) {
		return false
	}
	if ReferencesForeignConversation(payload, allowedConvID) {
		return false
	}
	return true
}

// Server provides the Go Share Gateway HTTP & WebSocket firewall handler.
type Server struct {
	mu                sync.RWMutex
	cfg               Config
	ports             ModePorts
	shares            map[string]ShareEntry
	sessions          map[string][]GuestSession
	srvSessions       map[string]ServerSessionInfo
	history           []ShareHistoryEvent
	lsAuth            LSAuthInfo
	limiter           *RateLimiter
	userLimiter       *RateLimiter
	upgrader          websocket.Upgrader
	listeners         *listenerMgr
	liveConns         map[*websocket.Conn]*liveWSConn
	localRouter       LocalRouterHook
	mintFlight        singleflight.Group
	pruneStop         chan struct{}
	pruneOnce         sync.Once
	pushMgr           *pushManager
	notifyOnceStarted bool
}

func checkWSOrigin(r *http.Request) bool {
	orig := strings.TrimSpace(r.Header.Get("Origin"))
	if orig == "" {
		return true
	}
	u, err := url.Parse(orig)
	if err != nil {
		return false
	}
	if !strings.EqualFold(u.Scheme, "http") && !strings.EqualFold(u.Scheme, "https") {
		return false
	}
	if u.Host != "" && strings.EqualFold(u.Host, r.Host) {
		return true
	}
	reqHost := NormalizeSocketIP(r.Host)
	origHost := NormalizeSocketIP(u.Hostname())
	isLoop := func(h string) bool { return h == "127.0.0.1" || h == "localhost" || h == "::1" }
	return (reqHost == "127.0.0.1" || strings.EqualFold(extractHostname(r.Host), "localhost") || reqHost == "::1") &&
		(origHost == "127.0.0.1" || strings.EqualFold(extractHostname(u.Hostname()), "localhost") || origHost == "::1" || isLoop(origHost))
}

// NewServer constructs a fail-closed Share Gateway HTTP handler.
func NewServer(cfg Config) *Server {
	if cfg.Username == "" {
		cfg.Username = "admin"
	}
	if cfg.BindIP == "" {
		cfg.BindIP = "127.0.0.1"
	}
	if cfg.Port < 1024 {
		cfg.Port = DefaultServerPort
	}
	if cfg.TTLMinutes <= 0 {
		cfg.TTLMinutes = 720
	}
	s := &Server{
		cfg:         cfg,
		ports:       ModePorts{Chat: DefaultChatPort, Full: DefaultFullPort, Server: cfg.Port},
		shares:      map[string]ShareEntry{},
		sessions:    map[string][]GuestSession{},
		srvSessions: map[string]ServerSessionInfo{},
		limiter:     NewRateLimiter(1024, 5, 5*time.Minute, 15*time.Minute),
		userLimiter: NewRateLimiter(256, 20, 10*time.Minute, 15*time.Minute),
		listeners:   newListenerMgr(),
		liveConns:   map[*websocket.Conn]*liveWSConn{},
		pruneStop:   make(chan struct{}),
		pushMgr:     newPushManager(),
	}
	s.upgrader = websocket.Upgrader{
		CheckOrigin:       s.allowWSUpgradeOrigin,
		EnableCompression: true,
	}
	return s
}

// SetLocalRouter configures the internal DaemonServer proxy hook for Full Access & Server Mode /api/* calls.
func (s *Server) SetLocalRouter(h http.Handler, internalToken string) {
	s.mu.Lock()
	s.localRouter = LocalRouterHook{Handler: h, InternalToken: internalToken}
	s.mu.Unlock()
}

// PutShare registers a share link token cleanly for tests or controller sync.
func (s *Server) PutShare(e ShareEntry) {
	s.mu.Lock()
	s.shares[e.Token] = e
	s.mu.Unlock()
}

// SetConfig updates runtime gateway config.
func (s *Server) SetConfig(c Config) {
	s.mu.Lock()
	s.cfg = c
	s.mu.Unlock()
}

// ServeHTTP enforces fail-closed guest route boundaries and blocks ConnectRPC GET ?message= smuggling.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.serveShareRequest(w, r, "")
}

func cloneRequestWithPath(r *http.Request, newPath string) *http.Request {
	r2 := r.Clone(r.Context())
	if r2.URL != nil {
		u2 := *r2.URL
		u2.Path = newPath
		u2.RawPath = ""
		r2.URL = &u2
	}
	return r2
}

func (s *Server) serveShareRequest(w http.ResponseWriter, r *http.Request, scope string) {
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()
	ls := s.resolveLSAuth()

	if !cfg.AllowShare {
		http.Error(w, "share gateway disabled", http.StatusForbidden)
		return
	}
	ip := ResolveClientIP(r, cfg.TrustProxy)
	if s.limiter.IsBlocked(ip) {
		http.Error(w, "too many attempts", http.StatusTooManyRequests)
		return
	}
	normPath, _, _, _, ok := NormalizeGatewayURL(r.URL.RequestURI())
	if !ok {
		http.Error(w, "invalid url", http.StatusBadRequest)
		return
	}
	token, rest, effectivePath, effectiveTrimmed, hasShare := parseSharePath(normPath)
	if !hasShare || token == "" {
		http.Error(w, "missing share token", http.StatusNotFound)
		return
	}
	if strings.EqualFold(r.Method, http.MethodGet) && r.URL.Query().Has("message") && !isConnectRPCPath(effectivePath) {
		http.Error(w, "query message smuggling blocked", http.StatusForbidden)
		return
	}

	uaRaw := r.Header.Get("User-Agent")
	uaHash := hashUserAgent(uaRaw)
	isWS := websocket.IsWebSocketUpgrade(r)
	var guestSID string
	var hasValidCookie bool

	s.mu.Lock()
	entry, exists := s.shares[token]
	if exists && ((entry.ExpiresAt > 0 && time.Now().UnixMilli() >= entry.ExpiresAt) || entry.Revoked) {
		delete(s.shares, token)
		delete(s.sessions, token)
		s.mu.Unlock()
		http.Error(w, "share link expired", http.StatusGone)
		return
	}
	if !exists {
		s.mu.Unlock()
		s.limiter.RecordFailure(ip)
		http.Error(w, "invalid share token", http.StatusNotFound)
		return
	}
	if (scope == "full" && entry.Scope != "full") || (scope == "chat" && entry.Scope == "full") {
		s.mu.Unlock()
		http.Error(w, "forbidden: share scope mismatch", http.StatusForbidden)
		return
	}
	if !isSocketAllowedForShare(entry, r, cfg) {
		s.mu.Unlock()
		http.Error(w, "forbidden interface", http.StatusForbidden)
		return
	}
	if (entry.MaxViewers > 0 || cfg.LockFirstDevice) && !matchesDeviceLock(entry.BoundIP, entry.BoundUAHash, ip, uaHash, isWS) {
		s.mu.Unlock()
		http.Error(w, "Share link locked to first device", http.StatusForbidden)
		return
	}
	if c, err := r.Cookie(guestSessionCookieName); err == nil {
		if cTok, cSID, hasSep := strings.Cut(c.Value, ":"); hasSep && cTok == token {
			if s.verifyGuestSessionLocked(token, cSID, entry, cfg, ip, uaHash, isWS) {
				guestSID = cSID
				hasValidCookie = true
			}
		} else if !hasSep && s.verifyGuestSessionLocked(token, c.Value, entry, cfg, ip, uaHash, isWS) {
			guestSID = c.Value
			hasValidCookie = true
		}
	}
	if entry.OneTime && entry.EntryConsumed && !hasValidCookie {
		s.mu.Unlock()
		http.Error(w, "One-time share link already used", http.StatusGone)
		return
	}
	s.mu.Unlock()

	if entry.PasswordHash != "" {
		passOK := hasValidCookie || verifySharePasswordHash(r.Header.Get("X-Share-Password"), entry.PasswordHash)
		if !passOK {
			s.limiter.RecordFailure(ip)
			if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html") {
				csrfTok := issueLoginCSRFToken(w, r, IsRequestOverHTTPS(r, cfg.TrustProxy))
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusUnauthorized)
				_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Antigravity Share", "Token": token, "CSRF": csrfTok})
				return
			}
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
	}

	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		if !IsSameOriginGatewayMutationAllowed(r, cfg) {
			http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
			return
		}
	}

	if strings.HasPrefix(effectivePath, "/_suite/") {
		if s.ServeSuiteAsset(w, cloneRequestWithPath(r, effectivePath), entry, false) {
			return
		}
		http.Error(w, "asset not found", http.StatusNotFound)
		return
	}

	if entry.Scope == "full" && s.tryHandleGatewayAPI(w, cloneRequestWithPath(r, effectivePath), effectiveTrimmed, entry, false) {
		return
	}

	if entry.Scope != "full" {
		if isBlockedGuestPagePath(effectiveTrimmed, &entry) {
			http.Error(w, "forbidden route in guest share session", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !isConnectRPCPath(effectivePath) && effectiveTrimmed != "/connect-websocket" {
			http.Error(w, "forbidden method in guest share session", http.StatusForbidden)
			return
		}
	}

	if effectiveTrimmed == "/connect-websocket" || isWS {
		if effectiveTrimmed != "/connect-websocket" && entry.Scope != "full" {
			http.Error(w, "forbidden ws route", http.StatusForbidden)
			return
		}
		s.serveGuestWebSocket(w, r, entry, effectiveAllowFiles(&entry), guestSID)
		return
	}

	safeTitle := html.EscapeString(redact.Text(entry.Title))
	if rest == "" && r.Header.Get("Accept") == "application/json" {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"conversationId": entry.ConversationID,
			"cascadeId":      entry.CascadeID,
			"scope":          entry.Scope,
			"title":          safeTitle,
			"interactive":    entry.Interactive,
		})
		return
	}
	if ls.Port > 0 && rest == "" && strings.EqualFold(r.Method, http.MethodGet) {
		if isEntryPrefetchRequest(r) {
			http.Error(w, "prefetch skipped", http.StatusNoContent)
			return
		}
		sid := s.IssueBoundedGuestSession(token, ip, uaRaw)
		if sid == "" {
			http.Error(w, "session error", http.StatusInternalServerError)
			return
		}
		setGuestCookie(w, token, sid, IsRequestOverHTTPS(r, cfg.TrustProxy))
		cid := entry.CascadeID
		if cid == "" {
			cid = entry.ConversationID
		}
		dest := "/"
		if entry.Scope != "full" && cid != "" {
			dest = "/c/" + url.PathEscape(cid)
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "same-origin")
		http.Redirect(w, r, dest, http.StatusFound)
		return
	}
	if ls.Port > 0 && (rest != "" || entry.Scope == "full") {
		s.proxyToLSWithShare(w, r, ls, &entry)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte(fmt.Sprintf("<!doctype html><title>%s</title><h1>%s</h1>", safeTitle, safeTitle)))
}

func (s *Server) serveGuestWebSocket(w http.ResponseWriter, r *http.Request, entry ShareEntry, allowFiles bool, sid string) {
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()
	if !IsSameOriginGatewayRequest(r, cfg) {
		http.Error(w, "forbidden ws origin", http.StatusForbidden)
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer func() {
		s.unregisterLiveWS(conn)
		_ = conn.Close()
	}()
	ip := ResolveClientIP(r, cfg.TrustProxy)
	ua := summarizeUserAgent(r.Header.Get("User-Agent"))
	s.registerLiveWS(conn, &entry, sid, ip, ua, false)

	ls := s.resolveLSAuth()
	if ls.Port > 0 {
		s.bridgeGuestWebSocket(conn, r, ls, entry, allowFiles)
		return
	}

	conn.SetReadLimit(maxRPCBodyBytes)
	wf := NewWSFilter(250 * time.Millisecond)
	allowedCID := entry.CascadeID
	if allowedCID == "" {
		allowedCID = entry.ConversationID
	}
	for {
		mt, payload, rErr := conn.ReadMessage()
		if rErr != nil {
			return
		}
		if entry.Scope != "full" && mt != websocket.TextMessage {
			msg := websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "binary ws blocked")
			_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
			return
		}
		var ctrl struct {
			Type     string `json:"type"`
			StreamID string `json:"streamId"`
		}
		_ = json.Unmarshal(payload, &ctrl)
		if ctrl.Type == "cancel" && ctrl.StreamID != "" {
			wf.MarkCanceled(ctrl.StreamID)
		} else if ctrl.StreamID != "" {
			wf.Track(ctrl.StreamID)
		}
		if !InspectGuestFrame(payload, allowedCID, allowFiles) || hasBlockedGuestSlashCommand(payload) {
			msg := websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "blocked by share firewall")
			_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
			return
		}
		if wErr := conn.WriteMessage(mt, payload); wErr != nil {
			return
		}
	}
}
