package sharegw

import (
	"crypto/subtle"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

func sessionKeyPrefix(sid string) string {
	if len(sid) > 8 {
		return sid[:8]
	}
	return sid
}

// IssueBoundedGuestSession records a guest session up to maxGuestSessionsPerShare (FIFO eviction).
func (s *Server) IssueBoundedGuestSession(token, clientIP string, userAgent ...string) string {
	sid, err := randomHexToken(16)
	if err != nil || sid == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sessions == nil {
		s.sessions = map[string][]GuestSession{}
	}
	uaRaw := ""
	if len(userAgent) > 0 {
		uaRaw = userAgent[0]
	}
	uaHash := hashUserAgent(uaRaw)
	if sh, ok := s.shares[token]; ok {
		if sh.OneTime && !sh.EntryConsumed {
			sh.EntryConsumed = true
			sh.ConsumedAt = time.Now().UnixMilli()
		}
		if (sh.MaxViewers > 0 || s.cfg.LockFirstDevice) && sh.BoundIP == "" && clientIP != "" {
			sh.BoundIP = clientIP
			sh.BoundUAHash = uaHash
		}
		sh.LastIP = clientIP
		sh.LastSeenAt = time.Now().UnixMilli()
		s.shares[token] = sh
		if sh.OneTime || sh.MaxViewers > 0 || s.cfg.LockFirstDevice {
			_ = s.persistUnlocked()
		}
	}
	list := s.sessions[token]
	now := time.Now().UnixMilli()
	list = append(list, GuestSession{
		ID:        sid,
		CreatedAt: now,
		LastSeen:  now,
		ClientIP:  clientIP,
		UA:        summarizeUserAgent(uaRaw),
		UAHash:    uaHash,
	})
	if len(list) > maxGuestSessionsPerShare {
		list = list[len(list)-maxGuestSessionsPerShare:]
	}
	s.sessions[token] = list
	return sid
}

func (s *Server) findGuestSessionLocked(token, sid string) (GuestSession, bool) {
	if token == "" || sid == "" {
		return GuestSession{}, false
	}
	for _, sess := range s.sessions[token] {
		if len(sess.ID) == len(sid) && subtle.ConstantTimeCompare([]byte(sess.ID), []byte(sid)) == 1 {
			return sess, true
		}
	}
	return GuestSession{}, false
}

func (s *Server) verifyGuestSessionLocked(token, sid string, entry ShareEntry, cfg Config, ip, uaHash string, isWS bool) bool {
	sess, ok := s.findGuestSessionLocked(token, sid)
	if !ok {
		return false
	}
	if entry.MaxViewers > 0 || cfg.LockFirstDevice {
		if !matchesDeviceLock(entry.BoundIP, entry.BoundUAHash, ip, uaHash, isWS) {
			return false
		}
		if !matchesDeviceLock(sess.ClientIP, sess.UAHash, ip, uaHash, isWS) {
			return false
		}
	}
	return true
}

// VerifyGuestCookie reports whether sid is a valid active session for token.
func (s *Server) VerifyGuestCookie(token, sid string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.findGuestSessionLocked(token, sid)
	return ok
}

// VerifyGuestCookieForRequest reports whether sid is valid for token and satisfies device lock binding.
func (s *Server) VerifyGuestCookieForRequest(token, sid string, r *http.Request) bool {
	if token == "" || sid == "" || r == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	entry, exists := s.shares[token]
	if !exists || entry.Revoked {
		return false
	}
	if entry.ExpiresAt > 0 && time.Now().UnixMilli() >= entry.ExpiresAt {
		return false
	}
	ip := ResolveClientIP(r, s.cfg.TrustProxy)
	uaHash := hashUserAgent(r.Header.Get("User-Agent"))
	return s.verifyGuestSessionLocked(token, sid, entry, s.cfg, ip, uaHash, websocket.IsWebSocketUpgrade(r))
}

// VerifyServerCookie reports whether sid matches a live Server Mode login session.
func (s *Server) VerifyServerCookie(sid string) bool {
	if sid == "" {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	ss, ok := s.srvSessions[sid]
	if !ok {
		return false
	}
	return ss.ExpiresAt == 0 || time.Now().UnixMilli() < ss.ExpiresAt
}

func (s *Server) verifyServerSessionRequest(r *http.Request) (string, bool) {
	if r == nil {
		return "", false
	}
	c, err := r.Cookie(serverSessionCookieName)
	if err != nil || c == nil || c.Value == "" {
		return "", false
	}
	sid := c.Value
	s.mu.Lock()
	defer s.mu.Unlock()
	ss, ok := s.srvSessions[sid]
	if !ok {
		return "", false
	}
	now := time.Now().UnixMilli()
	if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
		delete(s.srvSessions, sid)
		return "", false
	}
	ip := ResolveClientIP(r, s.cfg.TrustProxy)
	uaHash := hashUserAgent(r.Header.Get("User-Agent"))
	if s.cfg.LockFirstDevice {
		if !matchesDeviceLock(ss.BoundIP, ss.UAHash, ip, uaHash, websocket.IsWebSocketUpgrade(r)) {
			return "", false
		}
	}
	ss.LastIP = ip
	ss.LastSeenAt = now
	ss.HTTPActiveUntil = now + 45*1000
	s.srvSessions[sid] = ss
	return sid, true
}

// HandleAuthLogin authenticates share/server password submissions safely via html/template & ipuser rate limiter.
func (s *Server) HandleAuthLogin(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	cfg := s.cfg
	ls := s.lsAuth
	s.mu.RUnlock()
	ip := ResolveClientIP(r, cfg.TrustProxy)
	if s.limiter.IsBlocked(ip) {
		http.Error(w, "too many attempts", http.StatusTooManyRequests)
		return
	}
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
	if r.Method == http.MethodGet {
		tok := r.URL.Query().Get("token")
		nxt := NormalizeLoginNextPath(r.URL.Query().Get("next"))
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_ = loginPageTmpl.Execute(w, map[string]any{
			"Title":      "Antigravity Share",
			"Token":      tok,
			"Next":       nxt,
			"ServerMode": tok == "" && cfg.Enabled,
		})
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !IsSameOriginGatewayRequest(r, cfg) {
		http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad form", http.StatusBadRequest)
		return
	}
	tok := strings.TrimSpace(r.FormValue("token"))
	nxt := NormalizeLoginNextPath(r.FormValue("next"))
	overHTTPS := IsRequestOverHTTPS(r, cfg.TrustProxy)
	if tok == "" {
		if !cfg.Enabled {
			http.Error(w, "server mode disabled", http.StatusNotFound)
			return
		}
		s.handleServerAuthLogin(w, r, cfg, ip, nxt, overHTTPS)
		return
	}

	uaRaw := r.Header.Get("User-Agent")
	uaHash := hashUserAgent(uaRaw)
	now := time.Now().UnixMilli()
	s.mu.Lock()
	entry, exists := s.shares[tok]
	if exists && ((entry.ExpiresAt > 0 && now >= entry.ExpiresAt) || entry.Revoked) {
		delete(s.shares, tok)
		delete(s.sessions, tok)
		s.mu.Unlock()
		http.Error(w, "share link expired", http.StatusGone)
		return
	}
	if !exists {
		s.mu.Unlock()
		s.limiter.RecordFailure(ip)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Antigravity Share", "Token": tok, "Error": "Invalid password"})
		return
	}
	if !isSocketAllowedForShare(entry, r, cfg) {
		s.mu.Unlock()
		http.Error(w, "forbidden interface", http.StatusForbidden)
		return
	}
	if (entry.MaxViewers > 0 || cfg.LockFirstDevice) && !matchesDeviceLock(entry.BoundIP, entry.BoundUAHash, ip, uaHash, false) {
		s.mu.Unlock()
		http.Error(w, "Share link locked to first device", http.StatusForbidden)
		return
	}
	if entry.OneTime && entry.EntryConsumed {
		hasExisting := false
		if c, err := r.Cookie(guestSessionCookieName); err == nil {
			if cTok, cSID, hasSep := strings.Cut(c.Value, ":"); hasSep && cTok == tok {
				hasExisting = s.verifyGuestSessionLocked(tok, cSID, entry, cfg, ip, uaHash, false)
			}
		}
		if !hasExisting {
			s.mu.Unlock()
			http.Error(w, "One-time share link already used", http.StatusGone)
			return
		}
	}
	s.mu.Unlock()

	passOK := verifySharePasswordHash(r.FormValue("password"), entry.PasswordHash)
	if !passOK {
		s.limiter.RecordFailure(ip)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Antigravity Share", "Token": tok, "Error": "Invalid password"})
		return
	}
	s.limiter.Reset(ip)
	sid := s.IssueBoundedGuestSession(tok, ip, uaRaw)
	if sid == "" {
		http.Error(w, "session error", http.StatusInternalServerError)
		return
	}
	setGuestCookie(w, tok, sid, overHTTPS)
	dest := "/s/" + url.PathEscape(tok)
	if ls.Port > 0 {
		cid := entry.CascadeID
		if cid == "" {
			cid = entry.ConversationID
		}
		if entry.Scope == "full" {
			dest = "/"
		} else if cid != "" {
			dest = "/c/" + url.PathEscape(cid)
		}
	}
	http.Redirect(w, r, dest, http.StatusSeeOther)
}

func (s *Server) handleServerAuthLogin(w http.ResponseWriter, r *http.Request, cfg Config, ip, nxt string, overHTTPS bool) {
	user := strings.TrimSpace(r.FormValue("username"))
	ipUserKey := fmt.Sprintf("ipuser:%s:%s", ip, strings.ToLower(user))
	if s.limiter.IsBlocked(ipUserKey) {
		http.Error(w, "too many attempts", http.StatusTooManyRequests)
		return
	}
	userOK := len(user) == len(cfg.Username) && subtle.ConstantTimeCompare([]byte(user), []byte(cfg.Username)) == 1
	passOK := verifyServerPasswordHash(r.FormValue("password"), cfg.PasswordSalt, cfg.PasswordHash)
	if !userOK || !passOK {
		s.limiter.RecordFailure(ip)
		s.limiter.RecordFailure(ipUserKey)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Antigravity Server", "ServerMode": true, "Next": nxt, "Error": "Invalid username or password"})
		return
	}
	sid, err := randomHexToken(24)
	if err != nil || sid == "" {
		http.Error(w, "session generation failed", http.StatusInternalServerError)
		return
	}
	s.limiter.Reset(ip)
	s.limiter.Reset(ipUserKey)
	now := time.Now().UnixMilli()
	ttl := int64(cfg.TTLMinutes)
	if ttl <= 0 {
		ttl = 720
	}
	sessKey := sessionKeyPrefix(sid)
	s.mu.Lock()
	if s.srvSessions == nil {
		s.srvSessions = map[string]ServerSessionInfo{}
	}
	for k, ss := range s.srvSessions {
		if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
			delete(s.srvSessions, k)
		}
	}
	var evictedID string
	if len(s.srvSessions) >= maxServerSessions {
		var oldestKey string
		var oldestTS int64 = 1<<62 - 1
		for k, ss := range s.srvSessions {
			ts := ss.LastSeenAt
			if ts == 0 {
				ts = ss.CreatedAt
			}
			if ts < oldestTS {
				oldestTS = ts
				oldestKey = k
			}
		}
		if oldestKey != "" {
			evictedID = oldestKey
			delete(s.srvSessions, oldestKey)
		}
	}
	uaRaw := r.Header.Get("User-Agent")
	s.srvSessions[sid] = ServerSessionInfo{
		ID:         sid,
		SessionKey: sessKey,
		Username:   user,
		BoundIP:    ip,
		UA:         summarizeUserAgent(uaRaw),
		UAHash:     hashUserAgent(uaRaw),
		LastIP:     ip,
		LastSeenAt: now,
		CreatedAt:  now,
		ExpiresAt:  now + ttl*60*1000,
	}
	s.recordHistoryUnlocked(ShareHistoryEvent{
		TS:         now,
		Type:       "connected",
		TargetType: "server",
		Scope:      "server",
		SessionKey: sessKey,
		Title:      "Server Mode",
		Username:   user,
		IP:         ip,
		UA:         summarizeUserAgent(uaRaw),
		ExpiresAt:  now + ttl*60*1000,
		Details:    "Server login succeeded",
	})
	_ = s.persistUnlocked()
	s.mu.Unlock()
	if evictedID != "" {
		s.closeServerWebSockets(evictedID)
	}
	http.SetCookie(w, &http.Cookie{
		Name:     serverSessionCookieName,
		Value:    sid,
		Path:     "/",
		HttpOnly: true,
		Secure:   overHTTPS,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(ttl * 60),
	})
	http.Redirect(w, r, nxt, http.StatusSeeOther)
}
