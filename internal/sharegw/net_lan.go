package sharegw

import (
	"fmt"
	"net"
	"sort"
	"strings"
)

func classifyInterface(name, ip string) (int, string, string) {
	low := strings.ToLower(name)
	if ip == "127.0.0.1" || low == "lo" {
		return 4, "local", "Local"
	}
	for _, p := range []string{"ppp", "tun", "tap", "wg", "tailscale", "zt", "utun", "nordlynx", "warp", "singbox", "mihomo", "clash", "v2ray", "nekobox", "xray", "vpn"} {
		if strings.HasPrefix(low, p) {
			return 2, "vpn", "VPN"
		}
	}
	for _, p := range []string{"docker", "br-", "veth", "virbr", "podman", "cni", "flannel", "kube", "lxc", "lxd", "vboxnet", "vmnet"} {
		if strings.HasPrefix(low, p) {
			return 3, "virtual", "Virtual"
		}
	}
	isPrivate := strings.HasPrefix(ip, "192.168.") || strings.HasPrefix(ip, "10.") || isRFC1918_172(ip)
	for _, p := range []string{"eth", "enp", "eno", "ens", "enx", "em", "wlan", "wlp", "wlo", "wls", "wlx"} {
		if strings.HasPrefix(low, p) {
			if isPrivate {
				return 0, "lan", "LAN"
			}
			return 1, "lan", "LAN"
		}
	}
	if isPrivate {
		return 1, "lan", "Net"
	}
	return 2, "lan", "Net"
}

func isRFC1918_172(ip string) bool {
	if !strings.HasPrefix(ip, "172.") {
		return false
	}
	parsed := net.ParseIP(ip).To4()
	return parsed != nil && parsed[1] >= 16 && parsed[1] <= 31
}

// GetLanInterfaces returns prioritized host IPv4 interface entries for LAN sharing.
func GetLanInterfaces() []LANInterface {
	var raw []LANInterface
	if ifaces, err := net.Interfaces(); err == nil {
		for _, iface := range ifaces {
			if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, aErr := iface.Addrs()
			if aErr != nil {
				continue
			}
			for _, a := range addrs {
				ipNet, ok := a.(*net.IPNet)
				if !ok || ipNet.IP == nil {
					continue
				}
				v4 := ipNet.IP.To4()
				if v4 == nil || v4.IsLoopback() {
					continue
				}
				ipStr := v4.String()
				prio, kind, tag := classifyInterface(iface.Name, ipStr)
				raw = append(raw, LANInterface{
					IP:       ipStr,
					Iface:    iface.Name,
					Kind:     kind,
					Priority: prio,
					Label:    fmt.Sprintf("%s (%s · %s)", ipStr, iface.Name, tag),
				})
			}
		}
	}
	sort.Slice(raw, func(i, j int) bool {
		if raw[i].Priority != raw[j].Priority {
			return raw[i].Priority < raw[j].Priority
		}
		if raw[i].Iface != raw[j].Iface {
			return raw[i].Iface < raw[j].Iface
		}
		return raw[i].IP < raw[j].IP
	})
	seen := map[string]bool{}
	out := make([]LANInterface, 0, len(raw)+2)
	for _, item := range raw {
		if !seen[item.IP] {
			seen[item.IP] = true
			out = append(out, item)
		}
	}
	out = append(out, LANInterface{
		IP:       "127.0.0.1",
		Iface:    "lo",
		Kind:     "local",
		Priority: 4,
		Label:    "127.0.0.1 (lo · Nginx / Loopback Only)",
	})
	allEntry := LANInterface{
		IP:       "0.0.0.0",
		Iface:    "all",
		Kind:     "all",
		Priority: 1,
		Label:    "0.0.0.0 (All Networks)",
	}
	insertAt := len(out)
	for i, item := range out {
		if item.Priority > 0 {
			insertAt = i
			break
		}
	}
	out = append(out[:insertAt], append([]LANInterface{allEntry}, out[insertAt:]...)...)
	return out
}

// GetLanAddresses extracts ordered IP strings from GetLanInterfaces.
func GetLanAddresses() []string {
	ifaces := GetLanInterfaces()
	ips := make([]string, 0, len(ifaces))
	for _, x := range ifaces {
		ips = append(ips, x.IP)
	}
	return ips
}

// NormalizeModePort clamps a port to valid unprivileged TCP range [1024..65535].
func NormalizeModePort(val, fallback int) int {
	if val >= 1024 && val <= 65535 {
		return val
	}
	if fallback >= 1024 && fallback <= 65535 {
		return fallback
	}
	return DefaultChatPort
}

func formatDomainPublicURL(domain string) string {
	d := strings.TrimSpace(domain)
	if d == "" {
		return ""
	}
	d = strings.TrimPrefix(d, "https://")
	d = strings.TrimPrefix(d, "http://")
	d, _, _ = strings.Cut(d, "/")
	if d == "" {
		return ""
	}
	if strings.HasPrefix(d, "localhost:") || strings.HasPrefix(d, "127.0.0.1:") || d == "localhost" || d == "127.0.0.1" {
		return "http://" + d
	}
	return "https://" + d
}

// BuildShareURLs computes primary URL, domain URL, and interface URL candidates for a share entry.
func BuildShareURLs(e *ShareEntry, ports ModePorts, srvDomain string, ifaces []LANInterface) {
	port := ports.Chat
	if e.Scope == "full" {
		port = ports.Full
	}
	if e.Port >= 1024 && e.Port <= 65535 {
		port = e.Port
	}
	e.Port = port
	e.AllNetworks = e.LANIP == "0.0.0.0"

	concrete := make([]LANInterface, 0, len(ifaces))
	for _, it := range ifaces {
		if it.IP != "0.0.0.0" && it.IP != "127.0.0.1" {
			concrete = append(concrete, it)
		}
	}
	primaryHost := e.LANIP
	if primaryHost == "" || primaryHost == "0.0.0.0" {
		if len(concrete) > 0 {
			primaryHost = concrete[0].IP
		} else {
			primaryHost = "127.0.0.1"
		}
	}
	directURL := fmt.Sprintf("http://%s:%d/s/%s", primaryHost, port, e.Token)
	domBase := formatDomainPublicURL(srvDomain)
	if domBase != "" {
		e.DomainURL = domBase + "/s/" + e.Token
	} else {
		e.DomainURL = ""
	}
	if e.UseDomain && e.DomainURL != "" {
		e.URL = e.DomainURL
	} else {
		e.URL = directURL
	}
	var urls []URLCandidate
	if e.DomainURL != "" {
		urls = append(urls, URLCandidate{IP: srvDomain, Iface: "nginx", Label: srvDomain, URL: e.DomainURL})
	}
	if e.AllNetworks {
		for _, it := range concrete {
			urls = append(urls, URLCandidate{IP: it.IP, Iface: it.Iface, Label: it.Label, URL: fmt.Sprintf("http://%s:%d/s/%s", it.IP, port, e.Token)})
		}
		if len(concrete) == 0 {
			urls = append(urls, URLCandidate{IP: "127.0.0.1", Iface: "lo", Label: "127.0.0.1", URL: fmt.Sprintf("http://127.0.0.1:%d/s/%s", port, e.Token)})
		}
	}
	e.URLs = urls
}
