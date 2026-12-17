//go:build linux

package instances

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstancesLifecycleCreateListModesAndRemove(t *testing.T) {
	home := t.TempDir()
	t.Setenv("REAL_HOME", home)
	t.Setenv("HOME", home)
	t.Setenv("ANTIGRAVITY_TEST", "1")

	// Reject shell-injection / traversal IDs before touching filesystem.
	if _, err := Create("app", "../evil;id", "shared"); err == nil {
		t.Fatalf("expected invalid id rejected")
	}

	// Create shared App instance and isolated IDE instance.
	appInst, err := Create("app", "work", "shared")
	if err != nil {
		t.Fatalf("Create app failed: %v", err)
	}
	if appInst.ProfileDir != filepath.Join(home, ".antigravity-profile-app-work") {
		t.Fatalf("unexpected app ProfileDir: %q", appInst.ProfileDir)
	}
	if _, err := os.Stat(filepath.Join(home, ".local", "bin", "antigravity-app-work")); err != nil {
		t.Fatalf("expected app launcher created: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, ".local", "share", "applications", "antigravity-app-work.desktop")); err != nil {
		t.Fatalf("expected app .desktop created: %v", err)
	}

	ideInst, err := Create("ide", "dev2", "isolated")
	if err != nil {
		t.Fatalf("Create ide failed: %v", err)
	}
	if ideInst.ProfileDir != filepath.Join(home, ".antigravity-profile-ide-dev2") {
		t.Fatalf("unexpected ide ProfileDir: %q", ideInst.ProfileDir)
	}

	listed, err := List()
	if err != nil || len(listed) != 2 {
		t.Fatalf("expected 2 listed instances, got %+v (err=%v)", listed, err)
	}

	// Toggle History, Skills, and Accounts modes on app instance "work".
	if err := SetHistoryMode("work", "isolated"); err != nil {
		t.Fatalf("SetHistoryMode isolated failed: %v", err)
	}
	if err := SetSkillsMode("work", "isolated"); err != nil {
		t.Fatalf("SetSkillsMode isolated failed: %v", err)
	}
	if err := SetAccountsMode("work", "isolated"); err != nil {
		t.Fatalf("SetAccountsMode isolated failed: %v", err)
	}
	launcherBytes, err := os.ReadFile(appInst.LauncherPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(launcherBytes), `ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS="1"`) {
		t.Fatalf("expected isolated accounts env in launcher:\n%s", string(launcherBytes))
	}
	if !strings.Contains(string(launcherBytes), `[ ! -t 1 ] && exec >/dev/null`) || !strings.Contains(string(launcherBytes), `[ ! -t 2 ] && exec 2>/dev/null`) {
		t.Fatalf("expected non-tty stdio guard in launcher:\n%s", string(launcherBytes))
	}

	// Switch back to shared modes.
	if err := SetHistoryMode("work", "shared"); err != nil {
		t.Fatalf("SetHistoryMode shared failed: %v", err)
	}
	if err := SetSkillsMode("work", "shared"); err != nil {
		t.Fatalf("SetSkillsMode shared failed: %v", err)
	}
	if err := SetAccountsMode("work", "shared"); err != nil {
		t.Fatalf("SetAccountsMode shared failed: %v", err)
	}

	// Remove instances cleanly (launchers/desktop gone, profile backed up).
	if err := Remove("work"); err != nil {
		t.Fatalf("Remove work failed: %v", err)
	}
	if _, err := os.Stat(appInst.LauncherPath); !os.IsNotExist(err) {
		t.Fatalf("expected launcher removed")
	}
	if _, err := os.Stat(appInst.ProfileDir); !os.IsNotExist(err) {
		t.Fatalf("expected original profile moved to backup")
	}
	baks, _ := filepath.Glob(appInst.ProfileDir + ".removed_bak_*")
	if len(baks) != 1 {
		t.Fatalf("expected backup dir created, got %v", baks)
	}
	if err := Remove("dev2"); err != nil {
		t.Fatalf("Remove dev2 failed: %v", err)
	}
}
