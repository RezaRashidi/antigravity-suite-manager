//go:build !windows

package shortcut

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestApplyShortcutsSetsDistinctIconsAndWMClass(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("REAL_HOME", home)

	// Fake App and IDE installs so all 3 .desktop files are emitted
	appDir := filepath.Join(home, "fake-app")
	ideDir := filepath.Join(home, "fake-ide")
	_ = os.MkdirAll(filepath.Join(appDir, "resources"), 0o755)
	_ = os.MkdirAll(filepath.Join(ideDir, "resources", "app"), 0o755)
	_ = os.WriteFile(filepath.Join(appDir, "antigravity"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(appDir, "resources", "app.asar"), []byte("asar"), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "antigravity-ide"), []byte("#!/bin/sh\n"), 0o755)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"version":"2.10.0"}`), 0o644)

	changed, err := Apply(Options{
		AppDir:   appDir,
		IDEDir:   ideDir,
		TurboExe: "/usr/local/bin/antigravity-turbo",
		Desktop:  true,
		Menu:     true,
	})
	if err != nil {
		t.Fatalf("Apply failed: %v", err)
	}
	if len(changed) < 2 {
		t.Fatalf("expected desktop entries created, got %v", changed)
	}

	turboDesktop := filepath.Join(home, ".local", "share", "applications", "antigravity-turbo.desktop")
	bodyBytes, err := os.ReadFile(turboDesktop)
	if err != nil {
		t.Fatalf("missing %s: %v", turboDesktop, err)
	}
	body := string(bodyBytes)
	if !strings.Contains(body, "StartupWMClass=antigravity-turbo") {
		t.Fatalf("expected StartupWMClass=antigravity-turbo in:\n%s", body)
	}
	if !strings.Contains(body, "antigravity-turbo.png") {
		t.Fatalf("expected antigravity-turbo.png in:\n%s", body)
	}
	hicolor48 := filepath.Join(home, ".local", "share", "icons", "hicolor", "48x48", "apps", "antigravity-turbo.png")
	if st, err := os.Stat(hicolor48); err != nil || st.Size() < 200 {
		t.Fatalf("expected 48x48 hicolor icon at %s, err=%v", hicolor48, err)
	}

	appDesktop := filepath.Join(home, ".local", "share", "applications", "antigravity-app.desktop")
	appBytes, err := os.ReadFile(appDesktop)
	if err != nil {
		t.Fatalf("missing %s: %v", appDesktop, err)
	}
	appBody := string(appBytes)
	if !strings.Contains(appBody, "StartupWMClass=antigravity") {
		t.Fatalf("expected StartupWMClass=antigravity in:\n%s", appBody)
	}
	if strings.Contains(appBody, "antigravity-turbo.png") {
		t.Fatalf("antigravity-app.desktop must NOT share antigravity-turbo.png:\n%s", appBody)
	}
}
