//go:build !windows

package paths

import (
	"os"
	"syscall"
)

// IsProcessAlive reports whether pid currently exists and can be signaled.
func IsProcessAlive(pid int) bool {
	return isLSProcessAlive(pid)
}

func isLSProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	return p.Signal(syscall.Signal(0)) == nil
}
