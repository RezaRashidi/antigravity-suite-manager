package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBuildSelfUpdatePatchArgsAreValidRootCommandFlags(t *testing.T) {
	for _, tc := range []struct {
		target string
		dir    string
	}{
		{target: "app", dir: "/tmp/mock-app"},
		{target: "ide", dir: "/tmp/mock-ide"},
		{target: "app", dir: ""},
	} {
		args := buildSelfUpdatePatchArgs(tc.target, tc.dir)
		if len(args) < 2 || args[0] != "patch" || args[1] != tc.target {
			t.Fatalf("expected positional patch target %q, got %#v", tc.target, args)
		}
		root := buildRootCmd()
		if cmd, rem, err := root.Find(args); err != nil || cmd == nil || cmd.Name() != "patch" {
			t.Fatalf("root.Find(%#v) failed: cmd=%v rem=%v err=%v", args, cmd, rem, err)
		} else if err := cmd.ParseFlags(rem); err != nil {
			t.Fatalf("patch.ParseFlags(%#v) failed: %v", rem, err)
		}
	}
}

func TestDetachedSelfUpdateDryRunWritesStatus(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, "cache"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	root := buildRootCmd()
	root.SetArgs([]string{"detached-self-update", "--dry-run"})
	if err := root.Execute(); err != nil {
		t.Fatalf("detached-self-update --dry-run failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(tmp, "cache", "self_update_status.json"))
	if err != nil || len(raw) == 0 {
		t.Fatalf("expected self_update_status.json to be written, err=%v", err)
	}
}

func TestRelaunchTargetFlagsAreValid(t *testing.T) {
	root := buildRootCmd()
	args := []string{"relaunch", "--target", "app", "--dir", "/tmp/mock-app"}
	if cmd, rem, err := root.Find(args); err != nil || cmd == nil || cmd.Name() != "relaunch" {
		t.Fatalf("root.Find(%#v) failed: cmd=%v rem=%v err=%v", args, cmd, rem, err)
	} else if err := cmd.ParseFlags(rem); err != nil {
		t.Fatalf("relaunch.ParseFlags(%#v) failed: %v", rem, err)
	}
}
