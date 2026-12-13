package netprobe

import (
	"context"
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
}
