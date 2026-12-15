//go:build windows

package paths

import "golang.org/x/sys/windows"

// IsProcessAlive reports whether pid currently corresponds to a running process.
func IsProcessAlive(pid int) bool {
	return isLSProcessAlive(pid)
}

func isLSProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	var code uint32
	gErr := windows.GetExitCodeProcess(h, &code)
	_ = windows.CloseHandle(h)
	return gErr != nil || code == 259
}
