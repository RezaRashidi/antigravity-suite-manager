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

// VerifyServerCookie reports whether rawSID matches a live Server Mode login session.
func (s *Server) VerifyServerCookie(rawSID string) bool {
	sidHash := hashServerSessionID(rawSID)
	if sidHash == "" {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	ss, ok := s.srvSessions[sidHash]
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
	sidHash := hashServerSessionID(c.Value)
	if sidHash == "" {
		return "", false
	}
	now := time.Now().UnixMilli()
	ip := ResolveClientIP(r, s.cfg.TrustProxy)
	uaHash := hashUserAgent(r.Header.Get("User-Agent"))
	isWS := websocket.IsWebSocketUpgrade(r)

	s.mu.RLock()
	ss, ok := s.srvSessions[sidHash]
	lockDev := s.cfg.LockFirstDevice
	s.mu.RUnlock()
	if !ok || subtle.ConstantTimeCompare([]byte(ss.ID), []byte(sidHash)) != 1 {
		return "", false
	}
	if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
		s.mu.Lock()
		delete(s.srvSessions, sidHash)
		s.mu.Unlock()
		return "", false
	}
	if lockDev && !matchesDeviceLock(ss.BoundIP, ss.UAHash, ip, uaHash, isWS) {
		return "", false
	}
	// Fast path: skip exclusive write lock if IP hasn't changed and last-seen was updated <15s ago.
	if ss.LastIP == ip && (now-ss.LastSeenAt) < 15000 && ss.HTTPActiveUntil > now+15000 {
		return sidHash, true
	}
	s.mu.Lock()
	ss, ok = s.srvSessions[sidHash]
	if !ok {
		s.mu.Unlock()
		return "", false
	}
	if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
		delete(s.srvSessions, sidHash)
		s.mu.Unlock()
		return "", false
	}
	ss.LastIP = ip
	ss.LastSeenAt = now
	ss.HTTPActiveUntil = now + 45*1000
	s.srvSessions[sidHash] = ss
	s.mu.Unlock()
	return sidHash, true
}

// HandleAuthLogin authenticates share/server password submissions safely via html/template & ipuser rate limiter.
func (s *Server) HandleAuthLogin(w http.ResponseWriter, r *http.Request) {
	s.HandleAuthLoginScoped(w, r, "")
}

// HandleAuthLoginScoped authenticates login requests while isolating scope=="server" from guest share tokens.
func (s *Server) HandleAuthLoginScoped(w http.ResponseWriter, r *http.Request, scope string) {
	s.mu.RLock()
	cfg := s.cfg
	ls := s.lsAuth
	s.mu.RUnlock()
	ip := ResolveClientIP(r, cfg.TrustProxy)
	overHTTPS := IsRequestOverHTTPS(r, cfg.TrustProxy)
	w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "same-origin")
	if overHTTPS {
		w.Header().Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
	}
	if r.Method == http.MethodGet {
		tok := r.URL.Query().Get("token")
		if scope == "server" {
			tok = ""
		}
		nxt := NormalizeLoginNextPath(r.URL.Query().Get("next"))
		isSrv := tok == "" && cfg.Enabled
		title, heading := "Shared Access", "Shared Access"
		if isSrv {
			title, heading = "Sign In", "Sign In"
		}
		csrfTok := issueLoginCSRFToken(w, r, overHTTPS)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_ = loginPageTmpl.Execute(w, map[string]any{
			"Title":      title,
			"Heading":    heading,
			"Token":      tok,
			"Next":       nxt,
			"CSRF":       csrfTok,
			"ServerMode": isSrv,
		})
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.limiter.IsBlocked(ip) {
		http.Error(w, "too many attempts", http.StatusTooManyRequests)
		return
	}
	orig := strings.TrimSpace(r.Header.Get("Origin"))
	sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if sfs == "cross-site" || (cfg.Enabled && sfs == "same-site") {
		http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 16*1024)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad form", http.StatusBadRequest)
		return
	}
	originOK := IsSameOriginGatewayRequest(r, cfg)
	if !originOK && strings.EqualFold(orig, "null") {
		originOK = verifyLoginCSRFSubmission(r)
	}
	if !originOK {
		http.Error(w, "forbidden cross-origin request", http.StatusForbidden)
		return
	}
	tok := strings.TrimSpace(r.FormValue("token"))
	if scope == "server" {
		tok = ""
	}
	nxt := NormalizeLoginNextPath(r.FormValue("next"))
	if tok == "" {
		if !cfg.Enabled {
			http.Error(w, "not found", http.StatusNotFound)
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
		csrfTok := issueLoginCSRFToken(w, r, overHTTPS)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Shared Access", "Heading": "Shared Access", "Token": tok, "CSRF": csrfTok, "Error": "Invalid credentials"})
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
		csrfTok := issueLoginCSRFToken(w, r, overHTTPS)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Shared Access", "Heading": "Shared Access", "Token": tok, "CSRF": csrfTok, "Error": "Invalid credentials"})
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
	userKey := "user:" + strings.ToLower(user)
	ipUserKey := fmt.Sprintf("ipuser:%s:%s", ip, strings.ToLower(user))
	if s.limiter.IsBlocked(ipUserKey) || s.userLimiter.IsBlocked(userKey) {
		http.Error(w, "too many attempts", http.StatusTooManyRequests)
		return
	}
	userOK := len(user) == len(cfg.Username) && subtle.ConstantTimeCompare([]byte(user), []byte(cfg.Username)) == 1
	rawPass := r.FormValue("password")
	passOK := verifyServerPasswordHash(rawPass, cfg.PasswordSalt, cfg.PasswordHash)
	if !userOK || !passOK {
		s.limiter.RecordFailure(ip)
		s.limiter.RecordFailure(ipUserKey)
		s.userLimiter.RecordFailure(userKey)
		csrfTok := issueLoginCSRFToken(w, r, overHTTPS)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
		_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Sign In", "Heading": "Sign In", "ServerMode": true, "Next": nxt, "CSRF": csrfTok, "Error": "Invalid credentials"})
		return
	}
	sid, err := randomHexToken(24)
	if err != nil || sid == "" {
		http.Error(w, "session error", http.StatusInternalServerError)
		return
	}
	sidHash := hashServerSessionID(sid)
	s.limiter.Reset(ip)
	s.limiter.Reset(ipUserKey)
	s.userLimiter.Reset(userKey)
	now := time.Now().UnixMilli()
	ttl := int64(cfg.TTLMinutes)
	if ttl <= 0 {
		ttl = 720
	}
	sessKey := sessionKeyPrefix(sidHash)
	uaRaw := r.Header.Get("User-Agent")
	uaHash := hashUserAgent(uaRaw)
	s.mu.Lock()
	if s.srvSessions == nil {
		s.srvSessions = map[string]ServerSessionInfo{}
	}
	for k, ss := range s.srvSessions {
		if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
			delete(s.srvSessions, k)
		}
	}
	if s.cfg.LockFirstDevice {
		for _, ss := range s.srvSessions {
			if !matchesDeviceLock(ss.BoundIP, ss.UAHash, ip, uaHash, false) {
				s.mu.Unlock()
				csrfTok := issueLoginCSRFToken(w, r, overHTTPS)
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusForbidden)
				_ = loginPageTmpl.Execute(w, map[string]any{"Title": "Sign In", "Heading": "Sign In", "ServerMode": true, "Next": nxt, "CSRF": csrfTok, "Error": "Access restricted to active device"})
				return
			}
		}
	}
	// Transparently upgrade legacy 64-char SHA-256 server hashes to salted scrypt on valid login.
	if len(s.cfg.PasswordHash) != 128 && len(rawPass) <= maxPasswordBytes {
		if newSalt, sErr := randomHexToken(12); sErr == nil {
			if newHash := hashServerPasswordWithScrypt(rawPass, newSalt); newHash != "" {
				s.cfg.PasswordSalt = newSalt
				s.cfg.PasswordHash = newHash
			}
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
	s.srvSessions[sidHash] = ServerSessionInfo{
		ID:         sidHash,
		SessionKey: sessKey,
		Username:   user,
		BoundIP:    ip,
		UA:         summarizeUserAgent(uaRaw),
		UAHash:     uaHash,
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
