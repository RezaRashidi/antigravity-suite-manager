//go:build !windows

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
	"github.com/RezaRashidi/antigravity-suite-manager/internal/serverctl"
)

func resolveRestartDaemonBinary() string {
	self, err := os.Executable()
	if err == nil {
		self = strings.TrimSuffix(self, " (deleted)")
	}
	base := strings.ToLower(filepath.Base(self))
	if strings.Contains(base, "antigravity-daemon") {
		if dExe := paths.ResolveDaemonExecutablePath(); dExe != "" {
			if st, sErr := os.Stat(dExe); sErr == nil && !st.IsDir() {
				return dExe
			}
		}
	} else if tExe := paths.ResolveTurboExecutablePath(); tExe != "" {
		if st, sErr := os.Stat(tExe); sErr == nil && !st.IsDir() {
			return tExe
		}
	}
	return self
}

func (d *DaemonServer) executeDaemonRestart() {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	svc := serverctl.QueryServiceStatus()
	if svc.Supported && svc.Active {
		if _, err := serverctl.ControlUserService("restart"); err == nil {
			return
		} else {
			dlog.Warnf("[daemon-restart] systemd restart failed, falling back to exec: %v", err)
		}
	}

	accounts.SetLocalDaemonActive(false)
	if d.shareSrv != nil {
		d.shareSrv.ShutdownListeners()
	}
	if d.server != nil {
		_ = d.server.Close()
	}
	time.Sleep(100 * time.Millisecond)

	bin := resolveRestartDaemonBinary()
	if bin != "" {
		argv := append([]string{bin}, os.Args[1:]...)
		if err := syscall.Exec(bin, argv, os.Environ()); err != nil {
			dlog.Warnf("[daemon-restart] syscall.Exec(%s) failed: %v", bin, err)
			cmd := exec.Command(bin, os.Args[1:]...)
			_ = cmd.Start()
		}
	}
	if d.shutdownFn != nil {
		d.shutdownFn()
	}
}
