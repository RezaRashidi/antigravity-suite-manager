package updater

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func TestDefaultTurboExecutableAndAtomicInstallCopy(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("LOCALAPPDATA", filepath.Join(tmp, "AppData", "Local"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))

	wantPath := paths.DefaultTurboExecutablePath()
	if runtime.GOOS == "windows" {
		if !strings.HasSuffix(strings.ToLower(wantPath), filepath.Join("programs", "antigravity turbo", "antigravity-turbo.exe")) {
			t.Fatalf("unexpected Windows default turbo path: %q", wantPath)
		}
	} else {
		if wantPath != filepath.Join(tmp, ".local", "bin", "antigravity-turbo") {
			t.Fatalf("unexpected Unix default turbo path: %q", wantPath)
		}
	}

	src := filepath.Join(tmp, "Downloads", "antigravity-turbo")
	dst := wantPath
	if err := os.MkdirAll(filepath.Dir(src), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, []byte("turbo-binary-bytes-v1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := copyFileAtomic(src, dst); err != nil {
		t.Fatalf("copyFileAtomic failed: %v", err)
	}
	if !filesEqualFast(src, dst) {
		t.Fatalf("expected installed target binary to equal source")
	}

	t.Setenv("ANTIGRAVITY_TEST", "1")
	p, fresh := EnsureSelfInstalled("", "")
	if p != "" || fresh {
		t.Fatalf("expected EnsureSelfInstalled to no-op cleanly under ANTIGRAVITY_TEST=1")
	}
}
