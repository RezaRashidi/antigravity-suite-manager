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
	"net/http"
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
	serverSessionCookieName = "srv_sess"
	loginCSRFCookieName     = "agy_login_csrf"
)

type sharesDiskDoc struct {
	Server      Config                `json:"server"`
	Ports       ModePorts             `json:"ports"`
	Shares      map[string]ShareEntry `json:"shares"`
	History     []ShareHistoryEvent   `json:"history,omitempty"`
	SrvSessions []ServerSessionInfo   `json:"serverSessions,omitempty"`
}

var loginPageTmpl = template.Must(template.New("shareLogin").Parse(
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">{{if .ServerMode}}<link rel="icon" type="image/png" href="/_suite/favicon.png"><link rel="apple-touch-icon" href="/_suite/icon-192.png"><link rel="manifest" href="/_suite/manifest.webmanifest" crossorigin="use-credentials">{{else}}<link rel="icon" href="data:,">{{end}}<title>{{.Title}}</title></head>` +
		`<body style="font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100dvh;margin:0;padding:max(16px,env(safe-area-inset-top,16px)) max(12px,env(safe-area-inset-right,12px)) max(16px,env(safe-area-inset-bottom,16px)) max(12px,env(safe-area-inset-left,12px));box-sizing:border-box">` +
		`<form method="POST" action="/_auth/login" autocomplete="off" style="background:#1e293b;padding:24px;border-radius:12px;width:min(340px,calc(100vw - 24px));max-width:100%;box-sizing:border-box">` +
		`{{if .ServerMode}}<div style="text-align:center;margin-bottom:10px"><img src="/_suite/favicon.png" alt="" width="44" height="44" style="display:inline-block;border-radius:10px"></div>{{end}}` +
		`<h2 style="margin-top:0;font-size:18px;{{if .ServerMode}}text-align:center;{{end}}">{{.Heading}}</h2>` +
		`{{if .Error}}<p style="color:#f87171;font-size:13px">{{.Error}}</p>{{end}}` +
		`<input type="hidden" name="token" value="{{.Token}}">` +
		`<input type="hidden" name="next" value="{{.Next}}">` +
		`<input type="hidden" name="_csrf" value="{{.CSRF}}">` +
		`{{if .ServerMode}}<input type="text" name="username" placeholder="Username" autocomplete="username" required style="width:100%;padding:11px;margin-bottom:10px;box-sizing:border-box;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:16px">{{end}}` +
		`<input type="password" name="password" placeholder="Password" autocomplete="current-password" required style="width:100%;padding:11px;margin-bottom:14px;box-sizing:border-box;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:16px">` +
		`<button type="submit" style="width:100%;min-height:44px;padding:10px;background:#3b82f6;color:#fff;border:0;border-radius:6px;cursor:pointer;font-size:15px;font-weight:600">Continue</button>` +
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
		s.cfg.BindIP = "127.0.0.1"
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
	migratedLegacySID := false
	for _, ss := range doc.SrvSessions {
		if ss.ID != "" && (ss.ExpiresAt == 0 || ss.ExpiresAt > now) {
			sidHash := ss.ID
			if len(sidHash) != 64 {
				sidHash = hashServerSessionID(sidHash)
				ss.ID = sidHash
				migratedLegacySID = true
			}
			s.srvSessions[sidHash] = ss
		}
	}
	_ = s.pruneExpiredUnlocked()
	if len(s.shares) > 0 {
		s.cfg.AllowShare = true
	}
	if migratedLegacySID {
		_ = s.persistUnlocked()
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
	scryptVerifySem <- struct{}{}
	defer func() { <-scryptVerifySem }()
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
		scryptVerifySem <- struct{}{}
		defer func() { <-scryptVerifySem }()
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

func hashServerSessionID(rawSID string) string {
	s := strings.TrimSpace(rawSID)
	if s == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("agy-srv-sess-v1:" + s))
	return hex.EncodeToString(sum[:])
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

func issueLoginCSRFToken(w http.ResponseWriter, r *http.Request, overHTTPS bool) string {
	tok := ""
	if r != nil {
		if c, err := r.Cookie(loginCSRFCookieName); err == nil && c != nil && len(c.Value) >= 32 {
			tok = c.Value
		}
	}
	if tok == "" {
		var err error
		tok, err = randomHexToken(16)
		if err != nil {
			return ""
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name:     loginCSRFCookieName,
		Value:    tok,
		Path:     "/",
		HttpOnly: true,
		Secure:   overHTTPS,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   900,
	})
	return tok
}

func verifyLoginCSRFSubmission(r *http.Request) bool {
	if r == nil {
		return false
	}
	sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if sfs == "cross-site" || sfs == "same-site" {
		return false
	}
	c, err := r.Cookie(loginCSRFCookieName)
	if err != nil || c == nil || len(c.Value) < 32 {
		return false
	}
	formTok := strings.TrimSpace(r.FormValue("_csrf"))
	return len(formTok) == len(c.Value) && subtle.ConstantTimeCompare([]byte(formTok), []byte(c.Value)) == 1
}
