//go:build !windows

package paths

import "os/exec"

func configureExternalBrowserCmd(_ *exec.Cmd) {}
