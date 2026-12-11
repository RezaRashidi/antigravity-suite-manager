//go:build !windows

package gui

import (
	"fmt"
	"os"
)

func platformLogStartupMirror(_ string) {}

// ReportStartupError logs and prints fatal GUI startup errors on non-Windows platforms.
func ReportStartupError(title string, err error) {
	if err == nil {
		return
	}
	logStartupEvent("FATAL: " + err.Error())
	if title != "" {
		fmt.Fprintf(os.Stderr, "%s: %v\n", title, err)
	} else {
		fmt.Fprintln(os.Stderr, err)
	}
}
