//go:build windows

package installer

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

func buildWindowsExeCommand(ctx context.Context, target, archivePath, destDir string) (*exec.Cmd, error) {
	if strings.TrimSpace(destDir) == "" || strings.ContainsAny(destDir, "\"\r\n\x00") {
		return nil, fmt.Errorf("unsafe Windows install destination directory %q", destDir)
	}
	if target == "ide" {
		return exec.CommandContext(ctx, archivePath, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", "/DIR="+destDir), nil
	}
	// NSIS requires unquoted /D= as the final command-line parameter even when paths contain spaces.
	cmd := exec.CommandContext(ctx, archivePath)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine: windows.EscapeArg(archivePath) + " /S /D=" + destDir,
	}
	return cmd, nil
}
