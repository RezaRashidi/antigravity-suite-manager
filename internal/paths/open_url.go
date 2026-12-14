package paths

import (
	"bytes"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
	"unicode"
)

const maxExternalOpenStderr = 512

type boundedBuffer struct {
	buf bytes.Buffer
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	rem := maxExternalOpenStderr - b.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			b.buf.Write(p[:rem])
		} else {
			b.buf.Write(p)
		}
	}
	return len(p), nil
}

// ValidateExternalHTTPURL enforces strict http/https scheme, host presence, and control-char rejection.
func ValidateExternalHTTPURL(raw string) (string, error) {
	clean := strings.TrimSpace(raw)
	if clean == "" {
		return "", fmt.Errorf("invalid external URL: %q", raw)
	}
	for _, r := range clean {
		if r <= 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return "", fmt.Errorf("invalid external URL: %q", raw)
		}
	}
	u, err := url.Parse(clean)
	if err != nil || u.User != nil || u.Host == "" || u.Hostname() == "" {
		return "", fmt.Errorf("invalid external URL: %q", raw)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("invalid external URL: %q", raw)
	}
	return u.String(), nil
}

func browserOpenCommandArgs(goos, safeURL string) (string, []string) {
	switch goos {
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", safeURL}
	case "darwin":
		return "open", []string{safeURL}
	default:
		// xdg-open rejects "--" with "unexpected option '--'"; safeURL is guaranteed http(s):// so cannot start with "-".
		return "xdg-open", []string{safeURL}
	}
}

// OpenExternalURL validates an http/https URL and opens it in the host OS browser without blocking indefinitely.
func OpenExternalURL(rawURL string) error {
	safeURL, err := ValidateExternalHTTPURL(rawURL)
	if err != nil {
		return err
	}
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return nil
	}
	bin, args := browserOpenCommandArgs(runtime.GOOS, safeURL)
	cmd := exec.Command(bin, args...)
	var stderr boundedBuffer
	cmd.Stderr = &stderr
	configureExternalBrowserCmd(cmd)
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()
	select {
	case waitErr := <-done:
		if waitErr != nil {
			msg := strings.TrimSpace(stderr.buf.String())
			if msg != "" {
				return fmt.Errorf("%s failed: %w (%s)", bin, waitErr, msg)
			}
			return fmt.Errorf("%s failed: %w", bin, waitErr)
		}
		return nil
	case <-time.After(180 * time.Millisecond):
		// Process stayed alive (normal handoff in DEs where xdg-open blocks until browser exits); done is drained above.
		return nil
	}
}
