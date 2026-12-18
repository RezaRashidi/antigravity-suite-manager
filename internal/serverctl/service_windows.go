//go:build windows

package serverctl

import (
	"fmt"
	"path/filepath"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// ServiceStatus describes OS service installation and runtime state.
type ServiceStatus struct {
	Supported bool   `json:"supported"`
	UnitPath  string `json:"unitPath,omitempty"`
	Installed bool   `json:"installed"`
	Enabled   bool   `json:"enabled"`
	Active    bool   `json:"active"`
	State     string `json:"state,omitempty"`
	Linger    string `json:"linger,omitempty"`
}

// UserUnitFilePath returns the Linux systemd unit target path for display parity.
func UserUnitFilePath() string {
	return filepath.Join(paths.HomeDir(), ".config", "systemd", "user", ServiceUnitName)
}

// QueryServiceStatus reports unsupported systemd on Windows cleanly.
func QueryServiceStatus() ServiceStatus {
	return ServiceStatus{Supported: false, State: "unsupported_on_windows"}
}

// InstallUserService returns a clear cross-platform error on Windows.
func InstallUserService(_ string, _ int, _ bool, _ string) (ServiceStatus, string, error) {
	return QueryServiceStatus(), "", fmt.Errorf("systemd user service is supported on Linux only; run `antigravity-turbo server run` via Task Scheduler or NSSM on Windows")
}

// UninstallUserService returns a clear cross-platform error on Windows.
func UninstallUserService() (string, error) {
	return "", fmt.Errorf("systemd user service is supported on Linux only")
}

// ControlUserService returns a clear cross-platform error on Windows.
func ControlUserService(_ string) (string, error) {
	return "", fmt.Errorf("systemd user service is supported on Linux only")
}

// EnsureNeedrestartIgnored is a Linux-only no-op on Windows.
func EnsureNeedrestartIgnored() {}
