// Package asarutil extracts, inspects, and repacks Electron app.asar archives in Pure Go.
package asarutil

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"golift.io/asar"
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
	unpackedSrcRoot := asarPath + ".unpacked"

	for _, f := range r.Files {
		rel := strings.TrimPrefix(filepath.ToSlash(f.Name), "/")
		if rel == "" {
			continue
		}
		target := filepath.Join(cleanDest, filepath.FromSlash(rel))
		if !strings.HasPrefix(target, cleanDest+string(filepath.Separator)) && target != cleanDest {
			continue
		}
		if f.IsDir() {
			if err := os.MkdirAll(target, 0o755); err != nil {
				return nil, err
			}
			continue
		}
		if f.IsLink() {
			link := filepath.FromSlash(f.Link)
			if link == "" || filepath.IsAbs(link) {
				return nil, fmt.Errorf("unsafe absolute symlink target %q in asar", f.Link)
			}
			resolved := filepath.Clean(filepath.Join(filepath.Dir(target), link))
			if !strings.HasPrefix(resolved, cleanDest+string(filepath.Separator)) && resolved != cleanDest {
				return nil, fmt.Errorf("symlink target %q escapes extract root", f.Link)
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return nil, err
			}
			_ = os.Remove(target)
			if err := os.Symlink(f.Link, target); err != nil && runtime.GOOS != "windows" {
				return nil, err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return nil, err
		}
		if lfi, err := os.Lstat(target); err == nil && lfi.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(target)
		}
		mode := os.FileMode(0o644)
		if f.Executable {
			mode = 0o755
		}
		if f.Unpacked {
			unpackedSet[rel] = true
			src := filepath.Join(unpackedSrcRoot, filepath.FromSlash(rel))
			data, err := os.ReadFile(src)
			if err != nil {
				return nil, fmt.Errorf("read unpacked %s: %w", src, err)
			}
			if err := os.WriteFile(target, data, mode); err != nil {
				return nil, err
			}
			continue
		}
		sr, err := f.Open()
		if err != nil {
			return nil, err
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return nil, err
		}
		if _, err := io.Copy(out, sr); err != nil {
			_ = out.Close()
			return nil, err
		}
		if err := out.Close(); err != nil {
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
