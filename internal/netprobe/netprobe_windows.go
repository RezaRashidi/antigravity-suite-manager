//go:build windows

package netprobe

import (
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"golang.org/x/sys/windows/registry"
)

func osSystemProxies() []Candidate {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Internet Settings`, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer k.Close()

	enabled, _, err := k.GetIntegerValue("ProxyEnable")
	if err != nil || enabled == 0 {
		return nil
	}
	srv, _, err := k.GetStringValue("ProxyServer")
	if err != nil || strings.TrimSpace(srv) == "" {
		return nil
	}

	var out []Candidate
	for _, part := range strings.Split(srv, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		scheme := "http"
		hostPort := part
		if idx := strings.Index(part, "="); idx != -1 {
			proto := strings.ToLower(strings.TrimSpace(part[:idx]))
			hostPort = strings.TrimSpace(part[idx+1:])
			if strings.HasPrefix(proto, "socks") {
				scheme = "socks5"
			}
		}
		if !strings.Contains(hostPort, "://") {
			hostPort = scheme + "://" + hostPort
		}
		safeURL := redact.ProxyURL(hostPort)
		out = append(out, Candidate{
			Label:   "Windows System Proxy (" + safeURL + ")",
			URL:     safeURL,
			Scheme:  scheme,
			Source:  "wininet-registry",
			Running: true,
		})
	}
	return out
}
