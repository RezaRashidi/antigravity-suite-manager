package sharegw

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

func isGuestFullAccessAllowedRoute(p, method string, allowShare bool) bool {
	p = strings.TrimRight(p, "/")
	if p == "" {
		p = "/"
	}
	isGet := strings.EqualFold(method, http.MethodGet)
	isPost := strings.EqualFold(method, http.MethodPost)
	switch p {
	case "/api/multi-account/state", "/api/multi-account/accounts",
		"/api/multi-account/events", "/api/multi-account/bundle.js",
		"/api/usage/pricing", "/api/usage/active",
		"/api/usage/dashboard", "/api/usage/summary",
		"/api/experiments":
		return isGet
	case "/api/multi-account/bind", "/api/multi-account/set-active",
		"/api/multi-account/switch", "/api/multi-account/smart-switch",
		"/api/multi-account/sync-catalog":
		return isPost
	case "/api/share/list", "/api/share/history":
		return allowShare && isGet
	case "/api/share/create", "/api/share/update", "/api/share/revoke":
		return allowShare && isPost
	}
	return false
}

func isAdminOnlyGatewayRoute(p, method string) bool {
	return !isGuestFullAccessAllowedRoute(p, method, true)
}

func (s *Server) tryHandleGatewayAPI(w http.ResponseWriter, r *http.Request, p string, entry ShareEntry, isServer bool) bool {
	if strings.HasPrefix(p, "/auth/mint") || strings.TrimRight(p, "/") == "/api/turbo/host-exit" {
		http.Error(w, `{"error":"Forbidden route on share gateway"}`, http.StatusForbidden)
		return true
	}
	if (strings.HasPrefix(p, "/api/turbo/") || strings.HasPrefix(p, "/api/updater/")) && !isServer {
		http.Error(w, `{"error":"Forbidden route on share gateway"}`, http.StatusForbidden)
		return true
	}
	isAPI := strings.HasPrefix(p, "/api/share") ||
		strings.HasPrefix(p, "/api/multi-account") ||
		strings.HasPrefix(p, "/api/usage") ||
		strings.HasPrefix(p, "/api/experiments") ||
		(isServer && (strings.HasPrefix(p, "/api/turbo") || strings.HasPrefix(p, "/api/updater")))
	if !isAPI {
		return false
	}
	if !isServer {
		if strings.HasPrefix(p, "/api/share") && !entry.AllowShare {
			http.Error(w, `{"error":"Share management disabled for this link"}`, http.StatusForbidden)
			return true
		}
		if !isGuestFullAccessAllowedRoute(p, r.Method, entry.AllowShare) {
			http.Error(w, `{"error":"Forbidden: host administration route requires Server Mode"}`, http.StatusForbidden)
			return true
		}
	}
	if !isServer && strings.HasPrefix(p, "/api/share/list") {
		cid := r.URL.Query().Get("cascadeId")
		shares := s.ListSharesScoped(cid, entry.Token)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "shares": shares, "history": s.HistoryScoped(200, entry.Token), "ports": s.Ports()})
		return true
	}
	if !isServer && strings.HasPrefix(p, "/api/share/history") {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "history": s.HistoryScoped(200, entry.Token)})
		return true
	}
	s.mu.RLock()
	lr := s.localRouter
	cfg := s.cfg
	s.mu.RUnlock()
	if lr.Handler == nil {
		http.Error(w, `{"error":"local router unavailable"}`, http.StatusServiceUnavailable)
		return true
	}
	reqClone := r.Clone(r.Context())
	reqClone.RequestURI = ""
	reqClone.Host = "127.0.0.1"
	reqClone.Header.Del("Origin")
	reqClone.Header.Del("Cookie")
	reqClone.Header.Set("X-Agy-Remote-Gateway", "1")
	reqClone.Header.Set("X-Agy-Gateway-Internal", lr.InternalToken)
	if isServer {
		reqClone.Header.Set("X-Agy-Share-Scope", "server")
	} else {
		reqClone.Header.Set("X-Agy-Share-Scope", "full")
	}
	if isRemoteBrowserClient(r, cfg) {
		reqClone.Header.Set("X-Agy-Remote-Client", "1")
	}
	lr.Handler.ServeHTTP(w, reqClone)
	return true
}

type handlerRoundTripper struct{ h http.Handler }

func (rt handlerRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	pr, pw := io.Pipe()
	rw := newPipeResponseWriter(pw)
	doneHdr := make(chan struct{})
	rw.onHeader = func() { close(doneHdr) }
	go func() {
		defer func() {
			if rec := recover(); rec != nil {
				rw.WriteHeader(http.StatusInternalServerError)
			}
			rw.ensureHeader()
			_ = pw.Close()
		}()
		rt.h.ServeHTTP(rw, req)
	}()
	<-doneHdr
	status, hdr := rw.snapshotHeader()
	return &http.Response{
		StatusCode: status,
		Status:     fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Header:     hdr,
		Body:       pr,
		Request:    req,
	}, nil
}

type pipeResponseWriter struct {
	mu         sync.Mutex
	hdr        http.Header
	snapHdr    http.Header
	pw         *io.PipeWriter
	status     int
	snapStatus int
	wroteHdr   bool
	once       sync.Once
	onHeader   func()
}

func newPipeResponseWriter(pw *io.PipeWriter) *pipeResponseWriter {
	return &pipeResponseWriter{hdr: make(http.Header), pw: pw}
}

func (p *pipeResponseWriter) Header() http.Header { return p.hdr }

func (p *pipeResponseWriter) WriteHeader(code int) {
	p.mu.Lock()
	if p.wroteHdr {
		p.mu.Unlock()
		return
	}
	p.wroteHdr = true
	p.status = code
	p.mu.Unlock()
	p.ensureHeader()
}

func (p *pipeResponseWriter) Write(b []byte) (int, error) {
	p.mu.Lock()
	needHdr := !p.wroteHdr
	p.mu.Unlock()
	if needHdr {
		p.WriteHeader(http.StatusOK)
	}
	return p.pw.Write(b)
}

func (p *pipeResponseWriter) Flush() {}

func (p *pipeResponseWriter) ensureHeader() {
	p.once.Do(func() {
		p.mu.Lock()
		st := p.status
		if st == 0 {
			st = http.StatusOK
		}
		p.snapStatus = st
		p.snapHdr = p.hdr.Clone()
		p.mu.Unlock()
		if p.onHeader != nil {
			p.onHeader()
		}
	})
}

func (p *pipeResponseWriter) snapshotHeader() (int, http.Header) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.snapStatus, p.snapHdr
}

func (s *Server) proxyToLS(w http.ResponseWriter, r *http.Request, ls LSAuthInfo) {
	s.proxyToLSWithShare(w, r, ls, nil)
}

// ParseRegisterLS reads LS auth registration JSON safely with size guard.
func ParseRegisterLS(r io.Reader) (LSAuthInfo, error) {
	var body struct {
		Port      int    `json:"port"`
		CSRFToken string `json:"csrfToken"`
		CSRF      string `json:"csrf"`
		PID       int    `json:"pid"`
	}
	if err := json.NewDecoder(io.LimitReader(r, 16*1024)).Decode(&body); err != nil {
		return LSAuthInfo{}, err
	}
	csrf := strings.TrimSpace(body.CSRFToken)
	if csrf == "" {
		csrf = strings.TrimSpace(body.CSRF)
	}
	if body.Port <= 0 || body.Port > 65535 || csrf == "" {
		return LSAuthInfo{}, fmt.Errorf("valid port and csrfToken required")
	}
	return LSAuthInfo{Port: body.Port, CSRFToken: csrf, PID: body.PID, UpdatedAt: time.Now().UnixMilli()}, nil
}
