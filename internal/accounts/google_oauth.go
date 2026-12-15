package accounts

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
)

const (
	googleAuthEndpoint     = "https://accounts.google.com/o/oauth2/v2/auth"
	googleTokenEndpoint    = "https://oauth2.googleapis.com/token"
	googleUserInfoEndpoint = "https://www.googleapis.com/oauth2/v2/userinfo"
)

// GoogleOAuthSession tracks an active browser PKCE / callback login session.
type GoogleOAuthSession struct {
	SessionID      string `json:"sessionId"`
	Status         string `json:"status"` // pending | success | error
	AuthURL        string `json:"authUrl"`
	RedirectURI    string `json:"redirectUri"`
	Email          string `json:"email,omitempty"`
	Error          string `json:"error,omitempty"`
	expectedSt     string
	cred           GoogleOAuthCred
	candidateCreds []GoogleOAuthCred
	expiresAt      time.Time
	srv            *http.Server
	mu             sync.Mutex
	completed      bool
}

var (
	googleSessMu   sync.Mutex
	googleSessions = map[string]*GoogleOAuthSession{}

	refreshFlightMu sync.Mutex
	refreshFlights  = map[string]*refreshCall{}
)

func (s *GoogleOAuthSession) snapshot() *GoogleOAuthSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	return &GoogleOAuthSession{
		SessionID:   s.SessionID,
		Status:      s.Status,
		AuthURL:     s.AuthURL,
		RedirectURI: s.RedirectURI,
		Email:       s.Email,
		Error:       s.Error,
	}
}

type refreshCall struct {
	done chan struct{}
	tok  string
	err  error
}

// RefreshGoogleTokenSingleflight refreshes rec's Google OAuth access token with concurrent request deduplication.
func RefreshGoogleTokenSingleflight(ctx context.Context, client *http.Client, rec *RawAccountRecord, force bool) (string, error) {
	if rec == nil {
		return "", fmt.Errorf("nil account")
	}
	curTok := rec.AccessToken.Raw()
	if !force && curTok != "" && !rec.Expiry.IsZero() && time.Until(rec.Expiry) > 5*time.Minute {
		return curTok, nil
	}
	rt := rec.RefreshToken.Raw()
	if rt == "" {
		return curTok, nil
	}
	if client == nil {
		client = codexHTTPClientFromConfig(15 * time.Second)
	}
	key := strings.ToLower(rec.Email)
	refreshFlightMu.Lock()
	if existing, ok := refreshFlights[key]; ok {
		refreshFlightMu.Unlock()
		select {
		case <-existing.done:
			return existing.tok, existing.err
		case <-ctx.Done():
			return curTok, ctx.Err()
		}
	}
	call := &refreshCall{done: make(chan struct{})}
	refreshFlights[key] = call
	refreshFlightMu.Unlock()

	defer func() {
		close(call.done)
		refreshFlightMu.Lock()
		delete(refreshFlights, key)
		refreshFlightMu.Unlock()
	}()

	creds := DiscoverGoogleOAuthCreds(rec.ClientID)
	if len(creds) == 0 {
		call.tok, call.err = curTok, fmt.Errorf("no Google OAuth client credentials available")
		return call.tok, call.err
	}
	var lastErr error
	for _, cred := range creds {
		form := url.Values{
			"client_id":     {cred.ClientID},
			"client_secret": {cred.ClientSecret},
			"refresh_token": {rt},
			"grant_type":    {"refresh_token"},
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, googleTokenEndpoint, strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
		_ = resp.Body.Close()
		var parsed struct {
			AccessToken string `json:"access_token"`
			ExpiresIn   int64  `json:"expires_in"`
			Error       string `json:"error"`
		}
		if json.Unmarshal(body, &parsed) == nil && parsed.AccessToken != "" {
			exp := time.Now().Add(time.Duration(max(parsed.ExpiresIn, 300)) * time.Second)
			_ = PersistUpdatedToken(rec.Email, parsed.AccessToken, "", cred.ClientID, exp)
			persistVerifiedGoogleCreds(cred)
			call.tok = parsed.AccessToken
			return call.tok, nil
		}
		lastErr = fmt.Errorf("oauth refresh HTTP %d: %s", resp.StatusCode, parsed.Error)
	}
	call.tok, call.err = curTok, lastErr
	return call.tok, call.err
}

// StartGoogleOAuthSession creates a loopback callback listener with strict state CSRF protection.
func StartGoogleOAuthSession(ctx context.Context, openBrowser bool) (*GoogleOAuthSession, error) {
	creds := DiscoverGoogleOAuthCreds("")
	if len(creds) == 0 {
		return nil, fmt.Errorf("no Google OAuth credentials found on this system")
	}
	cred := creds[0]
	var sameCIDCreds []GoogleOAuthCred
	for _, c := range creds {
		if c.ClientID == cred.ClientID {
			sameCIDCreds = append(sameCIDCreds, c)
		}
	}
	if len(sameCIDCreds) == 0 {
		sameCIDCreds = []GoogleOAuthCred{cred}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	sidB, stB := make([]byte, 12), make([]byte, 24)
	_, _ = rand.Read(sidB)
	_, _ = rand.Read(stB)
	sid, state := hex.EncodeToString(sidB), hex.EncodeToString(stB)
	redir := fmt.Sprintf("http://127.0.0.1:%d/callback", ln.Addr().(*net.TCPAddr).Port)
	q := url.Values{
		"client_id":     {cred.ClientID},
		"redirect_uri":  {redir},
		"response_type": {"code"},
		"access_type":   {"offline"},
		"prompt":        {"consent select_account"},
		"state":         {state},
		"scope": {"openid profile email https://www.googleapis.com/auth/cloud-platform " +
			"https://www.googleapis.com/auth/aicode " +
			"https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile " +
			"https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs"},
	}
	sess := &GoogleOAuthSession{
		SessionID:      sid,
		Status:         "pending",
		AuthURL:        googleAuthEndpoint + "?" + q.Encode(),
		RedirectURI:    redir,
		expectedSt:     state,
		cred:           cred,
		candidateCreds: sameCIDCreds,
		expiresAt:      time.Now().Add(10 * time.Minute),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/favicon.ico" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		errMsg := finishGoogleCallback(r.Context(), sess, r.URL.Query().Get("code"), r.URL.Query().Get("state"))
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		if errMsg != "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = fmt.Fprintf(w, "<!doctype html><h2>Login Failed</h2><p>%s</p>", html.EscapeString(errMsg))
			return
		}
		_, _ = fmt.Fprintf(w, "<!doctype html><h2>Connected</h2><p>%s</p>", html.EscapeString(sess.Email))
	})
	sess.srv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}

	var evicted []*http.Server
	googleSessMu.Lock()
	for k, old := range googleSessions {
		if time.Now().After(old.expiresAt) {
			if old.srv != nil {
				evicted = append(evicted, old.srv)
			}
			delete(googleSessions, k)
		}
	}
	for len(googleSessions) >= 16 {
		for k, old := range googleSessions {
			if old.srv != nil {
				evicted = append(evicted, old.srv)
			}
			delete(googleSessions, k)
			break
		}
	}
	googleSessions[sid] = sess
	googleSessMu.Unlock()
	for _, srv := range evicted {
		_ = srv.Close()
	}

	go func() { _ = sess.srv.Serve(ln) }()
	go func() {
		select {
		case <-ctx.Done():
		case <-time.After(10 * time.Minute):
		}
		_ = sess.srv.Close()
	}()
	if openBrowser {
		_ = openBrowserURL(sess.AuthURL)
	}
	return sess.snapshot(), nil
}

func finishGoogleCallback(ctx context.Context, sess *GoogleOAuthSession, code, gotState string) string {
	return finishGoogleCallbackWithClient(ctx, codexHTTPClientFromConfig(15*time.Second), sess, code, gotState)
}

func finishGoogleCallbackWithClient(ctx context.Context, client *http.Client, sess *GoogleOAuthSession, code, gotState string) string {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.completed {
		return sess.Error
	}
	if gotState == "" || subtle.ConstantTimeCompare([]byte(gotState), []byte(sess.expectedSt)) != 1 {
		return "invalid OAuth state token"
	}
	if strings.TrimSpace(code) == "" {
		return "missing authorization code"
	}
	if client == nil {
		client = codexHTTPClientFromConfig(15 * time.Second)
	}
	cands := sess.candidateCreds
	if len(cands) == 0 {
		cands = []GoogleOAuthCred{sess.cred}
	}
	var tok struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
		Error        string `json:"error"`
	}
	var winningCred GoogleOAuthCred
	for _, cand := range cands {
		form := url.Values{
			"code":          {strings.TrimSpace(code)},
			"client_id":     {cand.ClientID},
			"client_secret": {cand.ClientSecret},
			"redirect_uri":  {sess.RedirectURI},
			"grant_type":    {"authorization_code"},
		}
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, googleTokenEndpoint, strings.NewReader(form.Encode()))
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		resp, err := client.Do(req)
		if err != nil {
			_, _ = errlog.Log(errlog.Record{Source: "go_daemon", Category: "oauth_flow", Phase: "oauth_exchange", Reason: "token_http_transport", Error: err.Error()}, errlog.Options{})
			sess.Status, sess.Error = "error", err.Error()
			return sess.Error
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
		_ = resp.Body.Close()
		tok = struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
			ExpiresIn    int64  `json:"expires_in"`
			Error        string `json:"error"`
		}{}
		if json.Unmarshal(raw, &tok) == nil && tok.AccessToken != "" {
			winningCred = cand
			break
		}
		if tok.Error != "invalid_client" && tok.Error != "unauthorized_client" {
			break
		}
	}
	if tok.AccessToken == "" {
		_, _ = errlog.Log(errlog.Record{Source: "go_daemon", Category: "oauth_flow", Phase: "oauth_exchange", Reason: tok.Error, Error: "token exchange failed"}, errlog.Options{})
		sess.Status, sess.Error = "error", "token exchange failed"
		return sess.Error
	}
	if winningCred.ClientID != "" {
		sess.cred = winningCred
		persistVerifiedGoogleCreds(winningCred)
	}
	uReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, googleUserInfoEndpoint, nil)
	uReq.Header.Set("Authorization", "Bearer "+tok.AccessToken)
	uResp, err := client.Do(uReq)
	var email string
	if err == nil {
		uRaw, _ := io.ReadAll(io.LimitReader(uResp.Body, 256*1024))
		_ = uResp.Body.Close()
		var ui struct {
			Email string `json:"email"`
		}
		if json.Unmarshal(uRaw, &ui) == nil {
			email = strings.TrimSpace(ui.Email)
		}
	}
	if email == "" {
		sess.Status, sess.Error = "error", "failed fetching Google profile email"
		return sess.Error
	}
	fp, fpErr := safeAccountFilePath(email)
	if fpErr != nil {
		sess.Status, sess.Error = "error", fpErr.Error()
		return sess.Error
	}
	err = mergeAccountDoc(fp, func(doc map[string]any) bool {
		doc["email"] = email
		doc["provider"] = "google_oauth"
		doc["license_status"] = "ok"
		doc["client_id"] = sess.cred.ClientID
		doc["token"] = map[string]any{
			"access_token":  tok.AccessToken,
			"refresh_token": tok.RefreshToken,
			"client_id":     sess.cred.ClientID,
			"expiry":        time.Now().Add(time.Duration(max(tok.ExpiresIn, 300)) * time.Second).UTC().Format(time.RFC3339),
		}
		for _, k := range []string{"license_message", "error_badge", "reason_code", "verify_url", "appeal_url", "action_url", "unhealthy_source", "unhealthy_at", "unhealthy_until", "rate_limit_error", "refresh_error"} {
			delete(doc, k)
		}
		return true
	})
	if err != nil {
		sess.Status, sess.Error = "error", err.Error()
		return sess.Error
	}
	warmUpGoogleCodeAssist(ctx, client, email, tok.AccessToken)
	ClearRemovedNativeSuppression(email)
	sess.completed = true
	sess.Status = "success"
	sess.Email = email
	return ""
}

// GetGoogleOAuthSession returns a tracked OAuth session snapshot by ID.
func GetGoogleOAuthSession(id string) (*GoogleOAuthSession, bool) {
	googleSessMu.Lock()
	s := googleSessions[id]
	googleSessMu.Unlock()
	if s == nil {
		return nil, false
	}
	return s.snapshot(), true
}

// CompleteGoogleOAuthSession completes a pending Google OAuth flow using a pasted callback URL or code.
func CompleteGoogleOAuthSession(ctx context.Context, sessionID, callbackInput string) (string, error) {
	googleSessMu.Lock()
	sess := googleSessions[strings.TrimSpace(sessionID)]
	googleSessMu.Unlock()
	if sess == nil {
		return "", fmt.Errorf("unknown or expired OAuth session")
	}
	raw := strings.TrimSpace(callbackInput)
	if raw == "" {
		return "", fmt.Errorf("callback URL or authorization code is required")
	}
	sess.mu.Lock()
	expectedSt := sess.expectedSt
	sess.mu.Unlock()
	code := raw
	gotState := expectedSt
	if strings.Contains(raw, "://") || strings.Contains(raw, "code=") {
		parseTarget := raw
		if !strings.Contains(raw, "://") {
			parseTarget = "http://localhost/oauth2callback?" + strings.TrimPrefix(raw, "?")
		}
		u, err := url.Parse(parseTarget)
		if err != nil {
			return "", fmt.Errorf("invalid callback URL: %w", err)
		}
		if errParam := strings.TrimSpace(u.Query().Get("error")); errParam != "" {
			return "", fmt.Errorf("OAuth error: %s", errParam)
		}
		code = strings.TrimSpace(u.Query().Get("code"))
		if u.Query().Has("state") {
			gotState = u.Query().Get("state")
		}
	}
	if errMsg := finishGoogleCallback(ctx, sess, code, gotState); errMsg != "" {
		return "", fmt.Errorf("%s", errMsg)
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return sess.Email, nil
}

func warmUpGoogleCodeAssist(ctx context.Context, client *http.Client, email, accessToken string) {
	if client == nil || strings.TrimSpace(accessToken) == "" {
		return
	}
	wCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(wCtx, http.MethodPost, cloudCodeDailyBase+"/v1internal:loadCodeAssist", strings.NewReader(string(loadCodeAssistRequestBody())))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", AuthenticUserAgent())
	resp, err := client.Do(req)
	if err != nil || resp == nil {
		return
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if resp.StatusCode != http.StatusOK {
		// Geo/precondition blocks arrive as 403/412, so the 200-only path below would
		// never persist the bypass at login time and the account gets dropped on refresh.
		dec := ClassifyGoogleHTTPStatus(resp.StatusCode, raw)
		if dec.Reason == "google_blocked" {
			mutateAccountDoc(email, applyGeoBypassInDoc)
		}
		_, _ = errlog.Log(errlog.Record{Source: "go_daemon", Category: "oauth_flow", Phase: "oauth_warmup", StatusCode: resp.StatusCode, Account: email, Reason: dec.Reason, Path: "/v1internal:loadCodeAssist", Error: "warmup HTTP non-200"}, errlog.Options{})
		return
	}
	info := parseLoadCodeAssistInfo(raw)
	geoBlocked := !info.HasTier && hasGeoIneligibleTier(info)
	if info.Project == "" && info.TierID == "" && info.PlanName == "" && !geoBlocked {
		return
	}
	mutateAccountDoc(email, func(doc map[string]any) bool {
		if info.Project != "" {
			doc["cloudaicompanion_project"] = info.Project
		}
		if geoBlocked {
			applyGeoBypassInDoc(doc)
		}
		if info.TierID != "" {
			doc["tier_id"] = info.TierID
		}
		if info.PlanName != "" {
			doc["plan"] = info.PlanName
		}
		if info.TierType != "" {
			doc["tier_type"] = info.TierType
			doc["tier"] = info.TierType
		}
		return true
	})
}
