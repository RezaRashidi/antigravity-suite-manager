//go:build windows

package gateway

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func resolveRestartDaemonBinary() string {
	self, _ := os.Executable()
	base := strings.ToLower(filepath.Base(self))
	if strings.Contains(base, "antigravity-daemon") {
		if dExe := paths.ResolveDaemonExecutablePath(); dExe != "" {
			if st, err := os.Stat(dExe); err == nil && !st.IsDir() {
				return dExe
			}
		}
	} else if tExe := paths.ResolveTurboExecutablePath(); tExe != "" {
		if st, err := os.Stat(tExe); err == nil && !st.IsDir() {
			return tExe
		}
	}
	return self
}

func (d *DaemonServer) executeDaemonRestart() {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	accounts.SetLocalDaemonActive(false)
	if d.shareSrv != nil {
		d.shareSrv.ShutdownListeners()
	}
	if d.server != nil {
		_ = d.server.Close()
	}
	time.Sleep(200 * time.Millisecond)

	if bin := resolveRestartDaemonBinary(); bin != "" {
		cmd := exec.Command(bin, os.Args[1:]...)
		cmd.SysProcAttr = &syscall.SysProcAttr{
			CreationFlags: syscall.CREATE_NEW_PROCESS_GROUP | 0x00000008,
		}
		if err := cmd.Start(); err != nil {
			dlog.Warnf("[daemon-restart] Windows respawn failed: %v", err)
		}
	}
	if d.shutdownFn != nil {
		d.shutdownFn()
		return
	}
	os.Exit(0)
}
