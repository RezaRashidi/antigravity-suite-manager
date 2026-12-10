package updater

import (
	"context"
	"fmt"
	"runtime"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	selfupdate "github.com/creativeprojects/go-selfupdate"
)

const RepoSlug = "RezaRashidi/antigravity-suite-manager"

// SelfCheckResult describes available self-update metadata from GitHub Releases.
type SelfCheckResult struct {
	CurrentVersion  string `json:"currentVersion"`
	LatestVersion   string `json:"latestVersion"`
	UpdateAvailable bool   `json:"updateAvailable"`
	ReleaseURL      string `json:"releaseUrl,omitempty"`
	AssetName       string `json:"assetName,omitempty"`
	Error           string `json:"error,omitempty"`
}

// CheckSelf checks GitHub Releases for a newer version of antigravity-turbo.
func CheckSelf(ctx context.Context) SelfCheckResult {
	cur := version.Current()
	res := SelfCheckResult{CurrentVersion: cur}

	src, err := selfupdate.NewGitHubSource(selfupdate.GitHubConfig{})
	if err != nil {
		res.Error = err.Error()
		return res
	}
	up, err := selfupdate.NewUpdater(selfupdate.Config{Source: src})
	if err != nil {
		res.Error = err.Error()
		return res
	}
	latest, found, err := up.DetectLatest(ctx, selfupdate.ParseSlug(RepoSlug))
	if err != nil {
		res.Error = err.Error()
		return res
	}
	if !found || latest == nil {
		return res
	}
	res.LatestVersion = latest.Version()
	res.ReleaseURL = latest.URL
	res.AssetName = latest.AssetName

	curV, e1 := semver.NewVersion(cur)
	latV, e2 := semver.NewVersion(latest.Version())
	if e1 == nil && e2 == nil {
		res.UpdateAvailable = latV.GreaterThan(curV)
	} else {
		res.UpdateAvailable = latest.GreaterThan(cur)
	}
	return res
}

// ApplySelf downloads and atomically replaces the running antigravity-turbo binary.
func ApplySelf(ctx context.Context) (*SelfCheckResult, error) {
	cur := version.Current()
	src, err := selfupdate.NewGitHubSource(selfupdate.GitHubConfig{})
	if err != nil {
		return nil, err
	}
	up, err := selfupdate.NewUpdater(selfupdate.Config{Source: src})
	if err != nil {
		return nil, err
	}
	latest, err := up.UpdateSelf(ctx, cur, selfupdate.ParseSlug(RepoSlug))
	if err != nil {
		return nil, fmt.Errorf("self-update failed (%s/%s): %w", runtime.GOOS, runtime.GOARCH, err)
	}
	return &SelfCheckResult{
		CurrentVersion:  cur,
		LatestVersion:   latest.Version(),
		UpdateAvailable: latest.GreaterThan(cur),
		ReleaseURL:      latest.URL,
		AssetName:       latest.AssetName,
	}, nil
}
