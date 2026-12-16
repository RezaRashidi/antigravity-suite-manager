package sharegw

import (
	"errors"
	"fmt"
	"net"
	"strings"
	"time"
)

// ServerUpdateInput holds mutable Server Mode settings submitted by /api/share/server/update.
type ServerUpdateInput struct {
	Enabled          *bool   `json:"enabled,omitempty"`
	Username         *string `json:"username,omitempty"`
	Password         *string `json:"password,omitempty"`
	CurrentPassword  string  `json:"currentPassword,omitempty"`
	Domain           *string `json:"domain,omitempty"`
	BindIP           *string `json:"bindIp,omitempty"`
	Port             *int    `json:"port,omitempty"`
	TTLMinutes       *int    `json:"ttlMinutes,omitempty"`
	TrustProxy       *bool   `json:"trustProxy,omitempty"`
	StrictDomainOnly *bool   `json:"strictDomainOnly,omitempty"`
	LockFirstDevice  *bool   `json:"lockFirstDevice,omitempty"`
	AllowShare       *bool   `json:"allowShare,omitempty"`
	AllowFiles       *bool   `json:"allowFiles,omitempty"`
}

// GetServerConfigView builds the sanitized UI-facing Server Mode snapshot.
func (s *Server) GetServerConfigView() ServerConfigView {
	s.mu.RLock()
	defer s.mu.RUnlock()
	cfg := s.cfg
	bindIP := cfg.BindIP
	if bindIP == "" {
		bindIP = "127.0.0.1"
	}
	port := s.ports.Server
	if port < 1024 {
		port = DefaultServerPort
	}
	ifaces := GetLanInterfaces()
	concreteIP := "127.0.0.1"
	for _, it := range ifaces {
		if it.IP != "0.0.0.0" {
			concreteIP = it.IP
			break
		}
	}
	directIP := bindIP
	if directIP == "0.0.0.0" {
		directIP = concreteIP
	}
	directURL := fmt.Sprintf("http://%s:%d", directIP, port)
	publicURL := formatDomainPublicURL(cfg.Domain)
	if publicURL == "" {
		publicURL = directURL
	}
	var urls []URLCandidate
	if bindIP == "0.0.0.0" {
		for _, it := range ifaces {
			if it.IP == "0.0.0.0" {
				continue
			}
			urls = append(urls, URLCandidate{IP: it.IP, Iface: it.Iface, Label: it.Label, URL: fmt.Sprintf("http://%s:%d", it.IP, port)})
		}
	} else {
		urls = append(urls, URLCandidate{IP: directIP, Iface: "bound", Label: directIP, URL: directURL})
	}
	now := time.Now().UnixMilli()
	conns := make([]ConnectionInfo, 0, len(s.srvSessions))
	ips := make([]string, 0, len(s.srvSessions))
	seenIP := make(map[string]bool, len(s.srvSessions))
	liveWS := 0
	activeConnected := 0
	var lastIP string
	var lastSeen int64
	for _, ss := range s.srvSessions {
		if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
			continue
		}
		wsCnt := 0
		for _, lc := range s.liveConns {
			if lc.isServer && lc.sessionID == ss.ID {
				wsCnt++
			}
		}
		liveWS += wsCnt
		isConn := wsCnt > 0 || (ss.HTTPActiveUntil > 0 && now < ss.HTTPActiveUntil)
		conns = append(conns, ConnectionInfo{
			SessionKey:  ss.SessionKey,
			Username:    ss.Username,
			IP:          ss.LastIP,
			BoundIP:     ss.BoundIP,
			UA:          ss.UA,
			IsConnected: isConn,
			LiveWSCount: wsCnt,
			LastSeenAt:  ss.LastSeenAt,
			CreatedAt:   ss.CreatedAt,
		})
		if isConn {
			activeConnected++
			if ss.LastIP != "" && !seenIP[ss.LastIP] {
				seenIP[ss.LastIP] = true
				ips = append(ips, ss.LastIP)
			}
		}
		if ss.LastSeenAt >= lastSeen {
			lastSeen = ss.LastSeenAt
			lastIP = ss.LastIP
		}
	}
	return ServerConfigView{
		Enabled:          cfg.Enabled,
		Running:          s.RunningModes()["server"],
		Username:         cfg.Username,
		HasPassword:      cfg.PasswordSalt != "" && cfg.PasswordHash != "",
		Domain:           cfg.Domain,
		BindIP:           bindIP,
		Port:             port,
		TTLMinutes:       cfg.TTLMinutes,
		TrustProxy:       cfg.TrustProxy,
		StrictDomainOnly: cfg.StrictDomainOnly,
		LockFirstDevice:  cfg.LockFirstDevice,
		ActiveSessions:   len(conns),
		IsConnected:      liveWS > 0 || activeConnected > 0,
		LiveWSCount:      liveWS,
		LastIP:           lastIP,
		LastSeenAt:       lastSeen,
		Sessions:         conns,
		ConnectedIPs:     ips,
		DirectURL:        directURL,
		PublicURL:        publicURL,
		URLs:             urls,
		UpdatedAt:        cfg.UpdatedAt,
	}
}

// UpdateServerConfig validates, hashes password updates with scrypt, persists, and toggles server listener.
func (s *Server) UpdateServerConfig(in ServerUpdateInput) (ServerConfigView, ModePorts, error) {
	return s.UpdateServerConfigWithAuth(in, false)
}

// UpdateServerConfigWithAuth updates Server Mode settings and enforces currentPassword for remote sensitive changes.
func (s *Server) UpdateServerConfigWithAuth(in ServerUpdateInput, requireCurrentPassword bool) (ServerConfigView, ModePorts, error) {
	s.mu.Lock()
	cfg := s.cfg
	sensitiveChanged := false
	credChanged := false
	if in.Enabled != nil && *in.Enabled != cfg.Enabled {
		sensitiveChanged = true
	}
	if in.Username != nil && strings.TrimSpace(*in.Username) != cfg.Username {
		sensitiveChanged = true
		credChanged = true
	}
	if in.Password != nil && *in.Password != "" {
		sensitiveChanged = true
		credChanged = true
	}
	if in.BindIP != nil && strings.TrimSpace(*in.BindIP) != "" && strings.TrimSpace(*in.BindIP) != cfg.BindIP {
		sensitiveChanged = true
	}
	if in.Port != nil && *in.Port != 0 && *in.Port != cfg.Port {
		sensitiveChanged = true
	}
	if in.TrustProxy != nil && *in.TrustProxy != cfg.TrustProxy {
		sensitiveChanged = true
	}
	if in.StrictDomainOnly != nil && *in.StrictDomainOnly != cfg.StrictDomainOnly {
		sensitiveChanged = true
	}
	if in.LockFirstDevice != nil && *in.LockFirstDevice != cfg.LockFirstDevice {
		sensitiveChanged = true
	}
	if requireCurrentPassword && sensitiveChanged && cfg.PasswordSalt != "" && cfg.PasswordHash != "" {
		if !verifyServerPasswordHash(in.CurrentPassword, cfg.PasswordSalt, cfg.PasswordHash) {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), errors.New("Current password is required to change security or credential settings")
		}
	}
	if in.Enabled != nil {
		cfg.Enabled = *in.Enabled
	}
	if in.AllowShare != nil {
		cfg.AllowShare = *in.AllowShare
	}
	if in.AllowFiles != nil {
		cfg.AllowFiles = *in.AllowFiles
	}
	if in.Username != nil {
		u := strings.TrimSpace(*in.Username)
		if len(u) < 2 || len(u) > 64 {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), errors.New("Username must be 2-64 characters")
		}
		cfg.Username = u
	}
	if in.Password != nil && *in.Password != "" {
		pw := *in.Password
		if len(pw) < 10 || len(pw) > maxPasswordBytes {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), errors.New("Server password must be 10-256 characters")
		}
		salt, sErr := randomHexToken(12)
		if sErr != nil {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), errors.New("Failed to generate password salt")
		}
		h := hashServerPasswordWithScrypt(pw, salt)
		if h == "" {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), errors.New("Failed to hash server password")
		}
		cfg.PasswordSalt = salt
		cfg.PasswordHash = h
	} else if cfg.Enabled && (cfg.PasswordSalt == "" || cfg.PasswordHash == "") {
		s.mu.Unlock()
		return s.GetServerConfigView(), s.Ports(), errors.New("Please set a password (min 10 chars) before enabling Server Mode")
	}
	if in.Domain != nil {
		cfg.Domain = normalizeServerDomain(*in.Domain)
	}
	if in.BindIP != nil && strings.TrimSpace(*in.BindIP) != "" {
		bip := strings.TrimSpace(*in.BindIP)
		parsed := net.ParseIP(bip)
		if parsed == nil {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), errors.New("Invalid bindIp: must be a valid IPv4 or IPv6 address")
		}
		cfg.BindIP = parsed.String()
	}
	if in.Port != nil {
		p := NormalizeModePort(*in.Port, s.ports.Server)
		if p == s.ports.Chat || p == s.ports.Full {
			s.mu.Unlock()
			return s.GetServerConfigView(), s.Ports(), fmt.Errorf("Port %d conflicts with active chat/full share port", p)
		}
		cfg.Port = p
		s.ports.Server = p
	}
	if in.TTLMinutes != nil {
		t := *in.TTLMinutes
		if t < 15 {
			t = 15
		} else if t > 43200 {
			t = 43200
		}
		cfg.TTLMinutes = t
	}
	if in.TrustProxy != nil {
		cfg.TrustProxy = *in.TrustProxy
	}
	if in.StrictDomainOnly != nil {
		cfg.StrictDomainOnly = *in.StrictDomainOnly
	}
	if in.LockFirstDevice != nil {
		cfg.LockFirstDevice = *in.LockFirstDevice
	}
	var revokedIDs []string
	if credChanged || !cfg.Enabled {
		for k := range s.srvSessions {
			revokedIDs = append(revokedIDs, k)
		}
		if len(revokedIDs) > 0 {
			s.srvSessions = map[string]ServerSessionInfo{}
		}
	}
	cfg.UpdatedAt = time.Now().UnixMilli()
	s.cfg = cfg
	ports := s.ports
	err := s.persistUnlocked()
	s.mu.Unlock()
	for _, id := range revokedIDs {
		s.closeServerWebSockets(id)
	}
	if credChanged || !cfg.Enabled {
		s.limiter.ResetAll()
		s.userLimiter.ResetAll()
	}
	if err == nil {
		if cfg.Enabled {
			s.ensureModeListener("server", cfg.BindIP, cfg.Port)
		} else {
			s.StopModeListener("server")
		}
	}
	return s.GetServerConfigView(), ports, err
}

// RevokeServerSessions clears one matching sessionKey or all active Server Mode sessions and disconnects WS.
func (s *Server) RevokeServerSessions(sessionKey string) (int, ServerConfigView) {
	sk := strings.TrimSpace(sessionKey)
	s.mu.Lock()
	count := 0
	var revokedIDs []string
	if sk != "" {
		for k, ss := range s.srvSessions {
			if ss.SessionKey == sk {
				delete(s.srvSessions, k)
				revokedIDs = append(revokedIDs, k)
				count++
			}
		}
	} else {
		for k := range s.srvSessions {
			revokedIDs = append(revokedIDs, k)
		}
		count = len(s.srvSessions)
		s.srvSessions = map[string]ServerSessionInfo{}
	}
	if count > 0 {
		s.recordHistoryUnlocked(ShareHistoryEvent{
			TS:         time.Now().UnixMilli(),
			Type:       "revoked",
			TargetType: "server",
			Scope:      "server",
			Title:      "Server Mode",
			Username:   s.cfg.Username,
			Details:    fmt.Sprintf("Terminated %d session(s)", count),
		})
		_ = s.persistUnlocked()
	}
	s.mu.Unlock()
	for _, id := range revokedIDs {
		s.closeServerWebSockets(id)
	}
	return count, s.GetServerConfigView()
}

// HasActiveActivity reports whether Server Mode is enabled or any non-expired, non-revoked share links exist.
func (s *Server) HasActiveActivity() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.cfg.Enabled {
		return true
	}
	now := time.Now().UnixMilli()
	for _, sh := range s.shares {
		if sh.Revoked {
			continue
		}
		if sh.ExpiresAt > 0 && now >= sh.ExpiresAt {
			continue
		}
		return true
	}
	return false
}
