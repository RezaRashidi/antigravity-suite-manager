package egress

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

	if !isLoopbackHostPort("127.0.0.1:41999") || !isLoopbackHostPort("localhost") || !isLoopbackHostPort("[::1]:80") || !isLoopbackHostPort("[::1]") || !isLoopbackHostPort("::1") {
		t.Fatal("expected loopback hosts (including bare IPv6 ::1/[::1]) to match")
	}
	if !isAllowedTargetHost("[::1]", true) || !isAllowedTargetHost("::1", true) {
		t.Fatal("expected bare IPv6 loopback allowed when allowTest=true")
	}
	if isLoopbackHostPort("example.com:80") || isLoopbackHostPort("bad:host:port") {
		t.Fatal("expected non-loopback or invalid hosts rejected")
	}

	// Verify NewHTTPClientOpts pools transports across calls with different Timeouts
	c1, err := NewHTTPClientOpts("direct", 5*time.Second, false, false, false)
	if err != nil {
		t.Fatal(err)
	}
	c2, err := NewHTTPClientOpts("direct", 15*time.Second, false, false, false)
	if err != nil {
		t.Fatal(err)
	}
	if c1.Transport != c2.Transport {
		t.Fatal("expected NewHTTPClientOpts to reuse pooled transport")
	}
	if c1.Timeout != 5*time.Second || c2.Timeout != 15*time.Second {
		t.Fatal("expected per-client Timeout preserved on pooled transport")
	}

	// Verify pool.getForTarget keeps InsecureSkipVerify off for non-loopback hosts even when allowInsecureTestTLS=true
	trRemote, err := pool.getForTarget("u@example.com", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if trRemote.TLSClientConfig != nil && trRemote.TLSClientConfig.InsecureSkipVerify {
		t.Fatal("expected InsecureSkipVerify=false for non-loopback target")
	}
	trLoop, err := pool.getForTarget("u@example.com", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if trLoop.TLSClientConfig == nil || !trLoop.TLSClientConfig.InsecureSkipVerify {
		t.Fatal("expected InsecureSkipVerify=true for loopback test target")
	}
	if tr, err := buildTransport("http://127.0.0.1:8080", false); err != nil || tr == nil {
		t.Fatalf("expected http transport: %v", err)
	}
	if tr, err := buildTransport("socks5h://user:pass@127.0.0.1:1080", false); err != nil || tr == nil {
		t.Fatalf("expected socks5h transport: %v", err)
	} else if tr.Proxy != nil {
		t.Fatalf("expected tr.Proxy == nil for socks5h transport")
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

func TestEgressAutoProxyAndSOCKS5HHandshake(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	_ = os.MkdirAll(cfgDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"auto","enabled":true,"url":""}`), 0o600)

	// Start a local HTTP proxy server to verify auto mode honors HTTPS_PROXY while direct ignores it.
	var proxyHits int
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits++
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("auto-proxied"))
	}))
	defer proxySrv.Close()
	t.Setenv("HTTP_PROXY", proxySrv.URL)
	t.Setenv("HTTPS_PROXY", proxySrv.URL)
	ResetTransportPool("")
	defer ResetTransportPool("")

	autoCli, err := NewHTTPClientWithOptions(ClientOptions{AutoProxy: true, Timeout: 5 * time.Second})
	if err != nil {
		t.Fatalf("NewHTTPClientWithOptions auto failed: %v", err)
	}
	resp, err := autoCli.Get("http://example.org/ping")
	if err != nil {
		t.Fatalf("auto proxy request failed: %v", err)
	}
	_ = resp.Body.Close()
	if proxyHits == 0 {
		t.Fatalf("expected auto mode to route through HTTP_PROXY")
	}

	// Verify explicit direct ignores HTTP_PROXY.
	trDirect, err := buildTransport("direct", false)
	if err != nil {
		t.Fatalf("buildTransport direct failed: %v", err)
	}
	if trDirect.Proxy != nil {
		t.Fatalf("expected direct transport Proxy == nil")
	}

	// Verify socks5h:// connects to a local SOCKS5 listener and sends domain name (ATYP=0x03).
	socksLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer socksLn.Close()
	atypCh := make(chan byte, 1)
	go func() {
		conn, aErr := socksLn.Accept()
		if aErr != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 256)
		n, _ := conn.Read(buf)
		if n >= 2 && buf[0] == 0x05 {
			_, _ = conn.Write([]byte{0x05, 0x00})
		}
		n, _ = conn.Read(buf)
		if n >= 4 {
			atypCh <- buf[3]
			_, _ = conn.Write([]byte{0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		}
	}()

	socksCli, err := NewHTTPClientOpts("socks5h://"+socksLn.Addr().String(), 3*time.Second, false, false, false)
	if err != nil {
		t.Fatalf("socks5h NewHTTPClientOpts failed: %v", err)
	}
	if resS, errS := socksCli.Get("http://remote-host.example.org/test"); errS == nil {
		_ = resS.Body.Close()
	}
	select {
	case atyp := <-atypCh:
		if atyp != 0x03 {
			t.Fatalf("expected SOCKS5 domain-name ATYP=0x03 for socks5h, got 0x%02x", atyp)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SOCKS5 handshake")
	}
}
