package updater

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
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
)

// DaemonBinaryName returns the OS-appropriate headless daemon executable filename.
func DaemonBinaryName() string {
	if runtime.GOOS == "windows" {
		return "antigravity-daemon.exe"
	}
	return "antigravity-daemon"
}

// HasEmbeddedDaemon reports whether this binary was built with the gzip-compressed headless daemon embedded.
func HasEmbeddedDaemon() bool {
	return len(embeddedDaemonGz) > 0
}

// ExtractDaemonBeside decompresses or copies the headless antigravity-daemon binary into the same directory
// as targetTurboExe. It skips disk writes when the matching SHA-256 stamp and valid executable header already exist.
func ExtractDaemonBeside(targetTurboExe string) (string, error) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return "", nil
	}
	dir := strings.TrimSpace(targetTurboExe)
	if dir == "" {
		return "", nil
	}
	if !strings.HasSuffix(strings.ToLower(filepath.Base(dir)), ".exe") &&
		!strings.HasPrefix(strings.ToLower(filepath.Base(dir)), "antigravity-turbo") {
		if st, err := os.Stat(dir); err == nil && !st.IsDir() {
			dir = filepath.Dir(dir)
		}
	} else {
		dir = filepath.Dir(dir)
	}
	return extractDaemonGzToDir(embeddedDaemonGz, dir)
}

func extractDaemonGzToDir(gzBytes []byte, dir string) (string, error) {
	if strings.TrimSpace(dir) == "" {
		return "", fmt.Errorf("target directory required")
	}
	dst := filepath.Join(dir, DaemonBinaryName())
	stampPath := filepath.Join(dir, ".antigravity-daemon.sha256")

	if len(gzBytes) == 0 {
		// Dev builds without -tags embed_daemon: copy sibling antigravity-daemon if present next to running executable.
		if exe, err := os.Executable(); err == nil && exe != "" {
			sib := filepath.Join(filepath.Dir(CleanExecutablePath(exe)), DaemonBinaryName())
			if st, err := os.Stat(sib); err == nil && !st.IsDir() && sib != dst {
				if err := copyFileAtomic(sib, dst); err == nil {
					return dst, nil
				}
			}
		}
		return dst, nil
	}

	sum := sha256.Sum256(gzBytes)
	wantHex := hex.EncodeToString(sum[:])

	if st, err := os.Stat(dst); err == nil && !st.IsDir() && st.Size() > 0 {
		if rawStamp, sErr := os.ReadFile(stampPath); sErr == nil && strings.TrimSpace(string(rawStamp)) == wantHex {
			if verifyExecutableMagic(dst) == nil {
				return dst, nil
			}
		}
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	zr, err := gzip.NewReader(bytes.NewReader(gzBytes))
	if err != nil {
		return "", fmt.Errorf("open embedded daemon gzip: %w", err)
	}
	defer zr.Close()

	out, err := os.CreateTemp(dir, ".daemon-extract-*.tmp")
	if err != nil {
		return "", err
	}
	tmp := out.Name()
	const maxDaemonSize = 256 << 20
	if _, err := io.Copy(out, io.LimitReader(zr, maxDaemonSize)); err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return "", fmt.Errorf("decompress daemon: %w", err)
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if err := verifyExecutableMagic(tmp); err != nil {
		_ = os.Remove(tmp)
		return "", fmt.Errorf("invalid embedded daemon binary: %w", err)
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if err := replaceExeFile(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if runtime.GOOS == "windows" {
		_ = os.Remove(dst + ".old")
	}
	_ = safefs.WriteFileAtomic(stampPath, []byte(wantHex+"\n"), 0o644)
	return dst, nil
}

// EnsureEmbeddedDaemon extracts the embedded headless daemon next to active Turbo install directories.
func EnsureEmbeddedDaemon(primaryTurboExe string) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	seen := map[string]bool{}
	dirs := []string{}
	addDir := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		d := filepath.Clean(p)
		if !seen[d] {
			seen[d] = true
			dirs = append(dirs, d)
		}
	}
	if primaryTurboExe != "" {
		addDir(filepath.Dir(primaryTurboExe))
	}
	if defExe := paths.DefaultTurboExecutablePath(); defExe != "" {
		addDir(filepath.Dir(defExe))
	}
	if runtime.GOOS != "windows" {
		addDir(filepath.Join(paths.HomeDir(), ".local", "bin"))
		addDir(filepath.Join(paths.ConfigDir(), "bin"))
	}
	for _, d := range dirs {
		_, _ = extractDaemonGzToDir(embeddedDaemonGz, d)
	}
}

func runSiblingExtractDaemon(ctx context.Context, newTurboExe string) {
	if newTurboExe == "" || os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	cCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	_ = exec.CommandContext(cCtx, newTurboExe, "admin-rpc", "--op", "extract-daemon").Run()
}
