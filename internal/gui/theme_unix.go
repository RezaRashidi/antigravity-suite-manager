//go:build !windows

package gui

import (
	"os"
	"os/exec"
	"strings"
)

// DetectSystemDarkTheme checks GNOME color-scheme / GTK theme on Linux/macOS desktops.
func DetectSystemDarkTheme() bool {
	if out, err := exec.Command("gsettings", "get", "org.gnome.desktop.interface", "color-scheme").Output(); err == nil {
		if strings.Contains(strings.ToLower(string(out)), "dark") {
			return true
		}
	}
	if out, err := exec.Command("gsettings", "get", "org.gnome.desktop.interface", "gtk-theme").Output(); err == nil {
		if strings.Contains(strings.ToLower(string(out)), "dark") {
			return true
		}
	}
	return strings.Contains(strings.ToLower(os.Getenv("GTK_THEME")), "dark")
}
