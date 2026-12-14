package updater

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
)

// SyncSiblingBinaries copies srcExe into standard local binary directories so all launch paths match.
func SyncSiblingBinaries(srcExe string) {
	if runtime.GOOS == "windows" || strings.TrimSpace(srcExe) == "" {
		return
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	srcInfo, err := os.Stat(srcExe)
	if err != nil {
		return
	}
	targets := []string{
		filepath.Join(paths.HomeDir(), ".local", "bin", "antigravity-turbo"),
		filepath.Join(paths.ConfigDir(), "bin", "antigravity-turbo"),
	}
	for _, dst := range targets {
		if dst == "" {
			continue
		}
		if dstInfo, err := os.Lstat(dst); err == nil {
			if os.SameFile(srcInfo, dstInfo) {
				continue
			}
			// Leave intact if symlink already resolves to srcExe.
			if resolved, err := filepath.EvalSymlinks(dst); err == nil && resolved == srcExe {
				continue
			}
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			fmt.Fprintf(os.Stderr, "warning: mkdir %s: %v\n", filepath.Dir(dst), err)
			continue
		}
		in, err := os.Open(srcExe)
		if err != nil {
			fmt.Fprintf(os.Stderr, "warning: open %s: %v\n", srcExe, err)
			continue
		}
		out, err := os.CreateTemp(filepath.Dir(dst), ".sibling-*.tmp")
		if err != nil {
			_ = in.Close()
			fmt.Fprintf(os.Stderr, "warning: create temp for %s: %v\n", dst, err)
			continue
		}
		tmp := out.Name()
		_, copyErr := io.Copy(out, in)
		_ = in.Close()
		closeErr := out.Close()
		if copyErr == nil && closeErr == nil {
			if err := os.Chmod(tmp, 0o755); err == nil {
				if err := os.Rename(tmp, dst); err == nil {
					continue
				} else {
					fmt.Fprintf(os.Stderr, "warning: rename sibling %s: %v\n", dst, err)
				}
			} else {
				fmt.Fprintf(os.Stderr, "warning: chmod sibling %s: %v\n", tmp, err)
			}
		} else {
			fmt.Fprintf(os.Stderr, "warning: copy sibling %s: copy=%v close=%v\n", dst, copyErr, closeErr)
		}
		_ = os.Remove(tmp)
	}
	if repoDir := FindSuiteRepoDir(); repoDir != "" {
		gitCtx, gitCancel := context.WithTimeout(context.Background(), 5*time.Second)
		rawHead, err := exec.CommandContext(gitCtx, "git", "-C", repoDir, "rev-parse", "HEAD").Output()
		gitCancel()
		if err == nil {
			head := strings.TrimSpace(string(rawHead))
			if head != "" {
				if mkErr := os.MkdirAll(paths.ConfigDir(), 0o700); mkErr != nil {
					fmt.Fprintf(os.Stderr, "warning: mkdir config dir: %v\n", mkErr)
				} else if wErr := safefs.WriteFileAtomic(filepath.Join(paths.ConfigDir(), ".turbo_installed_commit"), []byte(head+"\n"), 0o644); wErr != nil {
					fmt.Fprintf(os.Stderr, "warning: write .turbo_installed_commit: %v\n", wErr)
				}
			}
		}
		if rawVer, err := os.ReadFile(filepath.Join(repoDir, "VERSION")); err == nil {
			v := strings.TrimPrefix(strings.TrimSpace(string(rawVer)), "v")
			if v != "" {
				if wErr := safefs.WriteFileAtomic(filepath.Join(paths.ConfigDir(), ".turbo_migrated_version"), []byte(v+"\n"), 0o644); wErr != nil {
					fmt.Fprintf(os.Stderr, "warning: write .turbo_migrated_version: %v\n", wErr)
				}
			}
		}
	}
}

// EnsureSelfInstalled copies the running antigravity-turbo binary into the OS standard install path
// when launched from another location (e.g. Downloads), syncs sibling helpers, and ensures shortcuts exist.
func EnsureSelfInstalled(appOv, ideOv string) (installedPath string, freshlyInstalled bool) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" || os.Getenv("ANTIGRAVITY_NO_SELF_INSTALL") == "1" {
		return "", false
	}
	targetExe := paths.DefaultTurboExecutablePath()
	installedPath = targetExe

	srcExe := ResolveExecutablePath()
	if srcExe == "" {
		if ex, err := os.Executable(); err == nil {
			srcExe = CleanExecutablePath(ex)
		}
	}
	if srcExe == "" {
		return targetExe, false
	}

	needCopy := true
	if srcInfo, sErr := os.Stat(srcExe); sErr == nil {
		if dstInfo, dErr := os.Stat(targetExe); dErr == nil {
			if os.SameFile(srcInfo, dstInfo) {
				needCopy = false
			} else if rSrc, e1 := filepath.EvalSymlinks(srcExe); e1 == nil {
				if rDst, e2 := filepath.EvalSymlinks(targetExe); e2 == nil && strings.EqualFold(filepath.Clean(rSrc), filepath.Clean(rDst)) {
					needCopy = false
				}
			}
			if needCopy && srcInfo.Size() == dstInfo.Size() && filesEqualFast(srcExe, targetExe) {
				needCopy = false
			}
		}
	}

	if runtime.GOOS == "windows" {
		_ = os.Remove(targetExe + ".old")
	}
	if needCopy {
		if copyFileAtomic(srcExe, targetExe) == nil {
			freshlyInstalled = true
		}
	}
	SyncSiblingBinaries(targetExe)
	if runtime.GOOS == "windows" {
		_ = os.Remove(targetExe + ".old")
	}

	// Ensure Desktop & Start Menu shortcuts exist without repeatedly invoking WScript.Shell COM on every launch.
	if _, err := os.Stat(targetExe); err == nil {
		_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, SkipExisting: true, TurboExe: targetExe, AppDir: appOv, IDEDir: ideOv})
	} else {
		_, _ = shortcut.Apply(shortcut.Options{Desktop: true, Menu: true, SkipExisting: true, TurboExe: srcExe, AppDir: appOv, IDEDir: ideOv})
	}
	return targetExe, freshlyInstalled
}

func filesEqualFast(aPath, bPath string) bool {
	fa, err1 := os.Open(aPath)
	if err1 != nil {
		return false
	}
	defer fa.Close()
	fb, err2 := os.Open(bPath)
	if err2 != nil {
		return false
	}
	defer fb.Close()

	sa, err1 := fa.Stat()
	sb, err2 := fb.Stat()
	if err1 != nil || err2 != nil || sa.Size() != sb.Size() {
		return false
	}
	bufA := make([]byte, 32*1024)
	bufB := make([]byte, 32*1024)
	for {
		nA, eA := io.ReadFull(fa, bufA)
		nB, eB := io.ReadFull(fb, bufB)
		if nA != nB || !bytes.Equal(bufA[:nA], bufB[:nB]) {
			return false
		}
		if (eA == io.EOF || eA == io.ErrUnexpectedEOF) && (eB == io.EOF || eB == io.ErrUnexpectedEOF) {
			return true
		}
		if eA != nil || eB != nil {
			return false
		}
	}
}

func copyFileAtomic(srcPath, dstPath string) error {
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.CreateTemp(filepath.Dir(dstPath), ".turbo-install-*.tmp")
	if err != nil {
		return err
	}
	tmp := out.Name()
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := replaceExeFile(tmp, dstPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func replaceExeFile(srcTmp, exePath string) error {
	var oldPath string
	movedOld := false
	if runtime.GOOS == "windows" {
		oldPath = exePath + ".old"
		_ = os.Remove(oldPath)
		if err := os.Rename(exePath, oldPath); err == nil {
			movedOld = true
		}
	}
	if err := os.Rename(srcTmp, exePath); err != nil {
		if movedOld {
			_ = os.Rename(oldPath, exePath)
		}
		return err
	}
	return nil
}

// CleanExecutablePath normalizes an executable path by stripping Linux " (deleted)" markers.
func CleanExecutablePath(p string) string {
	p = strings.TrimSpace(p)
	for strings.HasSuffix(p, " (deleted)") {
		p = strings.TrimSuffix(p, " (deleted)")
	}
	return p
}

// ResolveExecutablePath resolves the real on-disk executable path before self-replacement,
// stripping Linux " (deleted)" suffixes and falling back to known Turbo install paths.
func ResolveExecutablePath() string {
	exePath, err := os.Executable()
	if err == nil && exePath != "" {
		exePath = CleanExecutablePath(exePath)
		if resolved, rErr := filepath.EvalSymlinks(exePath); rErr == nil && resolved != "" {
			exePath = CleanExecutablePath(resolved)
		}
	}
	if exePath != "" {
		if st, sErr := os.Stat(exePath); sErr == nil && !st.IsDir() {
			return exePath
		}
	}
	for _, cand := range []string{
		filepath.Join(paths.HomeDir(), ".local", "bin", "antigravity-turbo"),
		filepath.Join(paths.ConfigDir(), "bin", "antigravity-turbo"),
	} {
		if cand == "" {
			continue
		}
		if runtime.GOOS == "windows" {
			cand += ".exe"
		}
		if st, sErr := os.Stat(cand); sErr == nil && !st.IsDir() {
			return cand
		}
	}
	return exePath
}
