// Package dlog provides a fail-open, thread-safe, rotating file sink for daemon logs
// with automatic PII/secret redaction and runtime verbosity switching.
package dlog

import (
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

const (
	// DefaultFilename is the active daemon log filename under the logs directory.
	DefaultFilename = "daemon.log"
	// DefaultMaxFileBytes caps daemon.log at 20 MiB per segment before rotation.
	DefaultMaxFileBytes int64 = 20 * 1024 * 1024
	// DefaultMaxArchives keeps up to 5 rotated segments alongside the active file.
	DefaultMaxArchives = 5
)

const (
	levelDebug = 0
	levelInfo  = 1
	levelWarn  = 2
	levelError = 3
)

// Options configures the daemon rotating log sink.
type Options struct {
	FilePath     string
	Level        string
	MaxFileBytes int64
	MaxArchives  int
	AlsoStderr   bool
	Stderr       io.Writer
}

type rotatingSink struct {
	mu           sync.Mutex
	filePath     string
	file         *os.File
	activeSize   int64
	maxFileBytes int64
	maxArchives  int
	alsoStderr   bool
	stderr       io.Writer
}

var (
	globalMu     sync.RWMutex
	globalSink   *rotatingSink
	currentLevel atomic.Int32
)

func init() {
	currentLevel.Store(levelInfo)
}

// DefaultLogDir returns the base directory for daemon logs, honoring ANTIGRAVITY_ERROR_LOG_DIR.
func DefaultLogDir() string {
	if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ERROR_LOG_DIR")); env != "" {
		return env
	}
	return filepath.Join(paths.ConfigDir(), "logs")
}

// DefaultLogPath resolves the default daemon.log path.
func DefaultLogPath() string {
	if env := strings.TrimSpace(os.Getenv("ANTIGRAVITY_DAEMON_LOG_FILE")); env != "" {
		return env
	}
	return filepath.Join(DefaultLogDir(), DefaultFilename)
}

// ActiveFilePath returns the currently configured daemon log file path, or DefaultLogPath if uninitialized.
func ActiveFilePath() string {
	globalMu.RLock()
	s := globalSink
	globalMu.RUnlock()
	if s != nil && s.filePath != "" {
		return s.filePath
	}
	return DefaultLogPath()
}

func parseLevel(raw string) (int32, string) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug", "verbose", "trace":
		return levelDebug, "debug"
	case "warn", "warning":
		return levelWarn, "warn"
	case "error", "err":
		return levelError, "error"
	default:
		return levelInfo, "info"
	}
}

// SetLevel updates the active runtime verbosity level ("debug", "info", "warn", "error").
func SetLevel(level string) string {
	lvl, norm := parseLevel(level)
	currentLevel.Store(lvl)
	return norm
}

// GetLevel returns the normalized active runtime verbosity level.
func GetLevel() string {
	switch currentLevel.Load() {
	case levelDebug:
		return "debug"
	case levelWarn:
		return "warn"
	case levelError:
		return "error"
	default:
		return "info"
	}
}

// IsDebug reports whether verbose debug logging is currently enabled.
func IsDebug() bool {
	return currentLevel.Load() <= levelDebug
}

// Init configures the package-global stdlib log sink and file rotation.
// Opening the target file is fail-open: if disk creation fails, logging continues
// to stderr without blocking daemon startup, and the error is returned for optional notice.
func Init(opts Options) error {
	lvlRaw := strings.TrimSpace(opts.Level)
	if lvlRaw == "" {
		lvlRaw = strings.TrimSpace(os.Getenv("ANTIGRAVITY_DAEMON_LOG_LEVEL"))
	}
	SetLevel(lvlRaw)

	fp := strings.TrimSpace(opts.FilePath)
	if fp == "" {
		fp = DefaultLogPath()
	}
	maxBytes := opts.MaxFileBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxFileBytes
	}
	maxArchives := opts.MaxArchives
	if maxArchives <= 0 {
		maxArchives = DefaultMaxArchives
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = os.Stderr
	}

	s := &rotatingSink{
		filePath:     fp,
		maxFileBytes: maxBytes,
		maxArchives:  maxArchives,
		alsoStderr:   opts.AlsoStderr,
		stderr:       stderr,
	}

	var openErr error
	if fp != "-" && !strings.EqualFold(fp, "none") {
		openErr = s.openActiveLocked()
	}

	globalMu.Lock()
	old := globalSink
	globalSink = s
	globalMu.Unlock()

	if old != nil {
		_ = old.close()
	}

	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.SetOutput(s)
	return openErr
}

// Close closes the active log file handle and restores stdlib logging to os.Stderr.
func Close() error {
	globalMu.Lock()
	s := globalSink
	globalSink = nil
	globalMu.Unlock()

	log.SetOutput(os.Stderr)
	if s == nil {
		return nil
	}
	return s.close()
}

// Debugf logs a debug-level line when verbose logging is active.
func Debugf(format string, args ...any) {
	if !IsDebug() {
		return
	}
	log.Printf("[DEBUG] "+format, args...)
}

// Infof logs an informational line at info verbosity or higher.
func Infof(format string, args ...any) {
	if currentLevel.Load() > levelInfo {
		return
	}
	log.Printf("[INFO] "+format, args...)
}

// Warnf logs a warning line at warn verbosity or higher.
func Warnf(format string, args ...any) {
	if currentLevel.Load() > levelWarn {
		return
	}
	log.Printf("[WARN] "+format, args...)
}

// Write implements io.Writer with fail-open semantics and automatic redaction.
func (s *rotatingSink) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	safe := redact.Text(string(p))
	payload := []byte(safe)

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.alsoStderr && s.stderr != nil {
		_, _ = s.stderr.Write(payload)
	}
	if s.file != nil {
		if s.activeSize+int64(len(payload)) > s.maxFileBytes {
			s.rotateLocked()
		}
		if s.file != nil {
			if n, err := s.file.Write(payload); err == nil {
				s.activeSize += int64(n)
			}
		}
	}
	return len(p), nil
}

func (s *rotatingSink) openActiveLocked() error {
	dir := filepath.Dir(s.filePath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create daemon log dir: %w", err)
	}
	f, err := os.OpenFile(s.filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("open daemon log file: %w", err)
	}
	var sz int64
	if st, sErr := f.Stat(); sErr == nil {
		sz = st.Size()
	}
	s.file = f
	s.activeSize = sz
	return nil
}

func (s *rotatingSink) rotateLocked() {
	if s.file != nil {
		_ = s.file.Close()
		s.file = nil
	}
	for i := s.maxArchives - 1; i >= 1; i-- {
		src := fmt.Sprintf("%s.%d", s.filePath, i)
		dst := fmt.Sprintf("%s.%d", s.filePath, i+1)
		_ = os.Rename(src, dst)
	}
	_ = os.Rename(s.filePath, fmt.Sprintf("%s.1", s.filePath))
	_ = os.Remove(fmt.Sprintf("%s.%d", s.filePath, s.maxArchives+1))
	s.activeSize = 0
	_ = s.openActiveLocked()
}

func (s *rotatingSink) close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.file == nil {
		return nil
	}
	err := s.file.Close()
	s.file = nil
	return err
}
