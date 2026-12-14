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

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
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

	// Safe regular file + safe relative symlink inside dest succeed.
	safeArch := filepath.Join(tmp, "safe.tar.gz")
	var safeBuf bytes.Buffer
	sgw := gzip.NewWriter(&safeBuf)
	stw := tar.NewWriter(sgw)
	_ = stw.WriteHeader(&tar.Header{Name: "app/bin/safe.txt", Mode: 0o644, Size: int64(len(content)), Typeflag: tar.TypeReg})
	_, _ = stw.Write(content)
	_ = stw.WriteHeader(&tar.Header{Name: "app/bin/safe-link", Mode: 0o777, Typeflag: tar.TypeSymlink, Linkname: "safe.txt"})
	_ = stw.Close()
	_ = sgw.Close()
	if err := os.WriteFile(safeArch, safeBuf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}

	dest := filepath.Join(tmp, "dest")
	if err := installTarball("ide", archPath, dest, nil); err == nil {
		t.Fatalf("expected installTarball to reject escaping symlink")
	}
	if _, err := os.Lstat(filepath.Join(dest, "bin", "escape-link")); err == nil {
		t.Fatalf("unsafe escaping symlink must NOT be created")
	}

	safeDest := filepath.Join(tmp, "safe-dest")
	if err := installTarball("ide", safeArch, safeDest, nil); err != nil {
		t.Fatalf("installTarball safe archive failed: %v", err)
	}
	if _, err := os.ReadFile(filepath.Join(safeDest, "bin", "safe.txt")); err != nil {
		t.Fatalf("expected safe file extracted: %v", err)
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
	cmd, err := buildWindowsExeCommand(context.Background(), "app", `C:\tmp\App.exe`, `C:\Program Files\Antigravity`)
	if err != nil || cmd == nil {
		t.Fatalf("expected non-nil command, got err=%v", err)
	}
	ideCmd, err := buildWindowsExeCommand(context.Background(), "ide", `C:\tmp\IDE.exe`, `C:\Program Files\Antigravity IDE`)
	if err != nil || ideCmd == nil || !strings.Contains(strings.Join(ideCmd.Args, " "), "/DIR=") {
		t.Fatalf("expected /DIR= argument on IDE installer, got %v (err=%v)", ideCmd, err)
	}
	if _, err := buildWindowsExeCommand(context.Background(), "app", `C:\tmp\App.exe`, "C:\\bad\"dir"); err == nil {
		t.Fatalf("expected quote in destDir to be rejected")
	}
}

func TestTLSDownloadAndInstallPackageEndToEnd(t *testing.T) {
	defer netprobe.EnableTestLoopback()()
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, "cache"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	binBytes := []byte("#!/bin/sh\necho ok\n")
	_ = tw.WriteHeader(&tar.Header{Name: "pkg/Antigravity", Mode: 0o755, Size: int64(len(binBytes)), Typeflag: tar.TypeReg})
	_, _ = tw.Write(binBytes)
	_ = tw.Close()
	_ = gw.Close()
	tgz := buf.Bytes()

	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/pkg.tar.gz" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(tgz)
	}))
	defer tlsSrv.Close()

	rel := &Release{
		Target:   "app",
		Version:  "2.40.0",
		URL:      tlsSrv.URL + "/pkg.tar.gz",
		Filename: "Antigravity-App-2.40.0.tar.gz",
	}
	archPath, err := downloadWithClient(t.Context(), tlsSrv.Client(), rel, true, nil)
	if err != nil {
		t.Fatalf("downloadWithClient TLS failed: %v", err)
	}
	dest := filepath.Join(tmp, "installed-app")
	if err := InstallPackage(t.Context(), "app", archPath, dest, nil); err != nil {
		t.Fatalf("InstallPackage failed: %v", err)
	}
	got, err := os.ReadFile(filepath.Join(dest, "Antigravity"))
	if err != nil || string(got) != string(binBytes) {
		t.Fatalf("unexpected extracted payload: %q (%v)", string(got), err)
	}

	localOnly := &Release{
		Target:   "app",
		Version:  "1.0.0",
		URL:      filepath.Join(tmp, "local.tar.gz"),
		Filename: "Antigravity-App-1.0.0.tar.gz",
		Cached:   true,
	}
	if _, err := downloadWithClient(t.Context(), tlsSrv.Client(), localOnly, true, nil); err == nil || !strings.Contains(err.Error(), "local-only") {
		t.Fatalf("expected clear error for local-only cached entry on force download, got %v", err)
	}
}
