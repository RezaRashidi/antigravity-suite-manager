package updater

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// buildTurboFromSource compiles the standalone antigravity-daemon first (CGO_ENABLED=0 -tags nomsgpack),
// compresses it into internal/updater/embedded_daemon.gz, and compiles antigravity-turbo with -tags "nomsgpack embed_daemon".
func buildTurboFromSource(ctx context.Context, repoDir, outExe string) error {
	daemonOutName := ".tmp-antigravity-daemon-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		daemonOutName += ".exe"
	}
	daemonTmp := filepath.Join(filepath.Dir(outExe), daemonOutName)
	defer os.Remove(daemonTmp)

	daemonCmd := exec.CommandContext(ctx, "go", "build", "-mod=mod", "-tags", "nomsgpack", "-trimpath", "-ldflags=-s -w", "-o", daemonTmp, "./cmd/antigravity-daemon")
	daemonCmd.Dir = repoDir
	daemonCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := daemonCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("daemon build failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}

	gzPath := filepath.Join(repoDir, "internal", "updater", "embedded_daemon.gz")
	defer os.Remove(gzPath)
	if err := gzipFileTo(daemonTmp, gzPath); err != nil {
		return fmt.Errorf("compress daemon payload: %w", err)
	}

	ldflags := "-s -w -X 'gioui.org/app.ID=antigravity-turbo'"
	if runtime.GOOS == "windows" {
		ldflags = "-s -w -H windowsgui -X 'gioui.org/app.ID=antigravity-turbo'"
	}
	cmd := exec.CommandContext(ctx, "go", "build", "-mod=mod", "-tags", "nomsgpack embed_daemon", "-trimpath", "-ldflags="+ldflags, "-o", outExe, "./cmd/antigravity-turbo")
	cmd.Dir = repoDir
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("local Go rebuild failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func gzipFileTo(srcPath, dstGzPath string) error {
	in, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.CreateTemp(filepath.Dir(dstGzPath), ".embedded_daemon-*.gz.tmp")
	if err != nil {
		return err
	}
	tmp := out.Name()
	zw, err := gzip.NewWriterLevel(out, gzip.BestCompression)
	if err != nil {
		_ = out.Close()
		_ = os.Remove(tmp)
		return err
	}
	_, copyErr := io.Copy(zw, in)
	zwErr := zw.Close()
	outErr := out.Close()
	if copyErr != nil || zwErr != nil || outErr != nil {
		_ = os.Remove(tmp)
		if copyErr != nil {
			return copyErr
		}
		if zwErr != nil {
			return zwErr
		}
		return outErr
	}
	return os.Rename(tmp, dstGzPath)
}
