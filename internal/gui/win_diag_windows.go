//go:build windows

package gui

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

var procMsgBoxW = modUser32.NewProc("MessageBoxW")

// LogEarlyBoot records immediate startup telemetry on GUI/default launches before command parsing.
func LogEarlyBoot(args []string) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	ex, _ := os.Executable()
	wd, _ := os.Getwd()
	logStartupEvent(fmt.Sprintf("Main boot pid=%d ppid=%d exe=%q wd=%q args=%q", os.Getpid(), os.Getppid(), ex, wd, strings.Join(args, " ")))
}

const (
	winMbOK        = 0x00000000
	winMbIconError = 0x00000010
	winMbTaskModal = 0x00002000
)

func windowsFallbackStartupLogPath() string {
	la := os.Getenv("LOCALAPPDATA")
	if la == "" {
		return ""
	}
	return filepath.Join(la, "antigravity-suite", "turbo_startup.log")
}

func platformLogStartupMirror(msg string) {
	p := windowsFallbackStartupLogPath()
	if p == "" {
		return
	}
	_ = os.MkdirAll(filepath.Dir(p), 0o700)
	if st, err := os.Stat(p); err == nil && st.Size() > 256*1024 {
		_ = safefs.WriteFileAtomic(p, nil, 0o600)
	}
	if f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		_ = os.Chmod(p, 0o600)
		_, _ = fmt.Fprintf(f, "[%s] %s\n", time.Now().Format(time.RFC3339), msg)
		_ = f.Close()
	}
}

// ReportStartupError logs the error and shows a native Win32 dialog so -H windowsgui never exits silently on fatal errors.
func ReportStartupError(title string, err error) {
	if err == nil {
		return
	}
	logStartupEvent("FATAL: " + err.Error())
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	if title == "" {
		title = "Antigravity Turbo Startup Error"
	}
	logPath := windowsFallbackStartupLogPath()
	text := fmt.Sprintf("Antigravity Turbo could not start the GUI window:\n\n%v", err)
	if logPath != "" {
		text += fmt.Sprintf("\n\nDiagnostic log: %s", logPath)
	}
	tPtr, err1 := syscall.UTF16PtrFromString(title)
	mPtr, err2 := syscall.UTF16PtrFromString(text)
	if err1 == nil && err2 == nil {
		_, _, _ = procMsgBoxW.Call(0, uintptr(unsafe.Pointer(mPtr)), uintptr(unsafe.Pointer(tPtr)), winMbOK|winMbIconError|winMbTaskModal)
	}
}
