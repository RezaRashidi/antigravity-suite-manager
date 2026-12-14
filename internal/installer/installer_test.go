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
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

func TestDownloadSegmentedAndSingleFallback(t *testing.T) {
	defer netprobe.EnableTestLoopback()()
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
	if _, err := ResolveTarget(t.Context(), "app", "https://evil.example.com/pkg.tar.gz", "1.0.0"); err == nil {
		t.Fatal("expected ResolveTarget to reject untrusted HTTPS host")
	}
	relOfficial, err := ResolveTarget(t.Context(), "ide", "https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/stable/2.40.0-abc/linux-x64/Antigravity%20IDE.tar.gz", "2.41.0")
	if err != nil || relOfficial == nil || relOfficial.Version != "2.40.0" {
		t.Fatalf("expected official gvt1 URL accepted, got rel=%+v err=%v", relOfficial, err)
	}
}

func TestResolveTargetDowngradeCacheFallback(t *testing.T) {
	tmp := t.TempDir()
	cacheDir := filepath.Join(tmp, "cache")
	_ = os.MkdirAll(cacheDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", cacheDir)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	// Seed two cached versions strictly older than any upstream release so downgrade behavior is deterministic online or offline.
	ext := ".tar.gz"
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	_ = os.WriteFile(filepath.Join(cacheDir, "Antigravity-App-0.0.2"+ext), []byte("a"), 0o600)
	_ = os.WriteFile(filepath.Join(cacheDir, "Antigravity-App-0.0.1"+ext), []byte("b"), 0o600)
	rel, err := ResolveTarget(t.Context(), "app", "downgrade", "0.0.2")
	if err != nil || rel == nil || rel.Version != "0.0.1" {
		t.Fatalf("expected downgrade from 0.0.2 to resolve 0.0.1, got rel=%+v err=%v", rel, err)
	}
	if _, err := ResolveTarget(t.Context(), "app", "downgrade", "0.0.1"); err == nil {
		t.Fatalf("expected downgrade from oldest 0.0.1 to fail cleanly")
	}
}
