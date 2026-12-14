//go:build !windows

package gui

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func hideCommandWindow(_ *exec.Cmd) {}

func applyPlatformWindowTheme(_ bool) {}

func launchInstanceDetached(inst InstanceItem) error {
	exe := strings.TrimSpace(inst.Executable)
	if exe == "" {
		return fmt.Errorf("executable not found for %s — check Installation Paths", fallbackDash(inst.Name))
	}
	var args []string
	if strings.EqualFold(strings.TrimSpace(inst.KeyringMode), "File Storage") {
		args = append(args, "--password-store=basic")
	}
	cmd := exec.Command(exe, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if !inst.IsPrimary && strings.TrimSpace(inst.ProfileDir) != "" {
		realHome := paths.HomeDir()
		env := make([]string, 0, len(os.Environ())+2)
		for _, kv := range os.Environ() {
			if strings.HasPrefix(kv, "HOME=") || strings.HasPrefix(kv, "REAL_HOME=") {
				continue
			}
			env = append(env, kv)
		}
		env = append(env, "HOME="+inst.ProfileDir, "REAL_HOME="+realHome)
		cmd.Env = env
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
