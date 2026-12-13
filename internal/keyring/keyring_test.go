package keyring

import (
	"os"
	"path/filepath"
	"testing"
)

func TestKeyringConfigRoundTripAndModes(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "")

	def := LoadConfig()
	if def.App1 != "normal" || def.App2 != "normal" || def.IDE != "normal" {
		t.Fatalf("expected default normal modes, got %+v", def)
	}
	cfg, err := SetMode("app1", "gnome")
	if err != nil {
		t.Fatalf("SetMode app1 gnome failed: %v", err)
	}
	if cfg.App1 != "gnome" || cfg.App2 != "normal" {
		t.Fatalf("unexpected SetMode result: %+v", cfg)
	}
	if _, err := SetMode("all", "invalid"); err == nil {
		t.Fatalf("expected error on invalid mode")
	}
	if _, err := SetMode("unknown", "gnome"); err == nil {
		t.Fatalf("expected error on invalid target")
	}
	if _, err := SetMode("all", "normal"); err != nil {
		t.Fatalf("SetMode all normal failed: %v", err)
	}
	marker := filepath.Join(tmp, ".gemini", "cache", "antigravity-keyring-unavailable")
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("expected unavailable marker when mode set to normal: %v", err)
	}
	st := Inspect()
	if st.Available {
		t.Fatalf("expected DBus unavailable when DBUS_SESSION_BUS_ADDRESS is unset")
	}
	if tok := GetToken(); tok != "" {
		t.Fatalf("expected empty token without session bus, got %q", tok)
	}
	if _, err := SetMode("all", "gnome"); err != nil {
		t.Fatalf("SetMode all gnome failed: %v", err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("expected unavailable marker removed when mode switched back to gnome")
	}
	// Verify malformed keyring.conf lines safely default without panic
	_ = os.WriteFile(configPath(), []byte("# comment\nBADLINE\nKEYRING_MODE_IDE=GNOME\n"), 0o600)
	reloaded := LoadConfig()
	if reloaded.IDE != "gnome" || reloaded.App1 != "normal" {
		t.Fatalf("unexpected reloaded keyring.conf: %+v", reloaded)
	}
}
