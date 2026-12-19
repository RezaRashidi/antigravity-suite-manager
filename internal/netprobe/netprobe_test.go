package netprobe

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHTTPProxyFuncModesAndLegacyFallback(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	req := httptest.NewRequest(http.MethodGet, "https://example.org", nil)

	// 1) Legacy proxy_config.json fallback works when proxy.json absent
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy_config.json"), []byte(`{"mode":"http","url":"http://127.0.0.1:7890"}`+"\n"), 0o600)
	pf := HTTPProxyFunc()
	u, err := pf(req)
	if err != nil || u == nil || u.String() != "http://127.0.0.1:7890" {
		t.Fatalf("expected legacy proxy_config.json url, got %v (%v)", u, err)
	}

	// 2) Primary proxy.json overrides proxy_config.json
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"manual","url":"socks5://127.0.0.1:1080"}`+"\n"), 0o600)
	pf2 := HTTPProxyFunc()
	u2, err := pf2(req)
	if err != nil || u2 == nil || u2.String() != "socks5://127.0.0.1:1080" {
		t.Fatalf("expected primary proxy.json url, got %v (%v)", u2, err)
	}

	// 3) Direct mode returns nil proxy func
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"direct"}`+"\n"), 0o600)
	if HTTPProxyFunc() != nil {
		t.Fatalf("expected nil ProxyFunc for direct mode")
	}

	rep := Discover()
	if rep.TunNames == nil || rep.Candidates == nil {
		t.Fatalf("expected non-nil slices from Discover()")
	}

	// Verify env proxy password redaction in Candidate.URL
	t.Setenv("HTTPS_PROXY", "http://alice:supersecret@127.0.0.1:7890")
	ResetCache()
	repEnv := Discover()
	for _, c := range repEnv.Candidates {
		if c.Source == "env" && (c.URL == "http://alice:supersecret@127.0.0.1:7890") {
			t.Fatalf("expected env proxy password redacted in Candidate.URL, got %q", c.URL)
		}
	}
	t.Setenv("HTTPS_PROXY", "")
	ResetCache()
}

func TestNewSafeHTTPClientAllowsLocalProxyAndPoolsTransport(t *testing.T) {
	ResetCache()
	defer ResetCache()

	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("via-proxy"))
	}))
	defer proxySrv.Close()

	blockedLocal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer blockedLocal.Close()

	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	_ = os.MkdirAll(cfgDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"http","url":"`+proxySrv.URL+`"}`), 0o600)

	c1 := NewSafeHTTPClient(5 * time.Second)
	c2 := NewSafeHTTPClient(10 * time.Second)
	if c1.Transport != c2.Transport {
		t.Fatalf("expected pooled Transport reuse across NewSafeHTTPClient calls")
	}

	// Request through local proxy succeeds (SafeDialContext allows the resolved proxy addr)
	res, err := c1.Get("http://example.org/test")
	if err != nil {
		t.Fatalf("expected request via local HTTP proxy to succeed, got: %v", err)
	}
	_ = res.Body.Close()

	// Direct dial to a non-proxy loopback port must still be blocked
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"direct"}`), 0o600)
	cDirect := NewSafeHTTPClient(5 * time.Second)
	if res2, err := cDirect.Get(blockedLocal.URL); err == nil {
		_ = res2.Body.Close()
		t.Fatalf("expected direct loopback request to %s to be blocked", blockedLocal.URL)
	}
}

func TestSOCKS5HProxyConfigUsesSOCKS5DialerNotHTTPProxyURL(t *testing.T) {
	ResetCache()
	defer ResetCache()

	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	_ = os.MkdirAll(cfgDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"manual","url":"socks5h://alice:secret@127.0.0.1:10808"}`), 0o600)

	// HTTPProxyFunc normalizes socks5h -> socks5 so raw http.Transport.Proxy callers never fail on scheme "socks5h".
	req := httptest.NewRequest(http.MethodGet, "https://example.org", nil)
	if u, err := HTTPProxyFunc()(req); err != nil || u == nil || u.Scheme != "socks5" {
		t.Fatalf("expected normalized socks5 scheme from HTTPProxyFunc, got %v (%v)", u, err)
	}

	// ResolveProxyFunc preserves socks5h, and ConfigureTransportProxy clears tr.Proxy & sets SOCKS5 DialContext.
	tr := &http.Transport{}
	if err := ConfigureTransportProxy(tr, ResolveProxyFunc(), SafeDialOptions{Timeout: 2 * time.Second}); err != nil {
		t.Fatalf("ConfigureTransportProxy failed: %v", err)
	}
	if tr.Proxy != nil {
		t.Fatalf("expected tr.Proxy == nil for socks5h:// transport")
	}
	if tr.DialContext == nil {
		t.Fatalf("expected non-nil SOCKS5 DialContext")
	}
}

func TestIsTunInterfaceNameDetectsModernClients(t *testing.T) {
	for _, wantTrue := range []string{"tun0", "throne-tun", "kiri0", "xray-tun", "nekoray-tun", "mihomo0", "singbox_tun", "utun4", "wg0"} {
		if !isTunInterfaceName(wantTrue) {
			t.Fatalf("expected isTunInterfaceName(%q)=true", wantTrue)
		}
	}
	for _, wantFalse := range []string{"eno1", "eth0", "wlan0", "docker0", "br-30b80edd99e5", "lo"} {
		if isTunInterfaceName(wantFalse) {
			t.Fatalf("expected isTunInterfaceName(%q)=false", wantFalse)
		}
	}
}

func TestCommonLocalPortsAndSOCKS5Sniff(t *testing.T) {
	seen := map[int]bool{}
	for _, item := range commonLocalPorts {
		seen[item.Port] = true
	}
	for _, reqPort := range []int{1075, 1076, 2070, 2080, 7890, 10808} {
		if !seen[reqPort] {
			t.Fatalf("expected commonLocalPorts to include %d", reqPort)
		}
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() {
		conn, aErr := ln.Accept()
		if aErr != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		var buf [3]byte
		if _, rErr := conn.Read(buf[:]); rErr == nil && buf[0] == 0x05 {
			_, _ = conn.Write([]byte{0x05, 0x00})
		}
	}()
	scheme, needsAuth := sniffLocalProxyProtocol(ln.Addr().String(), "http")
	if scheme != "socks5" || needsAuth {
		t.Fatalf("expected socks5/no-auth sniff, got scheme=%q auth=%v", scheme, needsAuth)
	}
}
