package backups

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCreateListAndRestoreBackup(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))

	accDir := filepath.Join(tmp, ".config", "antigravity", "accounts")
	if err := os.MkdirAll(accDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sampleFile := filepath.Join(accDir, "bindings.json")
	if err := os.WriteFile(sampleFile, []byte(`{"__active_account":"user1@example.com"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Empty list before creation must return empty slice, zero error
	emptyList, err := List()
	if err != nil || len(emptyList) != 0 {
		t.Fatalf("expected 0 backups without error, got %d (%v)", len(emptyList), err)
	}

	entry, err := Create("suite", "unit")
	if err != nil {
		t.Fatalf("Create backup failed: %v", err)
	}
	items, err := List()
	if err != nil || len(items) != 1 || items[0].Name != entry.Name || items[0].Category != "suite" {
		t.Fatalf("List backups mismatch: %+v (%v)", items, err)
	}

	// Corrupt/remove original file and verify Restore puts it back cleanly
	_ = os.Remove(sampleFile)
	restoredCount, err := Restore(entry.Path)
	if err != nil || restoredCount == 0 {
		t.Fatalf("Restore failed: %d (%v)", restoredCount, err)
	}
	raw, err := os.ReadFile(sampleFile)
	if err != nil || string(raw) != "{\"__active_account\":\"user1@example.com\"}\n" {
		t.Fatalf("restored content mismatch: %q (%v)", string(raw), err)
	}

	manifest := CategoryManifest()
	if len(manifest) != 5 {
		t.Fatalf("expected 5 backup categories, got %d", len(manifest))
	}
	for _, cat := range manifest {
		if cat.ID == "" || cat.Label == "" || cat.Summary == "" || len(cat.Paths) == 0 {
			t.Fatalf("incomplete backup category spec: %+v", cat)
		}
	}

	if runtime.GOOS != "windows" {
		if st, err := os.Stat(entry.Path); err != nil || st.Mode().Perm()&0o077 != 0 {
			t.Fatalf("expected 0600 backup archive perms, got %v (err=%v)", st.Mode().Perm(), err)
		}
		if stDir, err := os.Stat(filepath.Dir(entry.Path)); err != nil || stDir.Mode().Perm()&0o077 != 0 {
			t.Fatalf("expected 0700 backup dir perms, got %v (err=%v)", stDir.Mode().Perm(), err)
		}
		if stFile, err := os.Stat(sampleFile); err != nil || stFile.Mode().Perm()&0o077 != 0 {
			t.Fatalf("expected 0600 restored file perms, got %v (err=%v)", stFile.Mode().Perm(), err)
		}
	}
}
