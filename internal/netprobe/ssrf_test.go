package netprobe

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestValidatePublicHTTPSURLBlocksSSRF(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "")
	ctx := context.Background()
	blocked := []string{
		"http://example.com/a",
		"file:///etc/passwd",
		"https://127.0.0.1/a",
		"https://localhost:41999/api",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.5/secret",
		"https://192.168.1.1/admin",
		"https://[::1]/local",
		"https://[::ffff:127.0.0.1]/mapped",
	}
	for _, raw := range blocked {
		if err := ValidatePublicHTTPSURL(ctx, raw); err == nil {
			t.Fatalf("expected SSRF validator to block %q", raw)
		}
	}
}

func TestCustomEndpointRedirectCheckerStripsAPIKeysAndBlocksDowngrade(t *testing.T) {
	checker := NewCustomEndpointRedirectChecker()

	u1, _ := url.Parse("https://api.example.com/v1/models")
	u2Same, _ := url.Parse("https://api.example.com/v2/models")
	u3Cross, _ := url.Parse("https://other.example.org/collect")
	u4Http, _ := url.Parse("http://other.example.org/collect")

	mkReq := func(target *url.URL) *http.Request {
		r, _ := http.NewRequest("GET", target.String(), nil)
		r.Header.Set("Authorization", "Bearer topsecret")
		r.Header.Set("x-api-key", "sk-secret-key")
		r.Header.Set("x-goog-api-key", "AIzaSecretKey")
		return r
	}

	sameReq := mkReq(u2Same)
	if err := checker(sameReq, []*http.Request{mkReq(u1)}); err != nil {
		t.Fatalf("unexpected same-origin redirect error: %v", err)
	}
	if sameReq.Header.Get("x-api-key") != "sk-secret-key" {
		t.Fatalf("expected same-origin redirect to keep x-api-key")
	}

	crossReq := mkReq(u3Cross)
	if err := checker(crossReq, []*http.Request{mkReq(u1)}); err != nil {
		t.Fatalf("unexpected cross-origin HTTPS redirect error: %v", err)
	}
	for _, h := range []string{"Authorization", "x-api-key", "x-goog-api-key"} {
		if crossReq.Header.Get(h) != "" {
			t.Fatalf("expected cross-origin redirect to strip header %s, got %q", h, crossReq.Header.Get(h))
		}
	}

	downReq := mkReq(u4Http)
	if err := checker(downReq, []*http.Request{mkReq(u1)}); err == nil {
		t.Fatalf("expected HTTPS->HTTP redirect downgrade to be rejected")
	}

	if got := RedactProxyURL("http://user:s3cr3t@127.0.0.1:8080"); strings.Contains(got, "s3cr3t") || (!strings.Contains(got, "***") && !strings.Contains(got, "%2A%2A%2A")) {
		t.Fatalf("expected proxy password redacted, got %q", got)
	}

	// ANTIGRAVITY_TEST=1 alone MUST NOT bypass ValidatePublicHTTPSURL anymore
	t.Setenv("ANTIGRAVITY_TEST", "1")
	if err := ValidatePublicHTTPSURL(context.Background(), "http://127.0.0.1:8080/evil"); err == nil {
		t.Fatalf("ANTIGRAVITY_TEST=1 env var must NOT bypass ValidatePublicHTTPSURL")
	}

	// Remote public Custom Model endpoint MUST NOT redirect to loopback/RFC1918/metadata IPs
	for _, target := range []string{
		"https://127.0.0.1:41999/api",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.1/secret",
		"https://localhost:8080/internal",
	} {
		uBad, _ := url.Parse(target)
		if err := checker(mkReq(uBad), []*http.Request{mkReq(u1)}); err == nil {
			t.Fatalf("expected remote custom endpoint redirect to %s to be blocked", target)
		}
	}

	// Local loopback gateway MAY redirect cleanly within loopback over https
	uLocal1, _ := url.Parse("https://127.0.0.1:8000/v1")
	uLocal2, _ := url.Parse("https://127.0.0.1:8001/v1")
	if err := checker(mkReq(uLocal2), []*http.Request{mkReq(uLocal1)}); err != nil {
		t.Fatalf("expected loopback-to-loopback HTTPS redirect allowed, got %v", err)
	}

	// Multi-hop redirect localhost -> evil -> 127.0.0.1 MUST be blocked (via[len(via)-1] check)
	hop1, _ := url.Parse("https://localhost:8000/v1")
	hop2, _ := url.Parse("https://evil.example.org/bounce")
	hop3, _ := url.Parse("https://127.0.0.1:41999/secret")
	if err := checker(mkReq(hop3), []*http.Request{mkReq(hop1), mkReq(hop2)}); err == nil {
		t.Fatalf("expected multi-hop localhost -> remote -> 127.0.0.1 redirect to be blocked")
	}

	// Verify extended sensitive headers are stripped on cross-host redirect
	extCross := mkReq(u3Cross)
	extCross.Header.Set("Proxy-Authorization", "Basic abc")
	extCross.Header.Set("X-Agy-Session-Token", "sess-123")
	extCross.Header.Set("X-Turbo-Token", "turbo-123")
	extCross.Header.Set("X-Codeium-Csrf-Token", "csrf-123")
	extCross.Header.Set("api-key", "raw-api-key")
	if err := checker(extCross, []*http.Request{mkReq(u1)}); err != nil {
		t.Fatalf("unexpected cross-host error: %v", err)
	}
	for _, h := range []string{"Proxy-Authorization", "X-Agy-Session-Token", "X-Turbo-Token", "X-Codeium-Csrf-Token", "api-key"} {
		if extCross.Header.Get(h) != "" {
			t.Fatalf("expected %s stripped on cross-host redirect, got %q", h, extCross.Header.Get(h))
		}
	}

	// Verify CGNAT, 0.0.0.0/8, and 255.255.255.255 are disallowed remote IPs
	for _, ipStr := range []string{"100.64.0.1", "0.0.0.1", "255.255.255.255"} {
		if !IsDisallowedRemoteIP(net.ParseIP(ipStr)) {
			t.Fatalf("expected %s to be disallowed remote IP", ipStr)
		}
	}
}

func TestSafeDialContextBlocksSSRF(t *testing.T) {
	dial := NewSafeDialContext(SafeDialOptions{AllowLoopback: false})
	for _, addr := range []string{
		"127.0.0.1:41999",
		"[::1]:41999",
		"169.254.169.254:80",
		"10.0.0.1:8080",
		"192.168.1.1:8080",
		"localhost:8080",
		"metadata.google.internal:80",
	} {
		if c, err := dial(context.Background(), "tcp", addr); err == nil {
			_ = c.Close()
			t.Fatalf("expected SafeDialContext(AllowLoopback=false) to block %s", addr)
		}
	}

	// Custom endpoints with AllowLoopback=true allow explicit loopback but still block metadata & RFC1918
	localDial := NewSafeDialContext(SafeDialOptions{AllowLoopback: true})
	for _, addr := range []string{"169.254.169.254:80", "10.0.0.1:8080", "192.168.1.1:8080"} {
		if c, err := localDial(context.Background(), "tcp", addr); err == nil {
			_ = c.Close()
			t.Fatalf("expected SafeDialContext(AllowLoopback=true) to still block %s", addr)
		}
	}
}
