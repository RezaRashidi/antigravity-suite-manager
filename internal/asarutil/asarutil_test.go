package asarutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPackExtractRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	src := filepath.Join(tmp, "src")
	if err := os.MkdirAll(filepath.Join(src, "dist"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "package.json"), []byte(`{"name":"demo","version":"2.39.0","main":"dist/main.js"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "dist", "main.js"), []byte(`console.log("ok");`), 0o644); err != nil {
		t.Fatal(err)
	}

	asarPath := filepath.Join(tmp, "app.asar")
	if err := Pack(asarPath, src, map[string]bool{}); err != nil {
		t.Fatalf("Pack failed: %v", err)
	}

	got, err := ReadFile(asarPath, "package.json")
	if err != nil || string(got) == "" {
		t.Fatalf("ReadFile failed: %v", err)
	}

	outDir := filepath.Join(tmp, "extracted")
	if _, err := Extract(asarPath, outDir); err != nil {
		t.Fatalf("Extract failed: %v", err)
	}
	mainBytes, err := os.ReadFile(filepath.Join(outDir, "dist", "main.js"))
	if err != nil || string(mainBytes) != `console.log("ok");` {
		t.Fatalf("unexpected extracted main.js: %q (%v)", string(mainBytes), err)
	}
}
