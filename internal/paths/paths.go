// Package paths resolves OS-specific Antigravity App, IDE, config, cache, and executable paths.
package paths

import (
	"encoding/json"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"golift.io/asar"
)

// InstallInfo summarizes detected Antigravity App or IDE directories and versions.
type InstallInfo struct {
	Target     string `json:"target"`
	Installed  bool   `json:"installed"`
	Dir        string `json:"dir"`
	Executable string `json:"executable"`
	Version    string `json:"version"`
}

// HomeDir returns REAL_HOME if set, falling back to os.UserHomeDir and os/user lookup.
func HomeDir() string {
	if rh := strings.TrimSpace(os.Getenv("REAL_HOME")); rh != "" {
		return rh
	}
	h, err := os.UserHomeDir()
	if err == nil && strings.TrimSpace(h) != "" {
		return h
	}
	if u, uErr := user.Current(); uErr == nil && strings.TrimSpace(u.HomeDir) != "" {
		return strings.TrimSpace(u.HomeDir)
	}
	return os.TempDir()
}

// ConfigDir returns the Antigravity shared config directory (~/.config/antigravity or REAL_HOME/.config/antigravity).
func ConfigDir() string {
	if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_CONFIG_DIR")); env != "" {
		return env
	}
	return filepath.Join(HomeDir(), ".config", "antigravity")
}

// CacheDir returns the cache directory for downloaded archives and updater state.
func CacheDir() string {
	if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_CACHE_DIR")); env != "" {
		return env
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CACHE_HOME")); xdg != "" {
		return filepath.Join(xdg, "antigravity-suite")
	}
	return filepath.Join(HomeDir(), ".cache", "antigravity-suite")
}

// BinDir returns the directory where antigravity-turbo stages helper binaries (~/.config/antigravity/bin).
func BinDir() string {
	return filepath.Join(ConfigDir(), "bin")
}

// ProxyConfigPath returns the canonical proxy.json path (and LegacyProxyConfigPath the legacy proxy_config.json path).
func ProxyConfigPath() string {
	return filepath.Join(ConfigDir(), "proxy.json")
}

// LegacyProxyConfigPath returns the legacy proxy_config.json path for migration fallback.
func LegacyProxyConfigPath() string {
	return filepath.Join(ConfigDir(), "proxy_config.json")
}

// ReadProxyConfigBytes reads proxy.json first, falling back to proxy_config.json if absent.
func ReadProxyConfigBytes() ([]byte, error) {
	if raw, err := os.ReadFile(ProxyConfigPath()); err == nil {
		return raw, nil
	}
	return os.ReadFile(LegacyProxyConfigPath())
}

// DefaultTurboExecutablePath returns the canonical installed binary path for antigravity-turbo.
func DefaultTurboExecutablePath() string {
	if runtime.GOOS == "windows" {
		la := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
		if la == "" {
			la = filepath.Join(HomeDir(), "AppData", "Local")
		}
		return filepath.Join(la, "antigravity-turbo", "antigravity-turbo.exe")
	}
	return filepath.Join(HomeDir(), ".local", "bin", "antigravity-turbo")
}

// DefaultInstallDir returns the default install directory for app or ide on the current OS.
func DefaultInstallDir(target string) string {
	if target == "ide" {
		if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_IDE_DIR")); env != "" {
			return env
		}
		if runtime.GOOS == "windows" {
			if la := os.Getenv("LOCALAPPDATA"); la != "" {
				return filepath.Join(la, "Programs", "Antigravity IDE")
			}
			return filepath.Join(HomeDir(), "AppData", "Local", "Programs", "Antigravity IDE")
		}
		return "/opt/antigravity-ide"
	}
	if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_APP_DIR")); env != "" {
		return env
	}
	if runtime.GOOS == "windows" {
		if la := os.Getenv("LOCALAPPDATA"); la != "" {
			return filepath.Join(la, "Programs", "Antigravity")
		}
		return filepath.Join(HomeDir(), "AppData", "Local", "Programs", "Antigravity")
	}
	return "/opt/antigravity2"
}

// ReadAsarPackageVersion reads package.json version from an Electron app.asar using golift.io/asar.
func ReadAsarPackageVersion(asarPath string) string {
	r, err := asar.Open(asarPath)
	if err != nil {
		return ""
	}
	defer r.Close()
	for _, f := range r.Files {
		if f.Name == "package.json" && f.Packed() {
			sr, err := f.Open()
			if err != nil {
				return ""
			}
			var pkg struct {
				Version string `json:"version"`
			}
			if json.NewDecoder(sr).Decode(&pkg) == nil && pkg.Version != "" {
				return strings.TrimSpace(pkg.Version)
			}
			return ""
		}
	}
	return ""
}

// ReadInstalledVersion returns installed version string for "app" or "ide" at dir.
func ReadInstalledVersion(target, dir string) string {
	if dir == "" {
		return ""
	}
	if target == "ide" {
		for _, cand := range []string{
			filepath.Join(dir, "resources", "app", "product.json"),
			filepath.Join(dir, "Contents", "Resources", "app", "product.json"),
			filepath.Join(dir, "product.json"),
		} {
			if raw, err := os.ReadFile(cand); err == nil {
				var p struct {
					IdeVersion string `json:"ideVersion"`
					Version    string `json:"version"`
				}
				if json.Unmarshal(raw, &p) == nil {
					if p.IdeVersion != "" {
						return strings.TrimSpace(p.IdeVersion)
					}
					if p.Version != "" {
						return strings.TrimSpace(p.Version)
					}
				}
			}
		}
		for _, cand := range []string{
			filepath.Join(dir, "resources", "app", "package.json"),
			filepath.Join(dir, "Contents", "Resources", "app", "package.json"),
			filepath.Join(dir, "package.json"),
		} {
			if raw, err := os.ReadFile(cand); err == nil {
				var p struct {
					Version string `json:"version"`
				}
				if json.Unmarshal(raw, &p) == nil && p.Version != "" {
					return strings.TrimSpace(p.Version)
				}
			}
		}
		return ""
	}
	return ReadAsarPackageVersion(filepath.Join(dir, "resources", "app.asar"))
}

// DetectApp finds an installed Antigravity App directory (or returns uninstalled metadata with default path).
func DetectApp(overrideDir string) InstallInfo {
	candidates := candidateAppDirs(overrideDir)
	for _, dir := range candidates {
		if dir == "" {
			continue
		}
		asarPath := filepath.Join(dir, "resources", "app.asar")
		if _, err := os.Stat(asarPath); err == nil {
			exe := findAppExecutable(dir)
			return InstallInfo{
				Target:     "app",
				Installed:  true,
				Dir:        dir,
				Executable: exe,
				Version:    ReadInstalledVersion("app", dir),
			}
		}
	}
	def := DefaultInstallDir("app")
	if overrideDir != "" {
		def = overrideDir
	}
	return InstallInfo{Target: "app", Installed: false, Dir: def}
}

// ResolveIDEAppDir returns the resources/app (or macOS Contents/Resources/app) directory inside ideDir.
func ResolveIDEAppDir(ideDir string) string {
	if ideDir == "" {
		return ""
	}
	for _, rel := range []string{
		filepath.Join("resources", "app"),
		filepath.Join("Contents", "Resources", "app"),
	} {
		cand := filepath.Join(ideDir, rel)
		if _, err := os.Stat(filepath.Join(cand, "out", "main.js")); err == nil {
			return cand
		}
	}
	return filepath.Join(ideDir, "resources", "app")
}

// DetectIDE finds an installed Antigravity IDE directory.
func DetectIDE(overrideDir string) InstallInfo {
	candidates := candidateIDEDirs(overrideDir)
	for _, dir := range candidates {
		if dir == "" {
			continue
		}
		for _, appRel := range []string{
			filepath.Join("resources", "app"),
			filepath.Join("Contents", "Resources", "app"),
		} {
			outMain := filepath.Join(dir, appRel, "out", "main.js")
			if _, err := os.Stat(outMain); err == nil {
				exe := findIDEExecutable(dir)
				return InstallInfo{
					Target:     "ide",
					Installed:  true,
					Dir:        dir,
					Executable: exe,
					Version:    ReadInstalledVersion("ide", dir),
				}
			}
		}
	}
	def := DefaultInstallDir("ide")
	if overrideDir != "" {
		def = overrideDir
	}
	return InstallInfo{Target: "ide", Installed: false, Dir: def}
}

// ReadInstallOverrides returns saved APP_INSTALL_DIR and IDE_INSTALL_DIR overrides from ConfigDir()/paths.conf.
func ReadInstallOverrides() (appDir, ideDir string) {
	raw, err := os.ReadFile(filepath.Join(ConfigDir(), "paths.conf"))
	if err != nil {
		return "", ""
	}
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		if unq, uErr := strconv.Unquote(v); uErr == nil {
			v = unq
		} else {
			v = strings.Trim(v, `"'`)
		}
		switch strings.TrimSpace(k) {
		case "APP_INSTALL_DIR":
			appDir = v
		case "IDE_INSTALL_DIR":
			ideDir = v
		}
	}
	return appDir, ideDir
}

// SaveInstallOverrides persists custom App and IDE installation directories to ConfigDir()/paths.conf.
func SaveInstallOverrides(appDir, ideDir string) error {
	cfgDir := ConfigDir()
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		return err
	}
	badChars := "\r\n\"$`\\"
	if runtime.GOOS == "windows" {
		badChars = "\r\n\"$`"
	}
	var lines []string
	if a := strings.TrimSpace(appDir); a != "" {
		if strings.ContainsAny(a, badChars) {
			return fmt.Errorf("invalid characters in App path")
		}
		lines = append(lines, fmt.Sprintf("APP_INSTALL_DIR=%q", a))
	}
	if i := strings.TrimSpace(ideDir); i != "" {
		if strings.ContainsAny(i, badChars) {
			return fmt.Errorf("invalid characters in IDE path")
		}
		lines = append(lines, fmt.Sprintf("IDE_INSTALL_DIR=%q", i))
	}
	content := strings.Join(lines, "\n")
	if content != "" {
		content += "\n"
	}
	p := filepath.Join(cfgDir, "paths.conf")
	return safefs.WriteFileAtomic(p, []byte(content), 0o600)
}

func uniqueNonEmpty(items []string) []string {
	seen := make(map[string]bool)
	out := make([]string, 0, len(items))
	for _, it := range items {
		it = strings.TrimSpace(it)
		if it == "" || seen[it] {
			continue
		}
		seen[it] = true
		out = append(out, it)
	}
	return out
}
