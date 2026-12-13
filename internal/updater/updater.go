// Package updater handles Antigravity Turbo self-updates, remote patch registry checks, and staging.
package updater

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	selfupdate "github.com/creativeprojects/go-selfupdate"
)

const (
	// RepoSlug identifies the upstream GitHub repository for releases and manifests.
	RepoSlug = "RezaRashidi/antigravity-suite-manager"
	// RepoURL is the canonical HTTPS URL for starring or viewing the repository.
	RepoURL = "https://github.com/" + RepoSlug
	// DefaultPatchRegistryURL points to the upstream main patch version manifest.
	DefaultPatchRegistryURL = "https://raw.githubusercontent.com/" + RepoSlug + "/main/bin/lib/patch/patch_versions.json"
	// DefaultVersionURL points to the upstream main repository VERSION file.
	DefaultVersionURL = "https://raw.githubusercontent.com/" + RepoSlug + "/main/VERSION"
)

func fetchRemoteURLBytes(ctx context.Context, envKey, defaultURL string, maxBytes int64) ([]byte, error) {
	rawURL := strings.TrimSpace(os.Getenv(envKey))
	if rawURL == "" {
		if os.Getenv("ANTIGRAVITY_TEST") == "1" {
			return nil, nil
		}
		rawURL = defaultURL
	}
	if err := validateUpdateFetchURL(rawURL); err != nil {
		return nil, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Cache-Control", "no-cache")
	client := &http.Client{
		Timeout:   8 * time.Second,
		Transport: &http.Transport{Proxy: netprobe.HTTPProxyFunc()},
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d fetching %s", resp.StatusCode, rawURL)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxBytes))
}

func validateUpdateFetchURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("invalid URL %q: %w", rawURL, err)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme == "https" {
		return nil
	}
	if scheme == "http" && os.Getenv("ANTIGRAVITY_TEST") == "1" {
		h := strings.Trim(strings.ToLower(u.Hostname()), "[]")
		if ip := net.ParseIP(h); (ip != nil && ip.IsLoopback()) || h == "localhost" {
			return nil
		}
	}
	return fmt.Errorf("refusing insecure URL scheme %q (expected https)", u.Scheme)
}

// FetchRemotePatchRegistry downloads the latest patch_versions.json from GitHub main.
func FetchRemotePatchRegistry(ctx context.Context) (map[string]version.PatchMeta, error) {
	raw, err := fetchRemoteURLBytes(ctx, "ANTIGRAVITY_PATCH_REGISTRY_URL", DefaultPatchRegistryURL, 512*1024)
	if err != nil || len(raw) == 0 {
		return nil, err
	}
	var parsed version.PatchRegistryFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	return parsed.Patches, nil
}

// FetchRemoteSuiteVersion downloads main/VERSION from GitHub.
func FetchRemoteSuiteVersion(ctx context.Context) (string, error) {
	raw, err := fetchRemoteURLBytes(ctx, "ANTIGRAVITY_REMOTE_VERSION_URL", DefaultVersionURL, 1024)
	if err != nil || len(raw) == 0 {
		return "", err
	}
	return strings.TrimPrefix(strings.TrimSpace(string(raw)), "v"), nil
}

// FindSuiteRepoDir locates a local clean/cloned antigravity-suite-manager git repo if present.
func FindSuiteRepoDir() string {
	home := paths.HomeDir()
	cands := []string{
		strings.TrimSpace(os.Getenv("ANTIGRAVITY_SUITE_DIR")),
		filepath.Join(home, ".antigravity-suite-manager"),
		filepath.Join(home, "antigravity-suite-manager"),
		filepath.Join(home, "PhpstormProjects", "antigravity-suite-manager"),
	}
	for _, c := range cands {
		if c == "" {
			continue
		}
		if st, err := os.Stat(filepath.Join(c, "cmd", "antigravity-turbo")); err == nil && st.IsDir() {
			return c
		}
	}
	return ""
}

func isVersionGreater(candidate, baseline string) bool {
	c := strings.TrimPrefix(strings.TrimSpace(candidate), "v")
	b := strings.TrimPrefix(strings.TrimSpace(baseline), "v")
	if c == "" || b == "" {
		return false
	}
	cv, e1 := semver.NewVersion(c)
	bv, e2 := semver.NewVersion(b)
	if e1 == nil && e2 == nil {
		return cv.GreaterThan(bv)
	}
	return c > b
}

// SelfCheckResult describes available self-update metadata from GitHub Releases and main/VERSION.
type SelfCheckResult struct {
	CurrentVersion   string `json:"currentVersion"`
	LatestVersion    string `json:"latestVersion"`
	RepoVersion      string `json:"repoVersion,omitempty"`
	UpdateAvailable  bool   `json:"updateAvailable"`
	ReleaseAvailable bool   `json:"releaseAvailable,omitempty"`
	Reason           string `json:"reason,omitempty"`
	ReleaseURL       string `json:"releaseUrl,omitempty"`
	AssetName        string `json:"assetName,omitempty"`
	Error            string `json:"error,omitempty"`
}

// CheckSelf checks GitHub Releases, GitHub main/VERSION, remote patch registry, and local git commits.
func CheckSelf(ctx context.Context) SelfCheckResult {
	cur := version.Current()
	res := SelfCheckResult{CurrentVersion: cur}

	var (
		latest    *selfupdate.Release
		found     bool
		relErr    error
		repoVer   string
		remoteReg map[string]version.PatchMeta
		wg        sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		if os.Getenv("ANTIGRAVITY_TEST") == "1" && strings.TrimSpace(os.Getenv("ANTIGRAVITY_REMOTE_VERSION_URL")) == "" {
			return
		}
		src, err := selfupdate.NewGitHubSource(selfupdate.GitHubConfig{})
		if err != nil {
			relErr = err
			return
		}
		up, err := selfupdate.NewUpdater(selfupdate.Config{Source: src})
		if err != nil {
			relErr = err
			return
		}
		latest, found, relErr = up.DetectLatest(ctx, selfupdate.ParseSlug(RepoSlug))
	}()
	go func() {
		defer wg.Done()
		repoVer, _ = FetchRemoteSuiteVersion(ctx)
	}()
	go func() {
		defer wg.Done()
		remoteReg, _ = FetchRemotePatchRegistry(ctx)
	}()
	wg.Wait()

	if found && latest != nil {
		res.LatestVersion = latest.Version()
		res.ReleaseURL = latest.URL
		res.AssetName = latest.AssetName
		res.ReleaseAvailable = isVersionGreater(latest.Version(), cur)
	} else if relErr != nil {
		res.Error = relErr.Error()
	}

	res.RepoVersion = repoVer
	if repoVer != "" && (res.LatestVersion == "" || isVersionGreater(repoVer, res.LatestVersion)) {
		res.LatestVersion = repoVer
	}
	if res.LatestVersion == "" {
		res.LatestVersion = cur
	}

	if isVersionGreater(res.LatestVersion, cur) {
		res.UpdateAvailable = true
		res.Reason = fmt.Sprintf("Newer GUI version v%s available (current v%s)", res.LatestVersion, cur)
		return res
	}

	if len(remoteReg) > 0 {
		embeddedReg, _ := version.LoadPatchRegistry()
		for id, rm := range remoteReg {
			em, ok := embeddedReg[id]
			if !ok || isVersionGreater(rm.Version, em.Version) {
				res.UpdateAvailable = true
				res.Reason = fmt.Sprintf("Updated patches (%s v%s) available — update GUI binary", id, rm.Version)
				return res
			}
		}
	}

	if repoDir := FindSuiteRepoDir(); repoDir != "" {
		if rawHead, err := exec.Command("git", "-C", repoDir, "rev-parse", "HEAD").Output(); err == nil {
			head := strings.TrimSpace(string(rawHead))
			recBytes, recErr := os.ReadFile(filepath.Join(paths.ConfigDir(), ".turbo_installed_commit"))
			recHead := strings.TrimSpace(string(recBytes))
			if recErr == nil && recHead != "" && head != "" && head != recHead {
				res.UpdateAvailable = true
				res.Reason = "Local repository updated — rebuild/update GUI binary"
			}
		}
	}

	return res
}
