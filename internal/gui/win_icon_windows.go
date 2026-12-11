//go:build windows

package gui

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/shortcut"
)

var (
	modUser32          = syscall.NewLazyDLL("user32.dll")
	modShell32         = syscall.NewLazyDLL("shell32.dll")
	procEnumWin        = modUser32.NewProc("EnumWindows")
	procWinPid         = modUser32.NewProc("GetWindowThreadProcessId")
	procIsVis          = modUser32.NewProc("IsWindowVisible")
	procIsIconic       = modUser32.NewProc("IsIconic")
	procShowWindow     = modUser32.NewProc("ShowWindow")
	procSetForeground  = modUser32.NewProc("SetForegroundWindow")
	procGetWindow      = modUser32.NewProc("GetWindow")
	procGetClassNameW  = modUser32.NewProc("GetClassNameW")
	procGetWindowRect  = modUser32.NewProc("GetWindowRect")
	procLoadImg        = modUser32.NewProc("LoadImageW")
	procSendMsgTimeout = modUser32.NewProc("SendMessageTimeoutW")
	procMetrics        = modUser32.NewProc("GetSystemMetrics")
	procSetAppI        = modShell32.NewProc("SetCurrentProcessExplicitAppUserModelID")

	winIconOnce     sync.Once
	winEnumCbOnce   sync.Once
	winEnumCbPtr    uintptr
	winTargetPID    uint32
	winBigHIcon     uintptr
	winSmallHIcon   uintptr
	winStampedHwnds = map[uintptr]bool{}
	winShownHwnds   = map[uintptr]bool{}
)

const (
	winImageIcon     = 1
	winLoadFromFile  = 0x00000010
	winWmSetIcon     = 0x0080
	winIconSmall     = 0
	winIconBig       = 1
	winSmCxIcon      = 11
	winSmCxSmIcon    = 49
	winSmtoAbortHung = 0x0002
	winSwShowNormal  = 1
	winGwOwner       = 4
)

type winRect struct {
	Left, Top, Right, Bottom int32
}

func readHwndClassName(hwnd uintptr) string {
	var buf [128]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf[:n])
}

func winEnumCallback(hwnd uintptr, lparam uintptr) uintptr {
	var pid uint32
	_, _, _ = procWinPid.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != winTargetPID {
		return 1
	}
	cls := readHwndClassName(hwnd)
	owner, _, _ := procGetWindow.Call(hwnd, winGwOwner)
	vis, _, _ := procIsVis.Call(hwnd)
	iconic, _, _ := procIsIconic.Call(hwnd)
	if owner == 0 && (strings.EqualFold(cls, "antigravity-turbo") || strings.EqualFold(cls, "Gio")) && !winShownHwnds[hwnd] {
		winShownHwnds[hwnd] = true
		if vis == 0 || iconic != 0 {
			_, _, _ = procShowWindow.Call(hwnd, winSwShowNormal)
			_, _, _ = procSetForeground.Call(hwnd)
		}
		var rc winRect
		_, _, _ = procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
		visAfter, _, _ := procIsVis.Call(hwnd)
		logStartupEvent(fmt.Sprintf("Window HWND=0x%X class=%s vis=%d->%d iconic=%d rect=(%d,%d)-(%d,%d)", hwnd, cls, vis, visAfter, iconic, rc.Left, rc.Top, rc.Right, rc.Bottom))
	}
	visNow, _, _ := procIsVis.Call(hwnd)
	if visNow == 0 || winStampedHwnds[hwnd] {
		return 1
	}
	var res uintptr
	_, _, _ = procSendMsgTimeout.Call(hwnd, winWmSetIcon, winIconSmall, winSmallHIcon, winSmtoAbortHung, 120, uintptr(unsafe.Pointer(&res)))
	_, _, _ = procSendMsgTimeout.Call(hwnd, winWmSetIcon, winIconBig, winBigHIcon, winSmtoAbortHung, 120, uintptr(unsafe.Pointer(&res)))
	winStampedHwnds[hwnd] = true
	return 1
}

// startWindowIconEnforcer sets the Windows AppUserModelID and safely stamps big/small
// HICON handles on our visible HWND using a single allocated callback and non-blocking SendMessageTimeoutW.
func startWindowIconEnforcer() {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	winIconOnce.Do(func() {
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
		winTargetPID = uint32(os.Getpid())
		winBigHIcon = hBig
		winSmallHIcon = hSmall
		winEnumCbOnce.Do(func() {
			winEnumCbPtr = syscall.NewCallback(winEnumCallback)
		})
		if winEnumCbPtr == 0 {
			return
		}

		go func() {
			defer func() { _ = recover() }()
			for i := 0; i < 15; i++ {
				_, _, _ = procEnumWin.Call(winEnumCbPtr, 0)
				if len(winStampedHwnds) > 0 && i >= 3 {
					break
				}
				time.Sleep(250 * time.Millisecond)
			}
		}()
	})
}
