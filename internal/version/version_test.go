package version

import "testing"

func TestCurrentRegistryAndSnapshot(t *testing.T) {
	cur := Current()
	if cur == "" || cur == "0.0.0" {
		t.Fatalf("expected embedded VERSION > 0.0.0, got %q", cur)
	}
	reg, err := LoadPatchRegistry()
	if err != nil {
		t.Fatalf("LoadPatchRegistry failed: %v", err)
	}
	for _, reqID := range []string{"selector", "models", "codex", "gemini_key", "rtl", "experiments", "auto_updater"} {
		if meta, ok := reg[reqID]; !ok || meta.Version == "" {
			t.Fatalf("expected valid patch entry %q in embedded patch_versions.json", reqID)
		}
	}
	snap := Snapshot()
	if snap.Version != cur || len(snap.Patches) != len(reg) {
		t.Fatalf("Snapshot mismatch: %+v", snap)
	}
}
