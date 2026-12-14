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

type pullMockRunner struct {
	remotes string
}

func (p *pullMockRunner) LookPath(string) (string, error) { return "/usr/bin/rclone", nil }
func (p *pullMockRunner) Run(_ context.Context, _ string, args ...string) (string, error) {
	if len(args) > 0 && args[0] == "listremotes" {
		return p.remotes, nil
	}
	if len(args) >= 2 && args[0] == "copy" {
		src := args[len(args)-2]
		dst := args[len(args)-1]
		switch {
		case strings.HasSuffix(src, ":conversations"):
			_ = os.WriteFile(filepath.Join(dst, "chat-1.db"), []byte("sqlite-bytes"), 0o600)
			_ = os.WriteFile(filepath.Join(dst, "chat-2.pb"), []byte("pb-bytes"), 0o600)
		case strings.HasSuffix(src, ":brain"):
			nested := filepath.Join(dst, "chat-2", "nested")
			_ = os.MkdirAll(nested, 0o755)
			_ = os.WriteFile(filepath.Join(dst, "chat-2", "task.md"), []byte("# Task"), 0o600)
			_ = os.WriteFile(filepath.Join(nested, "artifact.md"), []byte("nested-artifact"), 0o600)
		case strings.HasSuffix(src, ":annotations"):
			_ = os.WriteFile(filepath.Join(dst, "chat-2.json"), []byte(`{"title":"Chat Two"}`), 0o600)
		}
	}
	return "", nil
}

func TestCloudSyncPullRestoresNestedBrainAndPBFiles(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))

	c := &Client{Runner: &pullMockRunner{remotes: "my-gdrive:\n"}}
	stats, err := c.Pull(context.Background(), "my-gdrive")
	if err != nil {
		t.Fatalf("Pull failed: %v", err)
	}
	if stats.ImportedDBs != 2 {
		t.Fatalf("expected ImportedDBs=2 (.db + .pb), got %+v", stats)
	}
	master := filepath.Join(tmp, ".gemini", "antigravity")
	if _, err := os.Stat(filepath.Join(master, "conversations", "chat-1.db")); err != nil {
		t.Fatalf("expected chat-1.db restored: %v", err)
	}
	if _, err := os.Stat(filepath.Join(master, "conversations", "chat-2.pb")); err != nil {
		t.Fatalf("expected chat-2.pb restored: %v", err)
	}
	gotArtifact, err := os.ReadFile(filepath.Join(master, "brain", "chat-2", "nested", "artifact.md"))
	if err != nil || string(gotArtifact) != "nested-artifact" {
		t.Fatalf("expected nested brain artifact restored, got %q err=%v", string(gotArtifact), err)
	}
	if _, err := os.Stat(filepath.Join(master, "annotations", "chat-2.json")); err != nil {
		t.Fatalf("expected annotation restored: %v", err)
	}
}
