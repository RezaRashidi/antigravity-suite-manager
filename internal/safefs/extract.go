// Package safefs provides path-containment directory creation, symlink validation, and bounded atomic extraction helpers.
package safefs

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// IsWithinDir reports whether target is lexically equal to or inside base.
func IsWithinDir(base, target string) bool {
	cleanBase := filepath.Clean(base)
	cleanTarget := filepath.Clean(target)
	rel, err := filepath.Rel(cleanBase, cleanTarget)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// EnsureSafeDir creates targetDir inside cleanDest while verifying every existing parent segment
// via Lstat + EvalSymlinks so pre-existing symlinked parents cannot escape cleanDest.
func EnsureSafeDir(cleanDest, targetDir string, dirPerm os.FileMode) error {
	perm := dirPerm & os.ModePerm
	if perm == 0 {
		perm = 0o755
	}
	cleanDest = filepath.Clean(cleanDest)
	cleanTarget := filepath.Clean(targetDir)
	if !IsWithinDir(cleanDest, cleanTarget) {
		return fmt.Errorf("path %q escapes destination %q", targetDir, cleanDest)
	}
	if _, err := os.Lstat(cleanDest); os.IsNotExist(err) {
		if mErr := os.MkdirAll(cleanDest, perm); mErr != nil {
			return mErr
		}
	}
	realDest, err := filepath.EvalSymlinks(cleanDest)
	if err != nil {
		return fmt.Errorf("resolve destination root %s: %w", cleanDest, err)
	}

	rel, err := filepath.Rel(cleanDest, cleanTarget)
	if err != nil {
		return fmt.Errorf("relative path for %s: %w", cleanTarget, err)
	}
	if rel != "." {
		cur := cleanDest
		for _, seg := range strings.Split(rel, string(filepath.Separator)) {
			if seg == "" || seg == "." {
				continue
			}
			cur = filepath.Join(cur, seg)
			fi, lErr := os.Lstat(cur)
			if lErr == nil {
				if fi.Mode()&os.ModeSymlink != 0 {
					resolved, eErr := filepath.EvalSymlinks(cur)
					if eErr != nil {
						return fmt.Errorf("unresolvable symlink parent %s: %w", cur, eErr)
					}
					if !IsWithinDir(realDest, resolved) {
						return fmt.Errorf("refusing extract through symlinked parent %s", cur)
					}
					st, sErr := os.Stat(cur)
					if sErr != nil || !st.IsDir() {
						return fmt.Errorf("symlink parent %s is not a directory", cur)
					}
				} else if !fi.IsDir() {
					return fmt.Errorf("parent %s is not a directory", cur)
				}
			} else if os.IsNotExist(lErr) {
				if mErr := os.Mkdir(cur, perm); mErr != nil {
					return mErr
				}
			} else {
				return fmt.Errorf("lstat parent %s: %w", cur, lErr)
			}
		}
	}

	realTarget, err := filepath.EvalSymlinks(cleanTarget)
	if err != nil {
		return fmt.Errorf("resolve directory %s: %w", cleanTarget, err)
	}
	if !IsWithinDir(realDest, realTarget) {
		return fmt.Errorf("refusing extract through symlinked directory %s", cleanTarget)
	}
	return nil
}

// ValidateSafeSymlinkTarget ensures linkPath's parent is safely inside cleanDest and that linkTarget
// is relative and stays inside cleanDest across both lexical paths and existing symlink chains.
func ValidateSafeSymlinkTarget(cleanDest, linkPath, linkTarget string) error {
	trimmed := strings.TrimSpace(linkTarget)
	if trimmed == "" {
		return fmt.Errorf("empty symlink target")
	}
	slashTarget := filepath.ToSlash(trimmed)
	nativeTarget := filepath.FromSlash(slashTarget)
	if strings.HasPrefix(slashTarget, "/") || strings.HasPrefix(trimmed, "\\") || filepath.IsAbs(nativeTarget) || filepath.VolumeName(nativeTarget) != "" {
		return fmt.Errorf("unsafe absolute symlink target %q", linkTarget)
	}

	cleanDest = filepath.Clean(cleanDest)
	parent := filepath.Dir(linkPath)
	if err := EnsureSafeDir(cleanDest, parent, 0o755); err != nil {
		return err
	}
	realDest, err := filepath.EvalSymlinks(cleanDest)
	if err != nil {
		return fmt.Errorf("resolve destination root %s: %w", cleanDest, err)
	}
	realParent, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return fmt.Errorf("resolve symlink parent %s: %w", parent, err)
	}
	if !IsWithinDir(realDest, realParent) {
		return fmt.Errorf("symlink parent %s escapes extract root", parent)
	}

	lexResolved := filepath.Clean(filepath.Join(parent, nativeTarget))
	if !IsWithinDir(cleanDest, lexResolved) {
		return fmt.Errorf("symlink target %q escapes extract root", linkTarget)
	}
	resolved := filepath.Clean(filepath.Join(realParent, nativeTarget))
	if !IsWithinDir(realDest, resolved) {
		return fmt.Errorf("symlink target %q escapes extract root", linkTarget)
	}
	return verifyExistingSymlinkChain(realDest, resolved)
}

func verifyExistingSymlinkChain(realDest, target string) error {
	curTarget := target
	for hop := 0; hop < 16; hop++ {
		if !IsWithinDir(realDest, curTarget) {
			return fmt.Errorf("symlink chain escapes extract root")
		}
		rel, err := filepath.Rel(realDest, curTarget)
		if err != nil {
			return err
		}
		if rel == "." {
			return nil
		}
		walk := realDest
		jumped := false
		for _, seg := range strings.Split(rel, string(filepath.Separator)) {
			if seg == "" || seg == "." {
				continue
			}
			walk = filepath.Join(walk, seg)
			fi, lErr := os.Lstat(walk)
			if lErr != nil {
				if os.IsNotExist(lErr) {
					return nil
				}
				return lErr
			}
			if fi.Mode()&os.ModeSymlink != 0 {
				nextRaw, rErr := os.Readlink(walk)
				if rErr != nil {
					return rErr
				}
				nextNative := filepath.FromSlash(filepath.ToSlash(nextRaw))
				if filepath.IsAbs(nextNative) || filepath.VolumeName(nextNative) != "" {
					return fmt.Errorf("symlink chain targets absolute path %q", nextRaw)
				}
				remRel, _ := filepath.Rel(walk, curTarget)
				nextBase := filepath.Clean(filepath.Join(filepath.Dir(walk), nextNative))
				if !IsWithinDir(realDest, nextBase) {
					return fmt.Errorf("symlink chain target %q escapes extract root", nextRaw)
				}
				if remRel != "." && remRel != "" {
					curTarget = filepath.Clean(filepath.Join(nextBase, remRel))
				} else {
					curTarget = nextBase
				}
				jumped = true
				break
			}
		}
		if !jumped {
			return nil
		}
	}
	return fmt.Errorf("symlink chain depth exceeded")
}

// CopyWithBudget copies from src to dst enforcing both entryMax and an optional aggregate budget.
func CopyWithBudget(dst io.Writer, src io.Reader, entryMax int64, totalRemaining *int64) (int64, error) {
	limit := entryMax
	limitedByBudget := false
	if totalRemaining != nil {
		if *totalRemaining <= 0 {
			return 0, fmt.Errorf("extraction byte budget exceeded")
		}
		if limit <= 0 || *totalRemaining < limit {
			limit = *totalRemaining
			limitedByBudget = true
		}
	}
	var reader io.Reader = src
	if limit > 0 {
		reader = io.LimitReader(src, limit+1)
	}
	buf := make([]byte, 256*1024)
	n, err := io.CopyBuffer(dst, reader, buf)
	if err != nil {
		return n, err
	}
	if limit > 0 && n > limit {
		if limitedByBudget {
			return n, fmt.Errorf("extraction aggregate byte budget exceeded")
		}
		return n, fmt.Errorf("extracted entry exceeds %d byte limit", entryMax)
	}
	if totalRemaining != nil {
		*totalRemaining -= n
	}
	return n, nil
}

// WriteStreamAtomic streams src into a temporary file with 0o600 permissions, verifies bounds,
// applies masked perm, and atomically renames over dst.
func WriteStreamAtomic(dst string, src io.Reader, perm os.FileMode, entryMax int64, totalRemaining *int64) (int64, error) {
	dir := filepath.Dir(dst)
	tmpFile, err := os.CreateTemp(dir, ".extract-*.tmp")
	if err != nil {
		return 0, err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	n, copyErr := CopyWithBudget(tmpFile, src, entryMax, totalRemaining)
	closeErr := tmpFile.Close()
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
	if err := os.Chmod(tmpPath, mode); err != nil {
		return n, err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return n, err
	}
	cleanup = false
	return n, nil
}

// WriteFileAtomic writes data to dst atomically with masked file permissions.
func WriteFileAtomic(dst string, data []byte, perm os.FileMode) error {
	return WriteAtomicStream(dst, perm, func(w io.Writer) error {
		_, err := w.Write(data)
		return err
	})
}

// WriteAtomicStream streams content from writeFn into a temp file and atomically replaces dst.
func WriteAtomicStream(dst string, perm os.FileMode, writeFn func(io.Writer) error) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(filepath.Dir(dst), ".atomic-*.tmp")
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

	if err := writeFn(tmpFile); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	mode := perm & os.ModePerm
	if mode == 0 {
		mode = 0o644
	}
	if err := os.Chmod(tmpPath, mode); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return err
	}
	cleanup = false
	return nil
}
