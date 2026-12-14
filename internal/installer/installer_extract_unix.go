//go:build !windows

package installer

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
)

func buildWindowsExeCommand(ctx context.Context, target, archivePath, destDir string) (*exec.Cmd, error) {
	if strings.TrimSpace(destDir) == "" || strings.ContainsAny(destDir, "\"\r\n\x00") {
		return nil, fmt.Errorf("unsafe Windows install destination directory %q", destDir)
	}
	if target == "ide" {
		return exec.CommandContext(ctx, archivePath, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", "/DIR="+destDir), nil
	}
	return exec.CommandContext(ctx, archivePath, "/S", "/D="+destDir), nil
}
