package netprobe

import (
	"context"
	"net"
	"net/url"
	"strings"
	"testing"
)

func FuzzRedactProxyURLAndSSRF(f *testing.F) {
	f.Add("http://user:s3cr3t@proxy.example.com:8080")
	f.Add("socks5h://alice:pass%3A123@10.0.0.1:1080")
	f.Add("https://127.0.0.1:443/path")
	f.Add("http://169.254.169.254/latest/meta-data")
	f.Add("0://0:0000@0000")
	f.Add("http://user:host1@host1:8080")

	f.Fuzz(func(t *testing.T, raw string) {
		red := RedactProxyURL(raw)
		if u, err := url.Parse(strings.TrimSpace(raw)); err == nil && u.Scheme != "" && u.Host != "" && u.User != nil {
			if pw, has := u.User.Password(); has && pw != "" {
				if ru, rErr := url.Parse(red); rErr == nil && ru.User != nil {
					if rpw, _ := ru.User.Password(); rpw != "***" {
						t.Fatalf("RedactProxyURL did not mask password slot: %q -> %q (got %q)", raw, red, rpw)
					}
				}
				u.User = url.User(u.User.Username())
				nonPass := u.String()
				if len(pw) >= 4 && !strings.Contains("***", pw) && !strings.Contains(nonPass, pw) && strings.Contains(red, pw) {
					t.Fatalf("RedactProxyURL leaked secret: %q -> %q", raw, red)
				}
			}
		}
		if ip := net.ParseIP(strings.Trim(raw, "[]")); ip != nil {
			if ip.IsLoopback() && !IsDisallowedRemoteIP(ip) {
				t.Fatalf("loopback IP %s must be disallowed", ip)
			}
		}
		_ = ValidatePublicHTTPSURL(context.Background(), raw)
	})
}
