//go:build windows

package accounts

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	modAdvapi32       = syscall.NewLazyDLL("advapi32.dll")
	procCredEnumerate = modAdvapi32.NewProc("CredEnumerateW")
	procCredFree      = modAdvapi32.NewProc("CredFree")
)

type winCredential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

func discoverWindowsCredentialCandidates() []nativeAccountCandidate {
	appData := strings.TrimSpace(os.Getenv("APPDATA"))
	if appData == "" {
		if h := strings.TrimSpace(os.Getenv("USERPROFILE")); h != "" {
			appData = filepath.Join(h, "AppData", "Roaming")
		}
	}
	fallbackEmail := readWindowsAppStorageEmail(appData)

	var count uint32
	var creds *winCredential
	r1, _, _ := procCredEnumerate.Call(
		0,
		0,
		uintptr(unsafe.Pointer(&count)),
		uintptr(unsafe.Pointer(&creds)),
	)
	if r1 == 0 || creds == nil || count == 0 {
		return nil
	}
	defer func() {
		_, _, _ = procCredFree.Call(uintptr(unsafe.Pointer(creds)))
	}()

	ptrs := unsafe.Slice((**winCredential)(unsafe.Pointer(creds)), int(count))
	var out []nativeAccountCandidate
	for _, c := range ptrs {
		if c == nil || c.CredentialBlob == nil || c.CredentialBlobSize == 0 || c.CredentialBlobSize > 512*1024 {
			continue
		}
		target := ""
		if c.TargetName != nil {
			target = windows.UTF16PtrToString(c.TargetName)
		}
		userHint := ""
		if c.UserName != nil {
			userHint = windows.UTF16PtrToString(c.UserName)
		}
		blob := unsafe.Slice(c.CredentialBlob, int(c.CredentialBlobSize))
		if cand, ok := parseWindowsCredBlob(target, blob, userHint, fallbackEmail); ok {
			out = append(out, cand)
		}
	}
	return out
}
