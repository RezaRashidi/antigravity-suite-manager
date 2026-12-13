package gateway

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

// AccessScope enforces a single typed ACL classification across daemon routes.
type AccessScope string

const (
	ScopePublicHealth AccessScope = "PublicHealth"
	ScopeLocalAdmin   AccessScope = "LocalAdminOnly"
	ScopeChatGuest    AccessScope = "ChatGuest"
)

// DaemonOptions configures the unified Go sidecar server.
type DaemonOptions struct {
	Port         int
	SessionToken string
	HTTPClient   HTTPDoer
	Pool         *RouterPool
	ShareHandler http.Handler
}

// DaemonServer hosts the unified router, provider proxy, and optional share gateway on loopback.
type DaemonServer struct {
	token        string
	port         int
	pool         *RouterPool
	shareHandler http.Handler
	server       *http.Server
	accountsLoad func() accounts.Snapshot
}

// NewDaemonServer builds a DaemonServer with default SSRF-guarded HTTPDoer and all ProviderAdapters registered.
func NewDaemonServer(opts DaemonOptions) *DaemonServer {
	tok := strings.TrimSpace(opts.SessionToken)
	if tok == "" {
		b := make([]byte, 32)
		_, _ = rand.Read(b)
		tok = hex.EncodeToString(b)
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{
			Timeout:       90 * time.Second,
			CheckRedirect: netprobe.NewCustomEndpointRedirectChecker(),
		}
	}
	pool := opts.Pool
	if pool == nil {
		pool = NewRouterPool(
			&OpenAIAdapter{Client: client, Name: "openai"},
			&OpenAIAdapter{Client: client, Name: "codex"},
			&AnthropicAdapter{Client: client},
			&GeminiBYOKAdapter{Client: client},
		)
	}
	return &DaemonServer{
		token:        tok,
		port:         opts.Port,
		pool:         pool,
		shareHandler: opts.ShareHandler,
		accountsLoad: accounts.LoadSnapshot,
	}
}

// SessionToken returns the 256-bit capability token protecting local control routes.
func (d *DaemonServer) SessionToken() string { return d.token }

// Port returns the active listening TCP port.
func (d *DaemonServer) Port() int { return d.port }

// SetShareHandler mounts the Share Gateway handler (Phase 4) onto the unified route table.
func (d *DaemonServer) SetShareHandler(h http.Handler) { d.shareHandler = h }

// RouteScope classifies the access level required for a normalized path using prefix/segment boundaries.
func RouteScope(path string) AccessScope {
	p := strings.TrimRight(strings.TrimSpace(path), "/")
	if p == "" {
		p = "/"
	}
	switch {
	case p == "/health":
		return ScopePublicHealth
	case p == "/s" || strings.HasPrefix(p, "/s/"):
		return ScopeChatGuest
	default:
		return ScopeLocalAdmin
	}
}

func isLoopbackHost(raw string) bool {
	h := strings.TrimSpace(raw)
	if h == "" {
		return false
	}
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	h = strings.Trim(strings.ToLower(h), "[]")
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func (d *DaemonServer) isAuthorizedLocal(r *http.Request) bool {
	if r.Host != "" && !isLoopbackHost(r.Host) {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")), "cross-site") {
		return false
	}
	if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" {
		u, err := url.Parse(orig)
		if err != nil || !isLoopbackHost(u.Hostname()) {
			return false
		}
	}
	// Block spoofed remote gateway traffic from ever invoking LocalAdmin routes.
	if strings.TrimSpace(r.Header.Get("X-Agy-Remote-Gateway")) == "1" {
		return false
	}
	got := strings.TrimSpace(r.Header.Get("X-Agy-Session-Token"))
	return len(got) == len(d.token) && subtle.ConstantTimeCompare([]byte(got), []byte(d.token)) == 1
}

// Handler returns the unified HTTP multiplexer backed by the single typed ACL guard.
func (d *DaemonServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSONDaemon(w, http.StatusOK, map[string]any{"status": "ok", "engine": "antigravity-turbo-go", "port": d.port})
	})
	mux.HandleFunc("/api/multi-account/accounts", func(w http.ResponseWriter, r *http.Request) {
		snap := d.accountsLoad()
		writeJSONDaemon(w, http.StatusOK, snap)
	})
	mux.HandleFunc("/v1/chat/completions", d.handleOpenAICompatStream)
	mux.HandleFunc("/v1/responses", d.handleOpenAICompatStream)
	mux.HandleFunc("/v1/messages", d.handleAnthropicCompatStream)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if RouteScope(r.URL.Path) == ScopeChatGuest && d.shareHandler != nil {
			d.shareHandler.ServeHTTP(w, r)
			return
		}
		writeJSONDaemon(w, http.StatusNotFound, map[string]string{"error": "not found"})
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scope := RouteScope(r.URL.Path)
		if scope == ScopeLocalAdmin && !d.isAuthorizedLocal(r) {
			rec, _ := errlog.Log(errlog.Record{
				Source:     "go_daemon",
				Category:   "security_block",
				StatusCode: http.StatusForbidden,
				Reason:     "forbidden_origin_or_token",
				Path:       r.URL.Path,
				Error:      "forbidden: invalid capability token or origin",
			}, errlog.Options{})
			writeJSONDaemon(w, http.StatusForbidden, map[string]string{
				"error":   "forbidden: invalid capability token or origin",
				"errorId": rec.ErrorID,
			})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (d *DaemonServer) handleOpenAICompatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	var body struct {
		Model           string           `json:"model"`
		CascadeID       string           `json:"cascade_id"`
		Provider        string           `json:"provider"`
		APIKey          string           `json:"api_key"`
		BaseURL         string           `json:"base_url"`
		ReasoningEffort string           `json:"reasoning_effort"`
		MaxOutputTokens int              `json:"max_output_tokens"`
		Messages        []map[string]any `json:"messages"`
		Stream          *bool            `json:"stream"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": "invalid request JSON"})
		return
	}
	req := GenerateRequest{
		CascadeID:       body.CascadeID,
		Model:           body.Model,
		ReasoningEffort: body.ReasoningEffort,
		MaxOutputTokens: body.MaxOutputTokens,
		Stream:          body.Stream == nil || *body.Stream,
	}
	for _, m := range body.Messages {
		role, _ := m["role"].(string)
		txt, _ := m["content"].(string)
		req.Messages = append(req.Messages, Message{Role: role, Parts: []ContentPart{{Type: "text", Text: txt}}})
	}
	prov := strings.TrimSpace(body.Provider)
	if prov == "" {
		prov = "openai"
	}
	acct := AccountRef{
		ID:       "req-" + prov,
		Provider: prov,
		BaseURL:  body.BaseURL,
		APIKey:   body.APIKey,
		APIType:  "chat",
	}
	if strings.HasSuffix(r.URL.Path, "/responses") {
		acct.APIType = "responses"
	}
	streamResponseSSE(w, r, d.pool, acct, nil, req)
}

func (d *DaemonServer) handleAnthropicCompatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONDaemon(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 4<<20)
	var body struct {
		Model     string           `json:"model"`
		MaxTokens int              `json:"max_tokens"`
		BaseURL   string           `json:"base_url"`
		APIKey    string           `json:"api_key"`
		Messages  []map[string]any `json:"messages"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSONDaemon(w, http.StatusBadRequest, map[string]string{"error": "invalid request JSON"})
		return
	}
	req := GenerateRequest{Model: body.Model, MaxOutputTokens: body.MaxTokens, Stream: true}
	for _, m := range body.Messages {
		role, _ := m["role"].(string)
		txt, _ := m["content"].(string)
		req.Messages = append(req.Messages, Message{Role: role, Parts: []ContentPart{{Type: "text", Text: txt}}})
	}
	acct := AccountRef{ID: "req-anthropic", Provider: "anthropic", BaseURL: body.BaseURL, APIKey: body.APIKey}
	streamResponseSSE(w, r, d.pool, acct, nil, req)
}

func streamResponseSSE(w http.ResponseWriter, r *http.Request, pool *RouterPool, primary AccountRef, backups []AccountRef, req GenerateRequest) {
	flusher, _ := w.(http.Flusher)
	headersSent := false
	emit := func(ch StreamChunk) error {
		if !headersSent {
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			headersSent = true
		}
		raw, _ := json.Marshal(ch)
		_, wErr := fmt.Fprintf(w, "data: %s\n\n", raw)
		if flusher != nil {
			flusher.Flush()
		}
		return wErr
	}
	_, _, err := pool.ExecuteStream(r.Context(), primary, backups, req, emit)
	if err != nil && !headersSent {
		writeJSONDaemon(w, http.StatusBadGateway, map[string]string{"error": redact.Text(err.Error())})
		return
	}
	if headersSent {
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}
}

// Start binds to 127.0.0.1:port and serves requests until context cancellation.
func (d *DaemonServer) Start(ctx context.Context) (string, error) {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", d.port))
	if err != nil {
		return "", err
	}
	d.port = ln.Addr().(*net.TCPAddr).Port
	d.server = &http.Server{Handler: d.Handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = d.server.Shutdown(sCtx)
	}()
	go func() { _ = d.server.Serve(ln) }()
	return fmt.Sprintf("http://127.0.0.1:%d", d.port), nil
}

func writeJSONDaemon(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
