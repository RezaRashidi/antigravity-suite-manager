//go:build !windows

package installer

import (
	"context"
	"os/exec"
)

func buildWindowsExeCommand(ctx context.Context, target, archivePath, destDir string) *exec.Cmd {
	if target == "ide" {
		return exec.CommandContext(ctx, archivePath, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", "/DIR="+destDir)
	}
	return exec.CommandContext(ctx, archivePath, "/S", "/D="+destDir)
}
