package sharegw

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMain(m *testing.M) {
	tmp, err := os.MkdirTemp("", "agy-sharegw-test-*")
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

func isolateShareTestEnv(t *testing.T) string {
	t.Helper()
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	return cfgDir
}
