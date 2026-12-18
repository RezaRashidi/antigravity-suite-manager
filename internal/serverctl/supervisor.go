package serverctl

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/proc"
)

// SuperviseHeadlessApp keeps Antigravity App (and its embedded Language Server) running while ctx is active.
// If DISPLAY and WAYLAND_DISPLAY are unset on Linux, it wraps launch with xvfb-run when available.
func SuperviseHeadlessApp(ctx context.Context, appDir string) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	EnsureNeedrestartIgnored()
	backoff := 3 * time.Second
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		if _, hasLS := paths.DiscoverLSRuntime(); hasLS && proc.IsAntigravityRunning("app") {
			backoff = 3 * time.Second
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Second):
				continue
			}
		}
		appInfo := paths.DetectApp(appDir)
		if !appInfo.Installed || strings.TrimSpace(appInfo.Executable) == "" {
			select {
			case <-ctx.Done():
				return
			case <-time.After(15 * time.Second):
				continue
			}
		}
		accounts.EnsureHeadlessNativeTokenMirror()
		bin, args := buildHeadlessAppCommand(appInfo.Executable)
		cmd := exec.Command(bin, args...)
		prepareSupervisorCmd(cmd)
		cmd.Stdout = os.Stderr
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "server-supervisor: failed to launch Antigravity App (%v)\n", err)
		} else {
			fmt.Fprintf(os.Stderr, "server-supervisor: started headless Antigravity App (%s)\n", bin)
			waitDone := make(chan error, 1)
			go func() {
				waitDone <- cmd.Wait()
			}()
			var waitErr error
			select {
			case waitErr = <-waitDone:
			case <-ctx.Done():
				stopSupervisorCmd(cmd)
				waitErr = <-waitDone
			}
			if ctx.Err() != nil {
				return
			}
			fmt.Fprintf(os.Stderr, "server-supervisor: Antigravity App exited (%v); restarting in %s\n", waitErr, backoff)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

func buildHeadlessAppCommand(appExe string) (string, []string) {
	appArgs := []string{"--password-store=basic"}
	if runtime.GOOS == "linux" {
		hasDisplay := strings.TrimSpace(os.Getenv("DISPLAY")) != "" || strings.TrimSpace(os.Getenv("WAYLAND_DISPLAY")) != ""
		if !hasDisplay {
			if xvfb, err := exec.LookPath("xvfb-run"); err == nil {
				args := []string{"-a", "-s", "-screen 0 1280x800x24", "--", appExe, "--no-sandbox", "--disable-gpu", "--password-store=basic"}
				return xvfb, args
			}
			appArgs = append(appArgs, "--ozone-platform=headless", "--no-sandbox", "--disable-gpu")
		}
	}
	return appExe, appArgs
}
