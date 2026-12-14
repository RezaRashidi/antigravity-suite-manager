package sharegw

import (
	"strings"
	"testing"
)

func TestShareAndServerPasswordMaxLengthRejected(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)

	tooLong := strings.Repeat("p", maxPasswordBytes+1)
	if h := hashSharePassword(tooLong); h != "" {
		t.Fatalf("expected hashSharePassword to reject >%d byte password", maxPasswordBytes)
	}
	validHash := hashSharePassword("valid-share-pass")
	if verifySharePasswordHash(tooLong, validHash) {
		t.Fatalf("expected verifySharePasswordHash to reject >%d byte password", maxPasswordBytes)
	}
	if h := hashServerPasswordWithScrypt(tooLong, "saltsaltsalt"); h != "" {
		t.Fatalf("expected hashServerPasswordWithScrypt to reject >%d byte password", maxPasswordBytes)
	}
	validSrvHash := hashServerPasswordWithScrypt("valid-server-pass", "saltsaltsalt")
	if verifyServerPasswordHash(tooLong, "saltsaltsalt", validSrvHash) {
		t.Fatalf("expected verifyServerPasswordHash to reject >%d byte password", maxPasswordBytes)
	}

	srv := NewServer(Config{})
	if _, err := srv.CreateShare(CreateShareInput{
		Scope:     "chat",
		CascadeID: "cid-pw-limit",
		Password:  tooLong,
	}); err == nil {
		t.Fatal("CreateShare must reject passwords exceeding maxPasswordBytes")
	}

	user := "admin"
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Username: &user,
		Password: &tooLong,
	}); err == nil {
		t.Fatal("UpdateServerConfig must reject passwords exceeding maxPasswordBytes")
	}

	if !hasBlockedGuestSlashCommand([]byte(`{"type":"send","message":"/switch"}`)) {
		t.Fatal("expected /switch slash command in WS payload to be blocked")
	}
	if !hasBlockedGuestSlashCommand([]byte(`{"type":"send","message":"/accounts"}`)) {
		t.Fatal("expected /accounts slash command in WS payload to be blocked")
	}
	if hasBlockedGuestSlashCommand([]byte(`{"type":"send","message":"hello world"}`)) {
		t.Fatal("normal message must not trigger guest slash-command block")
	}
}
