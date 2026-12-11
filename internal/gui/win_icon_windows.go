//go:build windows

package gui

import (
	"os"
	"path/filepath"
	"syscall"
	"time"
	"unsafe"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
)

var (
	modUser32   = syscall.NewLazyDLL("user32.dll")
	modShell32  = syscall.NewLazyDLL("shell32.dll")
	procEnumWin = modUser32.NewProc("EnumWindows")
	procWinPid  = modUser32.NewProc("GetWindowThreadProcessId")
	procIsVis   = modUser32.NewProc("IsWindowVisible")
	procLoadImg = modUser32.NewProc("LoadImageW")
	procSendMsg = modUser32.NewProc("SendMessageW")
	procSetClsL = modUser32.NewProc("SetClassLongPtrW")
	procMetrics = modUser32.NewProc("GetSystemMetrics")
	procSetAppI = modShell32.NewProc("SetCurrentProcessExplicitAppUserModelID")
)

const (
	winImageIcon       = 1
	winLoadFromFile    = 0x00000010
	winWmSetIcon       = 0x0080
	winIconSmall       = 0
	winIconBig         = 1
	winGclpHIcon       = -14
	winGclpHIconSm     = -34
	winSmCxIcon        = 11
	winSmCxSmIcon      = 49
)

// startWindowIconEnforcer sets the Windows AppUserModelID and stamps big/small
// HICON handles on our Gio HWND so Windows Taskbar and Alt-Tab show the Turbo lightning icon.
func startWindowIconEnforcer() {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	if appIDPtr, err := syscall.UTF16PtrFromString("Antigravity.Turbo.Manager"); err == nil {
		_, _, _ = procSetAppI.Call(uintptr(unsafe.Pointer(appIDPtr)))
	}

	icoPath := filepath.Join(paths.BinDir(), "antigravity-turbo.ico")
	if err := shortcut.EnsureTurboICO(icoPath, false); err != nil {
		return
	}
	pUTF16, err := syscall.UTF16PtrFromString(icoPath)
	if err != nil {
		return
	}
	bigW, _, _ := procMetrics.Call(uintptr(winSmCxIcon))
	smW, _, _ := procMetrics.Call(uintptr(winSmCxSmIcon))
	if bigW == 0 {
		bigW = 48
	}
	if smW == 0 {
		smW = 16
	}
	hBig, _, _ := procLoadImg.Call(0, uintptr(unsafe.Pointer(pUTF16)), winImageIcon, bigW, bigW, winLoadFromFile)
	hSmall, _, _ := procLoadImg.Call(0, uintptr(unsafe.Pointer(pUTF16)), winImageIcon, smW, smW, winLoadFromFile)
	if hBig == 0 && hSmall == 0 {
		return
	}
	if hBig == 0 {
		hBig = hSmall
	}
	if hSmall == 0 {
		hSmall = hBig
	}

	myPID := uint32(os.Getpid())
	stamped := map[uintptr]bool{}
	applyAll := func() {
		cb := syscall.NewCallback(func(hwnd uintptr, lparam uintptr) uintptr {
			var pid uint32
			_, _, _ = procWinPid.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
			if pid != myPID {
				return 1
			}
			vis, _, _ := procIsVis.Call(hwnd)
			if vis == 0 && stamped[hwnd] {
				return 1
			}
			_, _, _ = procSendMsg.Call(hwnd, winWmSetIcon, winIconSmall, hSmall)
			_, _, _ = procSendMsg.Call(hwnd, winWmSetIcon, winIconBig, hBig)
			gclBig := int64(winGclpHIcon)
			gclSm := int64(winGclpHIconSm)
			_, _, _ = procSetClsL.Call(hwnd, uintptr(gclBig), hBig)
			_, _, _ = procSetClsL.Call(hwnd, uintptr(gclSm), hSmall)
			if vis != 0 {
				stamped[hwnd] = true
			}
			return 1
		})
		_, _, _ = procEnumWin.Call(cb, 0)
	}

	go func() {
		for i := 0; i < 30; i++ {
			applyAll()
			if len(stamped) > 0 && i >= 6 {
				break
			}
			time.Sleep(200 * time.Millisecond)
		}
		// Keep watching in case a secondary window opens or theme recreates HWND
		ticker := time.NewTicker(4 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			applyAll()
		}
	}()
}
