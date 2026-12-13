// Package features catalogs Control Center and CLI capabilities with OS compatibility flags.
package features

import (
	"runtime"
	"strings"
)

// FeatureSpec describes one CLI/Control-Center setting or capability and its supported OS platforms.
type FeatureSpec struct {
	ID                   string   `json:"id"`
	Category             string   `json:"category"`
	Label                string   `json:"label"`
	Description          string   `json:"description"`
	Platforms            []string `json:"platforms"`
	SupportedOnCurrentOS bool     `json:"supportedOnCurrentOS"`
}

// IsSupportedOS reports whether current runtime.GOOS matches platforms.
func IsSupportedOS(platforms []string) bool {
	if len(platforms) == 0 {
		return true
	}
	for _, p := range platforms {
		if strings.EqualFold(strings.TrimSpace(p), runtime.GOOS) {
			return true
		}
	}
	return false
}

// FormatPlatforms formats ["linux"] -> "Linux only", ["linux", "windows"] -> "Linux & Windows".
func FormatPlatforms(platforms []string) string {
	if len(platforms) == 0 {
		return "Linux & Windows"
	}
	names := make([]string, 0, len(platforms))
	for _, p := range platforms {
		switch strings.ToLower(strings.TrimSpace(p)) {
		case "linux":
			names = append(names, "Linux")
		case "windows":
			names = append(names, "Windows")
		case "darwin":
			names = append(names, "macOS")
		default:
			names = append(names, p)
		}
	}
	if len(names) == 1 {
		return names[0] + " only"
	}
	return strings.Join(names, " & ")
}

// Catalog returns every CLI / Control-Center feature annotated with its OS compatibility.
func Catalog() []FeatureSpec {
	raw := []FeatureSpec{
		{ID: "paths_shortcuts", Category: "control_center", Label: "Detect, Paths & Shortcuts", Description: "Detect App/IDE, configure paths & Desktop/Menu shortcuts", Platforms: []string{"linux", "windows"}},
		{ID: "accounts_quotas", Category: "accounts", Label: "Accounts, Quotas & Primary", Description: "View quotas, VERIFY/429 issues, add OAuth, set Primary & bind to App/IDE", Platforms: []string{"linux", "windows"}},
		{ID: "patches_matrix", Category: "patches", Label: "Core Patches & IDE Checksums", Description: "Apply/unpatch Multi-Account base, add-on extensions (Custom Models, Codex, Gemini Key), RTL & sync checksums", Platforms: []string{"linux", "windows"}},
		{ID: "window_bounds", Category: "patches", Label: "X11 Window Bounds Fix", Description: "Fixes Electron X11 window position & maximize geometry", Platforms: []string{"linux"}},
		{ID: "updates_rollback", Category: "updates", Label: "Updates, Downgrade & Self-Update", Description: "Check releases, install/downgrade App/IDE, custom URL & Turbo self-update", Platforms: []string{"linux", "windows"}},
		{ID: "custom_models", Category: "addons", Label: "Custom Models (URL Loader)", Description: "Discover & manage OpenAI/Anthropic/Gemini/Gateway endpoints as accounts", Platforms: []string{"linux", "windows"}},
		{ID: "codex_oauth", Category: "addons", Label: "OpenAI Codex (ChatGPT OAuth)", Description: "ChatGPT OAuth PKCE sign-in, CLI auth import & 5h/weekly quota tracking", Platforms: []string{"linux", "windows"}},
		{ID: "gemini_key", Category: "addons", Label: "Gemini API Key (BYOK)", Description: "Google AI Studio API keys & Native Language Server BYOK sync", Platforms: []string{"linux", "windows"}},
		{ID: "experiments_models", Category: "patches", Label: "Experiments & Flags", Description: "Toggle flags in experiments.json and view usage telemetry", Platforms: []string{"linux", "windows"}},
		{ID: "backups_data", Category: "backups", Label: "Backups, Export/Import & Cleanup", Description: "Create/list/restore archives, clean cache/data & uninstall", Platforms: []string{"linux", "windows"}},
		{ID: "network_usage", Category: "network", Label: "Proxy, Net Probe, Usage & Benchmark", Description: "Auto/TUN/HTTP/SOCKS5/Direct proxy, latency benchmark & token spend", Platforms: []string{"linux", "windows"}},
		{ID: "troubleshoot_logs", Category: "errors", Label: "Error IDs & Live Traffic Logs", Description: "Search ERR-YYYYMMDD-XXXXXX reports and inspect traffic/router logs", Platforms: []string{"linux", "windows"}},
		{ID: "keyring", Category: "instance_linux", Label: "GNOME Keyring Mode", Description: "Switch GNOME Keyring vs Normal File Storage (--password-store=basic)", Platforms: []string{"linux"}},
		{ID: "instances_isolation", Category: "instance_linux", Label: "Clones & Symlink Isolation", Description: "Create clones & toggle Shared/Isolated Chats, Skills, Accounts Ports & Relocate", Platforms: []string{"linux"}},
		{ID: "icons_x11", Category: "icons", Label: "Icons & X11 Emblem Injector", Description: "Configure Black/White/Violet desktop icons & X11 icon daemon", Platforms: []string{"linux"}},
		{ID: "migrate_chats", Category: "backups", Label: "Migrate Legacy Chats", Description: "Merge legacy v2.5.5 conversation stores into unified storage", Platforms: []string{"linux"}},
		{ID: "cloud_sync", Category: "network", Label: "Encrypted Cloud Sync (rclone)", Description: "Cross-system encrypted push/pull status & sync", Platforms: []string{"linux"}},
		{ID: "restart_services", Category: "network", Label: "Restart Suite Daemons", Description: "Restart systemd history sync & X11 icon injector services", Platforms: []string{"linux"}},
		{ID: "wizard_repo", Category: "updates", Label: "Setup Wizard (1-8) & Repo Update", Description: "Run interactive installer steps and git-pull suite repository", Platforms: []string{"linux"}},
	}
	for i := range raw {
		raw[i].SupportedOnCurrentOS = IsSupportedOS(raw[i].Platforms)
	}
	return raw
}

// ByID returns a map keyed by feature ID.
func ByID() map[string]FeatureSpec {
	out := map[string]FeatureSpec{}
	for _, f := range Catalog() {
		out[f.ID] = f
	}
	return out
}
