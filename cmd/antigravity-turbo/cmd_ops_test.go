package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestCLIOpsSubcommandsInIsolatedHome(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	errDir := filepath.Join(cfgDir, "logs")
	gemDir := filepath.Join(tmp, ".gemini", "antigravity")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.MkdirAll(errDir, 0o700)
	_ = os.MkdirAll(filepath.Join(gemDir, "conversations"), 0o755)

	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, ".cache", "antigravity"))
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", errDir)
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "1")

	// Seed an error log and a sample App language_server log so logs & logs --ls exercise JSON + tail readers.
	_ = os.WriteFile(filepath.Join(errDir, "errors.jsonl"), []byte(`{"errorId":"ERR-20261213-112233","statusCode":429,"model":"gpt-5","account":"user1@example.com","error":"rate limited"}`+"\n"), 0o600)
	lsDir := filepath.Join(cfgDir, "logs", "20261213")
	_ = os.MkdirAll(lsDir, 0o755)
	_ = os.WriteFile(filepath.Join(lsDir, "language_server.log"), []byte("startup ok\nERR-20261213-112233 handled\n"), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","provider":"google_oauth"}`), 0o600)

	cases := [][]string{
		{"version", "--json"},
		{"status", "--json"},
		{"logs", "--json", "--error-id", "ERR-20261213-112233", "--limit", "5"},
		{"logs", "--ls", "--json", "--target", "app"},
		{"features", "--json"},
		{"fonts", "list"},
		{"keyring", "status", "--json"},
		{"keyring", "list", "--json"},
		{"keyring", "set", "ide", "normal", "--json"},
		{"cloud-sync", "set-remote", "gdrive", "--json"},
		{"cloud-sync", "status", "--json"},
		{"history", "list", "--source", gemDir, "--json"},
		{"backups", "create", "--category", "suite", "--label", "cli-test", "--json"},
		{"backups", "list", "--json"},
		{"accounts", "set-primary", "user1@example.com", "--json"},
		{"accounts", "set-active", "user1@example.com", "--json"},
		{"accounts", "remove", "user1@example.com", "--json"},
		{"detect", "--json"},
		{"usage", "--json"},
		{"models", "list", "--json"},
		{"clean-data", "cache", "--yes", "--json"},
		{"checksums", "--help"},
	}
	if runtime.GOOS != "windows" {
		cases = append(cases, []string{"instances", "list", "--json"})
	}

	for _, args := range cases {
		root := buildRootCmd()
		root.SetArgs(args)
		if err := root.Execute(); err != nil {
			t.Fatalf("command %v failed: %v", args, err)
		}
	}
	if runtime.GOOS == "windows" {
		root := buildRootCmd()
		root.SetArgs([]string{"instances", "list", "--json"})
		if err := root.Execute(); err == nil || !strings.Contains(strings.ToLower(err.Error()), "unsupported") {
			t.Fatalf("expected instances list on windows to fail with unsupported, got %v", err)
		}
	}

	// Verify strict version validation rejects CLI flags and URLs in install / detached-update
	for _, badArgs := range [][]string{
		{"install", "app", "--version", "--flag-injection"},
		{"install", "app", "--version", "https://evil.example.org/app.tar.gz"},
		{"detached-update", "--target", "app", "--version", "--bad"},
		{"checksums", "--verify", "--fix"},
		{"clean-data", "app"},
	} {
		root := buildRootCmd()
		root.SetArgs(badArgs)
		if err := root.Execute(); err == nil {
			t.Fatalf("expected %v to fail validation", badArgs)
		}
	}
}
