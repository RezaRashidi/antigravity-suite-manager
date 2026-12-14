//go:build !windows

package gui

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// DetectSystemDarkTheme checks GTK_THEME, GNOME color-scheme/gtk-theme, and KDE kdeglobals.
func DetectSystemDarkTheme() bool {
	if gt := strings.ToLower(strings.TrimSpace(os.Getenv("GTK_THEME"))); gt != "" {
		if strings.Contains(gt, "dark") {
			return true
		}
		if strings.Contains(gt, "light") {
			return false
		}
	}
	if _, err := exec.LookPath("gsettings"); err == nil {
		ctx1, cancel1 := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		out, err1 := exec.CommandContext(ctx1, "gsettings", "get", "org.gnome.desktop.interface", "color-scheme").Output()
		cancel1()
		if err1 == nil {
			low := strings.ToLower(string(out))
			if strings.Contains(low, "dark") {
				return true
			}
			if strings.Contains(low, "light") {
				return false
			}
		}
		ctx2, cancel2 := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		out2, err2 := exec.CommandContext(ctx2, "gsettings", "get", "org.gnome.desktop.interface", "gtk-theme").Output()
		cancel2()
		if err2 == nil {
			return strings.Contains(strings.ToLower(string(out2)), "dark")
		}
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		if raw, err := os.ReadFile(filepath.Join(home, ".config", "kdeglobals")); err == nil {
			for _, ln := range strings.Split(string(raw), "\n") {
				if strings.HasPrefix(strings.TrimSpace(ln), "ColorScheme=") {
					return strings.Contains(strings.ToLower(ln), "dark")
				}
			}
		}
	}
	return false
}
