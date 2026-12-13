// Package netprobe discovers active OS proxy settings, local proxy ports, and TUN/TAP network interfaces.
package netprobe

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// Candidate describes a discovered proxy endpoint or TUN interface.
type Candidate struct {
	Label   string `json:"label"`
	URL     string `json:"url"`
	Port    int    `json:"port,omitempty"`
	Scheme  string `json:"scheme,omitempty"`
	Source  string `json:"source"`
	Running bool   `json:"running"`
}

// Report aggregates TUN detection and discovered proxy endpoints.
type Report struct {
	TunActive  bool        `json:"tunActive"`
	TunNames   []string    `json:"tunNames"`
	Candidates []Candidate `json:"candidates"`
}

var commonLocalPorts = []struct {
	Port   int
	Scheme string
	Label  string
}{
	{10808, "socks5", "v2rayN / Nekoray SOCKS5 (10808)"},
	{10809, "http", "v2rayN / Nekoray HTTP (10809)"},
	{7890, "http", "Clash / Mihomo Mixed (7890)"},
	{7897, "http", "Clash Verge Mixed (7897)"},
	{2080, "socks5", "Nekobox / Sing-box SOCKS5 (2080)"},
	{2081, "http", "Nekobox / Sing-box HTTP (2081)"},
	{1080, "socks5", "Standard SOCKS5 (1080)"},
	{1081, "http", "Local HTTP Proxy (1081)"},
	{2070, "http", "Mihomo HTTP (2070)"},
	{8080, "http", "HTTP Proxy (8080)"},
	{9050, "socks5", "Tor SOCKS5 (9050)"},
	{41998, "http", "Antigravity Gateway Proxy (41998)"},
}

func detectTunInterfaces() (bool, []string) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return false, nil
	}
	var names []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		ln := strings.ToLower(iface.Name)
		if strings.HasPrefix(ln, "tun") || strings.HasPrefix(ln, "tap") || strings.Contains(ln, "mihomo") || strings.Contains(ln, "singbox") || strings.Contains(ln, "wintun") || strings.Contains(ln, "utun") {
			addrs, _ := iface.Addrs()
			if len(addrs) > 0 {
				names = append(names, iface.Name)
			}
		}
	}
	return len(names) > 0, names
}

func probeLocalPorts() []Candidate {
	results := make([]*Candidate, len(commonLocalPorts))
	var wg sync.WaitGroup
	for i, item := range commonLocalPorts {
		wg.Add(1)
		go func(idx int, it struct {
			Port   int
			Scheme string
			Label  string
		}) {
			defer wg.Done()
			addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(it.Port))
			conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
			if err == nil {
				_ = conn.Close()
				results[idx] = &Candidate{
					Label:   it.Label,
					URL:     fmt.Sprintf("%s://127.0.0.1:%d", it.Scheme, it.Port),
					Port:    it.Port,
					Scheme:  it.Scheme,
					Source:  "port-probe",
					Running: true,
				}
			}
		}(i, item)
	}
	wg.Wait()
	var out []Candidate
	for _, c := range results {
		if c != nil {
			out = append(out, *c)
		}
	}
	return out
}

// Discover probes OS proxy settings, local VPN ports, and active TUN interfaces.
func Discover() Report {
	tunActive, tunNames := detectTunInterfaces()
	candidates := osSystemProxies()
	seen := map[string]bool{}
	for _, c := range candidates {
		seen[c.URL] = true
	}
	for _, c := range probeLocalPorts() {
		if !seen[c.URL] {
			seen[c.URL] = true
			candidates = append(candidates, c)
		}
	}
	if tunNames == nil {
		tunNames = []string{}
	}
	if candidates == nil {
		candidates = []Candidate{}
	}
	return Report{
		TunActive:  tunActive,
		TunNames:   tunNames,
		Candidates: candidates,
	}
}

// HTTPProxyFunc resolves an http.Transport Proxy function from proxy.json (legacy fallback proxy_config.json), env vars, or live port discovery.
func HTTPProxyFunc() func(*http.Request) (*url.URL, error) {
	var cfg struct {
		Mode string `json:"mode"`
		URL  string `json:"url"`
	}
	if raw, err := paths.ReadProxyConfigBytes(); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	mode := strings.ToLower(strings.TrimSpace(cfg.Mode))
	rawURL := strings.TrimSpace(cfg.URL)
	if mode == "direct" || mode == "tun" {
		return nil
	}
	if rawURL != "" && (mode == "manual" || mode == "http" || mode == "socks5" || mode == "auto" || mode == "") {
		if u, err := url.Parse(rawURL); err == nil && u.Scheme != "" {
			return http.ProxyURL(u)
		}
	}
	if mode == "auto" || mode == "" {
		if os.Getenv("HTTPS_PROXY") != "" || os.Getenv("https_proxy") != "" || os.Getenv("HTTP_PROXY") != "" || os.Getenv("http_proxy") != "" {
			return http.ProxyFromEnvironment
		}
		if os.Getenv("ANTIGRAVITY_TEST") != "1" {
			rep := Discover()
			if !rep.TunActive && len(rep.Candidates) > 0 {
				for _, c := range rep.Candidates {
					if c.Running && c.URL != "" {
						if u, err := url.Parse(c.URL); err == nil && u.Scheme != "" {
							return http.ProxyURL(u)
						}
					}
				}
			}
		}
	}
	return http.ProxyFromEnvironment
}
