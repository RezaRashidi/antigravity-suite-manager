//go:build windows

package gui

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

const winCreateNewProcessGroup = 0x00000200

func hideCommandWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
}

func applyPlatformWindowTheme(dark bool) {
	setWinDarkTitleMode(dark)
}

func launchInstanceDetached(inst InstanceItem) error {
	exe := strings.TrimSpace(inst.Executable)
	if exe == "" {
		return fmt.Errorf("executable not found for %s — check Installation Paths", fallbackDash(inst.Name))
	}
	ext := strings.ToLower(filepath.Ext(exe))
	var cmd *exec.Cmd
	if ext == ".cmd" || ext == ".bat" {
		cmd = exec.Command("cmd.exe", "/c", exe)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: winCreateNewProcessGroup,
		}
	} else {
		cmd = exec.Command(exe)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			CreationFlags: winCreateNewProcessGroup,
		}
	}
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
