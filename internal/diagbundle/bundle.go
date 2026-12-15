// Package diagbundle creates PII-free, secret-redacted diagnostic ZIP archives
// shared between the Go daemon HTTP API, native Gio GUI, and CLI.
package diagbundle

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/dlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

const (
	maxDaemonLogTailBytes = 5 * 1024 * 1024
	maxAppLogTailBytes    = 2 * 1024 * 1024
)

var (
	reEmailAddr   = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@([A-Za-z0-9.\-]+\.[A-Za-z]{2,})`)
	reBearerRaw   = regexp.MustCompile(`(?i)\b(authorization\s*[:=]\s*bearer\s+)[^\s"']+`)
	reExtraTokens = regexp.MustCompile(`(?i)(refresh_token|access_token|client_secret|session_token|x-agy-session-token|api_key)["']?\s*[:=]\s*["']?[^\s"',}]+`)
)

// Options controls where diagnostics inputs are read from and where the zip is written.
type Options struct {
	OutPath      string
	ConfigDir    string
	LogDir       string
	DaemonLog    string
	Now          time.Time
	ProxyMode    string
	ProxyURL     string
	IncludeApp   bool
	IncludeError bool
}

// Result summarizes the created diagnostic archive without exposing raw secrets.
type Result struct {
	Path       string   `json:"path"`
	SizeBytes  int64    `json:"sizeBytes"`
	Files      []string `json:"files"`
	ErrorCount int      `json:"errorCount"`
	CreatedAt  string   `json:"createdAt"`
}

// MaskEmail obscures local parts of real emails while keeping RFC 2606 example domains intact.
func MaskEmail(email string) string {
	s := strings.TrimSpace(email)
	at := strings.LastIndexByte(s, '@')
	if at <= 0 {
		return s
	}
	dom := strings.ToLower(s[at+1:])
	if dom == "example.com" || dom == "example.org" || dom == "example.net" {
		return s
	}
	local := s[:at]
	prefix := local
	if len(prefix) > 2 {
		prefix = prefix[:2]
	}
	return prefix + "***@" + s[at+1:]
}

// SanitizeText strips credentials, home usernames, tokens, and personal emails from diagnostic text.
func SanitizeText(s string) string {
	if s == "" {
		return ""
	}
	out := redact.Text(s)
	out = reBearerRaw.ReplaceAllString(out, "${1}[REDACTED]")
	out = reExtraTokens.ReplaceAllString(out, `${1}=[REDACTED]`)
	if home := strings.TrimSpace(paths.HomeDir()); home != "" && len(home) > 1 {
		out = strings.ReplaceAll(out, home, "~")
	}
	out = reEmailAddr.ReplaceAllStringFunc(out, MaskEmail)
	return out
}

// DefaultOutputPath picks a user-friendly Desktop or logs/bundles destination path.
func DefaultOutputPath(now time.Time) string {
	if now.IsZero() {
		now = time.Now()
	}
	name := fmt.Sprintf("diagnostics-%s.zip", now.Format("20060102-150405"))
	home := paths.HomeDir()
	desktop := filepath.Join(home, "Desktop")
	if fi, err := os.Stat(desktop); err == nil && fi.IsDir() {
		return filepath.Join(desktop, name)
	}
	return filepath.Join(errlog.Dir(), "bundles", name)
}

// ValidateAPIDestination verifies an HTTP-supplied destination sits safely inside HomeDir or TempDir.
func ValidateAPIDestination(rawPath string) (string, error) {
	cleaned := filepath.Clean(strings.TrimSpace(rawPath))
	if cleaned == "" || cleaned == "." {
		return "", fmt.Errorf("empty output path")
	}
	abs, err := filepath.Abs(cleaned)
	if err != nil {
		return "", err
	}
	for _, root := range []string{paths.HomeDir(), os.TempDir()} {
		if root == "" {
			continue
		}
		rAbs, rErr := filepath.Abs(root)
		if rErr != nil {
			continue
		}
		rel, relErr := filepath.Rel(rAbs, abs)
		if relErr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return abs, nil
		}
	}
	return "", fmt.Errorf("output path must reside under home or temp directory")
}

// Create builds a redacted ZIP diagnostics bundle and returns its summary metadata.
func Create(opts Options) (Result, error) {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	outPath := strings.TrimSpace(opts.OutPath)
	if outPath == "" {
		outPath = DefaultOutputPath(now)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o700); err != nil {
		return Result{}, fmt.Errorf("prepare diagnostics dir: %w", err)
	}
	logDir := strings.TrimSpace(opts.LogDir)
	if logDir == "" {
		logDir = errlog.Dir()
	}
	cfgDir := strings.TrimSpace(opts.ConfigDir)
	if cfgDir == "" {
		cfgDir = paths.ConfigDir()
	}

	tmpPath := outPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return Result{}, fmt.Errorf("open diagnostics archive: %w", err)
	}
	zw := zip.NewWriter(f)
	var writtenFiles []string
	addBytes := func(name string, raw []byte, sanitize bool) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		if sanitize {
			raw = []byte(SanitizeText(string(raw)))
		}
		if _, err := w.Write(raw); err != nil {
			return err
		}
		writtenFiles = append(writtenFiles, name)
		return nil
	}

	// 1. Structured error records (up to 1000 records, 7-day retention).
	recs := errlog.ReadRecentFiltered(errlog.QueryOptions{Dir: logDir, Limit: 1000})
	var errBuf bytes.Buffer
	for _, r := range recs {
		r.Account = MaskEmail(r.Account)
		r.RequestedAccount = MaskEmail(r.RequestedAccount)
		r.ActualAccount = MaskEmail(r.ActualAccount)
		for i := range r.FailoverChain {
			r.FailoverChain[i] = MaskEmail(r.FailoverChain[i])
		}
		b, mErr := json.Marshal(r)
		if mErr == nil {
			errBuf.WriteString(SanitizeText(string(b)))
			errBuf.WriteByte('\n')
		}
	}
	if err := addBytes("errors.jsonl", errBuf.Bytes(), false); err != nil {
		_ = zw.Close()
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return Result{}, err
	}

	// 2. Daemon rotating log tail (up to 5MB).
	dPath := strings.TrimSpace(opts.DaemonLog)
	if dPath == "" {
		dPath = dlog.ActiveFilePath()
	}
	if tail := readTailBytes(dPath, maxDaemonLogTailBytes); len(tail) > 0 {
		_ = addBytes("daemon.log", tail, true)
	}

	// 3. App & IDE tails (up to 2MB each; handle both ~/.config/Antigravity/logs, ConfigDir/logs, and timestamped IDE subdirs).
	home := paths.HomeDir()
	appSpecs := []struct {
		zipName string
		cands   []string
	}{
		{"app/main.log", []string{filepath.Join(home, ".config", "Antigravity", "logs", "main.log"), filepath.Join(cfgDir, "logs", "main.log")}},
		{"app/language_server.log", []string{filepath.Join(home, ".config", "Antigravity", "logs", "language_server.log"), filepath.Join(cfgDir, "logs", "language_server.log")}},
	}
	for _, spec := range appSpecs {
		if tail := readFirstTailBytes(spec.cands, maxAppLogTailBytes); len(tail) > 0 {
			_ = addBytes(spec.zipName, tail, true)
		}
	}
	ideLogsBase := filepath.Join(home, ".config", "Antigravity IDE", "logs")
	if _, err := os.Stat(ideLogsBase); err != nil {
		ideLogsBase = filepath.Join(filepath.Dir(cfgDir), "Antigravity IDE", "logs")
	}
	latestIDEDir := latestTimestampSubdir(ideLogsBase)
	ideSpecs := []struct {
		zipName string
		cands   []string
	}{
		{"ide/main.log", []string{filepath.Join(ideLogsBase, "main.log"), filepath.Join(latestIDEDir, "main.log")}},
		{"ide/language_server.log", []string{filepath.Join(ideLogsBase, "language_server.log"), filepath.Join(latestIDEDir, "language_server.log")}},
		{"ide/cloudcode.log", []string{filepath.Join(latestIDEDir, "cloudcode.log")}},
		{"ide/renderer.log", []string{filepath.Join(latestIDEDir, "window1", "renderer.log")}},
	}
	for _, spec := range ideSpecs {
		if tail := readFirstTailBytes(spec.cands, maxAppLogTailBytes); len(tail) > 0 {
			_ = addBytes(spec.zipName, tail, true)
		}
	}

	// 4. Netprobe + safe env allowlist + masked accounts summary (all sanitized through SanitizeText).
	rep := netprobe.Discover()
	for i := range rep.Candidates {
		rep.Candidates[i].URL = redact.ProxyURL(rep.Candidates[i].URL)
	}
	if npBytes, err := json.MarshalIndent(rep, "", "  "); err == nil {
		_ = addBytes("net-probe.json", npBytes, true)
	}

	envDoc := map[string]any{
		"daemonLogLevel": dlog.GetLevel(),
		"proxyMode":      opts.ProxyMode,
		"proxyUrl":       redact.ProxyURL(opts.ProxyURL),
		"tunActive":      rep.TunActive,
		"tunNames":       rep.TunNames,
		"hasEnvProxy":    os.Getenv("HTTPS_PROXY") != "" || os.Getenv("HTTP_PROXY") != "" || os.Getenv("ALL_PROXY") != "",
	}
	if eb, err := json.MarshalIndent(envDoc, "", "  "); err == nil {
		_ = addBytes("env.json", eb, true)
	}

	acctRows := buildMaskedAccountSummary()
	if ab, err := json.MarshalIndent(acctRows, "", "  "); err == nil {
		_ = addBytes("accounts-summary.json", ab, true)
	}

	// 5. Manifest (non-identifying metadata).
	appInfo := paths.DetectApp("")
	ideInfo := paths.DetectIDE("")
	allFiles := append(append([]string{}, writtenFiles...), "manifest.json")
	manifest := map[string]any{
		"suiteVersion":   version.Current(),
		"os":             runtime.GOOS,
		"arch":           runtime.GOARCH,
		"createdAt":      now.UTC().Format(time.RFC3339),
		"daemonLogLevel": dlog.GetLevel(),
		"appInstalled":   appInfo.Installed,
		"appVersion":     appInfo.Version,
		"ideInstalled":   ideInfo.Installed,
		"ideVersion":     ideInfo.Version,
		"errorCount":     len(recs),
		"files":          allFiles,
	}
	if mb, err := json.MarshalIndent(manifest, "", "  "); err == nil {
		_ = addBytes("manifest.json", mb, true)
	}

	if err := zw.Close(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return Result{}, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return Result{}, err
	}
	if err := os.Rename(tmpPath, outPath); err != nil {
		_ = os.Remove(tmpPath)
		return Result{}, err
	}
	var sz int64
	if st, sErr := os.Stat(outPath); sErr == nil {
		sz = st.Size()
	}
	return Result{
		Path:       outPath,
		SizeBytes:  sz,
		Files:      writtenFiles,
		ErrorCount: len(recs),
		CreatedAt:  now.UTC().Format(time.RFC3339),
	}, nil
}

func buildMaskedAccountSummary() []map[string]any {
	store := accounts.GetCachedStore()
	if store == nil {
		return []map[string]any{}
	}
	rows := make([]map[string]any, 0, len(store.Ordered))
	for _, rec := range store.Ordered {
		if rec == nil {
			continue
		}
		docStr := func(k string) string {
			if rec.RawDoc == nil {
				return ""
			}
			v, _ := rec.RawDoc[k].(string)
			return v
		}
		rows = append(rows, map[string]any{
			"account":         MaskEmail(rec.Email),
			"provider":        rec.Provider,
			"tierId":          docStr("tier_id"),
			"tierType":        docStr("tier_type"),
			"plan":            docStr("plan"),
			"licenseStatus":   rec.LicenseStatus,
			"isBypassed":      rec.IsBypassed,
			"unhealthyReason": SanitizeText(docStr("unhealthy_reason")),
			"modelCount":      len(rec.AvailableModels),
		})
	}
	return rows
}

func readFirstTailBytes(cands []string, maxBytes int64) []byte {
	for _, p := range cands {
		if tail := readTailBytes(p, maxBytes); len(tail) > 0 {
			return tail
		}
	}
	return nil
}

func latestTimestampSubdir(baseDir string) string {
	ents, err := os.ReadDir(baseDir)
	if err != nil {
		return ""
	}
	best := ""
	for _, ent := range ents {
		if ent.IsDir() && ent.Name() > best && len(ent.Name()) >= 8 {
			best = ent.Name()
		}
	}
	if best == "" {
		return ""
	}
	return filepath.Join(baseDir, best)
}

func readTailBytes(filePath string, maxBytes int64) []byte {
	if strings.TrimSpace(filePath) == "" {
		return nil
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() <= 0 {
		return nil
	}
	offset := int64(0)
	if st.Size() > maxBytes {
		offset = st.Size() - maxBytes
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil {
		return nil
	}
	return raw
}
