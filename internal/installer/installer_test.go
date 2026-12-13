package installer

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

func TestDownloadSegmentedAndSingleFallback(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, "cache"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	// 9MB synthetic binary payload to exercise 4-worker parallel HTTP Range download
	payload := bytes.Repeat([]byte("ANTIGRAVITY-TURBO-STREAM-DATA-0123456789ABCDEF"), 196608)
	wantSum := sha256.Sum256(payload)

	var rangeCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead {
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
			w.WriteHeader(http.StatusOK)
			return
		}
		rng := r.Header.Get("Range")
		if strings.HasPrefix(rng, "bytes=") {
			rangeCalls.Add(1)
			parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
			start, _ := strconv.Atoi(parts[0])
			end, _ := strconv.Atoi(parts[1])
			if start < 0 || end >= len(payload) || start > end {
				http.Error(w, "invalid range", http.StatusRequestedRangeNotSatisfiable)
				return
			}
			slice := payload[start : end+1]
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(payload)))
			w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(slice)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer srv.Close()

	// Write direct proxy_config so test does not pick up any external env proxy
	_ = os.MkdirAll(filepath.Join(tmp, "cfg"), 0o755)
	cfgBytes, _ := json.Marshal(map[string]string{"mode": "direct"})
	_ = os.WriteFile(filepath.Join(tmp, "cfg", "proxy_config.json"), cfgBytes, 0o600)

	rel := &Release{
		Target:   "ide",
		Version:  "9.9.9",
		URL:      srv.URL + "/Antigravity-IDE.exe",
		Filename: "Antigravity-IDE-9.9.9.exe",
	}
	var gotProgress atomic.Bool
	dest, err := Download(t.Context(), rel, true, func(phase string, pct int, msg string) {
		if phase == "download" && pct == 100 {
			gotProgress.Store(true)
		}
	})
	if err != nil {
		t.Fatalf("segmented Download failed: %v", err)
	}
	if rangeCalls.Load() < 2 {
		t.Fatalf("expected multi-worker range requests, got %d", rangeCalls.Load())
	}
	if !gotProgress.Load() {
		t.Fatalf("expected 100%% progress callback")
	}
	raw, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	if sha256.Sum256(raw) != wantSum {
		t.Fatalf("segmented download checksum mismatch")
	}

	// Single-stream fallback when Accept-Ranges is absent
	srvSingle := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(payload)
		}
	}))
	defer srvSingle.Close()

	relSingle := &Release{
		Target:   "app",
		Version:  "9.9.8",
		URL:      srvSingle.URL + "/Antigravity.tar.gz",
		Filename: "Antigravity-App-9.9.8.tar.gz",
	}
	destSingle, err := Download(t.Context(), relSingle, true, nil)
	if err != nil {
		t.Fatalf("single-stream Download failed: %v", err)
	}
	rawSingle, err := os.ReadFile(destSingle)
	if err != nil {
		t.Fatal(err)
	}
	if sha256.Sum256(rawSingle) != wantSum {
		t.Fatalf("single-stream download checksum mismatch")
	}
	if _, err := ResolveTarget(t.Context(), "app", "http://example.com/pkg.tar.gz", "1.0.0"); err == nil {
		t.Fatal("expected ResolveTarget to reject non-HTTPS http:// override URL")
	}
}
