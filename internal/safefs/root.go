package safefs

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// ExtractRoot wraps Go's os.Root to perform kernel-confined directory creation,
// symlink validation, and bounded atomic file extraction inside a single root handle.
type ExtractRoot struct {
	root *os.Root
	base string
}

// OpenExtractRoot ensures destDir exists and returns a handle-confined ExtractRoot.
func OpenExtractRoot(destDir string, dirPerm os.FileMode) (*ExtractRoot, error) {
	perm := dirPerm & os.ModePerm
	if perm == 0 {
		perm = 0o755
	}
	cleanDest := filepath.Clean(destDir)
	if err := os.MkdirAll(cleanDest, perm); err != nil {
		return nil, err
	}
	r, err := os.OpenRoot(cleanDest)
	if err != nil {
		return nil, fmt.Errorf("open extract root %s: %w", cleanDest, err)
	}
	return &ExtractRoot{root: r, base: cleanDest}, nil
}

// Close releases the underlying os.Root file descriptor.
func (er *ExtractRoot) Close() error {
	if er == nil || er.root == nil {
		return nil
	}
	return er.root.Close()
}

func sanitizeRootRel(relPath string) (string, error) {
	slash := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(relPath)), "/")
	if slash == "" || slash == "." {
		return ".", nil
	}
	if slash == ".." || strings.HasPrefix(slash, "../") || strings.Contains(slash, "/../") || strings.ContainsRune(slash, 0) {
		return "", fmt.Errorf("unsafe relative path %q", relPath)
	}
	native := filepath.FromSlash(slash)
	if filepath.IsAbs(native) || filepath.VolumeName(native) != "" {
		return "", fmt.Errorf("absolute path %q disallowed inside extract root", relPath)
	}
	return native, nil
}

// MkdirAll creates relDir within the confined root using os.Root.MkdirAll.
func (er *ExtractRoot) MkdirAll(relDir string, perm os.FileMode) error {
	cleanRel, err := sanitizeRootRel(relDir)
	if err != nil {
		return err
	}
	if cleanRel == "." {
		return nil
	}
	p := perm & os.ModePerm
	if p == 0 {
		p = 0o755
	}
	return er.root.MkdirAll(cleanRel, p)
}

// Symlink validates linkTarget stays within the root and creates the symlink via os.Root.
func (er *ExtractRoot) Symlink(relPath, linkTarget string) error {
	cleanRel, err := sanitizeRootRel(relPath)
	if err != nil || cleanRel == "." {
		return fmt.Errorf("invalid symlink path %q", relPath)
	}
	trimmed := strings.TrimSpace(linkTarget)
	if trimmed == "" {
		return fmt.Errorf("empty symlink target")
	}
	slashTarget := filepath.ToSlash(trimmed)
	nativeTarget := filepath.FromSlash(slashTarget)
	if strings.HasPrefix(slashTarget, "/") || strings.HasPrefix(trimmed, "\\") || filepath.IsAbs(nativeTarget) || filepath.VolumeName(nativeTarget) != "" {
		return fmt.Errorf("unsafe absolute symlink target %q", linkTarget)
	}
	absLink := filepath.Join(er.base, cleanRel)
	if !IsWithinDir(er.base, filepath.Clean(filepath.Join(filepath.Dir(absLink), nativeTarget))) {
		return fmt.Errorf("symlink target %q escapes extract root", linkTarget)
	}
	parent := filepath.Dir(cleanRel)
	if parent != "." {
		realBase, rErr := filepath.EvalSymlinks(er.base)
		if rErr != nil {
			return fmt.Errorf("resolve extract root %s: %w", er.base, rErr)
		}
		cur := ""
		for _, seg := range strings.Split(filepath.ToSlash(parent), "/") {
			if seg == "" || seg == "." {
				continue
			}
			if cur == "" {
				cur = seg
			} else {
				cur = filepath.Join(cur, seg)
			}
			fi, lErr := er.root.Lstat(cur)
			if lErr == nil && fi.Mode()&os.ModeSymlink != 0 {
				resolved, eErr := filepath.EvalSymlinks(filepath.Join(er.base, cur))
				if eErr != nil {
					return fmt.Errorf("unresolvable symlink parent %s: %w", cur, eErr)
				}
				if !IsWithinDir(realBase, resolved) {
					return fmt.Errorf("symlink parent %s escapes extract root", cur)
				}
			}
		}
		if err := er.root.MkdirAll(parent, 0o755); err != nil {
			return err
		}
	}
	if err := ValidateSafeSymlinkTarget(er.base, absLink, trimmed); err != nil {
		return err
	}
	_ = er.root.Remove(cleanRel)
	err = er.root.Symlink(trimmed, cleanRel)
	if err != nil && runtime.GOOS == "windows" {
		return nil
	}
	return err
}

// WriteStream writes src atomically inside the root under relPath with byte budget & mode masking.
func (er *ExtractRoot) WriteStream(relPath string, src io.Reader, perm os.FileMode, entryMax int64, totalRemaining *int64) (int64, error) {
	cleanRel, err := sanitizeRootRel(relPath)
	if err != nil || cleanRel == "." {
		return 0, fmt.Errorf("invalid file path %q", relPath)
	}
	parent := filepath.Dir(cleanRel)
	if parent != "." {
		if err := er.root.MkdirAll(parent, 0o755); err != nil {
			return 0, err
		}
	}
	if fi, lErr := er.root.Lstat(cleanRel); lErr == nil && fi.Mode()&os.ModeSymlink != 0 {
		_ = er.root.Remove(cleanRel)
	}
	tmpRel := cleanRel + ".agytmp"
	_ = er.root.Remove(tmpRel)
	f, err := er.root.OpenFile(tmpRel, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return 0, err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = er.root.Remove(tmpRel)
		}
	}()
	n, copyErr := CopyWithBudget(f, src, entryMax, totalRemaining)
	closeErr := f.Close()
	if copyErr != nil {
		return n, copyErr
	}
	if closeErr != nil {
		return n, closeErr
	}
	mode := perm & os.ModePerm
	if mode == 0 {
		mode = 0o644
	}
	if err := er.root.Chmod(tmpRel, mode); err != nil {
		return n, err
	}
	if err := er.root.Rename(tmpRel, cleanRel); err != nil {
		return n, err
	}
	cleanup = false
	return n, nil
}
