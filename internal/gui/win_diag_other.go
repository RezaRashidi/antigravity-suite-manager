//go:build !windows

package gui

import (
	"fmt"
	"os"
	"strings"
)

func platformLogStartupMirror(_ string) {}

// LogEarlyBoot records immediate startup telemetry on GUI/default launches before command parsing.
func LogEarlyBoot(args []string) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	ex, _ := os.Executable()
	wd, _ := os.Getwd()
	logStartupEvent(fmt.Sprintf("Main boot pid=%d ppid=%d exe=%q wd=%q args=%q", os.Getpid(), os.Getppid(), ex, wd, strings.Join(args, " ")))
}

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
