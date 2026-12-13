//go:build windows

package installer

import (
	"context"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func buildWindowsExeCommand(ctx context.Context, target, archivePath, destDir string) *exec.Cmd {
	if target == "ide" {
		return exec.CommandContext(ctx, archivePath, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", "/DIR="+destDir)
	}
	// NSIS requires unquoted /D= as the final command-line parameter even when paths contain spaces.
	cmd := exec.CommandContext(ctx, archivePath)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine: windows.EscapeArg(archivePath) + " /S /D=" + destDir,
	}
	return cmd
}
