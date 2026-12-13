package cloudsync

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fakeRunner struct {
	remotes string
	calls   [][]string
	fail    bool
}

func (f *fakeRunner) LookPath(string) (string, error) { return "/usr/bin/rclone", nil }
func (f *fakeRunner) Run(_ context.Context, name string, args ...string) (string, error) {
	f.calls = append(f.calls, append([]string{name}, args...))
	if len(args) > 0 && args[0] == "listremotes" {
		return f.remotes, nil
	}
	if f.fail {
		return "boom", os.ErrPermission
	}
	return "", nil
}

func TestCloudSyncRemoteValidationWALFlushAndPush(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))

	if _, err := ValidateRemoteName("--exec=evil"); err == nil {
		t.Fatalf("expected leading-dash remote name rejection")
	}
	if _, err := SaveRemote("my-gdrive"); err != nil {
		t.Fatalf("SaveRemote failed: %v", err)
	}
	if got := LoadRemote(); got != "my-gdrive" {
		t.Fatalf("expected my-gdrive, got %q", got)
	}

	convDir := filepath.Join(tmp, ".gemini", "antigravity", "conversations")
	brainDir := filepath.Join(tmp, ".gemini", "antigravity", "brain")
	_ = os.MkdirAll(convDir, 0o755)
	_ = os.MkdirAll(brainDir, 0o755)

	dbPath := filepath.Join(convDir, "test.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = db.Exec(`PRAGMA journal_mode=WAL; CREATE TABLE t(id TEXT); INSERT INTO t VALUES ('ok');`)
	_ = db.Close()

	fr := &fakeRunner{remotes: "my-gdrive:\n"}
	c := &Client{Runner: fr}
	stats, err := c.Push(context.Background(), "my-gdrive")
	if err != nil {
		t.Fatalf("Push failed: %v", err)
	}
	if stats.WALFlushed != 1 || stats.CopiedDirs < 2 {
		t.Fatalf("unexpected push stats: %+v", stats)
	}
	hasSep := false
	for _, call := range fr.calls {
		for _, a := range call {
			if a == "--" {
				hasSep = true
			}
		}
	}
	if !hasSep {
		t.Fatalf("expected '--' flag terminator in rclone copy invocation: %+v", fr.calls)
	}
	if !strings.Contains(stats.Message, "my-gdrive") {
		t.Fatalf("unexpected push message: %q", stats.Message)
	}
}
