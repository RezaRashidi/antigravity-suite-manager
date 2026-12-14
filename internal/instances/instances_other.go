//go:build !linux

package instances

import (
	"fmt"
	"runtime"
)

func unsupportedErr() error {
	return fmt.Errorf("instances management is unsupported on %s", runtime.GOOS)
}

// List enumerates profile instances on the host.
func List() ([]Instance, error) {
	return nil, unsupportedErr()
}

// Create creates a new Antigravity App or IDE instance.
func Create(kind, name, historyMode string) (Instance, error) {
	return Instance{}, unsupportedErr()
}

// CreateWithOptions creates a new Antigravity App or IDE instance with explicit isolation modes.
func CreateWithOptions(opts CreateOptions) (Instance, error) {
	return Instance{}, unsupportedErr()
}

// Remove deletes an instance's launchers and backs up its profile directory.
func Remove(id string) error {
	return unsupportedErr()
}

// RemoveKind deletes a specific kind ("app" or "ide") instance's launchers and backs up its profile directory.
func RemoveKind(kind, id string) error {
	return unsupportedErr()
}

// SetHistoryMode switches an instance between "shared" and "isolated" conversation history.
func SetHistoryMode(id, mode string) error {
	return unsupportedErr()
}

// SetSkillsMode switches an instance between "shared" and "isolated" skills, rules, and plugins.
func SetSkillsMode(id, mode string) error {
	return unsupportedErr()
}

// SetAccountsMode switches an instance between "shared" and "isolated" accounts and router port.
func SetAccountsMode(id, mode string) error {
	return unsupportedErr()
}
