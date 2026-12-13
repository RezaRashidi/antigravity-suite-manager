package installer

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

const (
	maxTarEntryBytes int64 = 2 * 1024 * 1024 * 1024
	maxTarTotalBytes int64 = 4 * 1024 * 1024 * 1024
)

// InstallPackage extracts a .tar.gz (Linux) or runs silent installer .exe (Windows) into destDir.
func InstallPackage(ctx context.Context, target, archivePath, destDir string, cb ProgressCallback) error {
	if cb != nil {
		cb("extract", 0, "Installing into "+destDir)
	}
	if strings.HasSuffix(strings.ToLower(archivePath), ".exe") {
		return installWindowsExe(ctx, target, archivePath, destDir, cb)
	}
	return installTarball(target, archivePath, destDir, cb)
}

func installWindowsExe(ctx context.Context, target, archivePath, destDir string, cb ProgressCallback) error {
	cmd := buildWindowsExeCommand(ctx, target, archivePath, destDir)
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
	if target == "app" {
		refreshAppAsarOrig(destDir)
	}
	if cb != nil {
		cb("extract", 100, "Installed "+destDir)
	}
	return nil
}

func refreshAppAsarOrig(destDir string) {
	asarPath := filepath.Join(filepath.Clean(destDir), "resources", "app.asar")
	if raw, err := os.ReadFile(asarPath); err == nil {
		_ = os.WriteFile(asarPath+".orig", raw, 0o644)
	}
}

func installTarball(target, archivePath, destDir string, cb ProgressCallback) error {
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
	cleanDest := filepath.Clean(destDir)
	budget := maxTarTotalBytes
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
		if !safefs.IsWithinDir(cleanDest, targetPath) {
			continue
		}
		switch hdr.Typeflag {
		case tar.TypeDir:
			dirMode := (os.FileMode(hdr.Mode) & os.ModePerm) | 0o755
			if err := safefs.EnsureSafeDir(cleanDest, targetPath, dirMode); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if err := safefs.ValidateSafeSymlinkTarget(cleanDest, targetPath, hdr.Linkname); err != nil {
				continue
			}
			_ = os.Remove(targetPath)
			if err := os.Symlink(hdr.Linkname, targetPath); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := safefs.EnsureSafeDir(cleanDest, filepath.Dir(targetPath), 0o755); err != nil {
				return err
			}
			if hdr.Size < 0 || hdr.Size > maxTarEntryBytes || hdr.Size > budget {
				return fmt.Errorf("tar entry %s size %d exceeds extraction budget", hdr.Name, hdr.Size)
			}
			mode := os.FileMode(hdr.Mode) & os.ModePerm
			if mode == 0 {
				mode = 0o644
			}
			if lfi, err := os.Lstat(targetPath); err == nil && lfi.Mode()&os.ModeSymlink != 0 {
				_ = os.Remove(targetPath)
			}
			if _, err := safefs.WriteStreamAtomic(targetPath, tr, mode, maxTarEntryBytes, &budget); err != nil {
				return err
			}
		}
	}
	if target == "app" {
		refreshAppAsarOrig(cleanDest)
	}
	if cb != nil {
		cb("extract", 100, "Extracted into "+cleanDest)
	}
	return nil
}
