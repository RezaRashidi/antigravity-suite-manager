// Package installer resolves, downloads, and extracts official Antigravity App and IDE releases.
package installer

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const (
	// AppReleasesAPI is the upstream release feed URL for Antigravity App.
	AppReleasesAPI = "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases"
	// IDEReleasesAPI is the upstream release feed URL for Antigravity IDE.
	IDEReleasesAPI = "https://antigravity-ide-auto-updater-974169037036.us-central1.run.app/releases"
)

// Release describes a downloadable upstream version of Antigravity App or IDE.
type Release struct {
	Target      string `json:"target"`
	Version     string `json:"version"`
	ExecutionID string `json:"executionId,omitempty"`
	URL         string `json:"url"`
	Filename    string `json:"filename"`
	Cached      bool   `json:"cached"`
	CachePath   string `json:"cachePath,omitempty"`
}

// ProgressCallback reports download or install progress messages.
type ProgressCallback func(phase string, percent int, msg string)

type rawReleaseItem struct {
	Version     string `json:"version"`
	ExecutionID string `json:"execution_id"`
}

func buildDownloadURL(target, ver, eid string) (dlURL, filename string) {
	isWin := runtime.GOOS == "windows"
	if target == "ide" {
		if isWin {
			return fmt.Sprintf("https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/stable/%s-%s/windows-x64/Antigravity%%20IDE.exe", ver, eid),
				fmt.Sprintf("Antigravity-IDE-%s.exe", ver)
		}
		return fmt.Sprintf("https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/stable/%s-%s/linux-x64/Antigravity%%20IDE.tar.gz", ver, eid),
			fmt.Sprintf("Antigravity-IDE-%s.tar.gz", ver)
	}
	if isWin {
		return fmt.Sprintf("https://storage.googleapis.com/antigravity-public/antigravity-hub/%s-%s/windows-x64/Antigravity-x64.exe", ver, eid),
			fmt.Sprintf("Antigravity-App-%s.exe", ver)
	}
	return fmt.Sprintf("https://storage.googleapis.com/antigravity-public/antigravity-hub/%s-%s/linux-x64/Antigravity.tar.gz", ver, eid),
		fmt.Sprintf("Antigravity-App-%s.tar.gz", ver)
}

func resolveInstallerProxyFunc() func(*http.Request) (*url.URL, error) {
	return netprobe.HTTPProxyFunc()
}

func httpClient(timeout time.Duration) *http.Client {
	tr := &http.Transport{
		Proxy:               resolveInstallerProxyFunc(),
		ForceAttemptHTTP2:   true,
		DisableCompression:  true,
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 16,
		MaxConnsPerHost:     16,
		IdleConnTimeout:     60 * time.Second,
		WriteBufferSize:     256 * 1024,
		ReadBufferSize:      256 * 1024,
	}
	return &http.Client{Transport: tr, Timeout: timeout}
}

// FetchReleases queries official Google Cloud Run release APIs and merges local cached archives.
func FetchReleases(ctx context.Context, target string) ([]Release, error) {
	t := "app"
	apiURL := AppReleasesAPI
	pkgPrefix := "Antigravity-App-"
	if target == "ide" {
		t = "ide"
		apiURL = IDEReleasesAPI
		pkgPrefix = "Antigravity-IDE-"
	}

	byVer := map[string]Release{}
	var fetchErr error
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
	if err != nil {
		fetchErr = err
	} else {
		req.Header.Set("User-Agent", "Antigravity-Turbo")
		resp, err := httpClient(10 * time.Second).Do(req)
		if err != nil {
			fetchErr = err
		} else {
			defer resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				var items []rawReleaseItem
				if dErr := json.NewDecoder(resp.Body).Decode(&items); dErr != nil {
					fetchErr = fmt.Errorf("decode release feed: %w", dErr)
				} else {
					for _, it := range items {
						v := strings.TrimPrefix(strings.TrimSpace(it.Version), "v")
						eid := strings.TrimSpace(it.ExecutionID)
						if v == "" || eid == "" {
							continue
						}
						u, fn := buildDownloadURL(t, v, eid)
						byVer[v] = Release{
							Target:      t,
							Version:     v,
							ExecutionID: eid,
							URL:         u,
							Filename:    fn,
						}
					}
				}
			} else {
				fetchErr = fmt.Errorf("release API HTTP %d", resp.StatusCode)
			}
		}
	}

	cacheDir := paths.CacheDir()
	ext := ".tar.gz"
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	verRe := regexp.MustCompile(regexp.QuoteMeta(pkgPrefix) + `([0-9]+\.[0-9]+(?:\.[0-9]+)*)` + regexp.QuoteMeta(ext) + `$`)
	if entries, err := os.ReadDir(cacheDir); err == nil {
		for _, ent := range entries {
			if ent.IsDir() {
				continue
			}
			m := verRe.FindStringSubmatch(ent.Name())
			if len(m) < 2 {
				continue
			}
			v := m[1]
			full := filepath.Join(cacheDir, ent.Name())
			if cur, ok := byVer[v]; ok {
				cur.Cached = true
				cur.CachePath = full
				byVer[v] = cur
			} else {
				byVer[v] = Release{
					Target:    t,
					Version:   v,
					URL:       full,
					Filename:  ent.Name(),
					Cached:    true,
					CachePath: full,
				}
			}
		}
	}

	out := make([]Release, 0, len(byVer))
	for _, r := range byVer {
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b Release) int {
		vi, ei := semver.NewVersion(a.Version)
		vj, ej := semver.NewVersion(b.Version)
		if ei == nil && ej == nil {
			return vj.Compare(vi)
		}
		return cmp.Compare(b.Version, a.Version)
	})
	if len(out) == 0 && fetchErr != nil {
		return nil, fetchErr
	}
	return out, nil
}

// ResolveTarget picks a Release for version ("", "latest", "prev", exact version, or direct https URL).
func ResolveTarget(ctx context.Context, target, versionOrURL, currentVer string) (*Release, error) {
	v := strings.TrimSpace(versionOrURL)
	if strings.Contains(v, "://") {
		u, err := url.Parse(v)
		if err != nil {
			return nil, fmt.Errorf("invalid install URL: %w", err)
		}
		if !strings.EqualFold(u.Scheme, "https") {
			return nil, fmt.Errorf("refusing non-HTTPS install URL scheme %q (https required)", u.Scheme)
		}
		re := regexp.MustCompile(`([0-9]+\.[0-9]+(?:\.[0-9]+)?)`)
		ver := "custom"
		if m := re.FindStringSubmatch(v); len(m) >= 2 {
			ver = m[1]
		}
		ext := ".tar.gz"
		if strings.Contains(strings.ToLower(v), ".exe") || runtime.GOOS == "windows" {
			ext = ".exe"
		}
		prefix := "Antigravity-App-"
		if target == "ide" {
			prefix = "Antigravity-IDE-"
		}
		return &Release{
			Target:   target,
			Version:  ver,
			URL:      v,
			Filename: fmt.Sprintf("%s%s%s", prefix, ver, ext),
		}, nil
	}

	rels, err := FetchReleases(ctx, target)
	if err != nil {
		return nil, err
	}
	if len(rels) == 0 {
		return nil, fmt.Errorf("no releases found for %s", target)
	}
	lv := strings.ToLower(strings.TrimPrefix(v, "v"))
	if lv == "" || lv == "latest" {
		r := rels[0]
		return &r, nil
	}
	if lv == "prev" || lv == "previous" || lv == "prior" {
		for i, r := range rels {
			if r.Version == currentVer && i+1 < len(rels) {
				next := rels[i+1]
				return &next, nil
			}
		}
		if len(rels) > 1 {
			r := rels[1]
			return &r, nil
		}
		r := rels[0]
		return &r, nil
	}
	for _, r := range rels {
		if r.Version == lv {
			copyR := r
			return &copyR, nil
		}
	}
	return nil, fmt.Errorf("release %q not found for %s", versionOrURL, target)
}
