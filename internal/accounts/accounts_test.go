package accounts

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAccountsLoadSetPrimarySetActiveAndMoveOrder(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", tmp)
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "59999") // unreachable -> tests pure-Go disk mode

	acc1 := `{"email":"user1@example.com","tier_type":"Paid Pro","is_primary":true,"license_status":"ok","quotas":[{"family":"gemini","window":"weekly","percent":82}]}`
	acc2 := `{"email":"user2@example.com","tier_type":"Free","is_primary":false,"license_status":"verify_required","verify_url":"https://accounts.google.com/verify"}`
	_ = os.WriteFile(filepath.Join(tmp, "user1@example.com.json"), []byte(acc1), 0o600)
	_ = os.WriteFile(filepath.Join(tmp, "user2@example.com.json"), []byte(acc2), 0o600)

	snap := LoadSnapshot()
	if len(snap.Accounts) != 2 || snap.ActiveDefault != "user1@example.com" {
		t.Fatalf("unexpected initial snapshot: %+v", snap)
	}
	if snap.Accounts[0].Quotas[0].Percent != 82 || snap.Accounts[1].LicenseStatus != "verify_required" {
		t.Fatalf("expected quotas and health status preserved: %+v", snap.Accounts)
	}

	if err := SetPrimary("user2@example.com"); err != nil {
		t.Fatalf("SetPrimary failed: %v", err)
	}
	if err := SetActive("user2@example.com"); err != nil {
		t.Fatalf("SetActive failed: %v", err)
	}
	if err := MoveOrder("user2@example.com", -1); err != nil {
		t.Fatalf("MoveOrder failed: %v", err)
	}

	snapAfter := LoadSnapshot()
	if snapAfter.ActiveDefault != "user2@example.com" {
		t.Fatalf("expected ActiveDefault=user2@example.com, got %q", snapAfter.ActiveDefault)
	}
	if !snapAfter.Accounts[0].IsPrimary || snapAfter.Accounts[0].Email != "user2@example.com" {
		t.Fatalf("expected user2@example.com promoted to primary & moved first, got %+v", snapAfter.Accounts)
	}
	if snapAfter.Accounts[1].IsPrimary {
		t.Fatalf("expected previous primary demoted, got %+v", snapAfter.Accounts[1])
	}
}
