package installer

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInstallTarballRejectsSymlinkTraversal(t *testing.T) {
	tmp := t.TempDir()
	archPath := filepath.Join(tmp, "pkg.tar.gz")

	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)

	// Safe regular file inside package root folder
	content := []byte("hello world")
	_ = tw.WriteHeader(&tar.Header{Name: "app/bin/safe.txt", Mode: 0o644, Size: int64(len(content)), Typeflag: tar.TypeReg})
	_, _ = tw.Write(content)

	// Unsafe symlink escaping cleanDest
	_ = tw.WriteHeader(&tar.Header{Name: "app/bin/escape-link", Mode: 0o777, Typeflag: tar.TypeSymlink, Linkname: "../../../etc/passwd"})

	// Safe relative symlink inside dest
	_ = tw.WriteHeader(&tar.Header{Name: "app/bin/safe-link", Mode: 0o777, Typeflag: tar.TypeSymlink, Linkname: "safe.txt"})

	_ = tw.Close()
	_ = gw.Close()
	if err := os.WriteFile(archPath, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	dest := filepath.Join(tmp, "dest")
	if err := installTarball("ide", archPath, dest, nil); err != nil {
		t.Fatalf("installTarball failed: %v", err)
	}
	if _, err := os.ReadFile(filepath.Join(dest, "bin", "safe.txt")); err != nil {
		t.Fatalf("expected safe file extracted: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dest, "bin", "escape-link")); err == nil {
		t.Fatalf("unsafe escaping symlink must NOT be created")
	}
}

func TestDownloadSingleStreamRejectsTruncatedBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1000")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("short"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
	}))
	defer srv.Close()

	tmp := t.TempDir()
	part := filepath.Join(tmp, "part.bin")
	err := downloadSingleStream(context.Background(), srv.Client(), srv.URL, part, nil)
	if err == nil || !strings.Contains(err.Error(), "incomplete") && !strings.Contains(err.Error(), "unexpected EOF") {
		t.Fatalf("expected truncated download error, got %v", err)
	}
}

func TestBuildWindowsExeCommandFormat(t *testing.T) {
	cmd := buildWindowsExeCommand(context.Background(), "app", `C:\tmp\App.exe`, `C:\Program Files\Antigravity`)
	if cmd == nil {
		t.Fatalf("expected non-nil command")
	}
	ideCmd := buildWindowsExeCommand(context.Background(), "ide", `C:\tmp\IDE.exe`, `C:\Program Files\Antigravity IDE`)
	if ideCmd == nil || !strings.Contains(strings.Join(ideCmd.Args, " "), "/DIR=") {
		t.Fatalf("expected /DIR= argument on IDE installer, got %v", ideCmd.Args)
	}
}
