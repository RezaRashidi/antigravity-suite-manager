package accounts

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMain(m *testing.M) {
	tmp, err := os.MkdirTemp("", "agy-accounts-test-*")
	if err != nil {
		os.Exit(1)
	}
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.Setenv("ANTIGRAVITY_TEST", "1")
	_ = os.Setenv("HOME", tmp)
	_ = os.Setenv("REAL_HOME", tmp)
	_ = os.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	_ = os.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	_ = os.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, ".cache", "antigravity-suite"))

	code := m.Run()
	_ = os.RemoveAll(tmp)
	os.Exit(code)
}
