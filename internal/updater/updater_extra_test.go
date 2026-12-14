package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

func TestFilesEqualFastAndRemoteFetchAndApplyGuard(t *testing.T) {
	defer netprobe.EnableTestLoopback()()
	tmp := t.TempDir()
	f1 := filepath.Join(tmp, "a.bin")
	f2 := filepath.Join(tmp, "b.bin")
	f3 := filepath.Join(tmp, "c.bin")

	buf1 := make([]byte, 80*1024)
	buf1[40000] = 'X'
	buf2 := make([]byte, 80*1024)
	buf2[40000] = 'X'
	buf3 := make([]byte, 80*1024)
	buf3[40000] = 'Y'

	_ = os.WriteFile(f1, buf1, 0o644)
	_ = os.WriteFile(f2, buf2, 0o644)
	_ = os.WriteFile(f3, buf3, 0o644)

	if !filesEqualFast(f1, f2) {
		t.Fatalf("identical 80KB files should compare equal")
	}
	if filesEqualFast(f1, f3) {
		t.Fatalf("differing 80KB files must compare unequal")
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/VERSION" {
			_, _ = w.Write([]byte("v9.8.7\n"))
			return
		}
		_, _ = w.Write([]byte(`{"patches":{"selector":{"label":"Selector","version":"1.2.3","targets":["app"]}}}`))
	}))
	defer srv.Close()

	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_REMOTE_VERSION_URL", srv.URL+"/VERSION")
	t.Setenv("ANTIGRAVITY_PATCH_REGISTRY_URL", srv.URL+"/patch_versions.json")

	v, err := FetchRemoteSuiteVersion(context.Background())
	if err != nil || v != "9.8.7" {
		t.Fatalf("FetchRemoteSuiteVersion mismatch: %q (%v)", v, err)
	}
	reg, err := FetchRemotePatchRegistry(context.Background())
	if err != nil || reg["selector"].Version != "1.2.3" {
		t.Fatalf("FetchRemotePatchRegistry mismatch: %+v (%v)", reg, err)
	}
	if err := replaceExeFile(f1, filepath.Join(tmp, "out.exe")); err != nil {
		t.Fatalf("replaceExeFile failed: %v", err)
	}

	if got := formatDownloadBytes(512); got != "512 B" {
		t.Fatalf("formatDownloadBytes(512) = %q", got)
	}
	if got := formatDownloadBytes(2048); got != "2 KB" {
		t.Fatalf("formatDownloadBytes(2048) = %q", got)
	}
	if got := formatDownloadBytes(3 * 1024 * 1024); got != "3.0 MB" {
		t.Fatalf("formatDownloadBytes(3MB) = %q", got)
	}
	if !isVersionGreater("2.10.0", "2.9.9") || isVersionGreater("2.9.0", "2.9.0") || isVersionGreater("", "1.0.0") {
		t.Fatal("isVersionGreater mismatch")
	}

	badBin := filepath.Join(tmp, "bad.bin")
	_ = os.WriteFile(badBin, []byte("not-an-exec"), 0o644)
	if err := verifyExecutableMagic(badBin); err == nil {
		t.Fatal("expected verifyExecutableMagic failure on invalid bytes")
	}
	if runtime.GOOS == "linux" {
		elfBin := filepath.Join(tmp, "ok.elf")
		_ = os.WriteFile(elfBin, []byte{0x7f, 'E', 'L', 'F', 0x02}, 0o644)
		if err := verifyExecutableMagic(elfBin); err != nil {
			t.Fatalf("expected valid ELF header to pass, got %v", err)
		}
	} else if runtime.GOOS == "windows" {
		peBin := filepath.Join(tmp, "ok.exe")
		_ = os.WriteFile(peBin, []byte{'M', 'Z', 0x90, 0x00}, 0o644)
		if err := verifyExecutableMagic(peBin); err != nil {
			t.Fatalf("expected valid PE header to pass, got %v", err)
		}
	}

	payload := make([]byte, 300*1024)
	magic := []byte{0x7f, 'E', 'L', 'F', 'P', 'A', 'Y', 'L', 'O', 'A', 'D'}
	assetName := "antigravity-turbo-linux-amd64"
	if runtime.GOOS == "windows" {
		magic = []byte{'M', 'Z', 'P', 'E', 'P', 'A', 'Y', 'L', 'O', 'A', 'D'}
		assetName = "antigravity-turbo-windows-amd64.exe"
	}
	copy(payload, magic)
	sumBytes := sha256.Sum256(payload)
	wantHex := hex.EncodeToString(sumBytes[:])
	dlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rel/checksums.txt":
			_, _ = w.Write([]byte(wantHex + "  " + assetName + "\n"))
		case "/rel/" + assetName:
			_, _ = w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer dlSrv.Close()

	if got := fetchReleaseSHA256(context.Background(), dlSrv.Client(), dlSrv.URL+"/rel/"+assetName, assetName); got != wantHex {
		t.Fatalf("fetchReleaseSHA256 mismatch: got %q want %q", got, wantHex)
	}
	if got := fetchReleaseSHA256(context.Background(), dlSrv.Client(), "badurl", ""); got != "" {
		t.Fatalf("expected empty sha256 for invalid URL, got %q", got)
	}

	dlDst := filepath.Join(tmp, "downloaded.bin")
	if err := downloadRawBinaryWithProgress(context.Background(), dlSrv.URL+"/rel/"+assetName, assetName, int64(len(payload)), "9.9.9", dlDst, nil); err != nil {
		t.Fatalf("downloadRawBinaryWithProgress failed: %v", err)
	}
	if err := verifyFileSHA256(dlDst, wantHex); err != nil {
		t.Fatalf("verifyFileSHA256 expected ok: %v", err)
	}
	if err := verifyFileSHA256(dlDst, "0000000000000000000000000000000000000000000000000000000000000000"); err == nil {
		t.Fatal("expected verifyFileSHA256 mismatch error")
	}

	fakeRepo := filepath.Join(tmp, "repo")
	_ = os.MkdirAll(filepath.Join(fakeRepo, "cmd", "antigravity-turbo"), 0o755)
	t.Setenv("ANTIGRAVITY_SUITE_DIR", fakeRepo)
	if found := FindSuiteRepoDir(); found != fakeRepo {
		t.Fatalf("FindSuiteRepoDir = %q, want %q", found, fakeRepo)
	}
	if cleaned := CleanExecutablePath(filepath.Join(tmp, "dir", "..", "bin")); filepath.Base(cleaned) != "bin" {
		t.Fatalf("CleanExecutablePath unexpected: %q", cleaned)
	}

	// SHA256SUMS.txt must be preferred over checksums.txt and missing checksum must fail-closed.
	sumsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sums/SHA256SUMS.txt":
			_, _ = w.Write([]byte(wantHex + "  " + assetName + "\n"))
		case "/sums/" + assetName, "/none/" + assetName:
			_, _ = w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer sumsSrv.Close()

	if got := fetchReleaseSHA256(context.Background(), sumsSrv.Client(), sumsSrv.URL+"/sums/"+assetName, assetName); got != wantHex {
		t.Fatalf("expected SHA256SUMS.txt match %q, got %q", wantHex, got)
	}
	if err := verifyFileSHA256(dlDst, ""); err == nil {
		t.Fatal("expected fail-closed error when wantHex is empty")
	}
	if err := downloadRawBinaryWithProgress(context.Background(), sumsSrv.URL+"/none/"+assetName, assetName, int64(len(payload)), "9.9.9", filepath.Join(tmp, "none.bin"), nil); err == nil {
		t.Fatal("expected fail-closed error when neither SHA256SUMS.txt nor checksums.txt exists")
	}
	if err := validateUpdateFetchURL(context.Background(), "http://example.com/SHA256SUMS.txt"); err == nil {
		t.Fatal("expected non-loopback http:// URL to be rejected")
	}

	// TLS redirect + auth header stripping + HTTPS->HTTP downgrade guard
	t.Setenv("GITHUB_TOKEN", "ghp_secret_test_token")
	cdnSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gotAuth := r.Header.Get("Authorization"); gotAuth != "" {
			t.Errorf("Authorization header leaked across host redirect: %q", gotAuth)
		}
		if r.URL.Path == "/cdn/SHA256SUMS.txt" {
			_, _ = w.Write([]byte(wantHex + "  " + assetName + "\n"))
			return
		}
		if r.URL.Path == "/cdn/"+assetName {
			_, _ = w.Write(payload)
			return
		}
		http.NotFound(w, r)
	}))
	defer cdnSrv.Close()

	var redirSrv *httptest.Server
	redirSrv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rel/SHA256SUMS.txt":
			_, _ = w.Write([]byte(wantHex + "  " + assetName + "\n"))
		case "/rel/" + assetName:
			http.Redirect(w, r, cdnSrv.URL+"/cdn/"+assetName, http.StatusFound)
		case "/rel/downgrade":
			http.Redirect(w, r, "http://127.0.0.1:9999/evil", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer redirSrv.Close()

	tlsCl := redirSrv.Client()
	// Clone TLS client pooling both local test certs via CDN's transport or wrap redir->same server for TLS download:
	sameTLSDst := filepath.Join(tmp, "tls-same.bin")
	if err := downloadRawBinaryWithClient(context.Background(), cdnSrv.Client(), cdnSrv.URL+"/cdn/"+assetName, assetName, int64(len(payload)), "9.9.9", sameTLSDst, nil); err != nil {
		t.Fatalf("downloadRawBinaryWithClient TLS failed: %v", err)
	}
	// Verify CheckRedirect strips Authorization across host redirects and blocks HTTPS -> HTTP downgrade
	downReq, _ := http.NewRequest(http.MethodGet, "http://127.0.0.1:9999/evil", nil)
	originReq, _ := http.NewRequest(http.MethodGet, redirSrv.URL+"/rel/"+assetName, nil)
	if err := checkDownloadRedirect(downReq, []*http.Request{originReq}); err == nil {
		t.Fatal("expected HTTPS -> HTTP redirect downgrade to fail closed")
	}
	crossReq, _ := http.NewRequest(http.MethodGet, cdnSrv.URL+"/cdn/"+assetName, nil)
	crossReq.Header.Set("Authorization", "Bearer leaked")
	if err := checkDownloadRedirect(crossReq, []*http.Request{originReq}); err != nil {
		t.Fatalf("expected valid cross-host HTTPS redirect allowed, got %v", err)
	}
	if crossReq.Header.Get("Authorization") != "" {
		t.Fatalf("expected Authorization header stripped across redirect, still had %q", crossReq.Header.Get("Authorization"))
	}
	_ = tlsCl
}

func TestUpdaterHostAllowlistHeaderStripAndSizeLimit(t *testing.T) {
	if err := validateUpdateFetchURL(context.Background(), "https://evil.example.com/release.bin"); err == nil {
		t.Fatal("expected non-GitHub HTTPS host to be rejected")
	}
	if err := validateUpdateFetchURL(context.Background(), "https://github.com/RezaRashidi/antigravity-suite-manager/releases"); err != nil {
		// Note: DNS lookup might fail in offline test environments; only assert allowlist rejection for non-GitHub hosts.
		if err.Error() == `refusing non-GitHub update host "github.com"` {
			t.Fatalf("github.com must be in allowlist: %v", err)
		}
	}

	defer netprobe.EnableTestLoopback()()
	originReq, _ := http.NewRequest(http.MethodGet, "https://github.com/org/repo/releases/download/v1.0.0/bin", nil)
	crossReq, _ := http.NewRequest(http.MethodGet, "https://127.0.0.1:4443/cdn/bin", nil)
	crossReq.Header.Set("Authorization", "Bearer secret")
	crossReq.Header.Set("Proxy-Authorization", "Basic secret")
	crossReq.Header.Set("X-Agy-Session-Token", "tok-secret")
	crossReq.Header.Set("Cookie", "sid=abc")
	if err := checkDownloadRedirect(crossReq, []*http.Request{originReq}); err != nil {
		t.Fatalf("unexpected redirect check error: %v", err)
	}
	for _, hdr := range []string{"Authorization", "Proxy-Authorization", "X-Agy-Session-Token", "Cookie"} {
		if got := crossReq.Header.Get(hdr); got != "" {
			t.Fatalf("expected %s stripped on redirect, got %q", hdr, got)
		}
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/rel/SHA256SUMS.txt":
			_, _ = w.Write([]byte("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  big.bin\n"))
		case "/rel/big.bin":
			w.Header().Set("Content-Length", "9999999999")
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	err := downloadRawBinaryWithClient(context.Background(), srv.Client(), srv.URL+"/rel/big.bin", "big.bin", 9999999999, "9.9.9", filepath.Join(t.TempDir(), "out.bin"), nil)
	if err == nil {
		t.Fatal("expected oversized download to be rejected")
	}
}
