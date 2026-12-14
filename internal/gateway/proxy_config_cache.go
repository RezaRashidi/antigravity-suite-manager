package gateway

import (
	"encoding/json"
	"os"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/egress"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

type proxyConfigCache struct {
	mu      sync.Mutex
	path    string
	mtime   int64
	size    int64
	exists  bool
	mode    string
	enabled bool
	url     string
}

var cachedProxyCfg proxyConfigCache

func invalidateProxyConfigCache() {
	cachedProxyCfg.mu.Lock()
	cachedProxyCfg.path = ""
	cachedProxyCfg.mtime = 0
	cachedProxyCfg.size = -1
	cachedProxyCfg.mu.Unlock()
}

func readCachedProxyConfig() (mode string, enabled bool, rawURL string) {
	fp := paths.ProxyConfigPath()
	fi, statErr := os.Stat(fp)
	var mtime, size int64
	exists := statErr == nil
	if exists {
		mtime = fi.ModTime().UnixNano()
		size = fi.Size()
	}

	cachedProxyCfg.mu.Lock()
	if cachedProxyCfg.path == fp && cachedProxyCfg.exists == exists && cachedProxyCfg.mtime == mtime && cachedProxyCfg.size == size {
		m, en, u := cachedProxyCfg.mode, cachedProxyCfg.enabled, cachedProxyCfg.url
		cachedProxyCfg.mu.Unlock()
		return m, en, u
	}
	cachedProxyCfg.mu.Unlock()

	m, en, u := "auto", true, ""
	if exists {
		if raw, err := os.ReadFile(fp); err == nil {
			var cfg struct {
				Enabled *bool  `json:"enabled"`
				Mode    string `json:"mode"`
				URL     string `json:"url"`
			}
			if json.Unmarshal(raw, &cfg) == nil {
				if cfg.Mode != "" {
					m = strings.ToLower(strings.TrimSpace(cfg.Mode))
				}
				if cfg.Enabled != nil {
					en = *cfg.Enabled
				} else {
					en = m != "direct" && m != "tun"
				}
				u = strings.TrimSpace(cfg.URL)
			}
		}
	}

	cachedProxyCfg.mu.Lock()
	cachedProxyCfg.path = fp
	cachedProxyCfg.exists = exists
	cachedProxyCfg.mtime = mtime
	cachedProxyCfg.size = size
	cachedProxyCfg.mode = m
	cachedProxyCfg.enabled = en
	cachedProxyCfg.url = u
	cachedProxyCfg.mu.Unlock()
	return m, en, u
}

func readActiveProxyClientOptions(allowUnauth bool) egress.ClientOptions {
	mode, enabled, rawURL := readCachedProxyConfig()
	if !enabled || mode == "direct" || mode == "tun" {
		return egress.ClientOptions{
			ProxyURL:      "direct",
			AutoProxy:     false,
			AllowLoopback: true,
			InsecureTLS:   allowUnauth,
		}
	}
	if rawURL != "" {
		return egress.ClientOptions{
			ProxyURL:      rawURL,
			AutoProxy:     false,
			AllowLoopback: true,
			InsecureTLS:   allowUnauth,
		}
	}
	return egress.ClientOptions{
		ProxyURL:      "",
		AutoProxy:     true,
		AllowLoopback: true,
		InsecureTLS:   allowUnauth,
	}
}

func readActiveProxyURL() string {
	mode, enabled, rawURL := readCachedProxyConfig()
	if !enabled || mode == "direct" || mode == "tun" {
		return ""
	}
	return rawURL
}
