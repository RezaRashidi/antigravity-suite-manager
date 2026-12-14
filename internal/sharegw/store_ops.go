package sharegw

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

// CreateShare mints a new share token, stores it atomically with 0600 permissions, and returns the enriched entry.
func (s *Server) CreateShare(in CreateShareInput) (ShareEntry, error) {
	scope := "chat"
	if strings.EqualFold(strings.TrimSpace(in.Scope), "full") {
		scope = "full"
	}
	cid := strings.TrimSpace(in.CascadeID)
	if cid == "" {
		cid = strings.TrimSpace(in.ConversationID)
	}
	if scope == "chat" && cid == "" {
		return ShareEntry{}, errors.New("Valid cascadeId is required for Single Chat share")
	}
	if len(strings.TrimSpace(in.Password)) > maxPasswordBytes {
		return ShareEntry{}, fmt.Errorf("share password exceeds %d byte limit", maxPasswordBytes)
	}
	mode := "interactive"
	if strings.EqualFold(strings.TrimSpace(in.Mode), "readonly") || (!in.Interactive && in.Mode == "" && scope == "chat" && in.CascadeID == "" && in.ConversationID != "") {
		mode = "readonly"
	}
	if strings.EqualFold(strings.TrimSpace(in.Mode), "interactive") {
		mode = "interactive"
	}
	allowFiles := false
	if in.AllowFiles != nil {
		allowFiles = *in.AllowFiles
	}
	if scope == "full" {
		mode = "interactive"
		allowFiles = true
	}
	allowFileWrite := scope == "full" || (in.AllowFileWrite && allowFiles && mode == "interactive")
	allowCommands := scope == "full" || (in.AllowCommands && mode == "interactive")
	allowShare := scope == "full" && in.AllowShare
	ttlMinutes := 60
	if in.TTLMinutes != nil {
		ttlMinutes = *in.TTLMinutes
		if ttlMinutes < 0 {
			ttlMinutes = 0
		} else if ttlMinutes > 10080 {
			ttlMinutes = 10080
		}
	}
	maxViewers := in.MaxViewers
	if in.LockFirstDevice && maxViewers == 0 {
		maxViewers = 1
	}
	if maxViewers < 0 {
		maxViewers = 0
	}
	ifaces := GetLanInterfaces()
	lanIP := strings.TrimSpace(in.LANIP)
	if lanIP == "" {
		lanIP = "0.0.0.0"
	}
	allNet := lanIP == "0.0.0.0"

	s.mu.Lock()
	expired := s.pruneExpiredUnlocked()
	var port int
	if scope == "full" {
		port = s.ports.Full
	} else {
		port = s.ports.Chat
	}
	if in.Port >= 1024 && in.Port <= 65535 {
		if (scope == "full" && (in.Port == s.ports.Chat || in.Port == s.ports.Server)) ||
			(scope != "full" && (in.Port == s.ports.Full || in.Port == s.ports.Server)) {
			s.mu.Unlock()
			return ShareEntry{}, fmt.Errorf("Port %d conflicts with another share mode port", in.Port)
		}
		port = in.Port
		if scope == "full" {
			s.ports.Full = port
		} else {
			s.ports.Chat = port
		}
	}
	tok, tErr := randomHexToken(16)
	if tErr != nil || len(tok) < 6 {
		s.mu.Unlock()
		return ShareEntry{}, errors.New("failed to generate share token")
	}
	now := time.Now().UnixMilli()
	var expiresAt int64
	if ttlMinutes > 0 {
		expiresAt = now + int64(ttlMinutes)*60*1000
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		if scope == "full" {
			title = "Full Access (Personal Browser)"
		} else {
			title = "Shared Chat"
		}
	}
	wantsDom := in.UseDomain
	if !in.UseDomain && s.cfg.Domain != "" && scope == "full" {
		wantsDom = true
	}
	entry := ShareEntry{
		Token:          tok,
		TokenHint:      "..." + tok[len(tok)-6:],
		Scope:          scope,
		ConversationID: cid,
		CascadeID:      cid,
		Title:          title,
		PasswordHash:   hashSharePassword(in.Password),
		Mode:           mode,
		Interactive:    mode == "interactive",
		AllowFiles:     allowFiles,
		AllowFileWrite: allowFileWrite,
		AllowCommands:  allowCommands,
		AllowShare:     allowShare,
		AccountEmail:   strings.TrimSpace(in.AccountEmail),
		LANIP:          lanIP,
		UseDomain:      wantsDom && s.cfg.Domain != "",
		AllNetworks:    allNet,
		Port:           port,
		MaxViewers:     maxViewers,
		OneTime:        in.OneTime,
		CreatedAt:      now,
		ExpiresAt:      expiresAt,
		ConnectedIPs:   []string{},
	}
	BuildShareURLs(&entry, s.ports, s.cfg.Domain, ifaces)
	if s.shares == nil {
		s.shares = map[string]ShareEntry{}
	}
	s.cfg.AllowShare = true
	s.shares[tok] = entry
	s.recordHistoryUnlocked(ShareHistoryEvent{
		TS:         now,
		Type:       "created",
		TargetType: "share",
		Scope:      scope,
		TokenHint:  entry.TokenHint,
		TokenHash:  hashHistoryToken(tok),
		CascadeID:  cid,
		Title:      title,
		IP:         lanIP,
		ExpiresAt:  expiresAt,
		Details:    fmt.Sprintf("%s share (:%d)", scope, port),
	})
	err := s.persistUnlocked()
	s.mu.Unlock()

	for _, eTok := range expired {
		s.closeShareWebSockets(eTok)
	}
	if err == nil {
		s.ensureModeListener(scope, "0.0.0.0", port)
	}
	return SanitizeShareForClient(entry, false), err
}

// UpdateShare applies permission or lock mutations on an existing share link.
func (s *Server) UpdateShare(in UpdateShareInput) (ShareEntry, error) {
	tok := strings.TrimSpace(in.Token)
	if tok == "" {
		return ShareEntry{}, errors.New("token required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_ = s.pruneExpiredUnlocked()
	sh, ok := s.shares[tok]
	if !ok {
		return ShareEntry{}, errors.New("Share not found")
	}
	if sh.Scope != "full" {
		if in.Mode != "" {
			if strings.EqualFold(in.Mode, "readonly") {
				sh.Mode = "readonly"
				sh.Interactive = false
			} else {
				sh.Mode = "interactive"
				sh.Interactive = true
			}
		}
		if in.AllowFiles != nil {
			sh.AllowFiles = *in.AllowFiles
		}
		if in.AllowFileWrite != nil {
			sh.AllowFileWrite = *in.AllowFileWrite && sh.AllowFiles && sh.Mode == "interactive"
		}
		if in.AllowCommands != nil {
			sh.AllowCommands = *in.AllowCommands && sh.Mode == "interactive"
		}
		if sh.Mode == "readonly" {
			sh.AllowFileWrite = false
			sh.AllowCommands = false
		}
		if !sh.AllowFiles {
			sh.AllowFileWrite = false
		}
	} else if in.AllowShare != nil {
		sh.AllowShare = *in.AllowShare
	}
	if in.AccountEmail != nil {
		sh.AccountEmail = strings.TrimSpace(*in.AccountEmail)
	}
	if in.OneTime != nil {
		sh.OneTime = *in.OneTime
		if !sh.OneTime {
			sh.EntryConsumed = false
		}
	}
	if in.ResetLock {
		sh.BoundIP = ""
		sh.BoundUAHash = ""
		sh.EntryConsumed = false
	}
	if in.MaxViewers != nil {
		mv := *in.MaxViewers
		if mv < 0 {
			mv = 0
		}
		sh.MaxViewers = mv
		if mv == 0 {
			sh.BoundIP = ""
			sh.BoundUAHash = ""
		}
	}
	BuildShareURLs(&sh, s.ports, s.cfg.Domain, GetLanInterfaces())
	s.shares[tok] = sh
	err := s.persistUnlocked()
	return SanitizeShareForClient(sh, false), err
}

// RevokeShare removes a share link by token, closes live sockets, and stops idle mode listeners.
func (s *Server) RevokeShare(token string) (bool, error) {
	tok := strings.TrimSpace(token)
	s.mu.Lock()
	sh, exists := s.shares[tok]
	if !exists {
		s.mu.Unlock()
		return false, nil
	}
	sh.Revoked = true
	delete(s.shares, tok)
	delete(s.sessions, tok)
	s.recordHistoryUnlocked(ShareHistoryEvent{
		TS:         time.Now().UnixMilli(),
		Type:       "revoked",
		TargetType: "share",
		Scope:      sh.Scope,
		TokenHint:  sh.TokenHint,
		TokenHash:  hashHistoryToken(tok),
		CascadeID:  sh.CascadeID,
		Title:      sh.Title,
		IP:         sh.LastIP,
		ExpiresAt:  sh.ExpiresAt,
		Details:    "Manually revoked",
	})
	scopeCount := 0
	for _, item := range s.shares {
		if item.Scope == sh.Scope {
			scopeCount++
		}
	}
	err := s.persistUnlocked()
	s.mu.Unlock()
	s.closeShareWebSockets(tok)
	if scopeCount == 0 && (sh.Scope == "chat" || sh.Scope == "full") {
		s.StopModeListener(sh.Scope)
	}
	return true, err
}

// ListShares returns active shares filtered optionally by conversationID.
func (s *Server) ListShares(conversationID string) []ShareEntry {
	return s.ListSharesScoped(conversationID, "__admin__")
}

// ListSharesScoped returns active shares, redacting sibling tokens when callerToken is non-admin.
func (s *Server) ListSharesScoped(conversationID, callerToken string) []ShareEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	expired := s.pruneExpiredUnlocked()
	if len(expired) > 0 {
		_ = s.persistUnlocked()
	}
	ifaces := GetLanInterfaces()
	cid := strings.TrimSpace(conversationID)
	out := make([]ShareEntry, 0, len(s.shares))
	for _, e := range s.shares {
		if cid != "" && e.ConversationID != cid && e.CascadeID != cid {
			continue
		}
		redact := callerToken != "__admin__" && e.Token != callerToken
		sanitized := SanitizeShareForClient(e, redact)
		sessList := s.sessions[e.Token]
		sanitized.ActiveSessions = len(sessList)
		if sanitized.Viewers < len(sessList) {
			sanitized.Viewers = len(sessList)
		}
		wsCnt := 0
		for _, lc := range s.liveConns {
			if !lc.isServer && lc.shareToken == e.Token {
				wsCnt++
			}
		}
		sanitized.LiveWSCount = wsCnt
		sanitized.IsConnected = wsCnt > 0 || len(sessList) > 0
		if !redact {
			BuildShareURLs(&sanitized, s.ports, s.cfg.Domain, ifaces)
		}
		out = append(out, sanitized)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt > out[j].CreatedAt
		}
		return out[i].TokenHint < out[j].TokenHint
	})
	return out
}

// Ports returns current mode port assignments.
func (s *Server) Ports() ModePorts {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ports
}

// UpdateModePorts validates and applies distinct mode ports cleanly.
func (s *Server) UpdateModePorts(chatPort, fullPort, serverPort int) (ModePorts, error) {
	s.mu.Lock()
	nextChat := NormalizeModePort(chatPort, s.ports.Chat)
	nextFull := NormalizeModePort(fullPort, s.ports.Full)
	nextServer := NormalizeModePort(serverPort, s.ports.Server)
	if chatPort == 0 {
		nextChat = s.ports.Chat
	}
	if fullPort == 0 {
		nextFull = s.ports.Full
	}
	if serverPort == 0 {
		nextServer = s.ports.Server
	}
	if nextChat == nextFull || nextChat == nextServer || nextFull == nextServer {
		s.mu.Unlock()
		return s.ports, errors.New("Single Chat, Full Access, and Server Mode must each use a unique port")
	}
	s.ports = ModePorts{Chat: nextChat, Full: nextFull, Server: nextServer}
	s.cfg.Port = nextServer
	hasChat, hasFull := false, false
	for _, sh := range s.shares {
		if sh.Scope == "full" {
			hasFull = true
		} else {
			hasChat = true
		}
	}
	srvOn, srvBind := s.cfg.Enabled, s.cfg.BindIP
	err := s.persistUnlocked()
	s.mu.Unlock()
	if err == nil {
		if hasChat {
			s.ensureModeListener("chat", "0.0.0.0", nextChat)
		}
		if hasFull {
			s.ensureModeListener("full", "0.0.0.0", nextFull)
		}
		if srvOn {
			s.ensureModeListener("server", srvBind, nextServer)
		}
	}
	return ModePorts{Chat: nextChat, Full: nextFull, Server: nextServer}, err
}

// History returns recent share history events newest-first.
func (s *Server) History(limit int) []ShareHistoryEvent {
	return s.HistoryScoped(limit, "__admin__")
}

// HistoryScoped returns recent share history events newest-first, restricted to callerToken when non-admin.
func (s *Server) HistoryScoped(limit int, callerToken string) []ShareHistoryEvent {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if callerToken == "" {
		return []ShareHistoryEvent{}
	}
	isAdmin := callerToken == "__admin__"
	wantHash := ""
	if !isAdmin {
		wantHash = hashHistoryToken(callerToken)
	}
	if limit <= 0 || limit > len(s.history) {
		limit = len(s.history)
	}
	out := make([]ShareHistoryEvent, 0, limit)
	for i := len(s.history) - 1; i >= 0 && len(out) < limit; i-- {
		ev := s.history[i]
		if !isAdmin {
			if ev.TargetType == "server" || ev.TokenHash == "" || ev.TokenHash != wantHash {
				continue
			}
		}
		ev.TokenHash = ""
		out = append(out, ev)
	}
	return out
}

// RegisterLS binds active Language Server port/CSRF for guest Share Gateway proxying.
func (s *Server) RegisterLS(ls LSAuthInfo) {
	s.mu.Lock()
	s.lsAuth = ls
	s.mu.Unlock()
}

// IsLSConnected reports whether an active Language Server port is registered.
func (s *Server) IsLSConnected() bool {
	return s.resolveLSAuth().Port > 0
}
