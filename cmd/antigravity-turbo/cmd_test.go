package main

import (
	"testing"
)

func TestBuildRootCmdSubcommands(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", tmp)

	for _, args := range [][]string{
		{"--help"},
		{"version", "--json"},
		{"status", "--json"},
		{"features", "list", "--json"},
		{"backups", "list", "--json"},
		{"accounts", "list", "--json"},
		{"fonts", "list"},
	} {
		root := buildRootCmd()
		root.SetArgs(args)
		if err := root.Execute(); err != nil {
			t.Fatalf("command %v failed: %v", args, err)
		}
	}
}
