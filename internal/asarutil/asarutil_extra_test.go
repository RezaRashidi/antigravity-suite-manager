package asarutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadFileUnpackedSiblingAndMissing(t *testing.T) {
	tmp := t.TempDir()
	src := filepath.Join(tmp, "src")
	_ = os.MkdirAll(filepath.Join(src, "bin"), 0o755)
	_ = os.WriteFile(filepath.Join(src, "package.json"), []byte(`{"name":"demo"}`), 0o644)
	_ = os.WriteFile(filepath.Join(src, "bin", "helper.txt"), []byte("unpacked-body"), 0o644)

	asarPath := filepath.Join(tmp, "app.asar")
	if err := Pack(asarPath, src, map[string]bool{"bin/helper.txt": true}); err != nil {
		t.Fatalf("Pack failed: %v", err)
	}

	got, err := ReadFile(asarPath, "bin/helper.txt")
	if err != nil || string(got) != "unpacked-body" {
		t.Fatalf("ReadFile unpacked failed: %q (%v)", string(got), err)
	}
	if _, err := ReadFile(asarPath, "no-such-file.txt"); err == nil {
		t.Fatalf("expected error for missing file")
	}
	if _, err := ReadFile(asarPath, "bin"); err == nil {
		t.Fatalf("expected error reading directory entry")
	}
}
