package sharegw

import (
	"crypto/subtle"
	"encoding/json"
	"html"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/gorilla/websocket"
)

// Config governs fail-closed Share Gateway defaults.
type Config struct {
	AllowShare bool `json:"allowShare"`
	TrustProxy bool `json:"trustProxy"`
	AllowFiles bool `json:"allowFiles"`
}

// DefaultConfig returns fail-closed defaults (allowShare=false, trustProxy=false, allowFiles=false).
func DefaultConfig() Config {
	return Config{AllowShare: false, TrustProxy: false, AllowFiles: false}
}

// ShareEntry holds one active shared conversation link.
type ShareEntry struct {
	Token          string `json:"token"`
	ConversationID string `json:"conversationId"`
	Title          string `json:"title"`
	PasswordHash   string `json:"passwordHash,omitempty"`
	AllowFiles     bool   `json:"allowFiles"`
	Interactive    bool   `json:"interactive"`
}

// WSFilter tracks active and canceling WebSocket streams so post-cancel frames NEVER leak unredacted.
type WSFilter struct {
	mu            sync.Mutex
	activeStreams map[string]time.Time
	grace         time.Duration
}

// NewWSFilter constructs a WSFilter with a post-cancel grace window preventing in-flight leaks.
func NewWSFilter(cancelGrace time.Duration) *WSFilter {
	if cancelGrace <= 0 {
		cancelGrace = 5 * time.Second
	}
	return &WSFilter{
		activeStreams: map[string]time.Time{},
		grace:         cancelGrace,
	}
}

// Track registers a streamID for active firewall filtering.
func (f *WSFilter) Track(streamID string) {
	if streamID == "" {
		return
	}
	f.mu.Lock()
	f.activeStreams[streamID] = time.Time{} // zero expiry = active
	f.mu.Unlock()
}

// MarkCanceled transitions streamID into delayed grace cleanup instead of removing filtering early.
func (f *WSFilter) MarkCanceled(streamID string) {
	if streamID == "" {
		return
	}
	f.mu.Lock()
	if _, ok := f.activeStreams[streamID]; ok {
		f.activeStreams[streamID] = time.Now().Add(f.grace)
	}
	f.mu.Unlock()
}

// IsFiltered reports whether streamID still requires filtering (including post-cancel in-flight grace).
func (f *WSFilter) IsFiltered(streamID string) bool {
	if streamID == "" {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	exp, ok := f.activeStreams[streamID]
	if !ok {
		return false
	}
	if !exp.IsZero() && time.Now().After(exp) {
		delete(f.activeStreams, streamID)
		return false
	}
	return true
}

// InspectGuestFrame applies fail-closed firewall rules to an upstream/downstream WebSocket frame.
func InspectGuestFrame(payload []byte, allowedConvID string, allowFiles bool) (allow bool) {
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
	mu       sync.RWMutex
	cfg      Config
	shares   map[string]ShareEntry
	limiter  *RateLimiter
	upgrader websocket.Upgrader
}

// checkWSOrigin blocks cross-origin browser WebSocket upgrades while allowing empty-Origin CLI/native clients and same-host upgrades.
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
	reqHost := r.Host
	if h, _, splitErr := net.SplitHostPort(reqHost); splitErr == nil {
		reqHost = h
	}
	reqHost = strings.Trim(strings.ToLower(reqHost), "[]")
	origHost := strings.Trim(strings.ToLower(u.Hostname()), "[]")
	isLoop := func(h string) bool { return h == "127.0.0.1" || h == "localhost" || h == "::1" }
	return isLoop(reqHost) && isLoop(origHost)
}

// NewServer constructs a fail-closed Share Gateway HTTP handler.
func NewServer(cfg Config) *Server {
	return &Server{
		cfg:     cfg,
		shares:  map[string]ShareEntry{},
		limiter: NewRateLimiter(1024, 5, 5*time.Minute, 15*time.Minute),
		upgrader: websocket.Upgrader{
			CheckOrigin: checkWSOrigin,
		},
	}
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
	s.mu.RLock()
	cfg := s.cfg
	s.mu.RUnlock()

	if !cfg.AllowShare {
		http.Error(w, "share gateway disabled", http.StatusForbidden)
		return
	}
	ip := ResolveClientIP(r, cfg.TrustProxy)
	if s.limiter.IsBlocked(ip) {
		http.Error(w, "too many attempts", http.StatusTooManyRequests)
		return
	}
	// Block ConnectRPC unary GET smuggling (?message=...) completely.
	if strings.EqualFold(r.Method, http.MethodGet) && r.URL.Query().Has("message") {
		http.Error(w, "query message smuggling blocked", http.StatusForbidden)
		return
	}

	token := strings.TrimPrefix(r.URL.Path, "/s/")
	token, rest, _ := strings.Cut(token, "/")
	if token == "" {
		http.Error(w, "missing share token", http.StatusNotFound)
		return
	}

	s.mu.RLock()
	entry, ok := s.shares[token]
	s.mu.RUnlock()
	if !ok {
		s.limiter.RecordFailure(ip)
		http.Error(w, "invalid share token", http.StatusNotFound)
		return
	}
	if entry.PasswordHash != "" {
		got := r.Header.Get("X-Share-Password")
		if len(got) != len(entry.PasswordHash) || subtle.ConstantTimeCompare([]byte(got), []byte(entry.PasswordHash)) != 1 {
			s.limiter.RecordFailure(ip)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
	}

	if rest == "connect-websocket" || websocket.IsWebSocketUpgrade(r) {
		s.serveGuestWebSocket(w, r, entry, cfg.AllowFiles)
		return
	}

	// Render title cleanly via html.EscapeString (zero .replace $' / $& interpolation risk).
	safeTitle := html.EscapeString(redact.Text(entry.Title))
	if r.Header.Get("Accept") == "application/json" {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"conversationId": entry.ConversationID,
			"title":          safeTitle,
			"interactive":    entry.Interactive,
		})
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = w.Write([]byte("<!doctype html><title>" + safeTitle + "</title><h1>" + safeTitle + "</h1>"))
}

func (s *Server) serveGuestWebSocket(w http.ResponseWriter, r *http.Request, entry ShareEntry, allowFiles bool) {
	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = conn.Close() }()

	wf := NewWSFilter(250 * time.Millisecond)
	for {
		mt, payload, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var ctrl struct {
			Type     string `json:"type"`
			StreamID string `json:"streamId"`
		}
		if json.Unmarshal(payload, &ctrl) == nil && ctrl.StreamID != "" {
			if ctrl.Type == "cancel" {
				wf.MarkCanceled(ctrl.StreamID)
			} else {
				wf.Track(ctrl.StreamID)
			}
		}
		if !InspectGuestFrame(payload, entry.ConversationID, allowFiles) {
			msg := websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "blocked by share firewall")
			_ = conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
			return
		}
		if err := conn.WriteMessage(mt, payload); err != nil {
			return
		}
	}
}
