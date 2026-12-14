package gateway

import (
	"archive/zip"
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDevUIStreamAndDiskCacheZeroHeapRetention(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	binPath := filepath.Join(t.TempDir(), "fake_language_server")
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	fIdx, _ := zw.Create("index.html")
	_, _ = fIdx.Write([]byte("<html><body>Streamed DevUI</body></html>"))
	fCSS, _ := zw.Create("assets/style.css")
	_, _ = fCSS.Write([]byte("body{color:black;}"))
	fMain, _ := zw.Create("main.js")
	_, _ = fMain.Write([]byte(`function hydrate(b,c){b.costSummary!==void 0&&(c.costSummary=b.costSummary);return c;}`))
	_ = zw.Close()
	if err := os.WriteFile(binPath, append(bytes.Repeat([]byte{0x90}, 2048), zipBuf.Bytes()...), 0o644); err != nil {
		t.Fatal(err)
	}

	d := NewDaemonServer(DaemonOptions{AdminOps: mockTestAdminOps{}})
	h := d.Handler()
	tok := d.SessionToken()

	// 1. Static assets stream directly without caching in RAM
	for _, tc := range []struct {
		path, want string
	}{
		{"/devui/index.html?bin=" + binPath, "Streamed DevUI"},
		{"/devui/assets/style.css?bin=" + binPath, "body{color:black;}"},
	} {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999"+tc.path, nil)
		req.Header.Set("X-Agy-Session-Token", tok)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), tc.want) {
			t.Fatalf("GET %s failed (%d): %s", tc.path, rec.Code, rec.Body.String())
		}
	}

	// 2. main.js patches and caches on disk, leaving zero raw/patched copies in DevUIService
	reqMain := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/devui/main.js?bin="+binPath, nil)
	reqMain.Header.Set("X-Agy-Session-Token", tok)
	recMain := httptest.NewRecorder()
	h.ServeHTTP(recMain, reqMain)
	if recMain.Code != http.StatusOK || !strings.Contains(recMain.Body.String(), "costRepricerFactory") {
		t.Fatalf("GET /devui/main.js failed (%d)", recMain.Code)
	}
	if len(d.devUI.rawMainJS) != 0 {
		t.Fatalf("expected rawMainJS not retained in RAM, got %d bytes", len(d.devUI.rawMainJS))
	}
	cacheFiles, _ := filepath.Glob(filepath.Join(os.Getenv("ANTIGRAVITY_CACHE_DIR"), "devui_main_*.js"))
	if len(cacheFiles) != 1 {
		t.Fatalf("expected 1 disk-cached devui_main_*.js file, got %v", cacheFiles)
	}

	// 3. Updating experiments.json invalidates hash & cleans old disk cache file
	_ = os.MkdirAll(os.Getenv("ANTIGRAVITY_CONFIG_DIR"), 0o700)
	_ = os.WriteFile(filepath.Join(os.Getenv("ANTIGRAVITY_CONFIG_DIR"), "experiments.json"), []byte(`{"flags":{"enable-cost-accumulator":false}}`), 0o600)
	invalidateExperimentsConfigCache()

	reqMain2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/devui/main.js?bin="+binPath, nil)
	reqMain2.Header.Set("X-Agy-Session-Token", tok)
	recMain2 := httptest.NewRecorder()
	h.ServeHTTP(recMain2, reqMain2)
	if recMain2.Code != http.StatusOK || strings.Contains(recMain2.Body.String(), "function costRepricerFactory") {
		t.Fatalf("expected regenerated main.js after experiments change without costRepricerFactory")
	}
	cacheFiles2, _ := filepath.Glob(filepath.Join(os.Getenv("ANTIGRAVITY_CACHE_DIR"), "devui_main_*.js"))
	if len(cacheFiles2) != 1 || cacheFiles2[0] == cacheFiles[0] {
		t.Fatalf("expected old cache cleaned and replaced with new hash file, old=%v new=%v", cacheFiles, cacheFiles2)
	}
}
