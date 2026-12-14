package updater

import (
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func testExecutableBytes() []byte {
	if runtime.GOOS == "windows" {
		return []byte("MZ\x90\x00test-daemon-pe")
	}
	if runtime.GOOS == "darwin" {
		return []byte("\xcf\xfa\xed\xfe-test-daemon-macho")
	}
	return []byte("\x7fELFtest-daemon-elf")
}

func TestExtractDaemonGzToDirAndFastPathStamp(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	dir := t.TempDir()

	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	rawExe := testExecutableBytes()
	if _, err := zw.Write(rawExe); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	dst, err := extractDaemonGzToDir(buf.Bytes(), dir)
	if err != nil {
		t.Fatalf("extractDaemonGzToDir failed: %v", err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || !bytes.Equal(got, rawExe) {
		t.Fatalf("extracted daemon mismatch: got=%x err=%v", got, err)
	}
	if st, err := os.Stat(filepath.Join(dir, ".antigravity-daemon.sha256")); err != nil || st.Size() < 64 {
		t.Fatalf("expected sha256 stamp file, err=%v", err)
	}

	// Modify file mtime and verify fast-path preserves it without rewriting when SHA-256 stamp matches.
	sentinel := append([]byte(nil), rawExe...)
	sentinel = append(sentinel, []byte("-fastpath")...)
	if err := os.WriteFile(dst, sentinel, 0o755); err != nil {
		t.Fatal(err)
	}
	dst2, err := extractDaemonGzToDir(buf.Bytes(), dir)
	if err != nil || dst2 != dst {
		t.Fatalf("second extract failed: dst2=%q err=%v", dst2, err)
	}
	got2, _ := os.ReadFile(dst)
	if !bytes.Equal(got2, sentinel) {
		t.Fatalf("expected stamp fast-path to skip rewrite when valid magic + matching hash exist")
	}

	// Corrupt magic header must fail closed.
	var badBuf bytes.Buffer
	bzw := gzip.NewWriter(&badBuf)
	_, _ = bzw.Write([]byte("NOT_AN_EXECUTABLE"))
	_ = bzw.Close()
	if _, err := extractDaemonGzToDir(badBuf.Bytes(), t.TempDir()); err == nil {
		t.Fatalf("expected invalid executable magic to be rejected")
	}
}
