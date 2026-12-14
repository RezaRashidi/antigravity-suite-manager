package accounts

import (
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

const defaultAuthenticCL = "1042482837"

var (
	authenticUA     string
	authenticUAOnce sync.Once
	reStampCL       = regexp.MustCompile(`(?i)Built at CL:\s*(\d{6,})|changelist\s+(\d{6,})`)
)

func detectLSChangelist() string {
	if isTestProcess() {
		return defaultAuthenticCL
	}
	for _, bin := range candidateLSBinaries() {
		ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
		cmd := exec.CommandContext(ctx, bin, "--stamp")
		out, err := cmd.CombinedOutput()
		cancel()
		if err != nil && len(out) == 0 {
			continue
		}
		if m := reStampCL.FindSubmatch(out); len(m) >= 3 {
			if cl := strings.TrimSpace(string(m[1])); cl != "" {
				return cl
			}
			if cl := strings.TrimSpace(string(m[2])); cl != "" {
				return cl
			}
		}
	}
	return defaultAuthenticCL
}

// AuthenticUserAgent returns the authentic Antigravity CloudCode client User-Agent string
// matching installed app version, OS/architecture, and embedded language_server changelist.
func AuthenticUserAgent() string {
	authenticUAOnce.Do(func() {
		ver := ""
		if app := paths.DetectApp(""); app.Installed && app.Version != "" {
			ver = app.Version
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
		authenticUA = fmt.Sprintf("antigravity/hub/%s (aidev_client; os_type=%s; arch=%s; cl=%s)", ver, osType, arch, cl)
	})
	return authenticUA
}
