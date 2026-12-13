// Package asarutil extracts, inspects, and repacks Electron app.asar archives in Pure Go.
package asarutil

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"golift.io/asar"
)

const (
	maxAsarEntryBytes int64 = 512 * 1024 * 1024
	maxAsarTotalBytes int64 = 2 * 1024 * 1024 * 1024
)

// ReadFile reads one packed (or .unpacked) entry directly from an ASAR archive without extracting everything.
func ReadFile(asarPath, relPath string) ([]byte, error) {
	want := strings.TrimPrefix(filepath.ToSlash(relPath), "/")
	r, err := asar.Open(asarPath)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	for _, f := range r.Files {
		if f.Name == want {
			if f.Unpacked {
				return os.ReadFile(filepath.Join(asarPath+".unpacked", filepath.FromSlash(want)))
			}
			if !f.Packed() {
				return nil, fmt.Errorf("%s is not a readable file", want)
			}
			sr, err := f.Open()
			if err != nil {
				return nil, err
			}
			return io.ReadAll(sr)
		}
	}
	return nil, os.ErrNotExist
}

// Extract extracts all files from asarPath into destDir and returns the set of relative paths that were unpacked.
func Extract(asarPath, destDir string) (map[string]bool, error) {
	unpackedSet := map[string]bool{}
	r, err := asar.Open(asarPath)
	if err != nil {
		return nil, err
	}
	defer r.Close()

	cleanDest := filepath.Clean(destDir)
	if err := os.MkdirAll(cleanDest, 0o755); err != nil {
		return nil, err
	}
	unpackedSrcRoot := filepath.Clean(asarPath + ".unpacked")
	budget := maxAsarTotalBytes

	for _, f := range r.Files {
		rel := strings.TrimPrefix(filepath.ToSlash(f.Name), "/")
		if rel == "" {
			continue
		}
		target := filepath.Join(cleanDest, filepath.FromSlash(rel))
		if !safefs.IsWithinDir(cleanDest, target) {
			continue
		}
		if f.IsDir() {
			if err := safefs.EnsureSafeDir(cleanDest, target, 0o755); err != nil {
				return nil, err
			}
			continue
		}
		if f.IsLink() {
			if err := safefs.ValidateSafeSymlinkTarget(cleanDest, target, f.Link); err != nil {
				return nil, err
			}
			_ = os.Remove(target)
			if err := os.Symlink(f.Link, target); err != nil && runtime.GOOS != "windows" {
				return nil, err
			}
			continue
		}
		if err := safefs.EnsureSafeDir(cleanDest, filepath.Dir(target), 0o755); err != nil {
			return nil, err
		}
		if lfi, err := os.Lstat(target); err == nil && lfi.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(target)
		}
		mode := os.FileMode(0o644)
		if f.Executable {
			mode = 0o755
		}
		mode &= os.ModePerm
		if f.Unpacked {
			unpackedSet[rel] = true
			src := filepath.Join(unpackedSrcRoot, filepath.FromSlash(rel))
			if !safefs.IsWithinDir(unpackedSrcRoot, src) {
				return nil, fmt.Errorf("unpacked path %s escapes unpacked root", rel)
			}
			if lfi, lErr := os.Lstat(src); lErr == nil && lfi.Mode()&os.ModeSymlink != 0 {
				resolvedSrc, eErr := filepath.EvalSymlinks(src)
				if eErr != nil || !safefs.IsWithinDir(unpackedSrcRoot, resolvedSrc) {
					return nil, fmt.Errorf("unsafe unpacked symlink %s", src)
				}
			}
			srcFile, err := os.Open(src)
			if err != nil {
				return nil, fmt.Errorf("read unpacked %s: %w", src, err)
			}
			_, wErr := safefs.WriteStreamAtomic(target, srcFile, mode, maxAsarEntryBytes, &budget)
			_ = srcFile.Close()
			if wErr != nil {
				return nil, wErr
			}
			continue
		}
		sr, err := f.Open()
		if err != nil {
			return nil, err
		}
		if _, err := safefs.WriteStreamAtomic(target, sr, mode, maxAsarEntryBytes, &budget); err != nil {
			return nil, err
		}
	}
	return unpackedSet, nil
}

// Pack repacks srcDir into asarPath using golift.io/asar, keeping previously unpacked paths or .node/.exe/.so files unpacked.
func Pack(asarPath, srcDir string, unpackedSet map[string]bool) error {
	return asar.Pack(asarPath, srcDir, asar.Options{
		Unpack: func(name string) bool {
			norm := strings.TrimPrefix(filepath.ToSlash(name), "/")
			if unpackedSet[norm] {
				return true
			}
			low := strings.ToLower(norm)
			if strings.HasSuffix(low, ".node") || strings.Contains(low, ".unpacked") {
				return true
			}
			return false
		},
	})
}
