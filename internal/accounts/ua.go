package accounts

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"regexp"
	"runtime"
	"strings"
	"sync"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const (
	defaultAuthenticCL = "1042482837"
	clScanChunkSize    = 4 * 1024 * 1024
	clScanOverlap      = 256
	clScanMaxBytes     = 320 * 1024 * 1024
)

var (
	authenticUA     string
	authenticUAOnce sync.Once
	reStampCL       = regexp.MustCompile(`(?i)Built at CL:\s*(\d{6,})|changelist\s+(\d{6,})`)
)

func hasCLMarker(window []byte) bool {
	if len(window) < 1024*1024 {
		return true
	}
	return bytes.Contains(window, []byte("changelist")) ||
		bytes.Contains(window, []byte("Changelist")) ||
		bytes.Contains(window, []byte("Built at CL")) ||
		bytes.Contains(window, []byte("built at cl"))
}

// scanBinaryChangelist passively reads bounded chunks from binPath to find the embedded CL stamp
// without ever launching language_server.
func scanBinaryChangelist(binPath string) string {
	f, err := os.Open(binPath)
	if err != nil {
		return ""
	}
	defer f.Close()

	buf := make([]byte, clScanChunkSize+clScanOverlap)
	carry := 0
	var scanned int64

	for scanned < clScanMaxBytes {
		n, rErr := f.Read(buf[carry : carry+clScanChunkSize])
		scanned += int64(n)
		tot := carry + n
		if tot > 0 {
			window := buf[:tot]
			if hasCLMarker(window) {
				if m := reStampCL.FindSubmatch(window); len(m) >= 3 {
					if cl := strings.TrimSpace(string(m[1])); cl != "" {
						return cl
					}
					if cl := strings.TrimSpace(string(m[2])); cl != "" {
						return cl
					}
				}
			}
		}
		if rErr == io.EOF || rErr != nil {
			break
		}
		if tot > clScanOverlap {
			copy(buf[:clScanOverlap], buf[tot-clScanOverlap:tot])
			carry = clScanOverlap
		} else {
			carry = tot
		}
	}
	return ""
}

func detectLSChangelist() string {
	if isTestProcess() && strings.TrimSpace(os.Getenv("ANTIGRAVITY_LS_BINARY")) == "" {
		return defaultAuthenticCL
	}
	for _, bin := range paths.CandidateLSBinaries() {
		if cl := scanBinaryChangelist(bin); cl != "" {
			return cl
		}
	}
	return defaultAuthenticCL
}

func buildAuthenticUserAgent() string {
	ver := ""
	if app := paths.DetectApp(""); app.Installed && app.Version != "" {
		ver = app.Version
	} else if ide := paths.DetectIDE(""); ide.Installed && ide.Version != "" {
		ver = ide.Version
	}
	if ver == "" {
		ver = "2.40.0"
	}
	osType := runtime.GOOS
	if osType == "win32" {
		osType = "windows"
	}
	arch := runtime.GOARCH
	cl := detectLSChangelist()
	return fmt.Sprintf("antigravity/%s (aidev_client; os_type=%s; arch=%s; cl=%s)", ver, osType, arch, cl)
}

// AuthenticUserAgent returns the authentic Antigravity CloudCode client User-Agent string
// matching installed app version, OS/architecture, and embedded language_server changelist.
func AuthenticUserAgent() string {
	authenticUAOnce.Do(func() {
		authenticUA = buildAuthenticUserAgent()
	})
	return authenticUA
}
