package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestAllowedAndLoopbackHostHelpers(t *testing.T) {
	if !isLoopbackTargetHost("127.0.0.1:41999") || !isLoopbackTargetHost("localhost") || !isLoopbackTargetHost("[::1]:443") {
		t.Fatal("expected valid loopback hosts to return true")
	}
	if isLoopbackTargetHost("evil.example.org:80") || isLoopbackTargetHost("127.0.0.1:bad:port") {
		t.Fatal("expected non-loopback / malformed host to return false")
	}
	if !isAllowedTargetHost("daily-cloudcode-pa.googleapis.com", false) {
		t.Fatal("expected *.googleapis.com allowed")
	}
	if isAllowedTargetHost("", false) || isAllowedTargetHost("evil.example.org", false) || isAllowedTargetHost("bad:host:port", false) {
		t.Fatal("expected invalid or non-googleapis host blocked")
	}
	if !isAllowedTargetHost("127.0.0.1:8080", true) || isAllowedTargetHost("127.0.0.1:8080", false) {
		t.Fatal("expected allowTestHosts flag to gate loopback targets cleanly")
	}
	tok := randomHexToken(16)
	if len(tok) != 32 {
		t.Fatalf("expected 32 hex chars, got %d", len(tok))
	}
}

func TestTransportPoolAndBuildTransport(t *testing.T) {
	if _, err := buildTransport("bad://%ZZ", false); err == nil {
		t.Fatal("expected invalid URL error")
	}
	if tr, err := buildTransport("http://127.0.0.1:8080", false); err != nil || tr == nil {
		t.Fatalf("expected http proxy transport, got %v", err)
	}
	if tr, err := buildTransport("socks5h://127.0.0.1:1080", false); err != nil || tr == nil {
		t.Fatalf("expected socks5h proxy transport, got %v", err)
	}

	pool := newTransportPool(true)
	t1, err := pool.get("user1@example.com", "direct")
	if err != nil || t1 == nil {
		t.Fatalf("expected direct transport, got %v", err)
	}
	t2, err := pool.get("user1@example.com", "direct")
	if err != nil || t2 != t1 {
		t.Fatal("expected transport cache reuse")
	}
	for i := 0; i < maxTransportPool+4; i++ {
		if _, err := pool.get(fmt.Sprintf("user%d@example.com", i), ""); err != nil {
			t.Fatalf("pool eviction insert %d failed: %v", i, err)
		}
	}
	pool.reset("")
	pool.mu.Lock()
	left := len(pool.entries)
	pool.mu.Unlock()
	if left != 0 {
		t.Fatalf("expected empty pool after reset, got %d", left)
	}
}

func TestNewEgressHandlerAuthSSRFAndRelay(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("X-Upstream-Reply", "ok")
		w.Header().Set("Connection", "keep-alive")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte("echo:" + string(body)))
	}))
	defer upstream.Close()
	upHostPort := strings.TrimPrefix(upstream.URL, "http://")

	pool := newTransportPool(false)
	h := newEgressHandler(pool, "secret-token", true)

	// 1. Missing token -> 401
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/_egress/health", nil)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	// 2. /_egress/health -> 200
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/_egress/health", nil)
	req.Header.Set("X-Agy-Egress-Token", "secret-token")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("unexpected health response: %d %q", rec.Code, rec.Body.String())
	}

	// 3. /_egress/reset -> 200
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/_egress/reset", nil)
	req.Header.Set("X-Agy-Egress-Token", "secret-token")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 reset, got %d", rec.Code)
	}

	// 4. Forbidden non-googleapis host -> 403
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/v1/test", nil)
	req.Header.Set("X-Agy-Egress-Token", "secret-token")
	req.Header.Set("X-Agy-Target-Host", "169.254.169.254")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 forbidden host, got %d", rec.Code)
	}

	// 5. Plain HTTP disallowed for non-loopback target -> 403
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/v1/test", nil)
	req.Header.Set("X-Agy-Egress-Token", "secret-token")
	req.Header.Set("X-Agy-Target-Host", "daily-cloudcode-pa.googleapis.com")
	req.Header.Set("X-Agy-Target-Scheme", "http")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 plain http non-loopback, got %d", rec.Code)
	}

	// 6. Loopback HTTP relay works and strips hop-by-hop headers
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/v1internal:test?alt=sse", bytes.NewBufferString("hello"))
	req.Header.Set("X-Agy-Egress-Token", "secret-token")
	req.Header.Set("X-Agy-Target-Host", upHostPort)
	req.Header.Set("X-Agy-Target-Scheme", "http")
	req.Header.Set("X-Agy-Account-Key", "user1@example.com")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated || rec.Body.String() != "echo:hello" {
		t.Fatalf("unexpected relay output: %d %q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-Upstream-Reply") != "ok" || rec.Header().Get("Connection") != "" {
		t.Fatalf("expected forwarded upstream header without hop-by-hop headers: %v", rec.Header())
	}

	// 7. Invalid socks5 dialer fails cleanly when proxy unreachable
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddr := ln.Addr().String()
	_ = ln.Close()
	proxyU, _ := url.Parse("socks5h://" + deadAddr)
	if _, err := socks5DialContext(context.Background(), &net.Dialer{}, proxyU, "127.0.0.1:443"); err == nil {
		t.Fatal("expected error dialing unreachable socks5 server")
	}
}
