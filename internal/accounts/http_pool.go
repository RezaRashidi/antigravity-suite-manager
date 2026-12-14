package accounts

import (
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

var (
	sharedDefaultTransport = &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	}

	sharedLoopbackTLSTransport = &http.Transport{
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: true},
		MaxIdleConns:        16,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     60 * time.Second,
	}

	codexDirectTransport = &http.Transport{
		Proxy:               nil,
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	}

	transportPoolMu     sync.Mutex
	codexTransportPool  = map[string]*http.Transport{}
	customTransportPool = map[string]http.RoundTripper{}
)

func httpClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: sharedDefaultTransport,
	}
}

func loopbackTLSClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 4 * time.Second
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: sharedLoopbackTLSTransport,
	}
}

func readProxyModeAndURL() (mode, proxyStr string) {
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		var cfg struct {
			Mode string `json:"mode"`
			URL  string `json:"url"`
		}
		if json.Unmarshal(raw, &cfg) == nil {
			mode = strings.ToLower(strings.TrimSpace(cfg.Mode))
			proxyStr = strings.TrimSpace(cfg.URL)
		}
	}
	return mode, proxyStr
}

// ResetProxyTransportPools closes idle connections and clears all cached HTTP transports.
func ResetProxyTransportPools() {
	transportPoolMu.Lock()
	for _, tr := range codexTransportPool {
		if tr != nil {
			tr.CloseIdleConnections()
		}
	}
	clear(codexTransportPool)
	for _, rt := range customTransportPool {
		if c, ok := rt.(interface{ CloseIdleConnections() }); ok {
			c.CloseIdleConnections()
		}
	}
	clear(customTransportPool)
	transportPoolMu.Unlock()
	sharedDefaultTransport.CloseIdleConnections()
	sharedLoopbackTLSTransport.CloseIdleConnections()
	codexDirectTransport.CloseIdleConnections()
}

func codexHTTPClientFromConfig(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	mode, proxyStr := readProxyModeAndURL()
	if mode == "direct" || mode == "tun" {
		return &http.Client{Timeout: timeout, Transport: codexDirectTransport}
	}
	var pFn func(*http.Request) (*url.URL, error)
	var poolKey string
	if proxyStr == "" {
		pFn = netprobe.ResolveProxyFunc()
		if pFn == nil {
			return &http.Client{Timeout: timeout, Transport: codexDirectTransport}
		}
		sig, _ := netprobe.ResolveProxySignatureAndAddrs(pFn)
		poolKey = "auto|" + sig
	} else {
		u, perr := url.Parse(proxyStr)
		if perr != nil || u.Host == "" {
			return &http.Client{Timeout: timeout, Transport: sharedDefaultTransport}
		}
		pFn = http.ProxyURL(u)
		poolKey = "manual|" + proxyStr
	}

	transportPoolMu.Lock()
	if tr, ok := codexTransportPool[poolKey]; ok {
		transportPoolMu.Unlock()
		return &http.Client{Timeout: timeout, Transport: tr}
	}
	transportPoolMu.Unlock()

	tr := &http.Transport{
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	}
	if err := netprobe.ConfigureTransportProxy(tr, pFn, netprobe.SafeDialOptions{Timeout: 15 * time.Second}); err != nil {
		return &http.Client{Timeout: timeout, Transport: sharedDefaultTransport}
	}

	transportPoolMu.Lock()
	if len(codexTransportPool) >= 16 {
		for _, old := range codexTransportPool {
			if old != nil {
				old.CloseIdleConnections()
			}
		}
		clear(codexTransportPool)
	}
	codexTransportPool[poolKey] = tr
	transportPoolMu.Unlock()
	return &http.Client{Timeout: timeout, Transport: tr}
}

func isLoopbackHostURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

func endpointHTTPClient(baseURL string, timeout time.Duration, allowUnauthorized bool) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	mode, proxyStr := readProxyModeAndURL()
	envKey := os.Getenv("HTTPS_PROXY") + "|" + os.Getenv("HTTP_PROXY")
	key := strings.Join([]string{
		mode,
		proxyStr,
		envKey,
		boolKey(isLoopbackHostURL(baseURL)),
		boolKey(allowUnauthorized),
	}, "\x00")

	transportPoolMu.Lock()
	tr := customTransportPool[key]
	transportPoolMu.Unlock()

	if tr == nil {
		cli := netprobe.NewCustomEndpointHTTPClient(baseURL, timeout, allowUnauthorized)
		tr = cli.Transport
		transportPoolMu.Lock()
		if len(customTransportPool) >= 16 {
			for _, old := range customTransportPool {
				if c, ok := old.(interface{ CloseIdleConnections() }); ok {
					c.CloseIdleConnections()
				}
			}
			clear(customTransportPool)
		}
		customTransportPool[key] = tr
		transportPoolMu.Unlock()
	}

	return &http.Client{
		Timeout:       timeout,
		Transport:     tr,
		CheckRedirect: netprobe.NewCustomEndpointRedirectChecker(),
	}
}

func boolKey(b bool) string {
	if b {
		return "1"
	}
	return "0"
}
