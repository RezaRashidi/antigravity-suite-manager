package netprobe

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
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
}
