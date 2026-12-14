package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
	selfupdate "github.com/creativeprojects/go-selfupdate"
)

// ProgressFn reports self-update progress (0-100) and human-readable stage text.
type ProgressFn func(pct int, stage string)

func formatDownloadBytes(n int64) string {
	if n >= 1024*1024 {
		return fmt.Sprintf("%.1f MB", float64(n)/(1024*1024))
	}
	if n >= 1024 {
		return fmt.Sprintf("%.0f KB", float64(n)/1024)
	}
	return fmt.Sprintf("%d B", n)
}

func verifyExecutableMagic(filePath string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	var hdr [4]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return fmt.Errorf("failed reading executable header: %w", err)
	}
	switch runtime.GOOS {
	case "windows":
		if hdr[0] != 'M' || hdr[1] != 'Z' {
			return fmt.Errorf("downloaded file is not a valid PE executable")
		}
	case "darwin":
		isMachO := (hdr[0] == 0xcf && hdr[1] == 0xfa && hdr[2] == 0xed && hdr[3] == 0xfe) ||
			(hdr[0] == 0xfe && hdr[1] == 0xed && hdr[2] == 0xfa && hdr[3] == 0xcf) ||
			(hdr[0] == 0xca && hdr[1] == 0xfe && hdr[2] == 0xba && hdr[3] == 0xbe)
		if !isMachO {
			return fmt.Errorf("downloaded file is not a valid Mach-O executable")
		}
	default:
		if hdr[0] != 0x7f || hdr[1] != 'E' || hdr[2] != 'L' || hdr[3] != 'F' {
			return fmt.Errorf("downloaded file is not a valid ELF executable")
		}
	}
	return nil
}

func fetchReleaseSHA256(ctx context.Context, cl *http.Client, assetURL, assetName string) string {
	idx := strings.LastIndex(assetURL, "/")
	if idx <= 0 || strings.TrimSpace(assetName) == "" {
		return ""
	}
	baseURL := assetURL[:idx+1]
	// Release workflow publishes SHA256SUMS.txt; keep checksums.txt fallback only if 404.
	for _, manifestName := range []string{"SHA256SUMS.txt", "checksums.txt"} {
		chkURL := baseURL + manifestName
		if validateUpdateFetchURL(ctx, chkURL) != nil {
			return ""
		}
		cCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		req, err := http.NewRequestWithContext(cCtx, http.MethodGet, chkURL, nil)
		if err != nil {
			cancel()
			continue
		}
		req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
		resp, err := cl.Do(req)
		if err != nil || resp == nil {
			cancel()
			continue
		}
		raw, rErr := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
		status := resp.StatusCode
		_ = resp.Body.Close()
		cancel()
		if status < 200 || status >= 300 || rErr != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 2 && (fields[1] == assetName || strings.HasSuffix(fields[1], "/"+assetName)) {
				sum := strings.ToLower(strings.TrimSpace(fields[0]))
				if isHexSHA256(sum) {
					return sum
				}
			}
		}
	}
	return ""
}

func isHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func verifyFileSHA256(filePath, wantHex string) error {
	cleanWant := strings.ToLower(strings.TrimSpace(wantHex))
	if cleanWant == "" {
		return fmt.Errorf("missing expected SHA-256 checksum for %s", filepath.Base(filePath))
	}
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != cleanWant {
		return fmt.Errorf("SHA-256 checksum mismatch: got %s, want %s", got, cleanWant)
	}
	return nil
}

func checkDownloadRedirect(r *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return fmt.Errorf("stopped after 10 redirects")
	}
	if len(via) > 0 && strings.EqualFold(via[len(via)-1].URL.Scheme, "https") && !strings.EqualFold(r.URL.Scheme, "https") {
		return fmt.Errorf("refusing HTTPS to %s redirect downgrade", r.URL.Scheme)
	}
	if err := validateUpdateFetchURL(r.Context(), r.URL.String()); err != nil {
		return err
	}
	host := strings.ToLower(r.URL.Hostname())
	if (host != "github.com" && host != "api.github.com") || (len(via) > 0 && !strings.EqualFold(r.URL.Host, via[0].URL.Host)) {
		for _, hdr := range []string{"Authorization", "Proxy-Authorization", "X-Agy-Session-Token", "Cookie", "x-api-key", "x-goog-api-key"} {
			r.Header.Del(hdr)
		}
	}
	return nil
}

func downloadRawBinaryWithProgress(ctx context.Context, assetURL, assetName string, knownSize int64, ver, dstTmp string, report ProgressFn) error {
	client := newSafeUpdateHTTPClient(3 * time.Minute)
	return downloadRawBinaryWithClient(ctx, client, assetURL, assetName, knownSize, ver, dstTmp, report)
}

func downloadRawBinaryWithClient(ctx context.Context, client *http.Client, assetURL, assetName string, knownSize int64, ver, dstTmp string, report ProgressFn) error {
	if report == nil {
		report = func(int, string) {}
	}
	if err := validateUpdateFetchURL(ctx, assetURL); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "antigravity-turbo/"+version.Current())
	req.Header.Set("Accept", "application/octet-stream")
	if tok := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); tok != "" {
		host := strings.ToLower(req.URL.Hostname())
		if host == "github.com" || host == "api.github.com" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
	}
	if client.CheckRedirect == nil {
		client.CheckRedirect = checkDownloadRedirect
	}
	expectedSum := fetchReleaseSHA256(ctx, client, assetURL, assetName)
	if expectedSum == "" {
		return fmt.Errorf("missing SHA-256 checksum in release manifest for %s", assetName)
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d downloading release asset", resp.StatusCode)
	}
	total := resp.ContentLength
	if total > maxUpdateBinaryBytes {
		return fmt.Errorf("release asset size %d exceeds %d byte limit", total, maxUpdateBinaryBytes)
	}
	if total <= 0 && knownSize > 0 {
		total = knownSize
	}
	if err := os.MkdirAll(filepath.Dir(dstTmp), 0o755); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(filepath.Dir(dstTmp), ".update-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	limitedBody := io.LimitReader(resp.Body, maxUpdateBinaryBytes+1)
	buf := make([]byte, 64*1024)
	var written int64
	lastPct := 12
	lastTick := time.Now()
	report(12, fmt.Sprintf("Downloading v%s...", ver))
	for {
		n, rErr := limitedBody.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > maxUpdateBinaryBytes {
				_ = tmpFile.Close()
				return fmt.Errorf("downloaded release exceeds %d byte limit", maxUpdateBinaryBytes)
			}
			if _, wErr := tmpFile.Write(buf[:n]); wErr != nil {
				_ = tmpFile.Close()
				return wErr
			}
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
			_ = tmpFile.Close()
			return rErr
		}
	}
	if closeErr := tmpFile.Close(); closeErr != nil {
		return closeErr
	}
	if total > 0 && written != total {
		return fmt.Errorf("incomplete release download (%d / %d bytes)", written, total)
	}
	if written < 256*1024 {
		return fmt.Errorf("downloaded binary unexpectedly small (%d bytes)", written)
	}
	if err := verifyExecutableMagic(tmpPath); err != nil {
		return err
	}
	if err := verifyFileSHA256(tmpPath, expectedSum); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstTmp); err != nil {
		return err
	}
	cleanup = false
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
			gitStatusCtx, cancelStatus := context.WithTimeout(ctx, 10*time.Second)
			dirtyOut, _ := exec.CommandContext(gitStatusCtx, "git", "-C", repoDir, "-c", "core.fileMode=false", "status", "--porcelain", "--untracked-files=no").Output()
			cancelStatus()
			if len(strings.TrimSpace(string(dirtyOut))) == 0 {
				gitPullCtx, cancelPull := context.WithTimeout(ctx, 30*time.Second)
				_ = exec.CommandContext(gitPullCtx, "git", "-C", repoDir, "-c", "core.fileMode=false", "pull", "--ff-only", "--quiet", "origin", "main").Run()
				cancelPull()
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

	var srcErr error
	var src selfupdate.Source
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		src = newSafeGitHubSource()
	} else {
		srcErr = fmt.Errorf("skipped under ANTIGRAVITY_TEST=1")
	}
	detectChecked := false
	releaseUpToDate := false
	if srcErr == nil {
		validator := &selfupdate.ChecksumValidator{UniqueFilename: "SHA256SUMS.txt"}
		if up, err := selfupdate.NewUpdater(selfupdate.Config{Source: src, Validator: validator}); err == nil {
			rel, found, detErr := up.DetectLatest(ctx, selfupdate.ParseSlug(RepoSlug))
			if detErr == nil {
				detectChecked = true
				if !found || rel == nil || !isVersionGreater(rel.Version(), cur) {
					releaseUpToDate = true
				} else if repoVer == "" || !isVersionGreater(repoVer, rel.Version()) {
					lowerAsset := strings.ToLower(rel.AssetName)
					isRawBinary := rel.AssetURL != "" && !strings.HasSuffix(lowerAsset, ".tar.gz") && !strings.HasSuffix(lowerAsset, ".tgz") && !strings.HasSuffix(lowerAsset, ".zip")
					if isRawBinary && exePath != "" {
						dlPattern := filepath.Base(exePath) + ".dl-*"
						if runtime.GOOS == "windows" {
							dlPattern += ".exe"
						}
						tmpDlFile, tErr := os.CreateTemp(filepath.Dir(exePath), dlPattern)
						if tErr != nil {
							return nil, fmt.Errorf("create temp binary: %w", tErr)
						}
						tmpDl := tmpDlFile.Name()
						_ = tmpDlFile.Close()
						dErr := downloadRawBinaryWithProgress(ctx, rel.AssetURL, rel.AssetName, int64(rel.AssetByteSize), rel.Version(), tmpDl, report)
						if dErr != nil {
							_ = os.Remove(tmpDl)
							return nil, fmt.Errorf("release download/verification failed: %w", dErr)
						}
						report(95, "Installing downloaded binary...")
						if rErr := replaceExeFile(tmpDl, exePath); rErr != nil {
							_ = os.Remove(tmpDl)
							return nil, fmt.Errorf("failed replacing binary: %w", rErr)
						}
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
					report(35, fmt.Sprintf("Downloading v%s release archive...", rel.Version()))
					if uErr := up.UpdateTo(ctx, rel, exePath); uErr != nil {
						return nil, fmt.Errorf("release archive update/checksum failed: %w", uErr)
					}
					report(96, "Finalizing binary update...")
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
			}
		}
	}

	// Fallback / unreleased main commits: rebuild from local Go source when toolchain & repo exist.
	if repoDir != "" && exePath != "" {
		if _, err := exec.LookPath("go"); err == nil {
			report(35, "Building updated Antigravity Turbo from source...")
			outPattern := filepath.Base(exePath) + ".new-*"
			if runtime.GOOS == "windows" {
				outPattern += ".exe"
			}
			tmpOutFile, tErr := os.CreateTemp(filepath.Dir(exePath), outPattern)
			if tErr != nil {
				return nil, fmt.Errorf("create temp build output: %w", tErr)
			}
			tmpOut := tmpOutFile.Name()
			_ = tmpOutFile.Close()
			ldflags := "-s -w -X 'gioui.org/app.ID=antigravity-turbo'"
			if runtime.GOOS == "windows" {
				ldflags = "-s -w -H windowsgui -X 'gioui.org/app.ID=antigravity-turbo'"
			}
			cmd := exec.CommandContext(ctx, "go", "build", "-mod=mod", "-ldflags="+ldflags, "-o", tmpOut, "./cmd/antigravity-turbo")
			cmd.Dir = repoDir
			out, bErr := cmd.CombinedOutput()
			if bErr == nil {
				_ = os.Chmod(tmpOut, 0o755)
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
				} else {
					_ = os.Remove(tmpOut)
					return nil, fmt.Errorf("failed replacing executable binary: %w", rErr)
				}
			} else {
				_ = os.Remove(tmpOut)
				return nil, fmt.Errorf("local Go rebuild failed: %w (%s)", bErr, strings.TrimSpace(string(out)))
			}
		}
	}

	if srcErr != nil {
		return nil, srcErr
	}
	if detectChecked && releaseUpToDate {
		report(100, fmt.Sprintf("Already up to date (v%s)", cur))
		return &SelfCheckResult{
			CurrentVersion:  cur,
			LatestVersion:   cur,
			RepoVersion:     repoVer,
			UpdateAvailable: false,
			Reason:          "Already up to date",
		}, nil
	}
	up, err := selfupdate.NewUpdater(selfupdate.Config{
		Source:    src,
		Validator: &selfupdate.ChecksumValidator{UniqueFilename: "SHA256SUMS.txt"},
	})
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
