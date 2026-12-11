package shortcut

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sergeymakinen/go-ico"
)

func TestTurboIconHasDistinctLightningBolt(t *testing.T) {
	tmp := t.TempDir()
	turboPNG := filepath.Join(tmp, "turbo.png")
	plainPNG := filepath.Join(tmp, "plain.png")
	turboICO := filepath.Join(tmp, "turbo.ico")

	if err := EnsureTurboPNG(turboPNG, true); err != nil {
		t.Fatalf("EnsureTurboPNG failed: %v", err)
	}
	if err := EnsurePlainPNG(plainPNG, true); err != nil {
		t.Fatalf("EnsurePlainPNG failed: %v", err)
	}
	if err := EnsureTurboICO(turboICO, true); err != nil {
		t.Fatalf("EnsureTurboICO failed: %v", err)
	}

	bTurbo, err := os.ReadFile(turboPNG)
	if err != nil || len(bTurbo) < 1000 {
		t.Fatalf("unexpected turbo.png size: %d err=%v", len(bTurbo), err)
	}
	bPlain, err := os.ReadFile(plainPNG)
	if err != nil || len(bPlain) < 1000 {
		t.Fatalf("unexpected plain.png size: %d err=%v", len(bPlain), err)
	}
	if string(bTurbo) == string(bPlain) {
		t.Fatalf("turbo PNG must visually differ from plain Antigravity PNG")
	}

	bICO, err := os.ReadFile(turboICO)
	if err != nil || len(bICO) < 1000 {
		t.Fatalf("unexpected turbo.ico size: %d err=%v", len(bICO), err)
	}
	imgsTurbo, err := ico.DecodeAll(bytes.NewReader(bICO))
	if err != nil || len(imgsTurbo) < 2 {
		t.Fatalf("expected multi-size valid turbo.ico, got len=%d err=%v", len(imgsTurbo), err)
	}

	plainICO := filepath.Join(tmp, "plain.ico")
	if err := EnsurePlainICO(plainICO, true); err != nil {
		t.Fatalf("EnsurePlainICO failed: %v", err)
	}
	bPlainICO, err := os.ReadFile(plainICO)
	if err != nil || len(bPlainICO) < 1000 {
		t.Fatalf("unexpected plain.ico size: %d err=%v", len(bPlainICO), err)
	}
	imgsPlain, err := ico.DecodeAll(bytes.NewReader(bPlainICO))
	if err != nil || len(imgsPlain) < 2 {
		t.Fatalf("expected multi-size valid plain.ico, got len=%d err=%v", len(imgsPlain), err)
	}
}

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
