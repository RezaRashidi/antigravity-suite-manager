//go:build windows

package proc

import (
	"os/exec"
	"syscall"
)

// ConfigureDetached detaches cmd into its own process group so it survives host and daemon exit.
func ConfigureDetached(cmd *exec.Cmd) {
	const detachedProcess = 0x00000008
	const createNewProcessGroup = 0x00000200
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: detachedProcess | createNewProcessGroup,
		HideWindow:    true,
	}
}

func isZombiePID(_ int32) bool { return false }
