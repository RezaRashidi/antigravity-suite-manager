package safefs

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestExtractRootBlocksKernelEscapes(t *testing.T) {
	base := t.TempDir()
	dest := filepath.Join(base, "root")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	er, err := OpenExtractRoot(dest, 0o755)
	if err != nil {
		t.Fatal(err)
	}
	defer er.Close()

	var budget int64 = 1024
	if _, err := er.WriteStream("nested/ok.txt", bytes.NewReader([]byte("ok")), 0o644, 512, &budget); err != nil {
		t.Fatalf("expected valid root write, got %v", err)
	}
	if _, err := er.WriteStream("../escape.txt", bytes.NewReader([]byte("bad")), 0o644, 512, &budget); err == nil {
		t.Fatalf("expected relative .. write to fail")
	}
	if runtime.GOOS != "windows" {
		if err := er.Symlink("nested/link.txt", "ok.txt"); err != nil {
			t.Fatalf("expected valid relative symlink inside root, got %v", err)
		}
		if err := er.Symlink("esc_link", "../outside"); err == nil {
			t.Fatalf("expected escaping relative symlink creation inside root to fail")
		}
		if err := er.Symlink("abs_link", outside); err == nil {
			t.Fatalf("expected absolute symlink creation inside root to fail")
		}
		if err := os.Symlink(outside, filepath.Join(dest, "esc_dir")); err != nil {
			t.Fatal(err)
		}
		if err := er.MkdirAll("esc_dir/sub", 0o755); err == nil {
			t.Fatalf("expected os.Root to block mkdir through escaping symlink")
		}
		if _, err := er.WriteStream("esc_dir/pwn.txt", bytes.NewReader([]byte("x")), 0o644, 512, &budget); err == nil {
			t.Fatalf("expected os.Root to block write through escaping symlink")
		}
		if err := er.Symlink("esc_dir/sub_link", "ok.txt"); err == nil {
			t.Fatalf("expected Symlink to reject symlinked parent escaping extract root")
		}
		if err := er.Symlink("nested/trimmed_link", "  ok.txt  "); err != nil {
			t.Fatalf("expected trimmed relative symlink inside root to succeed, got %v", err)
		}
		if target, rErr := os.Readlink(filepath.Join(dest, "nested", "trimmed_link")); rErr != nil || target != "ok.txt" {
			t.Fatalf("expected trimmed link target 'ok.txt', got %q (%v)", target, rErr)
		}
	}
	if runtime.GOOS != "windows" {
		if err := EnsureSafeDir(dest, filepath.Join(dest, "esc_dir"), 0o755); err == nil {
			t.Fatalf("expected EnsureSafeDir to reject escaping symlink directory")
		}
	}
	atomicTarget := filepath.Join(base, "atomic.txt")
	if err := WriteFileAtomic(atomicTarget, []byte("hello"), 0o600); err != nil {
		t.Fatalf("WriteFileAtomic failed: %v", err)
	}
	if err := WriteFileAtomic(filepath.Join(atomicTarget, "child.txt"), []byte("bad"), 0o600); err == nil {
		t.Fatalf("expected WriteFileAtomic under non-dir parent to fail")
	}
}
