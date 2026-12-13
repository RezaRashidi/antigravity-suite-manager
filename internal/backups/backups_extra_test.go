package backups

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
)

func TestRestoreZipSkipsTraversalAndSymlinks(t *testing.T) {
	tmp := t.TempDir()
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(homeDir, 0o755)
	t.Setenv("REAL_HOME", homeDir)
	t.Setenv("HOME", homeDir)

	zipPath := filepath.Join(tmp, "backup.zip")
	f, err := os.Create(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)

	// 1. Traversal entry must be skipped
	if w, err := zw.Create("../evil-escape.txt"); err != nil {
		t.Fatal(err)
	} else if _, err := w.Write([]byte("pwned")); err != nil {
		t.Fatal(err)
	}
	// 2. Symlink entry must be skipped
	hdr := &zip.FileHeader{Name: ".config/antigravity/evil-link"}
	hdr.SetMode(os.ModeSymlink | 0o777)
	if w, err := zw.CreateHeader(hdr); err != nil {
		t.Fatal(err)
	} else if _, err := w.Write([]byte("/etc/passwd")); err != nil {
		t.Fatal(err)
	}
	// 3. Valid regular entry must be restored
	if w, err := zw.Create(".config/antigravity/safe.json"); err != nil {
		t.Fatal(err)
	} else if _, err := w.Write([]byte(`{"ok":true}`)); err != nil {
		t.Fatal(err)
	}

	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	cnt, err := Restore(zipPath)
	if err != nil {
		t.Fatalf("Restore zip failed: %v", err)
	}
	if cnt != 1 {
		t.Fatalf("expected 1 restored file, got %d", cnt)
	}
	got, err := os.ReadFile(filepath.Join(homeDir, ".config", "antigravity", "safe.json"))
	if err != nil || string(got) != `{"ok":true}` {
		t.Fatalf("safe.json mismatch: %q (%v)", string(got), err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "evil-escape.txt")); err == nil {
		t.Fatalf("traversal file should never exist")
	}
	if _, err := os.Lstat(filepath.Join(homeDir, ".config", "antigravity", "evil-link")); err == nil {
		t.Fatalf("symlink entry should never be restored")
	}
}

func TestRestoreTarGzSkipsSymlinksAndTraversal(t *testing.T) {
	tmp := t.TempDir()
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(homeDir, 0o755)
	t.Setenv("REAL_HOME", homeDir)
	t.Setenv("HOME", homeDir)

	tgzPath := filepath.Join(tmp, "backup.tar.gz")
	f, err := os.Create(tgzPath)
	if err != nil {
		t.Fatal(err)
	}
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)

	// 1. Symlink entry
	_ = tw.WriteHeader(&tar.Header{
		Name:     ".gemini/evil-sym",
		Mode:     0o777,
		Typeflag: tar.TypeSymlink,
		Linkname: "/etc/passwd",
	})
	// 2. Traversal file
	travBody := []byte("bad")
	_ = tw.WriteHeader(&tar.Header{
		Name:     "../../outside.txt",
		Mode:     0o644,
		Size:     int64(len(travBody)),
		Typeflag: tar.TypeReg,
	})
	_, _ = tw.Write(travBody)
	// 3. Valid regular file
	safeBody := []byte("hello")
	_ = tw.WriteHeader(&tar.Header{
		Name:     ".gemini/safe.txt",
		Mode:     0o600,
		Size:     int64(len(safeBody)),
		Typeflag: tar.TypeReg,
	})
	_, _ = tw.Write(safeBody)

	_ = tw.Close()
	_ = gw.Close()
	_ = f.Close()

	cnt, err := Restore(tgzPath)
	if err != nil {
		t.Fatalf("Restore tar.gz failed: %v", err)
	}
	if cnt != 1 {
		t.Fatalf("expected 1 restored file, got %d", cnt)
	}
	if _, err := os.Lstat(filepath.Join(homeDir, ".gemini", "evil-sym")); err == nil {
		t.Fatalf("symlink must not be restored")
	}
	if _, err := os.Stat(filepath.Join(tmp, "outside.txt")); err == nil {
		t.Fatalf("traversal target must not exist")
	}
	if got, err := os.ReadFile(filepath.Join(homeDir, ".gemini", "safe.txt")); err != nil || string(got) != "hello" {
		t.Fatalf("safe.txt mismatch: %q (%v)", string(got), err)
	}
}

func TestCleanCacheRemovesTempInstallerArchives(t *testing.T) {
	tmp := t.TempDir()
	homeDir := filepath.Join(tmp, "home")
	_ = os.MkdirAll(homeDir, 0o755)
	t.Setenv("REAL_HOME", homeDir)
	t.Setenv("HOME", homeDir)
	t.Setenv("TMPDIR", tmp)

	tempCache := filepath.Join(os.TempDir(), "antigravity-cache")
	_ = os.MkdirAll(tempCache, 0o755)
	_ = os.WriteFile(filepath.Join(tempCache, "app.tar.gz"), []byte("a"), 0o644)
	_ = os.WriteFile(filepath.Join(tempCache, "win.exe"), []byte("b"), 0o644)
	_ = os.WriteFile(filepath.Join(tempCache, "keep.txt"), []byte("c"), 0o644)

	removed, err := CleanCache()
	if err != nil {
		t.Fatalf("CleanCache failed: %v", err)
	}
	if removed != 2 {
		t.Fatalf("expected 2 removed archives, got %d", removed)
	}
	if _, err := os.Stat(filepath.Join(tempCache, "keep.txt")); err != nil {
		t.Fatalf("non-archive keep.txt should be preserved: %v", err)
	}
}
