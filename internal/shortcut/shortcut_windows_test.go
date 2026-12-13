//go:build windows

package shortcut

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestApplyWindowsShortcutsCreatesLnkWithTarget(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("REAL_HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))

	turboExe := filepath.Join(home, ".local", "bin", "antigravity-turbo.exe")
	_ = os.MkdirAll(filepath.Dir(turboExe), 0o755)
	_ = os.WriteFile(turboExe, []byte("MZ"), 0o644)

	changed, err := Apply(Options{
		TurboExe: turboExe,
		Desktop:  true,
		Menu:     true,
	})
	if err != nil {
		t.Fatalf("Apply failed on Windows: %v", err)
	}
	if len(changed) < 2 {
		t.Fatalf("expected Desktop and Start Menu shortcuts, got %v", changed)
	}
	desktopLnk := filepath.Join(home, "Desktop", "Antigravity Turbo.lnk")
	if _, err := os.Stat(desktopLnk); err != nil {
		t.Fatalf("missing desktop shortcut %s: %v", desktopLnk, err)
	}
	gotTarget := readWindowsLnkTarget(desktopLnk)
	wantInfo, wantErr := os.Stat(turboExe)
	gotInfo, gotErr := os.Stat(gotTarget)
	sameTarget := wantErr == nil && gotErr == nil && os.SameFile(wantInfo, gotInfo)
	if !sameTarget && !strings.EqualFold(filepath.Clean(gotTarget), filepath.Clean(turboExe)) {
		t.Fatalf("shortcut target = %q, want %q", gotTarget, turboExe)
	}
}
