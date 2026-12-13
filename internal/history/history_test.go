package history

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"
)

func TestProtobufCascadeSummaryAndUnifiedStateRoundTrip(t *testing.T) {
	sum := CascadeSummary{
		UUID:          "11111111-2222-3333-4444-555555555555",
		Title:         "Go Migration Chat",
		Summary:       "Go Migration Chat",
		StepCount:     12,
		LastUserStep:  9,
		WorkspaceURIs: []string{"file:///tmp/ws"},
		ProjectID:     "proj-123",
		Pinned:        true,
	}
	bin := BuildCascadeSummary(sum)
	parsed := ParseCascadeSummary(bin)
	if parsed.UUID != sum.UUID || parsed.Title != sum.Title || parsed.StepCount != 12 || !parsed.Pinned || parsed.ProjectID != "proj-123" {
		t.Fatalf("unexpected parsed cascade summary: %+v", parsed)
	}
	if len(BuildTrajectoryMetadataBlob(sum.UUID, "file:///tmp/ws", "proj-123")) < 10 {
		t.Fatalf("expected non-empty trajectory metadata blob")
	}
	b64 := BuildUnifiedStateSync(map[string][]byte{sum.UUID: bin}, "")
	if b64 == "" {
		t.Fatalf("expected base64 unified state payload")
	}
}

func TestListMergeAndMigrateConversations(t *testing.T) {
	tmp := t.TempDir()
	srcGemini := filepath.Join(tmp, "src-gemini")
	dstGemini := filepath.Join(tmp, "dst-gemini")
	_ = os.MkdirAll(filepath.Join(srcGemini, "conversations"), 0o755)
	_ = os.MkdirAll(filepath.Join(srcGemini, "brain", "conv-a"), 0o755)
	_ = os.MkdirAll(filepath.Join(srcGemini, "brain", "conv-b"), 0o755)

	for _, id := range []string{"conv-a", "conv-b"} {
		db, err := sql.Open("sqlite", filepath.Join(srcGemini, "conversations", id+".db"))
		if err != nil {
			t.Fatal(err)
		}
		_, _ = db.Exec(`CREATE TABLE steps(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO steps VALUES(1, 'hello');`)
		_ = db.Close()
		_ = os.WriteFile(filepath.Join(srcGemini, "brain", id, "plan.md"), []byte("# "+id), 0o600)
	}
	if err := SyncAnnotation(srcGemini, "conv-a", "Pinned Title", true, false); err != nil {
		t.Fatal(err)
	}

	stats, err := MigrateSelected(context.Background(), srcGemini, dstGemini, []string{"conv-a"}, false)
	if err != nil {
		t.Fatalf("MigrateSelected failed: %v", err)
	}
	if stats.MergedCount != 1 {
		t.Fatalf("expected 1 selective DB migrated, got %+v", stats)
	}
	list, err := ListConversations(dstGemini)
	if err != nil || len(list) != 1 || list[0].ID != "conv-a" || !list[0].Pinned {
		t.Fatalf("unexpected dst conversations: %+v (%v)", list, err)
	}
}
