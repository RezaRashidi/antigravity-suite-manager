// Package proc inspects running Antigravity processes and launches detached replacement instances.
package proc

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/shirou/gopsutil/v4/process"
)

// Exists checks whether a process with the given PID is still running.
func Exists(pid int32) bool {
	if pid <= 0 {
		return false
	}
	ok, err := process.PidExists(pid)
	return err == nil && ok
}

// WaitExit blocks until pid exits or timeout elapses.
func WaitExit(pid int32, timeout time.Duration) bool {
	if pid <= 0 {
		return true
	}
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !Exists(pid) {
			return true
		}
		time.Sleep(150 * time.Millisecond)
	}
	return !Exists(pid)
}

// IsAntigravityRunning checks whether an Antigravity App or IDE process is currently active.
func IsAntigravityRunning(target string) bool {
	procs, err := process.Processes()
	if err != nil {
		return false
	}
	appDir := strings.ToLower(filepath.Clean(paths.DetectApp("").Dir))
	ideDir := strings.ToLower(filepath.Clean(paths.DetectIDE("").Dir))
	selfPid := int32(os.Getpid())
	for _, p := range procs {
		if p.Pid == selfPid {
			continue
		}
		name, err := p.Name()
		if err != nil {
			continue
		}
		ln := strings.ToLower(name)
		exe, _ := p.Exe()
		le := strings.ToLower(exe)
		cleanLE := strings.ToLower(filepath.Clean(exe))
		matchesDetectedApp := appDir != "" && appDir != "." && (cleanLE == appDir || strings.HasPrefix(cleanLE, appDir+string(filepath.Separator)))
		matchesDetectedIDE := ideDir != "" && ideDir != "." && (cleanLE == ideDir || strings.HasPrefix(cleanLE, ideDir+string(filepath.Separator)))
		if !strings.Contains(ln, "antigravity") && !strings.Contains(le, "antigravity") && !matchesDetectedApp && !matchesDetectedIDE {
			continue
		}
		if strings.Contains(ln, "turbo") || strings.Contains(ln, "language_server") {
			continue
		}
		switch target {
		case "ide":
			if matchesDetectedIDE || strings.Contains(le, "antigravity-ide") || strings.Contains(le, "antigravity ide") || strings.Contains(ln, "antigravity ide") || strings.Contains(le, "/opt/antigravity/") || strings.Contains(le, "/usr/share/antigravity/") {
				return true
			}
		case "app":
			if matchesDetectedApp || strings.Contains(le, "antigravity2") || strings.Contains(le, "antigravity-x64") || (!matchesDetectedIDE && !strings.Contains(le, "ide") && !strings.Contains(le, "/opt/antigravity/") && !strings.Contains(le, "/usr/share/antigravity/") && strings.Contains(ln, "antigravity")) {
				return true
			}
		default:
			return true
		}
	}
	return false
}

// Relaunch waits for waitPID to exit (up to 15s) and launches execPath detached with args.
func Relaunch(waitPID int32, execPath string, args []string) error {
	if waitPID > 0 {
		if !WaitExit(waitPID, 15*time.Second) {
			return fmt.Errorf("process %d did not exit within timeout", waitPID)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if strings.TrimSpace(execPath) == "" {
		return fmt.Errorf("executable path required")
	}
	cleanExec := filepath.Clean(execPath)
	cmd := exec.Command(cleanExec, args...)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	configureDetached(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
