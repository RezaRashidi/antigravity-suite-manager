package backups

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

const (
	maxBackupEntryBytes int64 = 256 * 1024 * 1024
	maxBackupTotalBytes int64 = 2 * 1024 * 1024 * 1024
)

// Restore safely restores files from a backup .tar.gz / .tgz / .zip into the user's home directory (blocking path traversal and symlinks).
func Restore(archivePath string) (int, error) {
	if strings.HasSuffix(strings.ToLower(archivePath), ".zip") {
		return restoreZip(archivePath)
	}
	f, err := os.Open(archivePath)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	gr, err := gzip.NewReader(f)
	if err != nil {
		return 0, err
	}
	defer gr.Close()
	tr := tar.NewReader(gr)
	home := filepath.Clean(paths.HomeDir())
	if err := os.MkdirAll(home, 0o700); err != nil {
		return 0, err
	}
	restored := 0
	budget := maxBackupTotalBytes

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return restored, err
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA {
			continue
		}
		cleanRel := filepath.Clean(filepath.FromSlash(hdr.Name))
		if cleanRel == "" || cleanRel == "." || filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
			continue
		}
		dst := filepath.Join(home, cleanRel)
		if !safefs.IsWithinDir(home, dst) {
			continue
		}
		if err := safefs.EnsureSafeDir(home, filepath.Dir(dst), 0o700); err != nil {
			return restored, err
		}
		if lfi, err := os.Lstat(dst); err == nil && lfi.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(dst)
		}
		if hdr.Size < 0 || hdr.Size > maxBackupEntryBytes || hdr.Size > budget {
			return restored, fmt.Errorf("backup entry %s size %d exceeds restore limit", hdr.Name, hdr.Size)
		}
		mode := os.FileMode(0o600)
		if hdr.Mode&0o100 != 0 {
			mode = 0o700
		}
		if _, err := safefs.WriteStreamAtomic(dst, tr, mode, maxBackupEntryBytes, &budget); err != nil {
			return restored, err
		}
		restored++
	}
	return restored, nil
}

func restoreZip(archivePath string) (int, error) {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return 0, err
	}
	defer zr.Close()
	home := filepath.Clean(paths.HomeDir())
	if err := os.MkdirAll(home, 0o700); err != nil {
		return 0, err
	}
	restored := 0
	budget := maxBackupTotalBytes
	for _, zf := range zr.File {
		if zf.FileInfo().IsDir() || zf.Mode()&os.ModeSymlink != 0 {
			continue
		}
		cleanRel := filepath.Clean(filepath.FromSlash(zf.Name))
		if cleanRel == "" || cleanRel == "." || filepath.IsAbs(cleanRel) || strings.HasPrefix(cleanRel, "..") {
			continue
		}
		dst := filepath.Join(home, cleanRel)
		if !safefs.IsWithinDir(home, dst) {
			continue
		}
		if err := safefs.EnsureSafeDir(home, filepath.Dir(dst), 0o700); err != nil {
			return restored, err
		}
		if lfi, err := os.Lstat(dst); err == nil && lfi.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(dst)
		}
		if zf.UncompressedSize64 > uint64(maxBackupEntryBytes) || zf.UncompressedSize64 > uint64(budget) {
			return restored, fmt.Errorf("backup zip entry %s size %d exceeds restore limit", zf.Name, zf.UncompressedSize64)
		}
		rc, err := zf.Open()
		if err != nil {
			return restored, err
		}
		mode := os.FileMode(0o600)
		if zf.Mode()&0o100 != 0 {
			mode = 0o700
		}
		_, copyErr := safefs.WriteStreamAtomic(dst, rc, mode, maxBackupEntryBytes, &budget)
		_ = rc.Close()
		if copyErr != nil {
			return restored, copyErr
		}
		restored++
	}
	return restored, nil
}

// CleanCache removes temporary installer archives from os.TempDir()/antigravity-cache and suite cache dir.
func CleanCache() (int, error) {
	cnt := 0
	for _, dir := range []string{filepath.Join(os.TempDir(), "antigravity-cache"), paths.CacheDir()} {
		ents, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range ents {
			if e.IsDir() {
				continue
			}
			low := strings.ToLower(e.Name())
			if strings.HasSuffix(low, ".tar.gz") || strings.HasSuffix(low, ".zip") || strings.HasSuffix(low, ".exe") || strings.HasSuffix(low, ".tgz") {
				if os.Remove(filepath.Join(dir, e.Name())) == nil {
					cnt++
				}
			}
		}
	}
	return cnt, nil
}

// CleanData cleans scoped application/history/ide caches safely in Pure Go.
func CleanData(scope string) (int, error) {
	sc := strings.ToLower(strings.TrimSpace(scope))
	home := paths.HomeDir()
	var targets []string
	appCfg := filepath.Join(home, ".config", "Antigravity")
	ideCfg := filepath.Join(home, ".config", "Antigravity IDE")
	if runtime.GOOS == "windows" {
		if ad := os.Getenv("APPDATA"); ad != "" {
			appCfg = filepath.Join(ad, "Antigravity")
			ideCfg = filepath.Join(ad, "Antigravity IDE")
		}
	}
	switch sc {
	case "app":
		targets = []string{filepath.Join(appCfg, "Cache"), filepath.Join(appCfg, "CachedData"), filepath.Join(appCfg, "Code Cache")}
	case "ide":
		targets = []string{filepath.Join(ideCfg, "Cache"), filepath.Join(ideCfg, "CachedData"), filepath.Join(ideCfg, "Code Cache")}
	case "history":
		targets = []string{filepath.Join(home, ".gemini", "antigravity", "conversations")}
	case "all":
		targets = []string{
			filepath.Join(appCfg, "Cache"),
			filepath.Join(appCfg, "CachedData"),
			filepath.Join(ideCfg, "Cache"),
			filepath.Join(ideCfg, "CachedData"),
		}
	default:
		return 0, fmt.Errorf("unsupported clean scope %q (use app|ide|history|all)", scope)
	}
	removed := 0
	for _, t := range targets {
		if _, err := os.Stat(t); err == nil {
			if os.RemoveAll(t) == nil {
				removed++
			}
		}
	}
	return removed, nil
}
