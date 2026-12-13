package paths

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
)

func TestPathResolutionAndInstallDetection(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", "")
	t.Setenv("ANTIGRAVITY_CACHE_DIR", "")

	if got := HomeDir(); got != tmp {
		t.Fatalf("HomeDir() = %q, want %q", got, tmp)
	}
	if got := ConfigDir(); got != filepath.Join(tmp, ".config", "antigravity") {
		t.Fatalf("ConfigDir() = %q", got)
	}
	if got := CacheDir(); !filepath.IsAbs(got) {
		t.Fatalf("CacheDir() should be absolute, got %q", got)
	}

	appDir := filepath.Join(tmp, "app")
	srcDir := filepath.Join(tmp, "src-asar")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(appDir, "resources"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(srcDir, "package.json"), []byte(`{"name":"antigravity","version":"2.39.0"}`), 0o644)
	if err := asarutil.Pack(filepath.Join(appDir, "resources", "app.asar"), srcDir, map[string]bool{}); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(appDir, "antigravity"), []byte("#!/bin/sh\n"), 0o755)

	infoApp := DetectApp(appDir)
	if !infoApp.Installed || infoApp.Version != "2.39.0" || infoApp.Dir != appDir {
		t.Fatalf("DetectApp mismatch: %+v", infoApp)
	}

	ideDir := filepath.Join(tmp, "ide")
	_ = os.MkdirAll(filepath.Join(ideDir, "resources", "app", "out"), 0o755)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "main.js"), []byte("// main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"ideVersion":"2.10.0"}`), 0o644)

	infoIDE := DetectIDE(ideDir)
	if !infoIDE.Installed || infoIDE.Version != "2.10.0" || infoIDE.Dir != ideDir {
		t.Fatalf("DetectIDE mismatch: %+v", infoIDE)
	}
}
