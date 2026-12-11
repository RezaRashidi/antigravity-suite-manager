package installer

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const (
	AppReleasesAPI = "https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/releases"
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
	cfgPath := filepath.Join(paths.ConfigDir(), "proxy_config.json")
	var cfg struct {
		Mode string `json:"mode"`
		URL  string `json:"url"`
	}
	if raw, err := os.ReadFile(cfgPath); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	mode := strings.ToLower(strings.TrimSpace(cfg.Mode))
	rawURL := strings.TrimSpace(cfg.URL)
	if mode == "direct" || mode == "tun" {
		return nil
	}
	if rawURL != "" && (mode == "manual" || mode == "auto" || mode == "") {
		if u, err := url.Parse(rawURL); err == nil && u.Scheme != "" {
			return http.ProxyURL(u)
		}
	}
	if mode == "auto" || mode == "" {
		envSet := os.Getenv("HTTPS_PROXY") != "" || os.Getenv("https_proxy") != "" || os.Getenv("HTTP_PROXY") != "" || os.Getenv("http_proxy") != ""
		if envSet {
			return http.ProxyFromEnvironment
		}
		if os.Getenv("ANTIGRAVITY_TEST") != "1" {
			rep := netprobe.Discover()
			if !rep.TunActive && len(rep.Candidates) > 0 {
				for _, c := range rep.Candidates {
					if c.Running && c.URL != "" {
						if u, err := url.Parse(c.URL); err == nil && u.Scheme != "" {
							return http.ProxyURL(u)
						}
					}
				}
			}
		}
	}
	return http.ProxyFromEnvironment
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
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiURL, nil)
	if err == nil {
		req.Header.Set("User-Agent", "Antigravity-Turbo")
		resp, err := httpClient(10 * time.Second).Do(req)
		if err == nil {
			defer resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				var items []rawReleaseItem
				if json.NewDecoder(resp.Body).Decode(&items) == nil {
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
	sort.Slice(out, func(i, j int) bool {
		vi, ei := semver.NewVersion(out[i].Version)
		vj, ej := semver.NewVersion(out[j].Version)
		if ei == nil && ej == nil {
			return vi.GreaterThan(vj)
		}
		return out[i].Version > out[j].Version
	})
	return out, nil
}

// ResolveTarget picks a Release for version ("", "latest", "prev", exact version, or direct https URL).
func ResolveTarget(ctx context.Context, target, versionOrURL, currentVer string) (*Release, error) {
	v := strings.TrimSpace(versionOrURL)
	if strings.HasPrefix(v, "http://") || strings.HasPrefix(v, "https://") {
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

// Download fetches rel into the cache directory if not already present, reporting progress.
func Download(ctx context.Context, rel *Release, force bool, cb ProgressCallback) (string, error) {
	if rel.Cached && rel.CachePath != "" && !force {
		if st, err := os.Stat(rel.CachePath); err == nil && st.Size() > 1024*1024 {
			if cb != nil {
				cb("download", 100, "Using cached archive "+rel.CachePath)
			}
			return rel.CachePath, nil
		}
	}
	cacheDir := paths.CacheDir()
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return "", err
	}
	dest := filepath.Join(cacheDir, rel.Filename)
	part := fmt.Sprintf("%s.part.%d", dest, os.Getpid())
	_ = os.Remove(part)

	if cb != nil {
		cb("download", 0, "Probing "+rel.URL)
	}
	cl := httpClient(20 * time.Minute)
	probeCtx, probeCancel := context.WithTimeout(ctx, 15*time.Second)
	totalLen, supportsRange := probeDownloadMeta(probeCtx, cl, rel.URL)
	probeCancel()

	if supportsRange && totalLen >= 8*1024*1024 {
		workers := 6
		if totalLen < 32*1024*1024 {
			workers = 4
		}
		if err := downloadSegmented(ctx, cl, rel.URL, part, totalLen, workers, cb); err == nil {
			if err := os.Rename(part, dest); err != nil {
				_ = os.Remove(part)
				return "", err
			}
			if cb != nil {
				cb("download", 100, "Saved "+dest)
			}
			return dest, nil
		}
		_ = os.Remove(part)
	}

	if err := downloadSingleStream(ctx, cl, rel.URL, part, cb); err != nil {
		_ = os.Remove(part)
		return "", err
	}
	if err := os.Rename(part, dest); err != nil {
		_ = os.Remove(part)
		return "", err
	}
	if cb != nil {
		cb("download", 100, "Saved "+dest)
	}
	return dest, nil
}

func probeDownloadMeta(ctx context.Context, cl *http.Client, rawURL string) (int64, bool) {
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, rawURL, nil)
	if err != nil {
		return 0, false
	}
	req.Header.Set("User-Agent", "Antigravity-Turbo")
	resp, err := cl.Do(req)
	if err != nil || resp == nil {
		return 0, false
	}
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return 0, false
	}
	acceptRanges := strings.ToLower(resp.Header.Get("Accept-Ranges"))
	return resp.ContentLength, resp.ContentLength > 0 && strings.Contains(acceptRanges, "bytes")
}

func downloadSegmented(ctx context.Context, cl *http.Client, rawURL, partPath string, total int64, workers int, cb ProgressCallback) error {
	out, err := os.OpenFile(partPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if err := out.Truncate(total); err != nil {
		_ = out.Close()
		return err
	}

	var written atomic.Int64
	started := time.Now()
	segCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var tickerDone chan struct{}
	if cb != nil {
		tickerDone = make(chan struct{})
		go func() {
			t := time.NewTicker(250 * time.Millisecond)
			defer t.Stop()
			for {
				select {
				case <-tickerDone:
					return
				case <-segCtx.Done():
					return
				case <-t.C:
					w := written.Load()
					pct := int((w * 100) / total)
					if pct > 99 {
						pct = 99
					}
					el := time.Since(started).Seconds()
					speed := ""
					if el > 0.3 && w > 0 {
						speed = fmt.Sprintf(" • %.1f MB/s", (float64(w)/(1024*1024))/el)
					}
					cb("download", pct, fmt.Sprintf("Downloaded %d / %d MB (%d workers)%s", w/(1024*1024), total/(1024*1024), workers, speed))
				}
			}
		}()
	}

	chunk := total / int64(workers)
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		start := int64(i) * chunk
		end := start + chunk - 1
		if i == workers-1 {
			end = total - 1
		}
		wg.Add(1)
		go func(s, e int64) {
			defer wg.Done()
			req, err := http.NewRequestWithContext(segCtx, http.MethodGet, rawURL, nil)
			if err != nil {
				errCh <- err
				cancel()
				return
			}
			req.Header.Set("User-Agent", "Antigravity-Turbo")
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", s, e))
			resp, err := cl.Do(req)
			if err != nil {
				errCh <- err
				cancel()
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusPartialContent {
				errCh <- fmt.Errorf("expected HTTP 206, got %d", resp.StatusCode)
				cancel()
				return
			}
			buf := make([]byte, 512*1024)
			off := s
			for {
				n, rErr := resp.Body.Read(buf)
				if n > 0 {
					if _, wErr := out.WriteAt(buf[:n], off); wErr != nil {
						errCh <- wErr
						cancel()
						return
					}
					off += int64(n)
					written.Add(int64(n))
				}
				if rErr == io.EOF {
					break
				}
				if rErr != nil {
					errCh <- rErr
					cancel()
					return
				}
			}
		}(start, end)
	}
	wg.Wait()
	if tickerDone != nil {
		close(tickerDone)
	}
	close(errCh)
	if closeErr := out.Close(); closeErr != nil {
		return closeErr
	}
	for err := range errCh {
		if err != nil {
			return err
		}
	}
	if written.Load() != total {
		return fmt.Errorf("incomplete segmented download (%d / %d bytes)", written.Load(), total)
	}
	return nil
}

func downloadSingleStream(ctx context.Context, cl *http.Client, rawURL, partPath string, cb ProgressCallback) error {
	if cb != nil {
		cb("download", 0, "Downloading "+rawURL)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Antigravity-Turbo")
	resp, err := cl.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("download HTTP %d for %s", resp.StatusCode, rawURL)
	}

	out, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}

	total := resp.ContentLength
	var written int64
	buf := make([]byte, 512*1024)
	started := time.Now()
	lastReport := started.Add(-time.Second)
	for {
		n, rErr := resp.Body.Read(buf)
		if n > 0 {
			if _, wErr := out.Write(buf[:n]); wErr != nil {
				_ = out.Close()
				return wErr
			}
			written += int64(n)
			if cb != nil && time.Since(lastReport) >= 300*time.Millisecond {
				lastReport = time.Now()
				pct := 0
				if total > 0 {
					pct = int((written * 100) / total)
					if pct > 99 {
						pct = 99
					}
				}
				el := time.Since(started).Seconds()
				speed := ""
				if el > 0.3 {
					speed = fmt.Sprintf(" • %.1f MB/s", (float64(written)/(1024*1024))/el)
				}
				if total > 0 {
					cb("download", pct, fmt.Sprintf("Downloaded %d / %d MB%s", written/(1024*1024), total/(1024*1024), speed))
				} else {
					cb("download", pct, fmt.Sprintf("Downloaded %d MB%s", written/(1024*1024), speed))
				}
			}
		}
		if rErr == io.EOF {
			break
		}
		if rErr != nil {
			_ = out.Close()
			return rErr
		}
	}
	return out.Close()
}

// InstallPackage extracts a .tar.gz (Linux) or runs silent installer .exe (Windows) into destDir.
func InstallPackage(ctx context.Context, target, archivePath, destDir string, cb ProgressCallback) error {
	if cb != nil {
		cb("extract", 0, "Installing into "+destDir)
	}
	if strings.HasSuffix(strings.ToLower(archivePath), ".exe") {
		var cmd *exec.Cmd
		if target == "ide" {
			// Inno Setup silent install into custom directory
			cmd = exec.CommandContext(ctx, archivePath, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", "/DIR="+destDir)
		} else {
			// NSIS silent install (/D= must be last arg without quotes around the arg value)
			cmd = exec.CommandContext(ctx, archivePath, "/S", "/D="+destDir)
		}
		var outBuf bytes.Buffer
		cmd.Stdout = &outBuf
		cmd.Stderr = &outBuf
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("failed to start installer: %w", err)
		}
		waitCh := make(chan error, 1)
		go func() { waitCh <- cmd.Wait() }()
		started := time.Now()
		tick := time.NewTicker(800 * time.Millisecond)
		pct := 8
		var err error
	waitLoop:
		for {
			select {
			case err = <-waitCh:
				break waitLoop
			case <-tick.C:
				if cb != nil {
					if pct < 92 {
						pct += 4
					}
					el := int(time.Since(started).Seconds())
					cb("extract", pct, fmt.Sprintf("Running silent installer into %s (%ds elapsed)...", destDir, el))
				}
			}
		}
		tick.Stop()
		if err != nil {
			return fmt.Errorf("installer failed: %w (%s)", err, strings.TrimSpace(outBuf.String()))
		}
		if cb != nil {
			cb("extract", 100, "Installed "+destDir)
		}
		return nil
	}

	if err := os.MkdirAll(destDir, 0o755); err != nil {
		return err
	}
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(bufio.NewReaderSize(f, 512*1024))
	if err != nil {
		return err
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	copyBuf := make([]byte, 256*1024)
	cleanDest := filepath.Clean(destDir)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		// Strip leading top-level directory (--strip-components=1)
		parts := strings.SplitN(filepath.ToSlash(strings.TrimPrefix(hdr.Name, "./")), "/", 2)
		if len(parts) < 2 || parts[1] == "" {
			continue
		}
		rel := filepath.FromSlash(parts[1])
		targetPath := filepath.Join(cleanDest, rel)
		if !strings.HasPrefix(targetPath, cleanDest+string(filepath.Separator)) && targetPath != cleanDest {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(targetPath, os.FileMode(hdr.Mode)|0o755); err != nil {
				return err
			}
		case tar.TypeSymlink:
			_ = os.Remove(targetPath)
			_ = os.MkdirAll(filepath.Dir(targetPath), 0o755)
			if err := os.Symlink(hdr.Linkname, targetPath); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(hdr.Mode)
			if mode == 0 {
				mode = 0o644
			}
			_ = os.Remove(targetPath)
			w, err := os.OpenFile(targetPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			if _, err := io.CopyBuffer(w, tr, copyBuf); err != nil {
				_ = w.Close()
				return err
			}
			if err := w.Close(); err != nil {
				return err
			}
		}
	}
	if target == "app" {
		asarPath := filepath.Join(cleanDest, "resources", "app.asar")
		origPath := asarPath + ".orig"
		if raw, err := os.ReadFile(asarPath); err == nil {
			_ = os.WriteFile(origPath, raw, 0o644)
		}
	}
	if cb != nil {
		cb("extract", 100, "Extracted into "+cleanDest)
	}
	return nil
}
