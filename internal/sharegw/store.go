package sharegw

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"html/template"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"golang.org/x/crypto/scrypt"
)

const (
	guestSessionCookieName  = "agy_share_sess"
	serverSessionCookieName = "agy_srv_sess"
)

type sharesDiskDoc struct {
	Server      Config                `json:"server"`
	Ports       ModePorts             `json:"ports"`
	Shares      map[string]ShareEntry `json:"shares"`
	History     []ShareHistoryEvent   `json:"history,omitempty"`
	SrvSessions []ServerSessionInfo   `json:"serverSessions,omitempty"`
}

var loginPageTmpl = template.Must(template.New("shareLogin").Parse(
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{{.Title}}</title></head>` +
		`<body style="font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">` +
		`<form method="POST" action="/_auth/login" style="background:#1e293b;padding:24px;border-radius:12px;width:320px">` +
		`<h2 style="margin-top:0">{{.Title}}</h2>` +
		`{{if .Error}}<p style="color:#f87171">{{.Error}}</p>{{end}}` +
		`<input type="hidden" name="token" value="{{.Token}}">` +
		`<input type="hidden" name="next" value="{{.Next}}">` +
		`{{if .ServerMode}}<input type="text" name="username" placeholder="Username" required style="width:100%;padding:8px;margin-bottom:8px;box-sizing:border-box">{{end}}` +
		`<input type="password" name="password" placeholder="Password" required style="width:100%;padding:8px;margin-bottom:12px;box-sizing:border-box">` +
		`<button type="submit" style="width:100%;padding:10px;background:#3b82f6;color:#fff;border:0;border-radius:6px;cursor:pointer">Unlock</button>` +
		`</form></body></html>`,
))

func sharesFilePath() string {
	return filepath.Join(paths.ConfigDir(), "shares.json")
}

// LoadFromDisk hydrates shares.json into Server memory cleanly and starts active listeners.
func (s *Server) LoadFromDisk() error {
	raw, err := os.ReadFile(sharesFilePath())
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var doc sharesDiskDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return err
	}
	s.mu.Lock()
	if doc.Shares != nil {
		filtered := make(map[string]ShareEntry, len(doc.Shares))
		for k, sh := range doc.Shares {
			if !sh.Revoked {
				filtered[k] = sh
			}
		}
		s.shares = filtered
	}
	s.cfg = doc.Server
	if s.cfg.Username == "" {
		s.cfg.Username = "admin"
	}
	if s.cfg.BindIP == "" {
		s.cfg.BindIP = "0.0.0.0"
	}
	if s.cfg.TTLMinutes <= 0 {
		s.cfg.TTLMinutes = 720
	}
	if doc.Ports.Chat >= 1024 && doc.Ports.Full >= 1024 && doc.Ports.Server >= 1024 &&
		doc.Ports.Chat != doc.Ports.Full && doc.Ports.Chat != doc.Ports.Server && doc.Ports.Full != doc.Ports.Server {
		s.ports = doc.Ports
	}
	if s.cfg.Port < 1024 {
		s.cfg.Port = s.ports.Server
	} else {
		s.ports.Server = s.cfg.Port
	}
	if len(doc.History) > 0 {
		if len(doc.History) > maxHistoryEntries {
			doc.History = doc.History[len(doc.History)-maxHistoryEntries:]
		}
		s.history = doc.History
	}
	if s.srvSessions == nil {
		s.srvSessions = map[string]ServerSessionInfo{}
	}
	now := time.Now().UnixMilli()
	for _, ss := range doc.SrvSessions {
		if ss.ID != "" && (ss.ExpiresAt == 0 || ss.ExpiresAt > now) {
			s.srvSessions[ss.ID] = ss
		}
	}
	_ = s.pruneExpiredUnlocked()
	if len(s.shares) > 0 || s.cfg.Enabled {
		s.cfg.AllowShare = true
	}
	var startChat, startFull, startSrv bool
	var srvBind string
	srvPort := s.ports.Server
	for _, sh := range s.shares {
		if sh.Scope == "full" {
			startFull = true
		} else {
			startChat = true
		}
	}
	if s.cfg.Enabled {
		startSrv = true
		srvBind = s.cfg.BindIP
	}
	pChat, pFull := s.ports.Chat, s.ports.Full
	s.mu.Unlock()
	if startChat {
		s.ensureModeListener("chat", "0.0.0.0", pChat)
	}
	if startFull {
		s.ensureModeListener("full", "0.0.0.0", pFull)
	}
	if startSrv {
		s.ensureModeListener("server", srvBind, srvPort)
	}
	return nil
}

func (s *Server) pruneExpiredSharesNow() {
	s.mu.Lock()
	expiredTokens := s.pruneExpiredUnlocked()
	hasChat, hasFull := false, false
	for _, sh := range s.shares {
		if sh.Scope == "full" {
			hasFull = true
		} else {
			hasChat = true
		}
	}
	if len(expiredTokens) > 0 {
		_ = s.persistUnlocked()
	}
	s.mu.Unlock()
	for _, tok := range expiredTokens {
		s.closeShareWebSockets(tok)
	}
	if len(expiredTokens) > 0 {
		if !hasChat {
			s.StopModeListener("chat")
		}
		if !hasFull {
			s.StopModeListener("full")
		}
	}
}

func (s *Server) persistUnlocked() error {
	srvList := make([]ServerSessionInfo, 0, len(s.srvSessions))
	for _, ss := range s.srvSessions {
		srvList = append(srvList, ss)
	}
	doc := sharesDiskDoc{
		Server:      s.cfg,
		Ports:       s.ports,
		Shares:      s.shares,
		History:     s.history,
		SrvSessions: srvList,
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return safefs.WriteFileAtomic(sharesFilePath(), append(raw, '\n'), 0o600)
}

func randomHexToken(nBytes int) (string, error) {
	if nBytes <= 0 {
		return "", errors.New("invalid token byte length")
	}
	b := make([]byte, nBytes)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func hashSharePasswordLegacy(pw string) string {
	pw = strings.TrimSpace(pw)
	if pw == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("agy-share-v5:" + pw))
	return hex.EncodeToString(sum[:])
}

func hashSharePassword(pw string) string {
	pw = strings.TrimSpace(pw)
	if pw == "" || len(pw) > maxPasswordBytes {
		return ""
	}
	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return ""
	}
	dk, err := scrypt.Key([]byte(pw), salt, 16384, 8, 1, 32)
	if err != nil {
		return ""
	}
	return "scrypt$" + hex.EncodeToString(salt) + "$" + hex.EncodeToString(dk)
}

func verifySharePasswordHash(pw, stored string) bool {
	pw = strings.TrimSpace(pw)
	if pw == "" || stored == "" || len(pw) > maxPasswordBytes {
		return false
	}
	if strings.HasPrefix(stored, "scrypt$") {
		parts := strings.Split(stored, "$")
		if len(parts) != 3 || parts[1] == "" || parts[2] == "" {
			return false
		}
		salt, err := hex.DecodeString(parts[1])
		if err != nil || len(salt) == 0 {
			return false
		}
		want, err := hex.DecodeString(parts[2])
		if err != nil || len(want) == 0 {
			return false
		}
		dk, err := scrypt.Key([]byte(pw), salt, 16384, 8, 1, len(want))
		if err != nil {
			return false
		}
		return subtle.ConstantTimeCompare(dk, want) == 1
	}
	// Backwards-compatible verification for legacy unsalted SHA-256 ("agy-share-v5:") hashes.
	legacy := hashSharePasswordLegacy(pw)
	return legacy != "" && len(legacy) == len(stored) && subtle.ConstantTimeCompare([]byte(legacy), []byte(stored)) == 1
}

func hashHistoryToken(tok string) string {
	tok = strings.TrimSpace(tok)
	if tok == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("agy-hist-tok-v1:" + tok))
	return hex.EncodeToString(sum[:16])
}

func hashServerPasswordWithSalt(pw, salt string) string {
	sum := sha256.Sum256([]byte("agy-srv-v5:" + salt + ":" + pw))
	return hex.EncodeToString(sum[:])
}

func (s *Server) recordHistoryUnlocked(ev ShareHistoryEvent) {
	if ev.TS == 0 {
		ev.TS = time.Now().UnixMilli()
	}
	s.history = append(s.history, ev)
	if len(s.history) > maxHistoryEntries {
		s.history = s.history[len(s.history)-maxHistoryEntries:]
	}
}

func (s *Server) pruneExpiredUnlocked() []string {
	now := time.Now().UnixMilli()
	var expired []string
	for tok, sh := range s.shares {
		if sh.ExpiresAt > 0 && now >= sh.ExpiresAt {
			delete(s.shares, tok)
			delete(s.sessions, tok)
			s.recordHistoryUnlocked(ShareHistoryEvent{
				TS:         sh.ExpiresAt,
				Type:       "expired",
				TargetType: "share",
				Scope:      sh.Scope,
				TokenHint:  sh.TokenHint,
				TokenHash:  hashHistoryToken(tok),
				CascadeID:  sh.CascadeID,
				Title:      sh.Title,
				IP:         sh.LastIP,
				ExpiresAt:  sh.ExpiresAt,
				Details:    "Share link TTL expired",
			})
			expired = append(expired, tok)
		}
	}
	for sid, ss := range s.srvSessions {
		if ss.ExpiresAt > 0 && now >= ss.ExpiresAt {
			delete(s.srvSessions, sid)
		}
	}
	return expired
}
