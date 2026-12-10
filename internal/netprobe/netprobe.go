package netprobe

import (
	"fmt"
	"net"
	"strings"
	"time"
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
	var out []Candidate
	for _, item := range commonLocalPorts {
		addr := fmt.Sprintf("127.0.0.1:%d", item.Port)
		conn, err := net.DialTimeout("tcp", addr, 150*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			out = append(out, Candidate{
				Label:   item.Label,
				URL:     fmt.Sprintf("%s://127.0.0.1:%d", item.Scheme, item.Port),
				Port:    item.Port,
				Scheme:  item.Scheme,
				Source:  "port-probe",
				Running: true,
			})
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
