package accounts

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/proxy"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const (
	// CodexOAuthClientID is OpenAI's public PKCE OAuth client ID for ChatGPT Codex sign-in.
	CodexOAuthClientID = "app_EMoamEEZ73f0CkXaXp7hrann"
	codexAuthURL       = "https://auth.openai.com/oauth/authorize"
	codexTokenURL      = "https://auth.openai.com/oauth/token"
	codexScopes        = "openid profile email offline_access"
	codexCallbackPort  = 1455
)

var defaultCodexModelIDs = []string{
	"gpt-6.3-astra",
	"gpt-6.2-sol",
	"gpt-6.2-astra",
	"gpt-6.1-terra",
	"gpt-6.1-sol",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
}

// CodexOAuthOptions configures a ChatGPT Codex PKCE OAuth login attempt.
type CodexOAuthOptions struct {
	Label        string
	Timeout      time.Duration
	Port         int // 0 defaults to 1455; negative binds an ephemeral port (:0) for isolated tests.
	AuthorizeURL string
	TokenURL     string
	OpenBrowser  func(string) error
	HTTPClient   *http.Client
	Activate     bool
}

type codexTokenResponse struct {
	AccessToken      string `json:"access_token"`
	RefreshToken     string `json:"refresh_token"`
	IDToken          string `json:"id_token"`
	ExpiresIn        int64  `json:"expires_in"`
	Error            any    `json:"error"`
	ErrorDescription string `json:"error_description"`
}

func randomBase64URL(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func openBrowserURL(rawURL string) error {
	clean := strings.TrimSpace(rawURL)
	u, err := url.Parse(clean)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return fmt.Errorf("invalid OAuth URL: %q", rawURL)
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return nil
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", clean)
	case "darwin":
		cmd = exec.Command("open", clean)
	default:
		cmd = exec.Command("xdg-open", clean)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func codexHTTPClientFromConfig(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	tr := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
	}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		var cfg struct {
			Mode string `json:"mode"`
			URL  string `json:"url"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			mode := strings.ToLower(strings.TrimSpace(cfg.Mode))
			proxyStr := strings.TrimSpace(cfg.URL)
			if mode != "direct" && proxyStr != "" {
				if u, perr := url.Parse(proxyStr); perr == nil && u.Host != "" {
					scheme := strings.ToLower(u.Scheme)
					if strings.HasPrefix(scheme, "socks") {
						if dialer, derr := proxy.FromURL(u, proxy.Direct); derr == nil {
							if cd, ok := dialer.(proxy.ContextDialer); ok {
								tr.DialContext = cd.DialContext
								tr.Proxy = nil
							}
						}
					} else {
						tr.Proxy = http.ProxyURL(u)
					}
				}
			}
		}
	}
	return &http.Client{Timeout: timeout, Transport: tr}
}

func extractCodexPlanFromJWT(jwt string) string {
	dec := decodeJWTPayload(jwt)
	if len(dec) == 0 {
		return ""
	}
	var claims struct {
		PlanType   string `json:"chatgpt_plan_type"`
		OpenAIAuth struct {
			PlanType string `json:"chatgpt_plan_type"`
		} `json:"https://api.openai.com/auth"`
	}
	if json.Unmarshal(dec, &claims) == nil {
		if p := strings.TrimSpace(claims.OpenAIAuth.PlanType); p != "" {
			return p
		}
		return strings.TrimSpace(claims.PlanType)
	}
	return ""
}

func persistCodexTokens(tokens codexTokenResponse, customLabel string, activate bool) (Account, error) {
	email := extractEmailFromJWT(tokens.IDToken)
	if email == "" {
		email = extractEmailFromJWT(tokens.AccessToken)
	}
	acctID := extractCodexAccountIDFromJWT(tokens.IDToken)
	if acctID == "" {
		acctID = extractCodexAccountIDFromJWT(tokens.AccessToken)
	}
	planType := extractCodexPlanFromJWT(tokens.IDToken)
	if planType == "" {
		planType = extractCodexPlanFromJWT(tokens.AccessToken)
	}

	suffix := acctID
	if len(suffix) > 6 {
		suffix = suffix[len(suffix)-6:]
	}
	if suffix == "" {
		suffix = "oauth"
	}

	slugSrc := email
	if slugSrc == "" {
		slugSrc = suffix
	}
	id := "codex-" + sanitizeAccountSlug(slugSrc)
	label := strings.TrimSpace(customLabel)
	if label == "" {
		if email != "" && planType != "" {
			label = fmt.Sprintf("%s (%s)", email, planType)
		} else if email != "" {
			label = email
		} else {
			label = fmt.Sprintf("Codex (%s)", suffix)
		}
	}

	expiresIn := tokens.ExpiresIn
	if expiresIn <= 0 {
		expiresIn = 3600
	}
	expiresAt := time.Now().Add(time.Duration(expiresIn) * time.Second).UnixMilli()
	doc := map[string]any{
		"email":              id,
		"provider":           "codex_oauth",
		"label":              label,
		"name":               label,
		"auth_method":        "codex_oauth",
		"tier":               "ChatGPT Codex",
		"tier_type":          "Codex",
		"paid_metered":       false,
		"chatgpt_account_id": acctID,
		"available_models":   defaultCodexModelIDs,
		"license_status":     "ok",
		"token": map[string]any{
			"access_token":  tokens.AccessToken,
			"refresh_token": tokens.RefreshToken,
			"id_token":      tokens.IDToken,
			"expires_at":    expiresAt,
			"token_type":    "Bearer",
		},
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	}
	fp := filepath.Join(AccountsDir(), sanitizeAccountFilename(id)+".json")
	if err := writeJSONFileAtomic(fp, doc); err != nil {
		return Account{}, err
	}
	if activate {
		_ = SetActiveTarget(id, "both")
	}
	return Account{
		Email:            id,
		Provider:         "codex_oauth",
		Label:            label,
		Name:             label,
		Tier:             "ChatGPT Codex",
		TierType:         "Codex",
		ChatGPTAccountID: acctID,
		LicenseStatus:    "ok",
	}, nil
}

func exchangeCodexCode(ctx context.Context, client *http.Client, tokenEndpoint, code, verifier, redirectURI string) (codexTokenResponse, error) {
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {CodexOAuthClientID},
		"code":          {code},
		"code_verifier": {verifier},
		"redirect_uri":  {redirectURI},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return codexTokenResponse{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return codexTokenResponse{}, fmt.Errorf("codex token request: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return codexTokenResponse{}, fmt.Errorf("read codex token response: %w", err)
	}
	var out codexTokenResponse
	if err := json.Unmarshal(body, &out); err != nil {
		return codexTokenResponse{}, fmt.Errorf("decode codex token response (HTTP %d): %w", resp.StatusCode, err)
	}
	if resp.StatusCode >= 400 || out.Error != nil {
		msg := strings.TrimSpace(out.ErrorDescription)
		if msg == "" && out.Error != nil {
			msg = fmt.Sprintf("%v", out.Error)
		}
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return codexTokenResponse{}, fmt.Errorf("openai oauth error: %s", msg)
	}
	if out.AccessToken == "" {
		return codexTokenResponse{}, fmt.Errorf("openai oauth response missing access_token")
	}
	return out, nil
}

// StartCodexOAuthLogin delegates to the live router async OAuth endpoint when available and falls back to native PKCE login.
func StartCodexOAuthLogin(ctx context.Context, opts CodexOAuthOptions) (Account, error) {
	if opts.OpenBrowser == nil && opts.AuthorizeURL == "" && opts.TokenURL == "" && opts.HTTPClient == nil && opts.Port == 0 {
		raw, online, err := postRouterJSON("/api/multi-account/codex-login", map[string]any{
			"label":    opts.Label,
			"activate": opts.Activate,
			"copyUrl":  true,
		}, 6*time.Second)
		if online && err == nil {
			var started struct {
				OK        bool   `json:"ok"`
				SessionID string `json:"sessionId"`
				Error     string `json:"error"`
			}
			if json.Unmarshal(raw, &started) == nil && started.OK && started.SessionID != "" {
				return pollRouterCodexLogin(ctx, started.SessionID, opts.Timeout)
			}
		}
	}
	return LoginCodexOAuth(ctx, opts)
}

func pollRouterCodexLogin(ctx context.Context, sessionID string, timeout time.Duration) (Account, error) {
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	deadline := time.Now().Add(timeout)
	statusURL := RouterBaseURL() + "/api/multi-account/codex-login-status?sessionId=" + url.QueryEscape(sessionID)
	client := httpClient(4 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return Account{}, ctx.Err()
		case <-time.After(1500 * time.Millisecond):
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, statusURL, nil)
		if err != nil {
			return Account{}, err
		}
		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		var st struct {
			OK      bool    `json:"ok"`
			Status  string  `json:"status"`
			Error   string  `json:"error"`
			Account Account `json:"account"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&st)
		resp.Body.Close()
		switch st.Status {
		case "success":
			return st.Account, nil
		case "error", "expired":
			if st.Error != "" {
				return Account{}, fmt.Errorf("%s", st.Error)
			}
			return Account{}, fmt.Errorf("codex oauth session %s", st.Status)
		}
	}
	return Account{}, fmt.Errorf("codex oauth login timed out waiting for browser callback")
}

// LoginCodexOAuth performs a native Go PKCE OAuth 2.0 browser sign-in against ChatGPT/OpenAI on localhost:1455.
func LoginCodexOAuth(ctx context.Context, opts CodexOAuthOptions) (Account, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" && opts.OpenBrowser == nil {
		return Account{}, fmt.Errorf("codex oauth browser launch blocked in test mode")
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	verifier, err := randomBase64URL(32)
	if err != nil {
		return Account{}, err
	}
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	state, err := randomBase64URL(24)
	if err != nil {
		return Account{}, err
	}

	port := codexCallbackPort
	if opts.Port < 0 {
		port = 0
	} else if opts.Port > 0 {
		port = opts.Port
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return Account{}, fmt.Errorf("listen codex callback 127.0.0.1:%d: %w", port, err)
	}
	boundPort := ln.Addr().(*net.TCPAddr).Port
	redirectURI := fmt.Sprintf("http://localhost:%d/auth/callback", boundPort)

	authBase := strings.TrimSpace(opts.AuthorizeURL)
	if authBase == "" {
		authBase = codexAuthURL
	}
	tokenEndpoint := strings.TrimSpace(opts.TokenURL)
	if tokenEndpoint == "" {
		tokenEndpoint = codexTokenURL
	}
	client := opts.HTTPClient
	if client == nil {
		client = codexHTTPClientFromConfig(15 * time.Second)
	}

	type loginResult struct {
		acc Account
		err error
	}
	doneCh := make(chan loginResult, 1)
	var once sync.Once
	finish := func(acc Account, err error) {
		once.Do(func() {
			doneCh <- loginResult{acc: acc, err: err}
		})
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/auth/callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		rxState := q.Get("state")
		if len(rxState) != len(state) || subtle.ConstantTimeCompare([]byte(rxState), []byte(state)) != 1 {
			http.Error(w, "Invalid OAuth state", http.StatusBadRequest)
			return
		}
		if errCode := q.Get("error"); errCode != "" {
			desc := q.Get("error_description")
			if desc == "" {
				desc = errCode
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, "<html><body><h2>Codex Login Cancelled</h2><p>%s</p></body></html>", html.EscapeString(desc))
			finish(Account{}, fmt.Errorf("%s", desc))
			return
		}
		code := strings.TrimSpace(q.Get("code"))
		if code == "" {
			http.Error(w, "Missing authorization code", http.StatusBadRequest)
			return
		}
		tokens, exErr := exchangeCodexCode(ctx, client, tokenEndpoint, code, verifier, redirectURI)
		if exErr != nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprintf(w, "<html><body><h2>Codex Login Failed</h2><p>%s</p></body></html>", html.EscapeString(exErr.Error()))
			finish(Account{}, exErr)
			return
		}
		acc, saveErr := persistCodexTokens(tokens, opts.Label, opts.Activate)
		if saveErr != nil {
			http.Error(w, saveErr.Error(), http.StatusInternalServerError)
			finish(Account{}, saveErr)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><html><body style=\"font-family:system-ui;background:#0f172a;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;\"><div style=\"text-align:center;background:#1e293b;padding:28px;border-radius:12px;border:1px solid #334155;\"><h2>Codex Connected!</h2><p>Authenticated <b>%s</b>. Return to Antigravity.</p></div></body></html>", html.EscapeString(acc.Label))
		finish(acc, nil)
	})

	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		_ = srv.Serve(ln)
	}()
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	}()

	u, err := url.Parse(authBase)
	if err != nil {
		return Account{}, err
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

	openFn := openBrowserURL
	if opts.OpenBrowser != nil {
		openFn = opts.OpenBrowser
	}
	if err := openFn(u.String()); err != nil {
		return Account{}, fmt.Errorf("open browser for codex oauth: %w", err)
	}

	select {
	case res := <-doneCh:
		return res.acc, res.err
	case <-ctx.Done():
		return Account{}, fmt.Errorf("codex oauth timed out or cancelled: %w", ctx.Err())
	}
}
