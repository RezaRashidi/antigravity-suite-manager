package egress

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestAllowedHostsAndTransportPool(t *testing.T) {
	if !isAllowedTargetHost("daily-cloudcode-pa.googleapis.com", false) {
		t.Fatal("expected daily-cloudcode-pa.googleapis.com allowed")
	}
	if isAllowedTargetHost("evil.example.org", false) {
		t.Fatal("expected arbitrary host blocked when allowTest=false")
	}
	if !isAllowedTargetHost("127.0.0.1:48000", true) {
		t.Fatal("expected loopback allowed when allowTest=true")
	}

	pool := newTransportPool(true)
	t1, err := pool.get("user1@example.com", "direct")
	if err != nil || t1 == nil {
		t.Fatalf("pool.get direct failed: %v", err)
	}
	t1Same, err := pool.get("user1@example.com", "direct")
	if err != nil || t1Same != t1 {
		t.Fatalf("expected pooled transport reuse")
	}
	if _, err := pool.get("user1@example.com", "not-a-valid-proxy"); err == nil {
		t.Fatal("expected invalid proxy URL error")
	}

	// Fill past maxTransportPool and verify bounded eviction + reset
	for i := 0; i < maxTransportPool+5; i++ {
		if _, err := pool.get(fmt.Sprintf("user-%d@example.com", i), ""); err != nil {
			t.Fatalf("pool.get(%d) failed: %v", i, err)
		}
	}
	pool.mu.Lock()
	count := len(pool.entries)
	pool.mu.Unlock()
	if count > maxTransportPool {
		t.Fatalf("expected pool size <= %d, got %d", maxTransportPool, count)
	}

	pool.reset("")
	pool.mu.Lock()
	afterReset := len(pool.entries)
	pool.mu.Unlock()
	if afterReset != 0 {
		t.Fatalf("expected empty pool after reset, got %d", afterReset)
	}

	if !isLoopbackHostPort("127.0.0.1:41999") || !isLoopbackHostPort("localhost") || !isLoopbackHostPort("[::1]:80") {
		t.Fatal("expected loopback hosts to match")
	}
	if isLoopbackHostPort("example.com:80") || isLoopbackHostPort("bad:host:port") {
		t.Fatal("expected non-loopback or invalid hosts rejected")
	}
	if tr, err := buildTransport("http://127.0.0.1:8080", false); err != nil || tr == nil {
		t.Fatalf("expected http transport: %v", err)
	}
	if tr, err := buildTransport("socks5h://user:pass@127.0.0.1:1080", false); err != nil || tr == nil {
		t.Fatalf("expected socks5h transport: %v", err)
	}
	tok := randomHexToken(8)
	if len(tok) != 16 {
		t.Fatalf("expected 16 hex chars, got %d", len(tok))
	}
	if code := RunMain([]string{"--unknown-flag-for-test"}); code != 2 {
		t.Fatalf("expected flag parse exit code 2, got %d", code)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err == nil {
		_ = ln.Close()
	}
}

func TestEgressHTTPHandlerAuthStrippingAndStreaming(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Agy-Egress-Token") != "" {
			t.Errorf("X-Agy-Egress-Token leaked upstream")
		}
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("proxied-ok:" + r.URL.Path))
	}))
	defer upstream.Close()
	upURL, _ := url.Parse(upstream.URL)

	pool := newTransportPool(true)
	egSrv := httptest.NewServer(newEgressHandler("secret-tok", true, pool))
	defer egSrv.Close()

	// Unauthenticated -> 401
	unauthRes, err := http.Get(egSrv.URL + "/_egress/health")
	if err != nil || unauthRes.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %v %v", unauthRes, err)
	}
	_ = unauthRes.Body.Close()

	// Health check -> 200
	reqH, _ := http.NewRequest(http.MethodGet, egSrv.URL+"/_egress/health", nil)
	reqH.Header.Set("X-Agy-Egress-Token", "secret-tok")
	resH, err := http.DefaultClient.Do(reqH)
	if err != nil || resH.StatusCode != 200 {
		t.Fatalf("expected 200 health, got %v %v", resH, err)
	}
	_ = resH.Body.Close()

	// Disallowed host -> 403
	reqBad, _ := http.NewRequest(http.MethodGet, egSrv.URL+"/v1", nil)
	reqBad.Header.Set("X-Agy-Egress-Token", "secret-tok")
	reqBad.Header.Set("X-Agy-Target-Host", "evil.example.org")
	resBad, err := http.DefaultClient.Do(reqBad)
	if err != nil || resBad.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed host, got %v %v", resBad, err)
	}
	_ = resBad.Body.Close()

	// Live forward to local test upstream
	reqOk, _ := http.NewRequest(http.MethodPost, egSrv.URL+"/v1internal:test", strings.NewReader("{}"))
	reqOk.Header.Set("X-Agy-Egress-Token", "secret-tok")
	reqOk.Header.Set("X-Agy-Target-Scheme", "http")
	reqOk.Header.Set("X-Agy-Target-Host", upURL.Host)
	resOk, err := http.DefaultClient.Do(reqOk)
	if err != nil {
		t.Fatal(err)
	}
	defer resOk.Body.Close()
	body, _ := io.ReadAll(resOk.Body)
	if resOk.StatusCode != 200 || string(body) != "proxied-ok:/v1internal:test" {
		t.Fatalf("unexpected forward response status=%d body=%q", resOk.StatusCode, string(body))
	}
}
