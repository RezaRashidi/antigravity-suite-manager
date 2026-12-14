package accounts

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"html"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// CodexOAuthSession tracks one in-flight browser PKCE or manual-paste ChatGPT Codex OAuth sign-in.
type CodexOAuthSession struct {
	SessionID    string   `json:"sessionId"`
	AuthURL      string   `json:"authUrl"`
	RedirectURI  string   `json:"redirectUri"`
	RedirectPort int      `json:"redirectPort"`
	Status       string   `json:"status"` // pending | success | error | expired
	Email        string   `json:"email,omitempty"`
	Error        string   `json:"error,omitempty"`
	Account      *Account `json:"account,omitempty"`

	verifier string
	state    string
	label    string
	activate bool
	srv      *http.Server
	cancel   context.CancelFunc
	doneOnce *sync.Once
}

var (
	codexSessionsMu sync.Mutex
	codexSessions   = map[string]*CodexOAuthSession{}
)

// StartCodexOAuthSession launches an async PKCE callback listener on 127.0.0.1:1455 (or ephemeral if busy)
// and immediately returns the session metadata including AuthURL & RedirectPort for desktop or remote relay.
func StartCodexOAuthSession(openBrowser bool, opts CodexOAuthOptions) (*CodexOAuthSession, error) {
	verifier, err := randomBase64URL(32)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	state, err := randomBase64URL(24)
	if err != nil {
		return nil, err
	}
	sid, err := randomBase64URL(16)
	if err != nil {
		return nil, err
	}

	port := codexCallbackPort
	if opts.Port < 0 {
		port = 0
	} else if opts.Port > 0 {
		port = opts.Port
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil && port != 0 {
		ln, err = net.Listen("tcp", "127.0.0.1:0")
	}
	if err != nil {
		return nil, fmt.Errorf("listen codex callback: %w", err)
	}
	boundPort := ln.Addr().(*net.TCPAddr).Port
	redirectURI := fmt.Sprintf("http://localhost:%d/auth/callback", boundPort)

	authBase := strings.TrimSpace(opts.AuthorizeURL)
	if authBase == "" {
		authBase = codexAuthURL
	}
	u, err := url.Parse(authBase)
	if err != nil {
		_ = ln.Close()
		return nil, err
	}
	u.RawQuery = url.Values{
		"response_type":              {"code"},
		"client_id":                  {CodexOAuthClientID},
		"redirect_uri":               {redirectURI},
		"scope":                      {codexScopes},
		"code_challenge":             {challenge},
		"code_challenge_method":      {"S256"},
		"id_token_add_organizations": {"true"},
		"codex_cli_simplified_flow":  {"true"},
		"state":                      {state},
		"originator":                 {"codex_cli_rs"},
	}.Encode()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	sess := &CodexOAuthSession{
		SessionID:    sid,
		AuthURL:      u.String(),
		RedirectURI:  redirectURI,
		RedirectPort: boundPort,
		Status:       "pending",
		verifier:     verifier,
		state:        state,
		label:        opts.Label,
		activate:     opts.Activate,
		cancel:       cancel,
		doneOnce:     &sync.Once{},
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/auth/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		rxState := q.Get("state")
		if rxState == "" || subtle.ConstantTimeCompare([]byte(rxState), []byte(state)) != 1 {
			http.Error(w, "Invalid OAuth state", http.StatusBadRequest)
			return
		}
		if errCode := q.Get("error"); errCode != "" {
			desc := q.Get("error_description")
			if desc == "" {
				desc = errCode
			}
			finishCodexSession(sess, Account{}, fmt.Errorf("%s", desc))
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, "<html><body><h2>Codex Login Cancelled</h2><p>%s</p></body></html>", html.EscapeString(desc))
			return
		}
		code := strings.TrimSpace(q.Get("code"))
		acc, compErr := CompleteCodexOAuthSession(ctx, sess.SessionID, code)
		if compErr != nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprintf(w, "<html><body><h2>Codex Login Failed</h2><p>%s</p></body></html>", html.EscapeString(compErr.Error()))
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><html><body style=\"font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;\"><div style=\"text-align:center;background:#1e293b;padding:28px;border-radius:12px;\"><h2>Codex Connected!</h2><p>%s</p></div></body></html>", html.EscapeString(acc.Label))
	})

	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	sess.srv = srv
	var evicted []*CodexOAuthSession
	codexSessionsMu.Lock()
	for len(codexSessions) >= 16 {
		var victimKey string
		for k, old := range codexSessions {
			victimKey = k
			if old != nil && old.Status != "pending" {
				break
			}
		}
		if victimKey == "" {
			break
		}
		if old := codexSessions[victimKey]; old != nil {
			evicted = append(evicted, old)
		}
		delete(codexSessions, victimKey)
	}
	codexSessions[sid] = sess
	cp := snapshotCodexSessionLocked(sess)
	codexSessionsMu.Unlock()
	for _, old := range evicted {
		finishCodexSession(old, Account{}, fmt.Errorf("codex oauth session evicted"))
	}

	go func() { _ = srv.Serve(ln) }()
	go func() {
		<-ctx.Done()
		finishCodexSession(sess, Account{}, nil)
	}()

	if openBrowser && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		_ = openBrowserURL(sess.AuthURL)
	}
	return &cp, nil
}

func snapshotCodexSessionLocked(s *CodexOAuthSession) CodexOAuthSession {
	cp := *s
	if s.Account != nil {
		ac := *s.Account
		cp.Account = &ac
	}
	return cp
}

func finishCodexSession(sess *CodexOAuthSession, acc Account, err error) {
	if sess == nil {
		return
	}
	sess.doneOnce.Do(func() {
		codexSessionsMu.Lock()
		if err != nil {
			sess.Status = "error"
			sess.Error = err.Error()
		} else if acc.Email != "" {
			sess.Status = "success"
			sess.Email = acc.Email
			accCopy := acc
			sess.Account = &accCopy
		} else if sess.Status == "pending" {
			sess.Status = "expired"
			sess.Error = "Codex OAuth session expired"
		}
		codexSessionsMu.Unlock()
		if sess.srv != nil {
			shutCtx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			_ = sess.srv.Shutdown(shutCtx)
		}
		if sess.cancel != nil {
			sess.cancel()
		}
	})
}

// GetCodexOAuthSession returns a snapshot of a Codex OAuth session.
func GetCodexOAuthSession(sid string) (CodexOAuthSession, bool) {
	codexSessionsMu.Lock()
	defer codexSessionsMu.Unlock()
	s, ok := codexSessions[sid]
	if !ok || s == nil {
		return CodexOAuthSession{}, false
	}
	return snapshotCodexSessionLocked(s), true
}

// CompleteCodexOAuthSession finishes an in-flight Codex OAuth session using either a full callback URL or code.
func CompleteCodexOAuthSession(ctx context.Context, sid, callbackInput string) (Account, error) {
	codexSessionsMu.Lock()
	sess := codexSessions[sid]
	var expectedState, verifier, redirectURI, label string
	var activate bool
	if sess != nil {
		expectedState = sess.state
		verifier = sess.verifier
		redirectURI = sess.RedirectURI
		label = sess.label
		activate = sess.activate
	}
	codexSessionsMu.Unlock()
	if sess == nil {
		return Account{}, fmt.Errorf("codex oauth session not found")
	}
	code := strings.TrimSpace(callbackInput)
	if strings.Contains(code, "://") || strings.Contains(code, "code=") {
		if u, err := url.Parse(code); err == nil {
			if c := strings.TrimSpace(u.Query().Get("code")); c != "" {
				if u.Query().Has("state") {
					st := strings.TrimSpace(u.Query().Get("state"))
					if subtle.ConstantTimeCompare([]byte(st), []byte(expectedState)) != 1 {
						return Account{}, fmt.Errorf("OAuth state mismatch")
					}
				}
				code = c
			}
		} else if q, qErr := url.ParseQuery(strings.TrimPrefix(code, "?")); qErr == nil {
			if c := strings.TrimSpace(q.Get("code")); c != "" {
				if q.Has("state") {
					st := strings.TrimSpace(q.Get("state"))
					if subtle.ConstantTimeCompare([]byte(st), []byte(expectedState)) != 1 {
						return Account{}, fmt.Errorf("OAuth state mismatch")
					}
				}
				code = c
			}
		}
	}
	if code == "" {
		return Account{}, fmt.Errorf("missing authorization code")
	}
	tokens, err := exchangeCodexCode(ctx, codexHTTPClientFromConfig(15*time.Second), codexTokenURL, code, verifier, redirectURI)
	if err != nil {
		finishCodexSession(sess, Account{}, err)
		return Account{}, err
	}
	acc, err := persistCodexTokens(tokens, label, activate)
	if err != nil {
		finishCodexSession(sess, Account{}, err)
		return Account{}, err
	}
	finishCodexSession(sess, acc, nil)
	return acc, nil
}
