package installer

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const maxInstallerDownloadBytes int64 = 2 * 1024 * 1024 * 1024

// Download fetches rel into the cache directory if not already present, reporting progress.
func Download(ctx context.Context, rel *Release, force bool, cb ProgressCallback) (string, error) {
	return downloadWithClient(ctx, httpClient(20*time.Minute), rel, force, cb)
}

func downloadWithClient(ctx context.Context, cl *http.Client, rel *Release, force bool, cb ProgressCallback) (string, error) {
	if rel.Cached && rel.CachePath != "" && !force {
		if st, err := os.Stat(rel.CachePath); err == nil && st.Size() > 1024*1024 {
			if cb != nil {
				cb("download", 100, "Using cached archive "+rel.CachePath)
			}
			return rel.CachePath, nil
		}
	}
	if !strings.Contains(rel.URL, "://") {
		return "", fmt.Errorf("release %s %s is a local-only cached entry with no upstream download URL", rel.Target, rel.Version)
	}
	cacheDir := paths.CacheDir()
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		return "", err
	}
	dest := filepath.Join(cacheDir, rel.Filename)
	partFile, err := os.CreateTemp(cacheDir, rel.Filename+".part-*")
	if err != nil {
		return "", err
	}
	part := partFile.Name()
	_ = partFile.Close()

	if cb != nil {
		cb("download", 0, "Probing "+rel.URL)
	}
	probeCtx, probeCancel := context.WithTimeout(ctx, 15*time.Second)
	totalLen, supportsRange := probeDownloadMeta(probeCtx, cl, rel.URL)
	probeCancel()
	if totalLen > maxInstallerDownloadBytes {
		_ = os.Remove(part)
		return "", fmt.Errorf("download size %d exceeds %d byte limit", totalLen, maxInstallerDownloadBytes)
	}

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
	out, err := os.OpenFile(partPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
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
	var tickerWg sync.WaitGroup
	if cb != nil {
		tickerDone = make(chan struct{})
		tickerWg.Add(1)
		go func() {
			defer tickerWg.Done()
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

	if int64(workers) > total {
		workers = int(total)
	}
	if workers < 1 {
		workers = 1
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
					maxWrite := (e - off) + 1
					if int64(n) > maxWrite {
						n = int(maxWrite)
					}
					if n > 0 {
						if _, wErr := out.WriteAt(buf[:n], off); wErr != nil {
							errCh <- wErr
							cancel()
							return
						}
						off += int64(n)
						written.Add(int64(n))
					}
					if off > e {
						break
					}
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
		tickerWg.Wait()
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

	total := resp.ContentLength
	if total > maxInstallerDownloadBytes {
		return fmt.Errorf("download size %d exceeds %d byte limit", total, maxInstallerDownloadBytes)
	}
	out, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}

	var written int64
	buf := make([]byte, 512*1024)
	started := time.Now()
	lastReport := started.Add(-time.Second)
	for {
		n, rErr := resp.Body.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > maxInstallerDownloadBytes {
				_ = out.Close()
				return fmt.Errorf("download exceeded %d byte limit", maxInstallerDownloadBytes)
			}
			if _, wErr := out.Write(buf[:n]); wErr != nil {
				_ = out.Close()
				return wErr
			}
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
	if err := out.Close(); err != nil {
		return err
	}
	if total > 0 && written != total {
		return fmt.Errorf("incomplete download (%d / %d bytes)", written, total)
	}
	return nil
}
