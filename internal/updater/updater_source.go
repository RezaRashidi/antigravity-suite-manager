package updater

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	selfupdate "github.com/creativeprojects/go-selfupdate"
)

const maxUpdateBinaryBytes int64 = 256 << 20

var allowedUpdateHosts = map[string]bool{
	"github.com":                            true,
	"api.github.com":                        true,
	"raw.githubusercontent.com":             true,
	"objects.githubusercontent.com":         true,
	"release-assets.githubusercontent.com":  true,
	"github-releases.githubusercontent.com": true,
}

func validateUpdateFetchURL(ctx context.Context, rawURL string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := netprobe.ValidatePublicHTTPSURL(ctx, rawURL); err != nil {
		return err
	}
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return fmt.Errorf("invalid URL %q: %w", rawURL, err)
	}
	host := strings.Trim(strings.ToLower(strings.TrimSpace(u.Hostname())), "[]")
	if flag.Lookup("test.v") != nil && host == "127.0.0.1" {
		return nil
	}
	if !allowedUpdateHosts[host] {
		return fmt.Errorf("refusing non-GitHub update host %q", host)
	}
	return nil
}

func newSafeUpdateHTTPClient(timeout time.Duration) *http.Client {
	tr := &http.Transport{}
	_ = netprobe.ConfigureTransportProxy(tr, netprobe.ResolveProxyFunc(), netprobe.SafeDialOptions{Timeout: 15 * time.Second})
	return &http.Client{
		Timeout:       timeout,
		Transport:     tr,
		CheckRedirect: checkDownloadRedirect,
	}
}

type ghAssetJSON struct {
	ID                 int64  `json:"id"`
	Name               string `json:"name"`
	Size               int    `json:"size"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

func (a ghAssetJSON) GetID() int64                  { return a.ID }
func (a ghAssetJSON) GetName() string               { return a.Name }
func (a ghAssetJSON) GetSize() int                  { return a.Size }
func (a ghAssetJSON) GetBrowserDownloadURL() string { return a.BrowserDownloadURL }

type ghReleaseJSON struct {
	ID          int64         `json:"id"`
	TagName     string        `json:"tag_name"`
	Name        string        `json:"name"`
	HTMLURL     string        `json:"html_url"`
	Body        string        `json:"body"`
	Draft       bool          `json:"draft"`
	Prerelease  bool          `json:"prerelease"`
	PublishedAt time.Time     `json:"published_at"`
	Assets      []ghAssetJSON `json:"assets"`
}

func (r *ghReleaseJSON) GetID() int64              { return r.ID }
func (r *ghReleaseJSON) GetTagName() string        { return r.TagName }
func (r *ghReleaseJSON) GetDraft() bool            { return r.Draft }
func (r *ghReleaseJSON) GetPrerelease() bool       { return r.Prerelease }
func (r *ghReleaseJSON) GetPublishedAt() time.Time { return r.PublishedAt }
func (r *ghReleaseJSON) GetReleaseNotes() string   { return r.Body }
func (r *ghReleaseJSON) GetName() string           { return r.Name }
func (r *ghReleaseJSON) GetURL() string            { return r.HTMLURL }
func (r *ghReleaseJSON) GetAssets() []selfupdate.SourceAsset {
	out := make([]selfupdate.SourceAsset, len(r.Assets))
	for i := range r.Assets {
		out[i] = r.Assets[i]
	}
	return out
}

type safeGitHubSource struct {
	apiClient      *http.Client
	downloadClient *http.Client
	apiBaseURL     string
}

func newSafeGitHubSource() *safeGitHubSource {
	return &safeGitHubSource{
		apiClient:      newSafeUpdateHTTPClient(20 * time.Second),
		downloadClient: newSafeUpdateHTTPClient(3 * time.Minute),
		apiBaseURL:     "https://api.github.com",
	}
}

func (s *safeGitHubSource) ListReleases(ctx context.Context, repository selfupdate.Repository) ([]selfupdate.SourceRelease, error) {
	owner, repo, err := repository.GetSlug()
	if err != nil {
		return nil, err
	}
	base := strings.TrimRight(s.apiBaseURL, "/")
	apiURL := fmt.Sprintf("%s/repos/%s/%s/releases?per_page=30", base, url.PathEscape(owner), url.PathEscape(repo))
	if err := validateUpdateFetchURL(ctx, apiURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Accept", "application/vnd.github+json")
	if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
		host := strings.ToLower(req.URL.Hostname())
		if host == "github.com" || host == "api.github.com" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	resp, err := s.apiClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("GitHub releases API HTTP %d", resp.StatusCode)
	}
	var rawRels []*ghReleaseJSON
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&rawRels); err != nil {
		return nil, fmt.Errorf("decode GitHub releases: %w", err)
	}
	out := make([]selfupdate.SourceRelease, len(rawRels))
	for i, r := range rawRels {
		out[i] = r
	}
	return out, nil
}

func (s *safeGitHubSource) DownloadReleaseAsset(ctx context.Context, rel *selfupdate.Release, assetID int64) (io.ReadCloser, error) {
	if rel == nil {
		return nil, selfupdate.ErrInvalidRelease
	}
	var dlURL string
	switch {
	case rel.AssetID == assetID:
		dlURL = rel.AssetURL
	case rel.ValidationAssetID == assetID:
		dlURL = rel.ValidationAssetURL
	default:
		for _, vc := range rel.ValidationChain {
			if vc.ValidationAssetID == assetID {
				dlURL = vc.ValidationAssetURL
				break
			}
		}
	}
	if dlURL == "" {
		return nil, fmt.Errorf("asset ID %d: %w", assetID, selfupdate.ErrAssetNotFound)
	}
	if err := validateUpdateFetchURL(ctx, dlURL); err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Accept", "application/octet-stream")
	if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
		host := strings.ToLower(req.URL.Hostname())
		if host == "github.com" || host == "api.github.com" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	resp, err := s.downloadClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("HTTP %d downloading release asset", resp.StatusCode)
	}
	if resp.ContentLength > maxUpdateBinaryBytes {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("release asset size %d exceeds %d byte limit", resp.ContentLength, maxUpdateBinaryBytes)
	}
	return &boundedReadCloser{
		rc:    resp.Body,
		lr:    io.LimitReader(resp.Body, maxUpdateBinaryBytes+1),
		limit: maxUpdateBinaryBytes,
	}, nil
}

type boundedReadCloser struct {
	rc    io.ReadCloser
	lr    io.Reader
	total int64
	limit int64
}

func (b *boundedReadCloser) Read(p []byte) (int, error) {
	n, err := b.lr.Read(p)
	b.total += int64(n)
	if b.total > b.limit {
		return 0, fmt.Errorf("downloaded release asset exceeds %d byte limit", b.limit)
	}
	return n, err
}

func (b *boundedReadCloser) Close() error {
	return b.rc.Close()
}
