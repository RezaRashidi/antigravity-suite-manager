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
			link := filepath.FromSlash(hdr.Linkname)
			if filepath.IsAbs(link) {
				continue
			}
			resolved := filepath.Clean(filepath.Join(filepath.Dir(targetPath), link))
			if !strings.HasPrefix(resolved, cleanDest+string(filepath.Separator)) && resolved != cleanDest {
				continue
			}
			_ = os.Remove(targetPath)
			_ = os.MkdirAll(filepath.Dir(targetPath), 0o755)
			if err := os.Symlink(hdr.Linkname, targetPath); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
				return err
			}
			if realParent, err := filepath.EvalSymlinks(filepath.Dir(targetPath)); err == nil {
				realDest, dErr := filepath.EvalSymlinks(cleanDest)
				if dErr == nil && !strings.HasPrefix(realParent, realDest+string(filepath.Separator)) && realParent != realDest {
					return fmt.Errorf("refusing extract through symlinked parent %s", filepath.Dir(targetPath))
				}
			}
			mode := os.FileMode(hdr.Mode)
			if mode == 0 {
				mode = 0o644
			}
			if lfi, err := os.Lstat(targetPath); err == nil && lfi.Mode()&os.ModeSymlink != 0 {
				_ = os.Remove(targetPath)
			} else {
				_ = os.Remove(targetPath)
			}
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
		refreshAppAsarOrig(cleanDest)
	}
	if cb != nil {
		cb("extract", 100, "Extracted into "+cleanDest)
	}
	return nil
}
