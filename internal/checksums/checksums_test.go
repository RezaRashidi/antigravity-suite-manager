package checksums

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestVerifyAndSyncChecksums(t *testing.T) {
	tmp := t.TempDir()
	outDir := filepath.Join(tmp, "resources", "app", "out")
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mainPath := filepath.Join(outDir, "main.js")
	if err := os.WriteFile(mainPath, []byte("console.log('patched');\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	prodPath := filepath.Join(tmp, "resources", "app", "product.json")
	prod := map[string]any{
		"ideVersion": "2.10.0",
		"checksums": map[string]string{
			"main.js": "stale_invalid_checksum",
		},
	}
	raw, _ := json.Marshal(prod)
	if err := os.WriteFile(prodPath, raw, 0o644); err != nil {
		t.Fatal(err)
	}

	resBefore, err := Verify(tmp)
	if err != nil || len(resBefore) != 1 || resBefore[0].Match {
		t.Fatalf("expected mismatch before sync, got %+v (%v)", resBefore, err)
	}

	updated, total, err := Sync(tmp, false)
	if err != nil || updated != 1 || total != 1 {
		t.Fatalf("expected 1/1 updated, got %d/%d (%v)", updated, total, err)
	}

	resAfter, err := Verify(tmp)
	if err != nil || len(resAfter) != 1 || !resAfter[0].Match {
		t.Fatalf("expected valid checksums after sync, got %+v (%v)", resAfter, err)
	}
	u0, t0, err := Sync(tmp, false)
	if err != nil || u0 != 0 || t0 != 1 {
		t.Fatalf("expected 0/1 already-valid, got %d/%d (%v)", u0, t0, err)
	}
	if sum := FormatSyncSummary(0, 11); sum != "All 11/11 checksums valid (up-to-date)" {
		t.Fatalf("unexpected FormatSyncSummary(0, 11): %q", sum)
	}
}

func TestVerifyAndSyncRejectPathTraversal(t *testing.T) {
	for _, badRel := range []string{"../../../etc/passwd", "/etc/passwd", "../secret.js"} {
		tmp := t.TempDir()
		outDir := filepath.Join(tmp, "resources", "app", "out")
		if err := os.MkdirAll(outDir, 0o755); err != nil {
			t.Fatal(err)
		}
		prodPath := filepath.Join(tmp, "resources", "app", "product.json")
		raw, _ := json.Marshal(map[string]any{
			"ideVersion": "2.10.0",
			"checksums":  map[string]string{badRel: "abc"},
		})
		if err := os.WriteFile(prodPath, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := Verify(tmp); err == nil {
			t.Fatalf("expected Verify to reject unsafe checksum path %q", badRel)
		}
		if _, _, err := Sync(tmp, false); err == nil {
			t.Fatalf("expected Sync to reject unsafe checksum path %q", badRel)
		}
	}
}
