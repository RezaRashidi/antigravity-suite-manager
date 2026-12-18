//go:build !windows

package serverctl

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// ServiceStatus describes systemd user service installation and runtime state.
type ServiceStatus struct {
	Supported bool   `json:"supported"`
	UnitPath  string `json:"unitPath,omitempty"`
	Installed bool   `json:"installed"`
	Enabled   bool   `json:"enabled"`
	Active    bool   `json:"active"`
	State     string `json:"state,omitempty"`
	Linger    string `json:"linger,omitempty"`
}

// UserUnitFilePath returns the user systemd unit path (~/.config/systemd/user/antigravity-server.service).
func UserUnitFilePath() string {
	home := paths.HomeDir()
	if home == "" {
		home = os.Getenv("HOME")
	}
	return filepath.Join(home, ".config", "systemd", "user", ServiceUnitName)
}

// QueryServiceStatus checks systemd user unit installation and runtime state safely.
func QueryServiceStatus() ServiceStatus {
	unitPath := UserUnitFilePath()
	st := ServiceStatus{
		Supported: runtime.GOOS == "linux",
		UnitPath:  unitPath,
	}
	if _, err := os.Stat(unitPath); err == nil {
		st.Installed = true
	}
	if !st.Supported || os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return st
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		st.Supported = false
		return st
	}
	st.Enabled = runSystemctlQuiet("--user", "is-enabled", "--quiet", "--", ServiceUnitName) == nil
	out, err := exec.Command("systemctl", "--user", "is-active", "--", ServiceUnitName).Output()
	st.State = strings.TrimSpace(string(out))
	st.Active = err == nil && st.State == "active"
	if u, uErr := user.Current(); uErr == nil && u.Username != "" {
		if lOut, lErr := exec.Command("loginctl", "show-user", u.Username, "-p", "Linger", "--value").Output(); lErr == nil {
			st.Linger = strings.TrimSpace(string(lOut))
		}
	}
	return st
}

// InstallUserService writes the systemd user unit, reloads systemd, enables+starts it, and tries enabling linger.
func InstallUserService(turboExe string, routerPort int, withApp bool, appDir string) (ServiceStatus, string, error) {
	if runtime.GOOS != "linux" {
		return ServiceStatus{Supported: false}, "", fmt.Errorf("systemd user service is supported on Linux only; use `antigravity-turbo server run` under your OS service manager")
	}
	unitPath := UserUnitFilePath()
	unitContent := BuildSystemdUnit(turboExe, routerPort, withApp, appDir, false)
	if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
		return QueryServiceStatus(), "", err
	}
	if err := safefs.WriteFileAtomic(unitPath, []byte(unitContent), 0o644); err != nil {
		return QueryServiceStatus(), "", err
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return QueryServiceStatus(), "Written unit (test mode)", nil
	}
	if _, err := exec.LookPath("systemctl"); err != nil {
		return QueryServiceStatus(), "", fmt.Errorf("systemctl not found; unit written to %s", unitPath)
	}
	if out, err := runSystemctl("--user", "daemon-reload"); err != nil {
		return QueryServiceStatus(), out, fmt.Errorf("systemctl daemon-reload failed: %w (%s)", err, out)
	}
	if out, err := runSystemctl("--user", "enable", "--now", "--", ServiceUnitName); err != nil {
		return QueryServiceStatus(), out, fmt.Errorf("systemctl enable --now failed: %w (%s)", err, out)
	}
	var notes []string
	notes = append(notes, "Enabled and started "+ServiceUnitName)
	if u, uErr := user.Current(); uErr == nil && u.Username != "" {
		if _, err := exec.LookPath("loginctl"); err == nil {
			if lErr := exec.Command("loginctl", "enable-linger", u.Username).Run(); lErr == nil {
				notes = append(notes, "Enabled systemd user lingering for "+u.Username)
			} else {
				notes = append(notes, fmt.Sprintf("Run `sudo loginctl enable-linger %s` so the service keeps running after SSH logout", u.Username))
			}
		}
	}
	return QueryServiceStatus(), strings.Join(notes, "\n"), nil
}

// UninstallUserService stops, disables, and removes the systemd user unit.
func UninstallUserService() (string, error) {
	if runtime.GOOS != "linux" {
		return "", fmt.Errorf("systemd user service is supported on Linux only")
	}
	unitPath := UserUnitFilePath()
	if os.Getenv("ANTIGRAVITY_TEST") != "1" {
		if _, err := exec.LookPath("systemctl"); err == nil {
			_, _ = runSystemctl("--user", "disable", "--now", "--", ServiceUnitName)
			_, _ = runSystemctl("--user", "daemon-reload")
		}
	}
	if err := os.Remove(unitPath); err != nil && !os.IsNotExist(err) {
		return "", err
	}
	return "Removed " + unitPath, nil
}

// ControlUserService executes start|stop|restart|status|logs on antigravity-server.service.
func ControlUserService(action string) (string, error) {
	if runtime.GOOS != "linux" {
		return "", fmt.Errorf("systemd user service is supported on Linux only")
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return "dryTest: " + action, nil
	}
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "start", "stop", "restart":
		return runSystemctl("--user", strings.ToLower(action), "--", ServiceUnitName)
	case "status":
		return runSystemctl("--user", "status", "--no-pager", "--", ServiceUnitName)
	case "logs":
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "journalctl", "--user", "-u", ServiceUnitName, "-n", "80", "--no-pager")
		out, err := cmd.CombinedOutput()
		return string(out), err
	default:
		return "", fmt.Errorf("unknown service action %q", action)
	}
}

func runSystemctlQuiet(args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "systemctl", args...).Run()
}

func runSystemctl(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var buf bytes.Buffer
	cmd := exec.CommandContext(ctx, "systemctl", args...)
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := cmd.Run()
	return strings.TrimSpace(buf.String()), err
}

const needrestartConfPath = "/etc/needrestart/conf.d/99-antigravity-server.conf"
const needrestartConfBody = "# Keep Antigravity Server Mode alive across routine apt/unattended-upgrade runs\n$nrconf{override_rc}->{qr(^antigravity-server)} = 0;\n"

// EnsureNeedrestartIgnored configures Linux needrestart (when running as root)
// not to stop/restart antigravity-server.service automatically during apt upgrades.
func EnsureNeedrestartIgnored() {
	if runtime.GOOS != "linux" || os.Getenv("ANTIGRAVITY_TEST") == "1" || os.Geteuid() != 0 {
		return
	}
	st, err := os.Stat(filepath.Dir(needrestartConfPath))
	if err != nil || !st.IsDir() {
		return
	}
	if existing, err := os.ReadFile(needrestartConfPath); err == nil && string(existing) == needrestartConfBody {
		return
	}
	_ = safefs.WriteFileAtomic(needrestartConfPath, []byte(needrestartConfBody), 0o644)
}
