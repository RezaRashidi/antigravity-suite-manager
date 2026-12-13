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

func TestExtractRejectsEscapingSymlink(t *testing.T) {
	tmp := t.TempDir()
	evilPath := filepath.Join(tmp, "evil.asar")
	hdrJSON := []byte(`{"files":{"escape":{"link":"../../etc/passwd"}}}`)
	pad := (4 - len(hdrJSON)%4) % 4
	hdrPadded := append(hdrJSON, make([]byte, pad)...)
	// ASAR 16-byte pickle header: uint32(4), uint32(jsonPadded+8), uint32(jsonPadded+4), uint32(jsonLen)
	buf := make([]byte, 16+len(hdrPadded))
	buf[0] = 4
	objSize := uint32(len(hdrPadded) + 8)
	buf[4], buf[5], buf[6], buf[7] = byte(objSize), byte(objSize>>8), byte(objSize>>16), byte(objSize>>24)
	strFieldSize := uint32(len(hdrPadded) + 4)
	buf[8], buf[9], buf[10], buf[11] = byte(strFieldSize), byte(strFieldSize>>8), byte(strFieldSize>>16), byte(strFieldSize>>24)
	jLen := uint32(len(hdrJSON))
	buf[12], buf[13], buf[14], buf[15] = byte(jLen), byte(jLen>>8), byte(jLen>>16), byte(jLen>>24)
	copy(buf[16:], hdrPadded)
	if err := os.WriteFile(evilPath, buf, 0o600); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(tmp, "out")
	if _, err := Extract(evilPath, dest); err == nil {
		t.Fatalf("expected Extract to reject escaping symlink target")
	}
}
