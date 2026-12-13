package safefs

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestValidateSafeSymlinkTargetBlocksChainsAndEscapes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	root := t.TempDir()
	dest := filepath.Join(root, "extract")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(dest, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}

	// Safe intra-root symlink passes.
	subLink := filepath.Join(dest, "d1", "d2", "inside")
	if err := EnsureSafeDir(dest, filepath.Dir(subLink), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := ValidateSafeSymlinkTarget(dest, subLink, "../ok"); err != nil {
		t.Fatalf("expected valid intra-root symlink, got %v", err)
	}

	// Single-hop escape rejected.
	if err := ValidateSafeSymlinkTarget(dest, subLink, "../../../outside"); err == nil {
		t.Fatalf("expected escape rejection for ../../../outside")
	}

	// Multi-hop symlink chain: d1/d2/jump -> ../.. (resolves to dest), then d1/d2/jump/bad -> ../outside escapes dest!
	jump := filepath.Join(dest, "d1", "d2", "jump")
	if err := ValidateSafeSymlinkTarget(dest, jump, "../.."); err != nil {
		t.Fatalf("expected d1/d2/jump -> ../.. inside dest to succeed, got %v", err)
	}
	if err := os.Symlink("../..", jump); err != nil {
		t.Fatal(err)
	}
	chainTarget := filepath.Join(jump, "bad")
	if err := ValidateSafeSymlinkTarget(dest, chainTarget, "../outside"); err == nil {
		t.Fatalf("expected multi-hop symlink chain escape to be rejected")
	}
	// EnsureSafeDir must also reject creating directories through pre-existing escaping symlinks.
	escLink := filepath.Join(dest, "esc")
	if err := os.Symlink(outside, escLink); err != nil {
		t.Fatal(err)
	}
	if err := EnsureSafeDir(dest, filepath.Join(escLink, "sub"), 0o755); err == nil {
		t.Fatalf("expected EnsureSafeDir to reject escaping symlink parent")
	}
}

func TestWriteStreamAtomicEnforcesBoundsAndMasksPerms(t *testing.T) {
	root := t.TempDir()
	dst := filepath.Join(root, "out.bin")
	if err := os.WriteFile(dst, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}

	budget := int64(20)
	n, err := WriteStreamAtomic(dst, bytes.NewReader([]byte("hello world")), 0o4755, 100, &budget)
	if err != nil {
		t.Fatalf("unexpected WriteStreamAtomic error: %v", err)
	}
	if n != 11 || budget != 9 {
		t.Fatalf("unexpected count/budget: n=%d budget=%d", n, budget)
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(dst)
		if st.Mode()&os.ModeSetuid != 0 || st.Mode().Perm() != 0o755 {
			t.Fatalf("expected setuid stripped and perm 0755, got %v", st.Mode())
		}
	}

	// Exceeding remaining aggregate budget must return an explicit error instead of silent truncation.
	dst2 := filepath.Join(root, "over.bin")
	if _, err := WriteStreamAtomic(dst2, strings.NewReader("0123456789abcdef"), 0o600, 100, &budget); err == nil {
		t.Fatalf("expected aggregate byte budget error")
	}
	if _, statErr := os.Stat(dst2); !os.IsNotExist(statErr) {
		t.Fatalf("expected failed atomic write not to create target file")
	}
}
