package updater

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	selfupdate "github.com/creativeprojects/go-selfupdate"
)

func TestSafeGitHubSourceListAndDownload(t *testing.T) {
	defer netprobe.EnableTestLoopback()()

	assetBody := []byte("mock-release-binary-payload")
	valBody := []byte("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  antigravity-turbo\n")

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/org/ok/releases":
			rels := []ghReleaseJSON{
				{
					ID:      42,
					TagName: "v9.9.9",
					Name:    "Release 9.9.9",
					HTMLURL: "https://github.com/org/ok/releases/tag/v9.9.9",
					Body:    "release notes",
					Assets: []ghAssetJSON{
						{ID: 100, Name: "antigravity-turbo", Size: len(assetBody), BrowserDownloadURL: srv.URL + "/dl/bin"},
						{ID: 101, Name: "SHA256SUMS.txt", Size: len(valBody), BrowserDownloadURL: srv.URL + "/dl/sums"},
					},
				},
			}
			_ = json.NewEncoder(w).Encode(rels)
		case "/repos/org/missing/releases":
			http.NotFound(w, r)
		case "/repos/org/err/releases":
			http.Error(w, "boom", http.StatusInternalServerError)
		case "/dl/bin":
			_, _ = w.Write(assetBody)
		case "/dl/sums":
			_, _ = w.Write(valBody)
		case "/dl/huge":
			w.Header().Set("Content-Length", "9999999999")
			w.WriteHeader(http.StatusOK)
		case "/dl/err":
			http.Error(w, "forbidden", http.StatusForbidden)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	src := &safeGitHubSource{
		apiClient:      srv.Client(),
		downloadClient: srv.Client(),
		apiBaseURL:     srv.URL,
	}

	rels, err := src.ListReleases(context.Background(), selfupdate.ParseSlug("org/ok"))
	if err != nil || len(rels) != 1 {
		t.Fatalf("ListReleases(org/ok) failed: len=%d err=%v", len(rels), err)
	}
	r0 := rels[0]
	if r0.GetID() != 42 || r0.GetTagName() != "v9.9.9" || r0.GetName() != "Release 9.9.9" ||
		r0.GetReleaseNotes() != "release notes" || r0.GetDraft() || r0.GetPrerelease() ||
		!strings.Contains(r0.GetURL(), "v9.9.9") || len(r0.GetAssets()) != 2 {
		t.Fatalf("unexpected ghReleaseJSON accessors: %+v", r0)
	}
	a0 := r0.GetAssets()[0]
	if a0.GetID() != 100 || a0.GetName() != "antigravity-turbo" || a0.GetSize() != len(assetBody) || !strings.HasSuffix(a0.GetBrowserDownloadURL(), "/dl/bin") {
		t.Fatalf("unexpected ghAssetJSON accessors: %+v", a0)
	}

	if none, err := src.ListReleases(context.Background(), selfupdate.ParseSlug("org/missing")); err != nil || none != nil {
		t.Fatalf("expected nil,nil on 404 releases, got %v, %v", none, err)
	}
	if _, err := src.ListReleases(context.Background(), selfupdate.ParseSlug("org/err")); err == nil {
		t.Fatal("expected error on HTTP 500 releases")
	}

	if _, err := src.DownloadReleaseAsset(context.Background(), nil, 100); !errors.Is(err, selfupdate.ErrInvalidRelease) {
		t.Fatalf("expected ErrInvalidRelease, got %v", err)
	}

	rel := &selfupdate.Release{
		AssetID:            100,
		AssetURL:           srv.URL + "/dl/bin",
		ValidationAssetID:  101,
		ValidationAssetURL: srv.URL + "/dl/sums",
		ValidationChain: []struct {
			ValidationAssetID   int64
			ValidationAssetName string
			ValidationAssetURL  string
		}{
			{ValidationAssetID: 102, ValidationAssetName: "SHA256SUMS.txt", ValidationAssetURL: srv.URL + "/dl/sums"},
		},
	}

	for _, id := range []int64{100, 101, 102} {
		rc, err := src.DownloadReleaseAsset(context.Background(), rel, id)
		if err != nil {
			t.Fatalf("DownloadReleaseAsset(%d) failed: %v", id, err)
		}
		got, _ := io.ReadAll(rc)
		_ = rc.Close()
		if len(got) == 0 {
			t.Fatalf("DownloadReleaseAsset(%d) returned empty payload", id)
		}
	}

	if _, err := src.DownloadReleaseAsset(context.Background(), rel, 999); !errors.Is(err, selfupdate.ErrAssetNotFound) {
		t.Fatalf("expected ErrAssetNotFound, got %v", err)
	}

	relHuge := &selfupdate.Release{AssetID: 200, AssetURL: srv.URL + "/dl/huge"}
	if _, err := src.DownloadReleaseAsset(context.Background(), relHuge, 200); err == nil {
		t.Fatal("expected oversized Content-Length asset download to fail")
	}

	relErr := &selfupdate.Release{AssetID: 201, AssetURL: srv.URL + "/dl/err"}
	if _, err := src.DownloadReleaseAsset(context.Background(), relErr, 201); err == nil {
		t.Fatal("expected HTTP 403 asset download to fail")
	}

	relBadHost := &selfupdate.Release{AssetID: 202, AssetURL: "https://evil.example.com/payload"}
	if _, err := src.DownloadReleaseAsset(context.Background(), relBadHost, 202); err == nil {
		t.Fatal("expected non-GitHub host asset download to fail")
	}

	// Verify boundedReadCloser rejects mid-stream overflow cleanly.
	brc := &boundedReadCloser{
		rc:    io.NopCloser(bytes.NewReader(make([]byte, 16))),
		lr:    io.LimitReader(bytes.NewReader(make([]byte, 16)), 11),
		limit: 10,
	}
	buf := make([]byte, 16)
	if _, err := brc.Read(buf); err == nil {
		t.Fatal("expected boundedReadCloser to fail when reading past limit")
	}
	_ = brc.Close()
}

func TestCheckSelfAndHelpersCoverage(t *testing.T) {
	defer netprobe.EnableTestLoopback()()
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	// 1. CheckSelf detects newer patch registry when suite version matches current.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/VERSION":
			_, _ = w.Write([]byte("0.0.1\n"))
		case "/patches.json":
			_, _ = w.Write([]byte(`{"patches":{"selector":{"label":"Selector","version":"99.0.0","targets":["app"]}}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	t.Setenv("ANTIGRAVITY_REMOTE_VERSION_URL", srv.URL+"/VERSION")
	t.Setenv("ANTIGRAVITY_PATCH_REGISTRY_URL", srv.URL+"/patches.json")
	res := CheckSelf(context.Background())
	if !res.UpdateAvailable || !strings.Contains(res.Reason, "selector") {
		t.Fatalf("expected CheckSelf to detect newer patch version, got %+v", res)
	}

	// 2. CheckSelf detects newer suite version.
	srvNew := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("v99.1.0\n"))
	}))
	defer srvNew.Close()
	t.Setenv("ANTIGRAVITY_REMOTE_VERSION_URL", srvNew.URL+"/VERSION")
	t.Setenv("ANTIGRAVITY_PATCH_REGISTRY_URL", "")
	resNew := CheckSelf(context.Background())
	if !resNew.UpdateAvailable || resNew.LatestVersion != "99.1.0" {
		t.Fatalf("expected CheckSelf to detect v99.1.0, got %+v", resNew)
	}

	// 3. Local git commit mismatch detection when remote is older/empty.
	if _, err := exec.LookPath("git"); err == nil {
		repoDir := filepath.Join(tmp, "suite-repo")
		_ = os.MkdirAll(filepath.Join(repoDir, "cmd", "antigravity-turbo"), 0o755)
		runGit := func(args ...string) {
			cmd := exec.Command("git", append([]string{"-C", repoDir}, args...)...)
			cmd.Env = append(os.Environ(),
				"GIT_AUTHOR_NAME=Test",
				"GIT_AUTHOR_EMAIL=test@example.com",
				"GIT_COMMITTER_NAME=Test",
				"GIT_COMMITTER_EMAIL=test@example.com",
			)
			_ = cmd.Run()
		}
		runGit("init")
		_ = os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("hi\n"), 0o644)
		runGit("add", "README.md")
		runGit("commit", "-m", "init")

		_ = os.MkdirAll(paths.ConfigDir(), 0o700)
		_ = os.WriteFile(filepath.Join(paths.ConfigDir(), ".turbo_installed_commit"), []byte("0000000000000000000000000000000000000000\n"), 0o644)
		t.Setenv("ANTIGRAVITY_SUITE_DIR", repoDir)
		t.Setenv("ANTIGRAVITY_REMOTE_VERSION_URL", "")
		t.Setenv("ANTIGRAVITY_PATCH_REGISTRY_URL", "")

		resGit := CheckSelf(context.Background())
		if !resGit.UpdateAvailable || !strings.Contains(resGit.Reason, "Local repository updated") {
			t.Fatalf("expected CheckSelf to detect local git commit drift, got %+v", resGit)
		}
	}

	// 4. Helper edge cases: CleanExecutablePath, ResolveExecutablePath, isHexSHA256, isVersionGreater fallback
	if got := CleanExecutablePath("/usr/local/bin/turbo (deleted) (deleted)"); got != "/usr/local/bin/turbo" {
		t.Fatalf("CleanExecutablePath failed: %q", got)
	}
	if ResolveExecutablePath() == "" {
		t.Fatal("ResolveExecutablePath should return non-empty path in test binary")
	}
	if isHexSHA256("short") || isHexSHA256(strings.Repeat("z", 64)) || !isHexSHA256(strings.Repeat("a", 64)) {
		t.Fatal("isHexSHA256 validation mismatch")
	}
	if !isVersionGreater("beta-2", "beta-1") || isVersionGreater("beta-1", "beta-2") {
		t.Fatal("isVersionGreater non-semver fallback mismatch")
	}
}
