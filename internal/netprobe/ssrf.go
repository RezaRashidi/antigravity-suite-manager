package netprobe

import (
	"context"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

var (
	allowLoopbackForTest atomic.Bool
	_, cgnatNet, _       = net.ParseCIDR("100.64.0.0/10")
	_, thisNetworkNet, _ = net.ParseCIDR("0.0.0.0/8")
)

func isGoTestBinary() bool {
	return flag.Lookup("test.v") != nil
}

// EnableTestLoopback allows http://127.0.0.1 in ValidatePublicHTTPSURL strictly when running inside `go test`.
// In production binaries this is a permanent no-op regardless of environment variables like ANTIGRAVITY_TEST=1.
func EnableTestLoopback() func() {
	if !isGoTestBinary() {
		return func() {}
	}
	prev := allowLoopbackForTest.Swap(true)
	return func() {
		allowLoopbackForTest.Store(prev)
	}
}

// RedactProxyURL masks password credentials inside a proxy URL or raw string containing proxy URLs.
func RedactProxyURL(raw string) string {
	return redact.ProxyURL(raw)
}

// IsDisallowedRemoteIP reports whether ip is loopback, private, link-local, CGNAT, broadcast, unspecified, or multicast.
func IsDisallowedRemoteIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
		if (cgnatNet != nil && cgnatNet.Contains(ip4)) ||
			(thisNetworkNet != nil && thisNetworkNet.Contains(ip4)) ||
			ip4.Equal(net.IPv4bcast) {
			return true
		}
	}
	return ip.IsUnspecified() ||
		ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsMulticast()
}

// ValidatePublicHTTPSURL enforces HTTPS and blocks SSRF targets (loopback, private, link-local, metadata, localhost).
// Loopback HTTP is permitted ONLY when EnableTestLoopback() was called inside a `go test` binary.
func ValidatePublicHTTPSURL(ctx context.Context, rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("invalid URL %q: %w", rawURL, err)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if host == "" {
		return fmt.Errorf("URL %q missing hostname", rawURL)
	}

	inUnitTestLoopback := isGoTestBinary() && allowLoopbackForTest.Load()
	if inUnitTestLoopback && host == "127.0.0.1" && (scheme == "http" || scheme == "https") {
		return nil
	}
	if scheme != "https" {
		return fmt.Errorf("refusing non-HTTPS URL scheme %q (expected https)", u.Scheme)
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return fmt.Errorf("refusing local/internal hostname %q", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if IsDisallowedRemoteIP(ip) {
			return fmt.Errorf("refusing private/loopback/link-local IP %s", ip.String())
		}
		return nil
	}
	if inUnitTestLoopback {
		return nil
	}

	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, host)
	if err != nil {
		// If an explicit HTTP/SOCKS proxy is configured, remote DNS resolution may only exist on the proxy side.
		if hasExplicitConfiguredProxy(u) {
			return nil
		}
		return fmt.Errorf("DNS lookup failed for %q: %w", host, err)
	}
	for _, addr := range addrs {
		if IsDisallowedRemoteIP(addr.IP) {
			return fmt.Errorf("hostname %q resolves to disallowed IP %s", host, addr.IP.String())
		}
	}
	return nil
}

// ValidateCustomEndpointURL validates user-configured Custom Model / Gateway URLs:
// allows http/https and explicit loopback (localhost, 127.0.0.1, ::1) for local Ollama/Gateways
// while blocking RFC1918 private networks, metadata IPs (169.254.*), .local/.internal, and DNS rebinding.
func ValidateCustomEndpointURL(ctx context.Context, rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("invalid URL %q: %w", rawURL, err)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("URL must use http:// or https://")
	}
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if host == "" {
		return fmt.Errorf("URL missing hostname")
	}
	if isLoopbackHostOnly(host) {
		return nil
	}
	if strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return fmt.Errorf("refusing local/internal hostname %q", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if IsDisallowedRemoteIP(ip) {
			return fmt.Errorf("refusing disallowed IP %s", ip.String())
		}
		return nil
	}
	if isGoTestBinary() {
		return nil
	}
	lookupCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, host)
	if err != nil {
		if hasExplicitConfiguredProxy(u) {
			return nil
		}
		return fmt.Errorf("DNS lookup failed for %q: %w", host, err)
	}
	for _, addr := range addrs {
		if IsDisallowedRemoteIP(addr.IP) {
			return fmt.Errorf("hostname %q resolves to disallowed IP %s", host, addr.IP.String())
		}
	}
	return nil
}

// NewHTTPSRedirectChecker returns an http.Client CheckRedirect hook that enforces public HTTPS,
// blocks HTTPS->HTTP downgrades, and strips sensitive auth headers on cross-host redirects.
func NewHTTPSRedirectChecker(extraStripHeaders ...string) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return fmt.Errorf("stopped after 10 redirects")
		}
		if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
			return fmt.Errorf("refusing HTTPS to %s redirect downgrade", req.URL.Scheme)
		}
		if err := ValidatePublicHTTPSURL(req.Context(), req.URL.String()); err != nil {
			return err
		}
		if len(via) > 0 && !strings.EqualFold(req.URL.Host, via[0].URL.Host) {
			stripSensitiveHeaders(req, extraStripHeaders...)
		}
		return nil
	}
}

func isLoopbackHostOnly(host string) bool {
	h := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if h == "localhost" || h == "::1" || h == "127.0.0.1" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// NewCustomEndpointRedirectChecker returns a redirect hook for user-configured Custom Model endpoints
// (allowing loopback redirects ONLY when the original configured endpoint was already loopback) that
// blocks HTTPS->HTTP downgrades, blocks SSRF redirects to private/link-local/metadata IPs, and strips
// credentials on cross-host redirects.
func NewCustomEndpointRedirectChecker() func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 {
			return fmt.Errorf("stopped after 10 redirects")
		}
		if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
			return fmt.Errorf("refusing HTTPS to %s redirect downgrade", req.URL.Scheme)
		}
		prevWasLoopback := len(via) > 0 && isLoopbackHostOnly(via[len(via)-1].URL.Hostname())
		targetHost := req.URL.Hostname()
		if !prevWasLoopback || !isLoopbackHostOnly(targetHost) {
			clean := strings.Trim(strings.ToLower(strings.TrimSpace(targetHost)), "[]")
			if clean == "localhost" || strings.HasSuffix(clean, ".localhost") || strings.HasSuffix(clean, ".local") || strings.HasSuffix(clean, ".internal") {
				return fmt.Errorf("refusing SSRF redirect to local/internal host %q", targetHost)
			}
			if ip := net.ParseIP(clean); ip != nil && IsDisallowedRemoteIP(ip) {
				return fmt.Errorf("refusing SSRF redirect to disallowed IP %s", ip.String())
			}
			if !isGoTestBinary() && clean != "" && net.ParseIP(clean) == nil {
				lookupCtx, cancel := context.WithTimeout(req.Context(), 3*time.Second)
				addrs, err := net.DefaultResolver.LookupIPAddr(lookupCtx, clean)
				cancel()
				if err == nil {
					for _, addr := range addrs {
						if IsDisallowedRemoteIP(addr.IP) {
							return fmt.Errorf("refusing SSRF redirect to disallowed resolved IP %s", addr.IP.String())
						}
					}
				}
			}
		}
		if len(via) > 0 && (!strings.EqualFold(req.URL.Host, via[0].URL.Host) || !strings.EqualFold(req.URL.Host, via[len(via)-1].URL.Host)) {
			stripSensitiveHeaders(req)
		}
		return nil
	}
}

func stripSensitiveHeaders(req *http.Request, extra ...string) {
	for _, h := range []string{
		"Authorization",
		"Proxy-Authorization",
		"Cookie",
		"x-api-key",
		"api-key",
		"x-goog-api-key",
		"X-Agy-Session-Token",
		"X-Turbo-Token",
		"X-Codeium-Csrf-Token",
	} {
		req.Header.Del(h)
	}
	for _, h := range extra {
		if strings.TrimSpace(h) != "" {
			req.Header.Del(h)
		}
	}
}
