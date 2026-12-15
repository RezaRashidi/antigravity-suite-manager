//go:build windows

package serverctl

import "os/exec"

func prepareSupervisorCmd(cmd *exec.Cmd) {}

func stopSupervisorCmd(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}
