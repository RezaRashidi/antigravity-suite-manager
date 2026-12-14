package history

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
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

func TestHistoryPBFilesQuickCheckErrorAndStateVSCDBSync(t *testing.T) {
	tmp := t.TempDir()
	srcRoot := filepath.Join(tmp, "src")
	dstRoot := filepath.Join(tmp, "dst")
	srcGemini := filepath.Join(srcRoot, ".gemini", "antigravity")
	dstGemini := filepath.Join(dstRoot, ".gemini", "antigravity")
	_ = os.MkdirAll(filepath.Join(srcGemini, "conversations"), 0o755)
	_ = os.MkdirAll(filepath.Join(srcGemini, "brain", "conv-pb"), 0o755)
	_ = os.WriteFile(filepath.Join(srcGemini, "conversations", "conv-pb.pb"), []byte("protobuf-chat-data"), 0o600)
	_ = os.WriteFile(filepath.Join(srcGemini, "brain", "conv-pb", "notes.md"), []byte("notes"), 0o600)
	if err := SyncAnnotation(srcGemini, "conv-pb", "PB Chat", false, false); err != nil {
		t.Fatal(err)
	}

	// Seed destination state.vscdb with ItemTable + an unrelated topic to verify preservation + summary merge.
	vscdbDir := filepath.Join(dstRoot, ".config", "Antigravity", "User", "globalStorage")
	_ = os.MkdirAll(vscdbDir, 0o755)
	vscdbPath := filepath.Join(vscdbDir, "state.vscdb")
	vdb, err := sql.Open("sqlite", vscdbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = vdb.Exec(`CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);`)
	existingSum := BuildCascadeSummary(CascadeSummary{UUID: "existing-id", Title: "Existing Chat"})
	existingB64 := BuildUnifiedStateSync(map[string][]byte{"existing-id": existingSum}, "")
	_, _ = vdb.Exec(`INSERT INTO ItemTable (key, value) VALUES ('antigravityUnifiedStateSync', ?)`, existingB64)
	_ = vdb.Close()

	list, err := ListConversations(srcGemini)
	if err != nil || len(list) != 1 || !list[0].HasPB || list[0].ID != "conv-pb" {
		t.Fatalf("expected .pb conversation listed, got %+v (%v)", list, err)
	}

	stats, err := MigrateSelected(context.Background(), srcGemini, dstGemini, nil, false)
	if err != nil {
		t.Fatalf("MigrateSelected .pb failed: %v", err)
	}
	if stats.MergedCount != 1 {
		t.Fatalf("expected MergedCount=1 for .pb migration, got %+v", stats)
	}
	if _, err := os.Stat(filepath.Join(dstGemini, "conversations", "conv-pb.pb")); err != nil {
		t.Fatalf("expected conv-pb.pb copied: %v", err)
	}

	// Verify state.vscdb has BOTH existing-id and conv-pb in trajectorySummaries.
	vdb2, err := sql.Open("sqlite", vscdbPath)
	if err != nil {
		t.Fatal(err)
	}
	var updatedB64 string
	if err := vdb2.QueryRow(`SELECT value FROM ItemTable WHERE key = 'antigravityUnifiedStateSync'`).Scan(&updatedB64); err != nil {
		_ = vdb2.Close()
		t.Fatalf("failed reading updated state.vscdb: %v", err)
	}
	_ = vdb2.Close()
	summaries := ExtractTrajectorySummaries(updatedB64)
	if len(summaries["conv-pb"]) == 0 || len(summaries["existing-id"]) == 0 {
		t.Fatalf("expected both conv-pb and existing-id in state.vscdb, got keys=%v", len(summaries))
	}

	// Verify PRAGMA quick_check fails closed on corrupt .db files.
	corruptSrc := filepath.Join(tmp, "corrupt.db")
	_ = os.WriteFile(corruptSrc, []byte("not-a-valid-sqlite-database"), 0o600)
	if err := copySQLiteSafely(context.Background(), corruptSrc, filepath.Join(tmp, "dst-corrupt.db")); err == nil {
		t.Fatalf("expected copySQLiteSafely to reject corrupt sqlite database")
	}
}

func TestParseCascadeSummaryIgnoresBattleModeTag19AndUnknownTags(t *testing.T) {
	base := BuildCascadeSummary(CascadeSummary{
		UUID:          "conv-v240-battle",
		Title:         "v2.40 Chat",
		Summary:       "v2.40 Chat",
		WorkspaceURIs: []string{"file:///tmp/workspace-a"},
		ProjectID:     "proj-v240",
	})

	// Append v2.40.0 tag 19 (battle_mode_info binary submessage) plus unknown tags 24, 27, 30.
	var battleSub []byte
	battleSub = appendVarintField(battleSub, 1, 2)
	battleSub = appendBytesField(battleSub, 2, []byte{0x08, 0x01, 0x12, 0x04, 't', 'e', 's', 't'})

	payload := append([]byte{}, base...)
	payload = appendBytesField(payload, 19, battleSub)
	payload = appendVarintField(payload, 24, 1)
	payload = appendBytesField(payload, 27, []byte("extra-bytes"))
	payload = appendVarintField(payload, 30, 42)

	parsed := ParseCascadeSummary(payload)
	if len(parsed.WorkspaceURIs) != 1 || parsed.WorkspaceURIs[0] != "file:///tmp/workspace-a" {
		t.Fatalf("expected tag 19 battle_mode_info not to pollute WorkspaceURIs, got %v", parsed.WorkspaceURIs)
	}
	if parsed.ProjectID != "proj-v240" || parsed.UUID != "conv-v240-battle" {
		t.Fatalf("unexpected parsed metadata after unknown tags: %+v", parsed)
	}

	// Verify metadata fallback (tag 17 -> 1, 7) works when tag 9 is absent.
	var metaOnly []byte
	var ws []byte
	ws = appendBytesField(ws, 1, []byte("file:///tmp/meta-ws"))
	var meta []byte
	meta = appendBytesField(meta, 1, ws)
	meta = appendBytesField(meta, 6, []byte("meta-uuid"))
	meta = appendBytesField(meta, 7, []byte("file:///tmp/meta-ws"))
	meta = appendBytesField(meta, 18, []byte("meta-proj"))
	metaOnly = appendBytesField(metaOnly, 17, meta)
	metaOnly = appendBytesField(metaOnly, 19, battleSub)
	parsedMeta := ParseCascadeSummary(metaOnly)
	if len(parsedMeta.WorkspaceURIs) != 1 || parsedMeta.WorkspaceURIs[0] != "file:///tmp/meta-ws" {
		t.Fatalf("expected metadata tag 17->1,7 workspace URI without tag 19 pollution, got %v", parsedMeta.WorkspaceURIs)
	}

	// Verify BuildCascadeSummary metadata (tag 17) and BuildTrajectoryMetadataBlob emit tag 18 and NOT tag 14.
	assertNoTag14 := func(label string, b []byte) {
		t.Helper()
		var has18 bool
		for len(b) > 0 {
			num, typ, n := protowire.ConsumeTag(b)
			if n < 0 {
				t.Fatalf("%s: invalid protobuf tag", label)
			}
			b = b[n:]
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				t.Fatalf("%s: invalid protobuf value", label)
			}
			b = b[m:]
			if num == 14 {
				t.Fatalf("%s: must not emit nonexistent tag 14", label)
			}
			if num == 18 {
				has18 = true
			}
		}
		if !has18 {
			t.Fatalf("%s: expected tag 18 project ID", label)
		}
	}
	assertNoTag14("BuildTrajectoryMetadataBlob", BuildTrajectoryMetadataBlob("cid-1", "file:///tmp/ws", "proj-18"))
	b := base
	var foundTag17 []byte
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			break
		}
		b = b[n:]
		if num == 17 && typ == protowire.BytesType {
			v, m := protowire.ConsumeBytes(b)
			if m >= 0 {
				foundTag17 = v
			}
			break
		}
		m := protowire.ConsumeFieldValue(num, typ, b)
		if m < 0 {
			break
		}
		b = b[m:]
	}
	if len(foundTag17) == 0 {
		t.Fatalf("expected tag 17 metadata in BuildCascadeSummary")
	}
	assertNoTag14("BuildCascadeSummary.metadata", foundTag17)
}
