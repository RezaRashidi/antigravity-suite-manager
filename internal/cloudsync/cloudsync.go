// Package cloudsync synchronizes Antigravity conversations, brain artifacts, and annotations via rclone and WAL checkpoints.
package cloudsync

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	_ "modernc.org/sqlite"
)

var validRemoteRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

var defaultExcludes = []string{"*.lock", "*.tmp", "*-wal", "*-shm"}

// Runner abstracts external rclone execution for testability without test-only env branches.
type Runner interface {
	LookPath(file string) (string, error)
	Run(ctx context.Context, name string, args ...string) (string, error)
}

type osRunner struct{}

func (osRunner) LookPath(file string) (string, error) { return exec.LookPath(file) }

func (osRunner) Run(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// Client manages rclone cloud synchronization operations.
type Client struct {
	Runner Runner
}

// DefaultClient returns a Client backed by the OS command runner.
func DefaultClient() *Client { return &Client{Runner: osRunner{}} }

// SyncStatus summarizes rclone availability and local conversation database counts.
type SyncStatus struct {
	RcloneInstalled    bool     `json:"rcloneInstalled"`
	ConfiguredRemote   string   `json:"configuredRemote"`
	RemoteConfigured   bool     `json:"remoteConfigured"`
	AvailableRemotes   []string `json:"availableRemotes"`
	LocalConversations int      `json:"localConversations"`
}

// SyncStats reports outcomes from Push or Pull runs.
type SyncStats struct {
	Remote      string `json:"remote"`
	WALFlushed  int    `json:"walFlushed"`
	CopiedDirs  int    `json:"copiedDirs"`
	ImportedDBs int    `json:"importedDbs"`
	Message     string `json:"message"`
}

func remoteConfigPath() string {
	return filepath.Join(paths.ConfigDir(), "cloud_remote")
}

// ValidateRemoteName ensures a remote name cannot act as an rclone flag or path traversal.
func ValidateRemoteName(remote string) (string, error) {
	clean := strings.TrimSuffix(strings.TrimSpace(remote), ":")
	if !validRemoteRe.MatchString(clean) {
		return "", fmt.Errorf("invalid rclone remote name %q", remote)
	}
	return clean, nil
}

// LoadRemote reads the persisted cloud remote name (default "gdrive").
func LoadRemote() string {
	if raw, err := os.ReadFile(remoteConfigPath()); err == nil {
		if clean, vErr := ValidateRemoteName(string(raw)); vErr == nil {
			return clean
		}
	}
	return "gdrive"
}

// SaveRemote validates and atomically persists the configured rclone remote name.
func SaveRemote(remote string) (string, error) {
	clean, err := ValidateRemoteName(remote)
	if err != nil {
		return "", err
	}
	if err := safefs.WriteFileAtomic(remoteConfigPath(), []byte(clean+"\n"), 0o600); err != nil {
		return "", err
	}
	return clean, nil
}

// ListRemotes queries `rclone listremotes`.
func (c *Client) ListRemotes(ctx context.Context) ([]string, bool) {
	if _, err := c.Runner.LookPath("rclone"); err != nil {
		return nil, false
	}
	tCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := c.Runner.Run(tCtx, "rclone", "listremotes")
	if err != nil {
		return nil, true
	}
	var remotes []string
	for _, line := range strings.Split(out, "\n") {
		if s := strings.TrimSuffix(strings.TrimSpace(line), ":"); s != "" {
			remotes = append(remotes, s)
		}
	}
	return remotes, true
}

// Status reports rclone installation, configured remote, and local DB count.
func (c *Client) Status(ctx context.Context, remote string) SyncStatus {
	rem := remote
	if rem == "" {
		rem = LoadRemote()
	}
	rem = strings.TrimSuffix(strings.TrimSpace(rem), ":")
	remotes, installed := c.ListRemotes(ctx)
	found := false
	for _, r := range remotes {
		if r == rem {
			found = true
			break
		}
	}
	convDir := filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "conversations")
	dbs, _ := filepath.Glob(filepath.Join(convDir, "*.db"))
	return SyncStatus{
		RcloneInstalled:    installed,
		ConfiguredRemote:   rem,
		RemoteConfigured:   found,
		AvailableRemotes:   remotes,
		LocalConversations: len(dbs),
	}
}

// FlushWAL runs PRAGMA wal_checkpoint(TRUNCATE) across all .db files in convDir.
func FlushWAL(ctx context.Context, convDir string) int {
	dbs, err := filepath.Glob(filepath.Join(convDir, "*.db"))
	if err != nil {
		return 0
	}
	flushed := 0
	for _, p := range dbs {
		db, err := sql.Open("sqlite", p+"?_pragma=busy_timeout(1500)")
		if err != nil {
			continue
		}
		_, qErr := db.ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE);")
		_ = db.Close()
		if qErr == nil {
			flushed++
		}
	}
	return flushed
}

func (c *Client) copyDir(ctx context.Context, src, dst string) error {
	args := []string{"copy", "--update", "--use-mtime"}
	for _, ex := range defaultExcludes {
		args = append(args, "--exclude", ex)
	}
	args = append(args, "--", src, dst)
	out, err := c.Runner.Run(ctx, "rclone", args...)
	if err != nil {
		return fmt.Errorf("rclone copy failed: %v (%s)", err, strings.TrimSpace(out))
	}
	return nil
}

// Push flushes local SQLite WAL journals and copies conversations, brain, and annotations to remote.
func (c *Client) Push(ctx context.Context, remote string) (SyncStats, error) {
	rem, err := ValidateRemoteName(remote)
	if err != nil {
		return SyncStats{}, err
	}
	st := c.Status(ctx, rem)
	if !st.RcloneInstalled {
		return SyncStats{}, fmt.Errorf("rclone binary not found")
	}
	if !st.RemoteConfigured {
		return SyncStats{}, fmt.Errorf("remote %q not configured in rclone", rem)
	}
	master := filepath.Join(paths.HomeDir(), ".gemini", "antigravity")
	convDir := filepath.Join(master, "conversations")
	stats := SyncStats{Remote: rem, WALFlushed: FlushWAL(ctx, convDir)}

	pairs := []struct {
		local  string
		sub    string
		strict bool
	}{
		{convDir, "conversations", true},
		{filepath.Join(master, "brain"), "brain", true},
		{filepath.Join(master, "annotations"), "annotations", false},
	}
	for _, p := range pairs {
		if info, sErr := os.Stat(p.local); sErr != nil || !info.IsDir() {
			if p.strict {
				return stats, fmt.Errorf("missing directory %s", p.local)
			}
			continue
		}
		if cErr := c.copyDir(ctx, p.local, rem+":"+p.sub); cErr != nil {
			if p.strict {
				return stats, cErr
			}
			continue
		}
		stats.CopiedDirs++
	}
	stats.Message = fmt.Sprintf("Pushed conversations and artifacts to %s", rem)
	return stats, nil
}

// Pull downloads remote conversations, brain, and annotations into a temporary staging dir and merges newer DBs safely.
func (c *Client) Pull(ctx context.Context, remote string) (SyncStats, error) {
	rem, err := ValidateRemoteName(remote)
	if err != nil {
		return SyncStats{}, err
	}
	st := c.Status(ctx, rem)
	if !st.RcloneInstalled {
		return SyncStats{}, fmt.Errorf("rclone binary not found")
	}
	if !st.RemoteConfigured {
		return SyncStats{}, fmt.Errorf("remote %q not configured in rclone", rem)
	}
	stage, err := os.MkdirTemp("", "agy-cloud-pull-*")
	if err != nil {
		return SyncStats{}, err
	}
	defer os.RemoveAll(stage)

	stats := SyncStats{Remote: rem}
	for _, sub := range []string{"conversations", "brain", "annotations"} {
		dst := filepath.Join(stage, sub)
		if err := os.MkdirAll(dst, 0o755); err != nil {
			return stats, err
		}
		if cErr := c.copyDir(ctx, rem+":"+sub, dst); cErr != nil && sub == "conversations" {
			return stats, cErr
		}
	}
	master := filepath.Join(paths.HomeDir(), ".gemini", "antigravity")
	for _, sub := range []string{"conversations", "brain", "annotations"} {
		srcSub := filepath.Join(stage, sub)
		dstSub := filepath.Join(master, sub)
		_ = os.MkdirAll(dstSub, 0o755)
		_ = filepath.WalkDir(srcSub, func(p string, d os.DirEntry, wErr error) error {
			if wErr != nil {
				return wErr
			}
			if d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			rel, rErr := filepath.Rel(srcSub, p)
			if rErr != nil || rel == "." {
				return rErr
			}
			if strings.HasPrefix(rel, "..") {
				return nil
			}
			dst := filepath.Join(dstSub, rel)
			if d.IsDir() {
				return os.MkdirAll(dst, 0o755)
			}
			info, iErr := d.Info()
			if iErr != nil {
				return nil
			}
			dstInfo, dErr := os.Lstat(dst)
			isSymlink := dErr == nil && dstInfo.Mode()&os.ModeSymlink != 0
			if dErr != nil || isSymlink || info.ModTime().After(dstInfo.ModTime()) {
				raw, rErr := os.ReadFile(p)
				if rErr == nil && safefs.WriteFileAtomic(dst, raw, 0o600) == nil {
					if sub == "conversations" && (strings.HasSuffix(dst, ".db") || strings.HasSuffix(dst, ".pb")) {
						stats.ImportedDBs++
					}
				}
			}
			return nil
		})
	}
	stats.Message = fmt.Sprintf("Pulled %d updated conversation file(s) from %s", stats.ImportedDBs, rem)
	return stats, nil
}
