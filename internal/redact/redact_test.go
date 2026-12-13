package redact

import (
	"strings"
	"testing"
)

func TestProxyURLAndTextRedaction(t *testing.T) {
	if got := ProxyURL(""); got != "" {
		t.Fatalf("expected empty output, got %q", got)
	}
	if got := ProxyURL("socks5h://alice:s3cr3t!@127.0.0.1:1080"); strings.Contains(got, "s3cr3t!") || (!strings.Contains(got, "***") && !strings.Contains(got, "%2A%2A%2A")) {
		t.Fatalf("expected socks5 password redacted, got %q", got)
	}
	if got := ProxyURL("http://127.0.0.1:8080"); got != "http://127.0.0.1:8080" {
		t.Fatalf("expected uncredentialed proxy URL unchanged, got %q", got)
	}
	if got := ProxyURL("prefix http://bob:pw99@proxy.example.com:3128 suffix"); strings.Contains(got, "pw99") || !strings.Contains(got, "bob:***@") {
		t.Fatalf("expected inline regex redaction, got %q", got)
	}

	if got := Text(""); got != "" {
		t.Fatalf("expected empty Text output, got %q", got)
	}
	sample := "GET https://api.example.com/v1?key=AIzaSyTestKey1234567890&refresh_token=1//0cSecretRefresh Authorization: Bearer tok_secret_xyz ya29.a0SecretAccess sk-proj-9876543210 http://u:p123@10.0.0.2:8080"
	red := Text(sample)
	for _, secret := range []string{"AIzaSyTestKey1234567890", "1//0cSecretRefresh", "tok_secret_xyz", "ya29.a0SecretAccess", "sk-proj-9876543210", "p123"} {
		if strings.Contains(red, secret) {
			t.Fatalf("Text leaked secret %q: %s", secret, red)
		}
	}
	if !strings.Contains(red, "Bearer [REDACTED]") || !strings.Contains(red, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] markers in %q", red)
	}

	for _, tc := range []struct {
		in   string
		want bool
	}{
		{"***", true},
		{" [REDACTED] ", true},
		{"real-pass", false},
		{"", false},
	} {
		if got := IsMaskedPlaceholder(tc.in); got != tc.want {
			t.Fatalf("IsMaskedPlaceholder(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}
