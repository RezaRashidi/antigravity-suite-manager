// Package egress provides pooled HTTP/HTTPS/SOCKS5 client transport factories with SSRF-safe dialing.
package egress

import (
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"golang.org/x/net/http2"
)

const maxTransportPool = 64

type transportEntry struct {
	key       string
	transport *http.Transport
	lastUsed  time.Time
}

type transportPool struct {
	mu                   sync.Mutex
	entries              map[string]*transportEntry
	order                []string
	allowInsecureTestTLS bool
}

var clientTransportPool = newTransportPool(false)

func newTransportPool(allowInsecureTestTLS bool) *transportPool {
	return &transportPool{
		entries:              make(map[string]*transportEntry),
		allowInsecureTestTLS: allowInsecureTestTLS,
	}
}

// ClientOptions configures pooled egress HTTP client transport behavior.
type ClientOptions struct {
	ProxyURL      string
	AutoProxy     bool
	Timeout       time.Duration
	AllowLoopback bool
	InsecureTLS   bool
	DisableHTTP2  bool
}

func (p *transportPool) get(accountKey, proxyRaw string) (*http.Transport, error) {
	return p.getWithOpts(accountKey, proxyRaw, false, p.allowInsecureTestTLS, p.allowInsecureTestTLS, false)
}

func (p *transportPool) getForTarget(accountKey, proxyRaw string, isLoopbackTarget bool) (*http.Transport, error) {
	allowInsecure := p.allowInsecureTestTLS && isLoopbackTarget
	return p.getWithOpts(accountKey, proxyRaw, false, p.allowInsecureTestTLS, allowInsecure, false)
}

func (p *transportPool) getWithOpts(accountKey, proxyRaw string, autoProxy, allowLoopback, insecureTLS, disableHTTP2 bool) (*http.Transport, error) {
	acct := strings.ToLower(strings.TrimSpace(accountKey))
	if acct == "" {
		acct = "default"
	}
	px := strings.TrimSpace(proxyRaw)
	isExplicitDirect := strings.EqualFold(px, "direct") || strings.EqualFold(px, "tun")
	if isExplicitDirect {
		px = "direct"
	}
	useAuto := !isExplicitDirect && (autoProxy || strings.EqualFold(px, "auto") || px == "")
	autoSig := ""
	var autoPFn func(*http.Request) (*url.URL, error)
	if useAuto {
		autoPFn = netprobe.ResolveProxyFunc()
		autoSig, _ = netprobe.ResolveProxySignatureAndAddrs(autoPFn)
	}
	poolKey := fmt.Sprintf("%s|%s|%t|%s|%t|%t|%t", acct, px, useAuto, autoSig, allowLoopback, insecureTLS, disableHTTP2)

	p.mu.Lock()
	defer p.mu.Unlock()

	if ent, ok := p.entries[poolKey]; ok {
		ent.lastUsed = time.Now()
		return ent.transport, nil
	}

	tr, err := buildTransportWithResolved(px, useAuto, autoPFn, allowLoopback, insecureTLS, disableHTTP2)
	if err != nil {
		return nil, err
	}

	if len(p.entries) >= maxTransportPool {
		oldestIdx := 0
		oldestTime := time.Now().Add(24 * time.Hour)
		for i, k := range p.order {
			if e, exists := p.entries[k]; exists && e.lastUsed.Before(oldestTime) {
				oldestTime = e.lastUsed
				oldestIdx = i
			}
		}
		evictKey := p.order[oldestIdx]
		if old := p.entries[evictKey]; old != nil {
			old.transport.CloseIdleConnections()
			delete(p.entries, evictKey)
		}
		p.order = append(p.order[:oldestIdx], p.order[oldestIdx+1:]...)
	}

	p.entries[poolKey] = &transportEntry{
		key:       poolKey,
		transport: tr,
		lastUsed:  time.Now(),
	}
	p.order = append(p.order, poolKey)
	return tr, nil
}

func (p *transportPool) reset(accountKey string) {
	acct := strings.ToLower(strings.TrimSpace(accountKey))
	p.mu.Lock()
	defer p.mu.Unlock()

	if acct == "" {
		for k, ent := range p.entries {
			ent.transport.CloseIdleConnections()
			delete(p.entries, k)
		}
		p.order = nil
		return
	}

	prefix := acct + "|"
	var kept []string
	for _, k := range p.order {
		if strings.HasPrefix(k, prefix) {
			if ent := p.entries[k]; ent != nil {
				ent.transport.CloseIdleConnections()
			}
			delete(p.entries, k)
		} else {
			kept = append(kept, k)
		}
	}
	p.order = kept
}

// ResetTransportPool closes idle connections and clears cached transports for accountKey (or all when empty).
func ResetTransportPool(accountKey string) {
	clientTransportPool.reset(accountKey)
}

// NewHTTPClient returns a pooled http.Client using direct SafeDialContext or configured proxy (http/https/socks5).
func NewHTTPClient(proxyRaw string, timeout time.Duration, allowLoopback, insecureTLS bool) (*http.Client, error) {
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	return NewHTTPClientOpts(proxyRaw, timeout, allowLoopback, insecureTLS, false)
}

// NewHTTPClientOpts returns a pooled-transport http.Client with explicit timeout (0 = infinite stream read) and HTTP/2 toggle.
func NewHTTPClientOpts(proxyRaw string, timeout time.Duration, allowLoopback, insecureTLS, disableHTTP2 bool) (*http.Client, error) {
	return NewHTTPClientWithOptions(ClientOptions{
		ProxyURL:      proxyRaw,
		AutoProxy:     strings.EqualFold(strings.TrimSpace(proxyRaw), "auto") || strings.TrimSpace(proxyRaw) == "",
		Timeout:       timeout,
		AllowLoopback: allowLoopback,
		InsecureTLS:   insecureTLS,
		DisableHTTP2:  disableHTTP2,
	})
}

// NewHTTPClientWithOptions returns a pooled-transport http.Client configured from ClientOptions.
func NewHTTPClientWithOptions(opts ClientOptions) (*http.Client, error) {
	tr, err := clientTransportPool.getWithOpts("client", opts.ProxyURL, opts.AutoProxy, opts.AllowLoopback, opts.InsecureTLS, opts.DisableHTTP2)
	if err != nil {
		return nil, err
	}
	return &http.Client{
		Timeout:       opts.Timeout,
		Transport:     tr,
		CheckRedirect: netprobe.NewCustomEndpointRedirectChecker(),
	}, nil
}

func buildTransport(proxyRaw string, allowInsecureTestTLS bool) (*http.Transport, error) {
	return buildTransportOpts(proxyRaw, allowInsecureTestTLS, allowInsecureTestTLS, false)
}

func buildTransportOpts(proxyRaw string, allowLoopback, insecureTLS, disableHTTP2 bool) (*http.Transport, error) {
	px := strings.TrimSpace(proxyRaw)
	isExplicitDirect := strings.EqualFold(px, "direct") || strings.EqualFold(px, "tun")
	useAuto := !isExplicitDirect && (strings.EqualFold(px, "auto") || px == "")
	var autoPFn func(*http.Request) (*url.URL, error)
	if useAuto {
		autoPFn = netprobe.ResolveProxyFunc()
	}
	return buildTransportWithResolved(px, useAuto, autoPFn, allowLoopback, insecureTLS, disableHTTP2)
}

func buildTransportWithResolved(proxyRaw string, useAuto bool, autoPFn func(*http.Request) (*url.URL, error), allowLoopback, insecureTLS, disableHTTP2 bool) (*http.Transport, error) {
	dialOpts := netprobe.SafeDialOptions{
		AllowLoopback: allowLoopback,
		Timeout:       15 * time.Second,
	}
	safeDial := netprobe.NewSafeDialContext(dialOpts)

	tr := &http.Transport{
		DialContext:           safeDial,
		ForceAttemptHTTP2:     !disableHTTP2,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   32,
		IdleConnTimeout:       45 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
	}
	if disableHTTP2 {
		tr.TLSNextProto = map[string]func(authority string, c *tls.Conn) http.RoundTripper{}
	} else if h2t, err := http2.ConfigureTransports(tr); err == nil && h2t != nil {
		// Detect half-open/stale HTTP/2 sockets quickly after OS sleep/wake or VPN reconnects.
		h2t.ReadIdleTimeout = 15 * time.Second
		h2t.PingTimeout = 5 * time.Second
	}
	if insecureTLS {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}

	if strings.EqualFold(proxyRaw, "direct") || strings.EqualFold(proxyRaw, "tun") {
		return tr, nil
	}
	if useAuto {
		if err := netprobe.ConfigureTransportProxy(tr, autoPFn, dialOpts); err != nil {
			return nil, err
		}
		return tr, nil
	}

	u, err := url.Parse(proxyRaw)
	if err != nil || u.Host == "" {
		return nil, fmt.Errorf("invalid proxy url: %s", netprobe.RedactProxyURL(proxyRaw))
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme == "http" || scheme == "https" {
		tr.Proxy = http.ProxyURL(u)
		proxyPort := u.Port()
		if proxyPort == "" {
			if scheme == "https" {
				proxyPort = "443"
			} else {
				proxyPort = "80"
			}
		}
		tr.DialContext = netprobe.NewSafeDialContext(netprobe.SafeDialOptions{
			AllowLoopback:     allowLoopback,
			AllowedProxyAddrs: []string{net.JoinHostPort(u.Hostname(), proxyPort)},
			Timeout:           15 * time.Second,
		})
		return tr, nil
	}
	if scheme == "socks5" || scheme == "socks5h" || scheme == "socks" {
		dc, err := netprobe.BuildSOCKS5DialContext(u, dialOpts, nil)
		if err != nil {
			return nil, err
		}
		tr.Proxy = nil
		tr.DialContext = dc
		return tr, nil
	}
	return nil, fmt.Errorf("unsupported proxy scheme: %s", scheme)
}
