package netprobe

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/proxy"
)

// SafeDialOptions configures DialContext IP enforcement against DNS rebinding and SSRF.
type SafeDialOptions struct {
	AllowLoopback     bool
	AllowedProxyAddrs []string
	Timeout           time.Duration
}

func normalizeProxyAddrKey(u *url.URL) string {
	if u == nil || u.Host == "" {
		return ""
	}
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if host == "" {
		return ""
	}
	port := u.Port()
	if port == "" {
		switch strings.ToLower(u.Scheme) {
		case "https":
			port = "443"
		case "socks5", "socks5h", "socks":
			port = "1080"
		default:
			port = "80"
		}
	}
	return net.JoinHostPort(host, port)
}

func buildAllowedProxySet(addrs []string) map[string]bool {
	if len(addrs) == 0 {
		return nil
	}
	out := make(map[string]bool, len(addrs))
	for _, a := range addrs {
		h, p, err := net.SplitHostPort(strings.TrimSpace(a))
		if err != nil {
			continue
		}
		clean := strings.Trim(strings.ToLower(strings.TrimSpace(h)), "[]")
		if clean != "" && p != "" {
			out[net.JoinHostPort(clean, p)] = true
		}
	}
	return out
}

// NewSafeDialContext resolves hostnames right before dialing and verifies every resolved IP
// before establishing the TCP connection to the validated IP (preventing DNS-rebinding TOCTOU).
func NewSafeDialContext(opts SafeDialOptions) func(ctx context.Context, network, addr string) (net.Conn, error) {
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	dialer := &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}
	allowedProxySet := buildAllowedProxySet(opts.AllowedProxyAddrs)
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
		}
		if _, err := strconv.Atoi(port); err != nil {
			return nil, fmt.Errorf("invalid port in %q", addr)
		}
		cleanHost := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
		if cleanHost == "" {
			return nil, fmt.Errorf("empty dial host")
		}
		isAllowedProxy := false
		if len(allowedProxySet) > 0 {
			if allowedProxySet[net.JoinHostPort(cleanHost, port)] {
				isAllowedProxy = true
			} else if isLoopbackHostOnly(cleanHost) && allowedProxySet[net.JoinHostPort("localhost", port)] {
				isAllowedProxy = true
			}
		}
		allowLoop := opts.AllowLoopback || isAllowedProxy || (isGoTestBinary() && allowLoopbackForTest.Load() && isLoopbackHostOnly(cleanHost))

		checkIP := func(ip net.IP) error {
			if ip == nil {
				return errors.New("nil IP")
			}
			if ip4 := ip.To4(); ip4 != nil {
				ip = ip4
			}
			if allowLoop && ip.IsLoopback() {
				return nil
			}
			if IsDisallowedRemoteIP(ip) {
				return fmt.Errorf("refusing SSRF dial to disallowed IP %s", ip.String())
			}
			return nil
		}

		if ip := net.ParseIP(cleanHost); ip != nil {
			if err := checkIP(ip); err != nil {
				return nil, err
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		}
		if !allowLoop && (cleanHost == "localhost" || strings.HasSuffix(cleanHost, ".localhost") || strings.HasSuffix(cleanHost, ".local") || strings.HasSuffix(cleanHost, ".internal")) {
			return nil, fmt.Errorf("refusing local/internal hostname %q", host)
		}
		addrs, err := net.DefaultResolver.LookupIPAddr(ctx, cleanHost)
		if err != nil {
			return nil, fmt.Errorf("resolve %q: %w", host, err)
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("no IP addresses for %q", host)
		}
		for _, a := range addrs {
			if err := checkIP(a.IP); err != nil {
				return nil, fmt.Errorf("host %q resolved to blocked IP: %w", host, err)
			}
		}
		var lastErr error
		for _, a := range addrs {
			conn, dErr := dialer.DialContext(ctx, network, net.JoinHostPort(a.IP.String(), port))
			if dErr == nil {
				return conn, nil
			}
			lastErr = dErr
		}
		return nil, lastErr
	}
}

const maxSafeTransportPool = 16

var (
	safeTransportMu    sync.Mutex
	safeTransportPool  = make(map[string]*http.Transport)
	safeTransportOrder []string
)

func resetSafeTransportPool() {
	safeTransportMu.Lock()
	defer safeTransportMu.Unlock()
	for k, tr := range safeTransportPool {
		tr.CloseIdleConnections()
		delete(safeTransportPool, k)
	}
	safeTransportOrder = nil
}

// ResolveProxySignatureAndAddrs summarizes the effective proxy routing and returns normalized host:port addrs.
func ResolveProxySignatureAndAddrs(pFn func(*http.Request) (*url.URL, error)) (string, []string) {
	return resolveProxySignatureAndAddrs(pFn)
}

func resolveProxySignatureAndAddrs(pFn func(*http.Request) (*url.URL, error)) (string, []string) {
	if pFn == nil {
		return "direct", nil
	}
	var parts []string
	var addrs []string
	seenAddr := make(map[string]bool)
	for _, sample := range []string{"https://example.com", "http://example.com"} {
		req, err := http.NewRequest(http.MethodGet, sample, nil)
		if err != nil {
			continue
		}
		pURL, err := pFn(req)
		if err != nil || pURL == nil || pURL.Host == "" {
			parts = append(parts, sample+"=direct")
			continue
		}
		parts = append(parts, sample+"="+pURL.String())
		if addr := normalizeProxyAddrKey(pURL); addr != "" && !seenAddr[addr] {
			seenAddr[addr] = true
			addrs = append(addrs, addr)
		}
	}
	if len(parts) == 0 {
		return "env", nil
	}
	return strings.Join(parts, ";"), addrs
}

func isSOCKSScheme(scheme string) bool {
	switch strings.ToLower(strings.TrimSpace(scheme)) {
	case "socks5", "socks5h", "socks":
		return true
	default:
		return false
	}
}

func validateTargetHostForSOCKS(addr string, allowLoopback bool) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid dial address %q: %w", addr, err)
	}
	if _, err := strconv.Atoi(port); err != nil {
		return fmt.Errorf("invalid port in %q", addr)
	}
	cleanHost := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if cleanHost == "" {
		return fmt.Errorf("empty dial host")
	}
	allowLoop := allowLoopback || (isGoTestBinary() && allowLoopbackForTest.Load() && isLoopbackHostOnly(cleanHost))
	if ip := net.ParseIP(cleanHost); ip != nil {
		if allowLoop && ip.IsLoopback() {
			return nil
		}
		if IsDisallowedRemoteIP(ip) {
			return fmt.Errorf("refusing SSRF dial to disallowed IP %s", ip.String())
		}
		return nil
	}
	if !allowLoop && (cleanHost == "localhost" || strings.HasSuffix(cleanHost, ".localhost") || strings.HasSuffix(cleanHost, ".local") || strings.HasSuffix(cleanHost, ".internal")) {
		return fmt.Errorf("refusing local/internal hostname %q", host)
	}
	return nil
}

// BuildSOCKS5DialContext constructs a Context-aware SOCKS5 dialer (preserving remote DNS for socks5h://).
func BuildSOCKS5DialContext(pURL *url.URL, opts SafeDialOptions, pFn func(*http.Request) (*url.URL, error)) (func(ctx context.Context, network, addr string) (net.Conn, error), error) {
	if pURL == nil || pURL.Host == "" {
		return nil, fmt.Errorf("invalid socks5 proxy url")
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	hostPort := pURL.Host
	if pURL.Port() == "" {
		hostPort = net.JoinHostPort(pURL.Hostname(), "1080")
	}
	var auth *proxy.Auth
	if pURL.User != nil {
		pw, _ := pURL.User.Password()
		auth = &proxy.Auth{User: pURL.User.Username(), Password: pw}
	}
	baseDialer := &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}
	dialer, err := proxy.SOCKS5("tcp", hostPort, auth, baseDialer)
	if err != nil {
		return nil, err
	}
	directSafe := NewSafeDialContext(opts)
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		if pFn != nil {
			probeReq := &http.Request{URL: &url.URL{Scheme: "https", Host: addr}}
			if perTargetURL, perErr := pFn(probeReq); perErr == nil && (perTargetURL == nil || perTargetURL.Host == "") {
				return directSafe(ctx, network, addr)
			}
		}
		if err := validateTargetHostForSOCKS(addr, opts.AllowLoopback); err != nil {
			return nil, err
		}
		if cd, ok := dialer.(proxy.ContextDialer); ok {
			return cd.DialContext(ctx, network, addr)
		}
		type result struct {
			conn net.Conn
			err  error
		}
		ch := make(chan result, 1)
		var mu sync.Mutex
		abandoned := false
		go func() {
			c, e := dialer.Dial(network, addr)
			mu.Lock()
			if abandoned {
				mu.Unlock()
				if c != nil {
					_ = c.Close()
				}
				return
			}
			ch <- result{c, e}
			mu.Unlock()
		}()
		select {
		case <-ctx.Done():
			mu.Lock()
			abandoned = true
			select {
			case r := <-ch:
				if r.conn != nil {
					_ = r.conn.Close()
				}
			default:
			}
			mu.Unlock()
			return nil, ctx.Err()
		case r := <-ch:
			return r.conn, r.err
		}
	}, nil
}

// ConfigureTransportProxy applies HTTP/HTTPS or SOCKS5/SOCKS5H proxy settings onto tr with SSRF-safe dialing.
// SOCKS5/SOCKS5H proxies use golang.org/x/net/proxy DialContext instead of Transport.Proxy so socks5h:// works cleanly.
func ConfigureTransportProxy(tr *http.Transport, pFn func(*http.Request) (*url.URL, error), opts SafeDialOptions) error {
	if tr == nil {
		return nil
	}
	if pFn == nil {
		tr.Proxy = nil
		tr.DialContext = NewSafeDialContext(opts)
		return nil
	}
	var socksURL *url.URL
	for _, sample := range []string{"https://example.com", "http://example.com"} {
		req, err := http.NewRequest(http.MethodGet, sample, nil)
		if err != nil {
			continue
		}
		pURL, err := pFn(req)
		if err == nil && pURL != nil && pURL.Host != "" && isSOCKSScheme(pURL.Scheme) {
			socksURL = pURL
			break
		}
	}
	if socksURL != nil {
		dc, err := BuildSOCKS5DialContext(socksURL, opts, pFn)
		if err != nil {
			return err
		}
		tr.Proxy = nil
		tr.DialContext = dc
		return nil
	}
	_, addrs := resolveProxySignatureAndAddrs(pFn)
	mergedOpts := opts
	if len(addrs) > 0 {
		combined := make([]string, 0, len(opts.AllowedProxyAddrs)+len(addrs))
		combined = append(combined, opts.AllowedProxyAddrs...)
		combined = append(combined, addrs...)
		mergedOpts.AllowedProxyAddrs = combined
	}
	tr.Proxy = func(req *http.Request) (*url.URL, error) {
		u, err := pFn(req)
		if err != nil || u == nil {
			return u, err
		}
		if strings.EqualFold(u.Scheme, "socks5h") || strings.EqualFold(u.Scheme, "socks") {
			cp := *u
			cp.Scheme = "socks5"
			return &cp, nil
		}
		return u, nil
	}
	tr.DialContext = NewSafeDialContext(mergedOpts)
	return nil
}

func getPooledSafeTransport(pFn func(*http.Request) (*url.URL, error)) *http.Transport {
	sig, _ := resolveProxySignatureAndAddrs(pFn)

	safeTransportMu.Lock()
	defer safeTransportMu.Unlock()

	if tr, ok := safeTransportPool[sig]; ok {
		return tr
	}
	tr := &http.Transport{
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	_ = ConfigureTransportProxy(tr, pFn, SafeDialOptions{Timeout: 10 * time.Second})
	if len(safeTransportPool) >= maxSafeTransportPool && len(safeTransportOrder) > 0 {
		evict := safeTransportOrder[0]
		safeTransportOrder = safeTransportOrder[1:]
		if old := safeTransportPool[evict]; old != nil {
			old.CloseIdleConnections()
			delete(safeTransportPool, evict)
		}
	}
	safeTransportPool[sig] = tr
	safeTransportOrder = append(safeTransportOrder, sig)
	return tr
}

// NewSafeHTTPClient returns an http.Client enforcing SafeDialContext (with pooled transports and
// explicit local proxy pass-through) and strict HTTPS redirects.
func NewSafeHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	pFn := ResolveProxyFunc()
	return &http.Client{
		Timeout:       timeout,
		Transport:     getPooledSafeTransport(pFn),
		CheckRedirect: NewHTTPSRedirectChecker(),
	}
}

// NewCustomEndpointHTTPClient returns an http.Client enforcing DialContext SSRF checks
// (permitting loopback ONLY when the configured baseURL itself targets loopback).
func NewCustomEndpointHTTPClient(baseURL string, timeout time.Duration, insecureTLS bool) *http.Client {
	if timeout <= 0 {
		timeout = 90 * time.Second
	}
	allowLoop := false
	if u, err := url.Parse(strings.TrimSpace(baseURL)); err == nil {
		allowLoop = isLoopbackHostOnly(u.Hostname())
	}
	pFn := ResolveProxyFunc()
	tr := &http.Transport{}
	_ = ConfigureTransportProxy(tr, pFn, SafeDialOptions{
		AllowLoopback: allowLoop,
		Timeout:       10 * time.Second,
	})
	if insecureTLS {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	return &http.Client{
		Timeout:       timeout,
		Transport:     tr,
		CheckRedirect: NewCustomEndpointRedirectChecker(),
	}
}
