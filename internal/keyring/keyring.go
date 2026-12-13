// Package keyring manages GNOME Secret Service D-Bus token lookup and per-instance keyring mode configuration.
package keyring

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// Item describes one Antigravity secret entry discovered in the OS Secret Service.
type Item struct {
	Path       string            `json:"path"`
	Label      string            `json:"label"`
	Attributes map[string]string `json:"attributes"`
}

// Config stores per-target keyring storage mode ("normal" or "gnome").
type Config struct {
	App1 string `json:"app1"`
	App2 string `json:"app2"`
	IDE  string `json:"ide"`
}

// Status summarizes configured keyring modes and discovered D-Bus secret items.
type Status struct {
	Config      Config `json:"config"`
	Available   bool   `json:"available"`
	ItemCount   int    `json:"itemCount"`
	Items       []Item `json:"items,omitempty"`
	Unavailable bool   `json:"unavailableMarker"`
}

func configPath() string {
	return filepath.Join(paths.ConfigDir(), "keyring.conf")
}

func normalizeMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(strings.Trim(raw, `"'`))) {
	case "gnome":
		return "gnome"
	default:
		return "normal"
	}
}

// LoadConfig reads keyring.conf from the shared Antigravity config directory.
func LoadConfig() Config {
	cfg := Config{App1: "normal", App2: "normal", IDE: "normal"}
	raw, err := os.ReadFile(configPath())
	if err != nil {
		return cfg
	}
	for _, line := range strings.Split(string(raw), "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		k, v, ok := strings.Cut(t, "=")
		if !ok {
			continue
		}
		val := normalizeMode(v)
		switch strings.TrimSpace(k) {
		case "KEYRING_MODE_APP1":
			cfg.App1 = val
		case "KEYRING_MODE_APP2":
			cfg.App2 = val
		case "KEYRING_MODE_IDE":
			cfg.IDE = val
		}
	}
	return cfg
}

// SaveConfig atomically writes keyring.conf with 0600 permissions.
func SaveConfig(cfg Config) error {
	c := Config{
		App1: normalizeMode(cfg.App1),
		App2: normalizeMode(cfg.App2),
		IDE:  normalizeMode(cfg.IDE),
	}
	content := fmt.Sprintf(
		"# Antigravity Keyring Storage Configuration\n"+
			"# Values: 'normal' (Basic file storage, no GNOME Keyring) or 'gnome' (GNOME Keyring)\n"+
			"KEYRING_MODE_APP1=%q\nKEYRING_MODE_APP2=%q\nKEYRING_MODE_IDE=%q\n",
		c.App1, c.App2, c.IDE,
	)
	return safefs.WriteFileAtomic(configPath(), []byte(content), 0o600)
}

// SetMode updates one or all targets ("all", "app1", "app2", "ide") to "normal" or "gnome".
func SetMode(target, mode string) (Config, error) {
	m := strings.ToLower(strings.TrimSpace(mode))
	if m != "normal" && m != "gnome" {
		return Config{}, fmt.Errorf("invalid keyring mode %q (expected normal or gnome)", mode)
	}
	cfg := LoadConfig()
	switch strings.ToLower(strings.TrimSpace(target)) {
	case "all":
		cfg.App1, cfg.App2, cfg.IDE = m, m, m
	case "app1":
		cfg.App1 = m
	case "app2":
		cfg.App2 = m
	case "ide":
		cfg.IDE = m
	default:
		return Config{}, fmt.Errorf("invalid keyring target %q (expected all, app1, app2, or ide)", target)
	}
	if err := SaveConfig(cfg); err != nil {
		return cfg, err
	}
	if m == "normal" {
		_ = SetUnavailableMarker(paths.HomeDir(), true)
	} else {
		_ = SetUnavailableMarker(paths.HomeDir(), false)
	}
	return cfg, nil
}

// SetUnavailableMarker manages ~/.gemini/cache/antigravity-keyring-unavailable.
func SetUnavailableMarker(homeDir string, unavailable bool) error {
	p := filepath.Join(homeDir, ".gemini", "cache", "antigravity-keyring-unavailable")
	if unavailable {
		return safefs.WriteFileAtomic(p, []byte(""), 0o644)
	}
	err := os.Remove(p)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// Inspect returns current keyring mode configuration and D-Bus Secret Service availability.
func Inspect() Status {
	cfg := LoadConfig()
	items := ListItems()
	_, unavailErr := os.Stat(filepath.Join(paths.HomeDir(), ".gemini", "cache", "antigravity-keyring-unavailable"))
	return Status{
		Config:      cfg,
		Available:   ServiceAvailable(),
		ItemCount:   len(items),
		Items:       items,
		Unavailable: unavailErr == nil,
	}
}
