//go:build !windows

package proc

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// ConfigureDetached detaches cmd into its own session/process group so it survives host and daemon exit.
func ConfigureDetached(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
}

func isZombiePID(pid int32) bool {
	if pid <= 0 {
		return false
	}
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(int(pid)), "stat"))
	if err != nil {
		return false
	}
	s := string(raw)
	// Field 3 after last ')' is process state; 'Z' indicates an exited zombie waiting to be reaped.
	if idx := strings.LastIndex(s, ")"); idx >= 0 && idx+2 < len(s) {
		return s[idx+2] == 'Z'
	}
	return false
}
