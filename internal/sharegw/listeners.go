package sharegw

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
)

type modeListener struct {
	addr   string
	port   int
	ln     net.Listener
	srv    *http.Server
	engine *gin.Engine
}

type listenerMgr struct {
	mu    sync.Mutex
	modes map[string]*modeListener
}

func newListenerMgr() *listenerMgr {
	return &listenerMgr{modes: map[string]*modeListener{}}
}

func init() {
	gin.SetMode(gin.ReleaseMode)
}

func (s *Server) ensurePruneLoop() {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	s.pruneOnce.Do(func() {
		go func() {
			tk := time.NewTicker(15 * time.Second)
			defer tk.Stop()
			for {
				select {
				case <-s.pruneStop:
					return
				case <-tk.C:
					s.pruneExpiredSharesNow()
				}
			}
		}()
	})
}

func (s *Server) buildModeEngine(scope string) *gin.Engine {
	eng := gin.New()
	eng.Use(gin.Recovery())
	s.mu.RLock()
	trustProxy := s.cfg.TrustProxy
	s.mu.RUnlock()
	if trustProxy {
		_ = eng.SetTrustedProxies([]string{"127.0.0.1/32", "::1/128"})
	} else {
		_ = eng.SetTrustedProxies(nil)
	}
	eng.NoRoute(func(c *gin.Context) {
		c.Status(http.StatusOK)
		s.serveGatewayHTTP(c.Writer, c.Request, scope)
	})
	return eng
}

func (s *Server) ensureModeListener(scope, bindHost string, port int) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	if scope == "" || port < 1024 || port > 65535 || s.listeners == nil {
		return
	}
	host := strings.TrimSpace(bindHost)
	if host == "" {
		host = "0.0.0.0"
	}
	addr := fmt.Sprintf("%s:%d", host, port)

	s.listeners.mu.Lock()
	defer s.listeners.mu.Unlock()
	if cur, ok := s.listeners.modes[scope]; ok {
		if cur.addr == addr {
			return
		}
		s.stopModeLocked(scope)
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return
	}
	eng := s.buildModeEngine(scope)
	hSrv := &http.Server{
		Handler:           eng,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	s.listeners.modes[scope] = &modeListener{addr: addr, port: port, ln: ln, srv: hSrv, engine: eng}
	s.ensurePruneLoop()
	if scope == "server" {
		s.mu.Lock()
		s.ensureNotificationWatcherLocked()
		s.mu.Unlock()
	}
	go func() { _ = hSrv.Serve(ln) }()
}

func (s *Server) stopModeLocked(scope string) {
	if s.listeners == nil {
		return
	}
	cur, ok := s.listeners.modes[scope]
	if !ok {
		return
	}
	delete(s.listeners.modes, scope)
	_ = cur.ln.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	_ = cur.srv.Shutdown(ctx)
}

// StopModeListener closes a running share listener cleanly.
func (s *Server) StopModeListener(scope string) {
	if s.listeners == nil {
		return
	}
	s.listeners.mu.Lock()
	s.stopModeLocked(scope)
	s.listeners.mu.Unlock()
}

// ShutdownListeners terminates all active share listeners and periodic expiry timers.
func (s *Server) ShutdownListeners() {
	select {
	case <-s.pruneStop:
	default:
		close(s.pruneStop)
	}
	if s.listeners == nil {
		return
	}
	s.listeners.mu.Lock()
	for sc := range s.listeners.modes {
		s.stopModeLocked(sc)
	}
	s.listeners.mu.Unlock()
}

// RunningModes reports which share mode ports are actively bound and serving.
func (s *Server) RunningModes() map[string]bool {
	out := map[string]bool{"chat": false, "full": false, "server": false}
	if s.listeners == nil {
		return out
	}
	s.listeners.mu.Lock()
	for sc := range s.listeners.modes {
		out[sc] = true
	}
	s.listeners.mu.Unlock()
	return out
}

func (s *Server) handleGatewayLogout(w http.ResponseWriter, r *http.Request, cfg Config) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !IsSameOriginGatewayMutationAllowed(r, cfg) {
		http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
		return
	}
	var srvSIDHash, guestTok, guestSID string
	if c, err := r.Cookie(serverSessionCookieName); err == nil && c != nil && c.Value != "" {
		srvSIDHash = hashServerSessionID(c.Value)
	}
	if c, err := r.Cookie(guestSessionCookieName); err == nil && c != nil && c.Value != "" {
		if tok, sid, ok := strings.Cut(c.Value, ":"); ok && tok != "" && sid != "" {
			guestTok = tok
			guestSID = sid
		}
	}
	if srvSIDHash != "" || (guestTok != "" && guestSID != "") {
		s.mu.Lock()
		changed := false
		if srvSIDHash != "" {
			if _, ok := s.srvSessions[srvSIDHash]; ok {
				delete(s.srvSessions, srvSIDHash)
				changed = true
			}
		}
		if guestTok != "" && guestSID != "" {
			list := s.sessions[guestTok]
			filtered := make([]GuestSession, 0, len(list))
			for _, gs := range list {
				if gs.ID != guestSID {
					filtered = append(filtered, gs)
				}
			}
			if len(filtered) == 0 {
				delete(s.sessions, guestTok)
			} else {
				s.sessions[guestTok] = filtered
			}
		}
		if changed {
			_ = s.persistUnlocked()
		}
		s.mu.Unlock()
		if srvSIDHash != "" {
			s.closeServerWebSockets(srvSIDHash)
		}
		if guestTok != "" && guestSID != "" {
			s.closeGuestSessionWebSockets(guestTok, guestSID)
		}
	}
	overHTTPS := IsRequestOverHTTPS(r, cfg.TrustProxy)
	http.SetCookie(w, &http.Cookie{Name: serverSessionCookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: overHTTPS, SameSite: http.SameSiteLaxMode})
	http.SetCookie(w, &http.Cookie{Name: guestSessionCookieName, Value: "", Path: "/", MaxAge: -1, HttpOnly: true, Secure: overHTTPS, SameSite: http.SameSiteLaxMode})
	w.Header().Set("Content-Type", "application/json")
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func (s *Server) serveGatewayHTTP(w http.ResponseWriter, r *http.Request, scope string) {
	normPath, _, trimmedPath, fullURL, ok := NormalizeGatewayURL(r.URL.RequestURI())
	if !ok {
		http.Error(w, "invalid url", http.StatusBadRequest)
		return
	}
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()

	if !IsAllowedGatewayHostHeader(r, cfg, scope == "server" || cfg.Enabled) {
		http.Error(w, "forbidden host header", http.StatusForbidden)
		return
	}
	if trimmedPath == "/healthz" || trimmedPath == "/health" {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if scope == "server" {
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "scope": scope})
		return
	}
	if trimmedPath == "/_auth/login" {
		s.HandleAuthLoginScoped(w, r, scope)
		return
	}
	if trimmedPath == "/_auth/logout" {
		s.handleGatewayLogout(w, r, cfg)
		return
	}
	if scope != "server" && (trimmedPath == "/s" || strings.HasPrefix(normPath, "/s/")) {
		s.serveShareRequest(w, r, scope)
		return
	}
	if scope == "server" {
		s.serveServerSessionRequest(w, r, normPath, trimmedPath, fullURL)
		return
	}
	entry, guestSID, authOK := s.resolveGuestFromCookie(r)
	if !authOK {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if (scope == "full" && entry.Scope != "full") || (scope == "chat" && entry.Scope == "full") {
		http.Error(w, "forbidden: share scope mismatch", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		if !IsSameOriginGatewayMutationAllowed(r, cfg) {
			http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
			return
		}
	}
	if strings.HasPrefix(normPath, "/_suite/") {
		if s.ServeSuiteAsset(w, r, entry, false) {
			return
		}
		http.Error(w, "asset not found", http.StatusNotFound)
		return
	}
	if trimmedPath == "/sw.js" || strings.HasPrefix(trimmedPath, "/api/server/push/") {
		http.Error(w, "forbidden route in guest share session", http.StatusForbidden)
		return
	}
	if entry.Scope == "full" && s.tryHandleGatewayAPI(w, r, trimmedPath, entry, false) {
		return
	}
	if entry.Scope != "full" {
		if isBlockedGuestPagePath(trimmedPath, &entry) {
			http.Error(w, "forbidden route in guest share session", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !isConnectRPCPath(normPath) && trimmedPath != "/connect-websocket" {
			http.Error(w, "forbidden method in guest share session", http.StatusForbidden)
			return
		}
	}
	if trimmedPath == "/connect-websocket" || websocket.IsWebSocketUpgrade(r) {
		if trimmedPath != "/connect-websocket" && entry.Scope != "full" {
			http.Error(w, "forbidden ws route in guest session", http.StatusForbidden)
			return
		}
		s.serveGuestWebSocket(w, r, entry, effectiveAllowFiles(&entry), guestSID)
		return
	}
	ls := s.resolveLSAuth()
	if ls.Port > 0 {
		s.proxyToLSWithShare(w, r, ls, &entry)
		return
	}
	http.Error(w, "Language Server is not running", http.StatusServiceUnavailable)
}

func (s *Server) serveServerSessionRequest(w http.ResponseWriter, r *http.Request, normPath, trimmedPath, fullURL string) {
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	if IsRequestOverHTTPS(r, cfg.TrustProxy) {
		w.Header().Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
	if !cfg.Enabled {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && normPath == "/favicon.ico" {
		s.servePWAFavicon(w, r, 64)
		return
	}
	if (r.Method == http.MethodGet || r.Method == http.MethodHead) && (normPath == "/_suite/icon-192.png" || normPath == "/_suite/icon-512.png" || normPath == "/_suite/badge-96.png" || normPath == "/_suite/favicon.png") {
		if s.ServeSuiteAsset(w, r, ShareEntry{Scope: "full"}, true) {
			return
		}
	}
	sid, ok := s.verifyServerSessionRequest(r)
	if !ok {
		if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html") && r.Method == http.MethodGet {
			nextSafe := NormalizeLoginNextPath(fullURL)
			loc := "/_auth/login"
			if nextSafe != "/" {
				loc += "?next=" + url.QueryEscape(nextSafe)
			}
			http.Redirect(w, r, loc, http.StatusSeeOther)
			return
		}
		http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
		if !IsSameOriginGatewayMutationAllowed(r, cfg) {
			http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
			return
		}
	}
	if strings.HasPrefix(normPath, "/_suite/") {
		if s.ServeSuiteAsset(w, r, ShareEntry{Scope: "full"}, true) {
			return
		}
		http.Error(w, "asset not found", http.StatusNotFound)
		return
	}
	if trimmedPath == "/sw.js" {
		s.serveServiceWorkerJS(w, r)
		return
	}
	if strings.HasPrefix(trimmedPath, "/api/server/push/") {
		s.handleServerPushAPI(w, r, trimmedPath)
		return
	}
	srvEntry := ShareEntry{Scope: "full", Interactive: true, AllowFiles: true, AllowFileWrite: true, AllowCommands: true, AllowShare: true}
	if s.tryHandleGatewayAPI(w, r, trimmedPath, srvEntry, true) {
		return
	}
	if websocket.IsWebSocketUpgrade(r) {
		s.serveServerWebSocket(w, r, sid, cfg)
		return
	}
	ls := s.resolveLSAuth()
	if ls.Port > 0 {
		s.proxyToLSWithShare(w, r, ls, nil)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":          true,
		"serverMode":  true,
		"lsConnected": false,
		"message":     "Server Mode active — open Antigravity workspace to attach Language Server.",
	})
}

func (s *Server) allowWSUpgradeOrigin(r *http.Request) bool {
	if checkWSOrigin(r) {
		return true
	}
	if s == nil {
		return false
	}
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()
	return IsSameOriginGatewayRequest(r, cfg)
}

func (s *Server) serveServerWebSocket(w http.ResponseWriter, r *http.Request, sid string, cfg Config) {
	if !IsSameOriginGatewayRequest(r, cfg) {
		http.Error(w, "forbidden ws origin", http.StatusForbidden)
		return
	}
	if !s.canAcceptServerWS(sid, maxServerWSPerSession, maxServerWSConns) {
		http.Error(w, "too many active websocket connections", http.StatusTooManyRequests)
		return
	}
	ls := s.resolveLSAuth()
	if ls.Port <= 0 {
		http.Error(w, "Language Server is not running", http.StatusServiceUnavailable)
		return
	}
	upConn, ls, dialErr := s.dialLSWebSocketWithFallback(r, ls)
	if dialErr != nil || upConn == nil {
		http.Error(w, "Language Server websocket unavailable", http.StatusBadGateway)
		return
	}
	conn, err := s.upgrader.Upgrade(w, r, negotiatedSubprotocolHeader(r, upConn))
	if err != nil {
		_ = upConn.Close()
		return
	}
	defer func() {
		s.unregisterLiveWS(conn)
		_ = conn.Close()
	}()
	ip := ResolveClientIP(r, cfg.TrustProxy)
	ua := summarizeUserAgent(r.Header.Get("User-Agent"))
	s.registerLiveWS(conn, nil, sid, ip, ua, true)
	srvEntry := ShareEntry{Scope: "full", Interactive: true, AllowFiles: true, AllowFileWrite: true, AllowCommands: true, AllowShare: true}
	s.bridgeWebSocketWithUpstream(conn, upConn, r, ls, srvEntry, true, true, sid)
}
