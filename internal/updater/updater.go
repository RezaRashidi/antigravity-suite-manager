package updater

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	selfupdate "github.com/creativeprojects/go-selfupdate"
)

const RepoSlug = "RezaRashidi/antigravity-suite-manager"
const DefaultPatchRegistryURL = "https://raw.githubusercontent.com/" + RepoSlug + "/main/bin/lib/patch/patch_versions.json"
const DefaultVersionURL = "https://raw.githubusercontent.com/" + RepoSlug + "/main/VERSION"

// FetchRemotePatchRegistry downloads the latest patch_versions.json from GitHub main.
func FetchRemotePatchRegistry(ctx context.Context) (map[string]version.PatchMeta, error) {
	url := strings.TrimSpace(os.Getenv("ANTIGRAVITY_PATCH_REGISTRY_URL"))
	if url == "" {
		if os.Getenv("ANTIGRAVITY_TEST") == "1" {
			return nil, nil
		}
		url = DefaultPatchRegistryURL
	}
	reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Cache-Control", "no-cache")
	resp, err := (&http.Client{Timeout: 8 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("HTTP %d fetching remote patch registry", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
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
	url := strings.TrimSpace(os.Getenv("ANTIGRAVITY_REMOTE_VERSION_URL"))
	if url == "" {
		if os.Getenv("ANTIGRAVITY_TEST") == "1" {
			return "", nil
		}
		url = DefaultVersionURL
	}
	reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Cache-Control", "no-cache")
	resp, err := (&http.Client{Timeout: 8 * time.Second}).Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("HTTP %d fetching remote VERSION", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1024))
	if err != nil {
		return "", err
	}
	v := strings.TrimPrefix(strings.TrimSpace(string(raw)), "v")
	return v, nil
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

// SyncSiblingBinaries copies srcExe into standard local binary directories so all launch paths match.
func SyncSiblingBinaries(srcExe string) {
	if runtime.GOOS == "windows" || strings.TrimSpace(srcExe) == "" {
		return
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	srcInfo, err := os.Stat(srcExe)
	if err != nil {
		return
	}
	targets := []string{
		filepath.Join(paths.HomeDir(), ".local", "bin", "antigravity-turbo"),
		filepath.Join(paths.ConfigDir(), "bin", "antigravity-turbo"),
	}
	for _, dst := range targets {
		if dst == "" {
			continue
		}
		if dstInfo, err := os.Lstat(dst); err == nil {
			if os.SameFile(srcInfo, dstInfo) {
				continue
			}
			// Leave intact if symlink already resolves to srcExe.
			if resolved, err := filepath.EvalSymlinks(dst); err == nil && resolved == srcExe {
				continue
			}
		}
		_ = os.MkdirAll(filepath.Dir(dst), 0o755)
		tmp := fmt.Sprintf("%s.tmp.%d", dst, os.Getpid())
		in, err := os.Open(srcExe)
		if err != nil {
			continue
		}
		out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			_ = in.Close()
			continue
		}
		_, copyErr := io.Copy(out, in)
		_ = in.Close()
		_ = out.Close()
		if copyErr == nil {
			_ = os.Chmod(tmp, 0o755)
			_ = os.Rename(tmp, dst)
		} else {
			_ = os.Remove(tmp)
		}
	}
	if repoDir := FindSuiteRepoDir(); repoDir != "" {
		if rawHead, err := exec.Command("git", "-C", repoDir, "rev-parse", "HEAD").Output(); err == nil {
			head := strings.TrimSpace(string(rawHead))
			if head != "" {
				_ = os.MkdirAll(paths.ConfigDir(), 0o700)
				_ = os.WriteFile(filepath.Join(paths.ConfigDir(), ".turbo_installed_commit"), []byte(head+"\n"), 0o644)
			}
		}
		if rawVer, err := os.ReadFile(filepath.Join(repoDir, "VERSION")); err == nil {
			v := strings.TrimPrefix(strings.TrimSpace(string(rawVer)), "v")
			if v != "" {
				_ = os.WriteFile(filepath.Join(paths.ConfigDir(), ".turbo_migrated_version"), []byte(v+"\n"), 0o644)
			}
		}
	}
}

// EnsureSelfInstalled copies the running antigravity-turbo binary into the OS standard install path
// when launched from another location (e.g. Downloads), syncs sibling helpers, and ensures shortcuts exist.
func EnsureSelfInstalled(appOv, ideOv string) (installedPath string, freshlyInstalled bool) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" || os.Getenv("ANTIGRAVITY_NO_SELF_INSTALL") == "1" {
		return "", false
	}
	targetExe := paths.DefaultTurboExecutablePath()
	installedPath = targetExe

	srcExe := ResolveExecutablePath()
	if srcExe == "" {
		if ex, err := os.Executable(); err == nil {
			srcExe = CleanExecutablePath(ex)
		}
	}
	if srcExe == "" {
		return targetExe, false
	}

	needCopy := true
	if srcInfo, sErr := os.Stat(srcExe); sErr == nil {
		if dstInfo, dErr := os.Stat(targetExe); dErr == nil {
			if os.SameFile(srcInfo, dstInfo) {
				needCopy = false
			} else if rSrc, e1 := filepath.EvalSymlinks(srcExe); e1 == nil {
				if rDst, e2 := filepath.EvalSymlinks(targetExe); e2 == nil && strings.EqualFold(filepath.Clean(rSrc), filepath.Clean(rDst)) {
					needCopy = false
				}
			}
			if needCopy && srcInfo.Size() == dstInfo.Size() && filesEqualFast(srcExe, targetExe) {
				needCopy = false
			}
		}
	}

	if runtime.GOOS == "windows" {
		_ = os.Remove(targetExe + ".old")
	}
	if needCopy {
		if copyFileAtomic(srcExe, targetExe) == nil {
			freshlyInstalled = true
		}
	}
	SyncSiblingBinaries(targetExe)
	if runtime.GOOS == "windows" {
		_ = os.Remove(targetExe + ".old")
	}

	// Ensure Desktop & Start Menu shortcuts exist without repeatedly invoking WScript.Shell COM on every launch.
	if _, err := os.Stat(targetExe); err == nil {
		_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, SkipExisting: true, TurboExe: targetExe, AppDir: appOv, IDEDir: ideOv})
	} else {
		_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, SkipExisting: true, TurboExe: srcExe, AppDir: appOv, IDEDir: ideOv})
	}
	return targetExe, freshlyInstalled
}

func filesEqualFast(aPath, bPath string) bool {
	a, err1 := os.ReadFile(aPath)
	if err1 != nil {
		return false
	}
	b, err2 := os.ReadFile(bPath)
	if err2 != nil || len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func copyFileAtomic(srcPath, dstPath string) error {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := fmt.Sprintf("%s.tmp.%d", dstPath, os.Getpid())
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := replaceExeFile(tmp, dstPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func replaceExeFile(srcTmp, exePath string) error {
	if runtime.GOOS == "windows" {
		oldPath := exePath + ".old"
		_ = os.Remove(oldPath)
		_ = os.Rename(exePath, oldPath)
	}
	if err := os.Rename(srcTmp, exePath); err != nil {
		return err
	}
	return nil
}

// ProgressFn reports self-update progress (0-100) and human-readable stage text.
type ProgressFn func(pct int, stage string)

// CleanExecutablePath normalizes an executable path by stripping Linux " (deleted)" markers.
func CleanExecutablePath(p string) string {
	p = strings.TrimSpace(p)
	for strings.HasSuffix(p, " (deleted)") {
		p = strings.TrimSuffix(p, " (deleted)")
	}
	return p
}

// ResolveExecutablePath resolves the real on-disk executable path before self-replacement,
// stripping Linux " (deleted)" suffixes and falling back to known Turbo install paths.
func ResolveExecutablePath() string {
	exePath, err := os.Executable()
	if err == nil && exePath != "" {
		exePath = CleanExecutablePath(exePath)
		if resolved, rErr := filepath.EvalSymlinks(exePath); rErr == nil && resolved != "" {
			exePath = CleanExecutablePath(resolved)
		}
	}
	if exePath != "" {
		if st, sErr := os.Stat(exePath); sErr == nil && !st.IsDir() {
			return exePath
		}
	}
	for _, cand := range []string{
		filepath.Join(paths.HomeDir(), ".local", "bin", "antigravity-turbo"),
		filepath.Join(paths.ConfigDir(), "bin", "antigravity-turbo"),
	} {
		if cand == "" {
			continue
		}
		if runtime.GOOS == "windows" {
			cand += ".exe"
		}
		if st, sErr := os.Stat(cand); sErr == nil && !st.IsDir() {
			return cand
		}
	}
	return exePath
}

func formatDownloadBytes(n int64) string {
	if n >= 1024*1024 {
		return fmt.Sprintf("%.1f MB", float64(n)/(1024*1024))
	}
	if n >= 1024 {
		return fmt.Sprintf("%.0f KB", float64(n)/1024)
	}
	return fmt.Sprintf("%d B", n)
}

func downloadRawBinaryWithProgress(ctx context.Context, assetURL string, knownSize int64, ver string, dstTmp string, report func(int, string)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Accept", "application/octet-stream")
	if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	client := &http.Client{Timeout: 3 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d downloading release asset", resp.StatusCode)
	}
	total := resp.ContentLength
	if total <= 0 && knownSize > 0 {
		total = knownSize
	}
	f, err := os.OpenFile(dstTmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	buf := make([]byte, 64*1024)
	var written int64
	lastPct := 12
	lastTick := time.Now()
	report(12, fmt.Sprintf("Downloading v%s...", ver))
	for {
		n, rErr := resp.Body.Read(buf)
		if n > 0 {
			if _, wErr := f.Write(buf[:n]); wErr != nil {
				_ = f.Close()
				_ = os.Remove(dstTmp)
				return wErr
			}
			written += int64(n)
			pct := 50
			if total > 0 {
				pct = 12 + int((written*80)/total)
				if pct > 92 {
					pct = 92
				}
			}
			if pct > lastPct || time.Since(lastTick) >= 200*time.Millisecond {
				lastPct = pct
				lastTick = time.Now()
				if total > 0 {
					report(pct, fmt.Sprintf("Downloading v%s (%s / %s)...", ver, formatDownloadBytes(written), formatDownloadBytes(total)))
				} else {
					report(pct, fmt.Sprintf("Downloading v%s (%s)...", ver, formatDownloadBytes(written)))
				}
			}
		}
		if rErr == io.EOF {
			break
		}
		if rErr != nil {
			_ = f.Close()
			_ = os.Remove(dstTmp)
			return rErr
		}
	}
	_ = f.Close()
	if written < 256*1024 {
		_ = os.Remove(dstTmp)
		return fmt.Errorf("downloaded binary unexpectedly small (%d bytes)", written)
	}
	if err := os.Chmod(dstTmp, 0o755); err != nil {
		_ = os.Remove(dstTmp)
		return err
	}
	return nil
}

// ApplySelf pulls local git repo (if any), downloads newer GitHub Release or rebuilds locally from Go source, and syncs sibling binary paths.
func ApplySelf(ctx context.Context) (*SelfCheckResult, error) {
	return ApplySelfWithProgress(ctx, nil)
}

// ApplySelfWithProgress performs self-update while reporting percentage & stage progress to onProgress.
func ApplySelfWithProgress(ctx context.Context, onProgress ProgressFn) (*SelfCheckResult, error) {
	report := func(pct int, stage string) {
		if onProgress != nil {
			onProgress(pct, stage)
		}
	}
	cur := version.Current()
	exePath := ResolveExecutablePath()
	report(4, "Syncing suite repository metadata...")

	repoDir := FindSuiteRepoDir()
	if repoDir != "" && os.Getenv("ANTIGRAVITY_TEST") != "1" {
		if st, err := os.Stat(filepath.Join(repoDir, ".git")); err == nil && st.IsDir() {
			dirtyOut, _ := exec.Command("git", "-C", repoDir, "-c", "core.fileMode=false", "status", "--porcelain", "--untracked-files=no").Output()
			if len(strings.TrimSpace(string(dirtyOut))) == 0 {
				_ = exec.Command("git", "-C", repoDir, "-c", "core.fileMode=false", "pull", "--ff-only", "--quiet", "origin", "main").Run()
			}
		}
	}

	report(8, "Checking latest release & version...")
	repoVer, _ := FetchRemoteSuiteVersion(ctx)
	if repoVer == "" && repoDir != "" {
		if raw, err := os.ReadFile(filepath.Join(repoDir, "VERSION")); err == nil {
			repoVer = strings.TrimPrefix(strings.TrimSpace(string(raw)), "v")
		}
	}

	src, srcErr := selfupdate.NewGitHubSource(selfupdate.GitHubConfig{})
	if srcErr == nil {
		if up, err := selfupdate.NewUpdater(selfupdate.Config{Source: src}); err == nil {
			if rel, found, detErr := up.DetectLatest(ctx, selfupdate.ParseSlug(RepoSlug)); detErr == nil && found && rel != nil {
				if isVersionGreater(rel.Version(), cur) && (repoVer == "" || !isVersionGreater(repoVer, rel.Version())) {
					lowerAsset := strings.ToLower(rel.AssetName)
					isRawBinary := rel.AssetURL != "" && !strings.HasSuffix(lowerAsset, ".tar.gz") && !strings.HasSuffix(lowerAsset, ".tgz") && !strings.HasSuffix(lowerAsset, ".zip")
					if isRawBinary && exePath != "" {
						tmpDl := fmt.Sprintf("%s.dl.%d", exePath, os.Getpid())
						if runtime.GOOS == "windows" {
							tmpDl += ".exe"
						}
						if dErr := downloadRawBinaryWithProgress(ctx, rel.AssetURL, int64(rel.AssetByteSize), rel.Version(), tmpDl, report); dErr == nil {
							report(95, "Installing downloaded binary...")
							if rErr := replaceExeFile(tmpDl, exePath); rErr == nil {
								SyncSiblingBinaries(exePath)
								report(100, fmt.Sprintf("Updated to v%s — restarting...", rel.Version()))
								return &SelfCheckResult{
									CurrentVersion:   cur,
									LatestVersion:    rel.Version(),
									RepoVersion:      repoVer,
									UpdateAvailable:  false,
									ReleaseAvailable: true,
									ReleaseURL:       rel.URL,
									AssetName:        rel.AssetName,
								}, nil
							}
							_ = os.Remove(tmpDl)
						}
					}
					report(35, fmt.Sprintf("Downloading v%s release archive...", rel.Version()))
					if latest, uErr := up.UpdateSelf(ctx, cur, selfupdate.ParseSlug(RepoSlug)); uErr == nil {
						report(96, "Finalizing binary update...")
						SyncSiblingBinaries(exePath)
						report(100, fmt.Sprintf("Updated to v%s — restarting...", latest.Version()))
						return &SelfCheckResult{
							CurrentVersion:   cur,
							LatestVersion:    latest.Version(),
							RepoVersion:      repoVer,
							UpdateAvailable:  false,
							ReleaseAvailable: true,
							ReleaseURL:       latest.URL,
							AssetName:        latest.AssetName,
						}, nil
					}
				}
			}
		}
	}

	// Fallback / unreleased main commits: rebuild from local Go source when toolchain & repo exist.
	if repoDir != "" && exePath != "" {
		if _, err := exec.LookPath("go"); err == nil {
			report(35, "Building updated Antigravity Turbo from source...")
			tmpOut := fmt.Sprintf("%s.new.%d", exePath, os.Getpid())
			if runtime.GOOS == "windows" {
				tmpOut += ".exe"
			}
			ldflags := "-s -w -X 'gioui.org/app.ID=antigravity-turbo'"
			if runtime.GOOS == "windows" {
				ldflags = "-s -w -H windowsgui -X 'gioui.org/app.ID=antigravity-turbo'"
			}
			cmd := exec.CommandContext(ctx, "go", "build", "-mod=mod", "-ldflags="+ldflags, "-o", tmpOut, "./cmd/antigravity-turbo")
			cmd.Dir = repoDir
			out, bErr := cmd.CombinedOutput()
			if bErr == nil {
				report(92, "Replacing executable binary...")
				if rErr := replaceExeFile(tmpOut, exePath); rErr == nil {
					SyncSiblingBinaries(exePath)
					newVer := repoVer
					if newVer == "" {
						newVer = cur
					}
					report(100, fmt.Sprintf("Rebuilt v%s — restarting...", newVer))
					return &SelfCheckResult{
						CurrentVersion:  cur,
						LatestVersion:   newVer,
						RepoVersion:     repoVer,
						UpdateAvailable: false,
						Reason:          "Rebuilt from local repository source",
					}, nil
				}
			} else {
				_ = os.Remove(tmpOut)
				return nil, fmt.Errorf("local Go rebuild failed: %w (%s)", bErr, strings.TrimSpace(string(out)))
			}
		}
	}

	// Last resort: standard go-selfupdate (e.g. if release matches or error diagnostic is useful).
	if srcErr != nil {
		return nil, srcErr
	}
	up, err := selfupdate.NewUpdater(selfupdate.Config{Source: src})
	if err != nil {
		return nil, err
	}
	report(40, "Downloading release via GitHub updater...")
	latest, err := up.UpdateSelf(ctx, cur, selfupdate.ParseSlug(RepoSlug))
	if err != nil {
		return nil, fmt.Errorf("self-update failed (%s/%s): %w", runtime.GOOS, runtime.GOARCH, err)
	}
	report(96, "Syncing sibling binary paths...")
	SyncSiblingBinaries(exePath)
	report(100, fmt.Sprintf("Updated to v%s — restarting...", latest.Version()))
	return &SelfCheckResult{
		CurrentVersion:  cur,
		LatestVersion:   latest.Version(),
		RepoVersion:     repoVer,
		UpdateAvailable: false,
		ReleaseURL:      latest.URL,
		AssetName:       latest.AssetName,
	}, nil
}
