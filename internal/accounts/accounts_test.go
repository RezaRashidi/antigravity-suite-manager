package accounts

import (
	"database/sql"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"google.golang.org/protobuf/encoding/protowire"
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

func appendPbBytes(dst []byte, fn protowire.Number, val []byte) []byte {
	dst = protowire.AppendTag(dst, fn, protowire.BytesType)
	return protowire.AppendBytes(dst, val)
}

func appendPbVarint(dst []byte, fn protowire.Number, val uint64) []byte {
	dst = protowire.AppendTag(dst, fn, protowire.VarintType)
	return protowire.AppendVarint(dst, val)
}

func TestSyncNativeAccountsWindowsAndVscdb(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, ".config", "antigravity", "accounts"))
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "59998")
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_SYNC_NATIVE_IN_TEST", "1")

	// 1. Native Windows AppData jetski-standalone-oauth-token login
	winTokDir := filepath.Join(tmp, "AppData", "Roaming", "Antigravity")
	if err := os.MkdirAll(winTokDir, 0o755); err != nil {
		t.Fatal(err)
	}
	winTokJSON := `{"email":"winuser@example.com","auth_method":"oauth","token":{"access_token":"ya29.test-win-access","refresh_token":"1//0ctest-win-refresh","token_type":"Bearer"}}`
	if err := os.WriteFile(filepath.Join(winTokDir, "jetski-standalone-oauth-token"), []byte(winTokJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	// 2. Test decodeUnifiedOAuthProtobuf directly + state.vscdb SQLite login discovery (if python3 sqlite3 available)
	var tsMsg, innerPb, valSub, entryMsg, outerPb []byte
	tsMsg = appendPbVarint(tsMsg, 1, 1799999999)
	innerPb = appendPbBytes(innerPb, 1, []byte("ya29.test-vscdb-access"))
	innerPb = appendPbBytes(innerPb, 2, []byte("Bearer"))
	innerPb = appendPbBytes(innerPb, 3, []byte("1//0ctest-vscdb-refresh"))
	innerPb = appendPbBytes(innerPb, 4, tsMsg)
	innerB64 := base64.StdEncoding.EncodeToString(innerPb)
	valSub = appendPbBytes(valSub, 1, []byte(innerB64))
	entryMsg = appendPbBytes(entryMsg, 1, []byte("oauthTokenInfoSentinelKey"))
	entryMsg = appendPbBytes(entryMsg, 2, valSub)
	outerPb = appendPbBytes(outerPb, 1, entryMsg)
	outerB64 := base64.StdEncoding.EncodeToString(outerPb)

	acc, tokType, ref, exp := decodeUnifiedOAuthProtobuf(outerB64)
	if acc != "ya29.test-vscdb-access" || tokType != "Bearer" || ref != "1//0ctest-vscdb-refresh" || exp != 1799999999 {
		t.Fatalf("unexpected decoded protobuf values: acc=%q tok=%q ref=%q exp=%d", acc, tokType, ref, exp)
	}

	vscdbDir := filepath.Join(tmp, "AppData", "Roaming", "Antigravity IDE", "User", "globalStorage")
	if err := os.MkdirAll(vscdbDir, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(vscdbDir, "state.vscdb")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sqlite open failed: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
		INSERT INTO ItemTable VALUES ('antigravityAuthStatus', '{"name":"Test IDE User","email":"ideuser@example.com","apiKey":"ya29.test-vscdb-access"}');
		INSERT INTO ItemTable VALUES ('antigravityUnifiedStateSync.oauthToken', ?);
	`, outerB64)
	_ = db.Close()
	if err != nil {
		t.Fatalf("sqlite seed failed: %v", err)
	}

	snap, err := RefreshAll(true)
	if err != nil {
		t.Fatalf("offline RefreshAll failed: %v", err)
	}
	if snap.RouterOnline {
		t.Fatalf("expected RouterOnline=false on unreachable test port")
	}
	foundWin := false
	foundVscdb := false
	for _, a := range snap.Accounts {
		if a.Email == "winuser@example.com" {
			foundWin = true
		}
		if a.Email == "ideuser@example.com" {
			foundVscdb = true
		}
	}
	if !foundWin {
		t.Fatalf("expected winuser@example.com persisted from AppData jetski token; got %+v", snap.Accounts)
	}
	if !foundVscdb {
		t.Fatalf("expected ideuser@example.com persisted from state.vscdb; got %+v", snap.Accounts)
	}
	if _, err := os.Stat(filepath.Join(tmp, ".config", "antigravity", "accounts", "winuser@example.com.json")); err != nil {
		t.Fatalf("expected persisted account json on disk: %v", err)
	}

	// 3. Antigravity App .gemini/antigravity/jetski-standalone-oauth-token with UTF-8 BOM & RFC3339 expiry
	agAppTokDir := filepath.Join(tmp, ".gemini", "antigravity")
	if err := os.MkdirAll(agAppTokDir, 0o755); err != nil {
		t.Fatal(err)
	}
	bomTok := "\xef\xbb\xbf" + `{"email":"appnative@example.com","auth_method":"consumer","token":{"access_token":"ya29.app-native","refresh_token":"1//0capp-native","token_type":"Bearer","expiry":"2027-01-01T00:00:00Z"}}`
	if err := os.WriteFile(filepath.Join(agAppTokDir, "jetski-standalone-oauth-token"), []byte(bomTok), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := SyncNativeAccounts(); err != nil {
		t.Fatalf("SyncNativeAccounts(.gemini/antigravity) failed: %v", err)
	}
	snapApp := LoadSnapshot()
	foundAppNative := false
	for _, a := range snapApp.Accounts {
		if a.Email == "appnative@example.com" {
			foundAppNative = true
			break
		}
	}
	if !foundAppNative {
		t.Fatalf("expected appnative@example.com from .gemini/antigravity/jetski-standalone-oauth-token; got %+v", snapApp.Accounts)
	}

	// 3b. Antigravity App v2.41.1+ .gemini/jetski-standalone-oauth-token-unified (with id_token_email) auto-synced by GetCachedStore
	unifiedTok := `{"token":{"access_token":"ya29.unified-acc","token_type":"Bearer","refresh_token":"1//0cunified-ref","expiry":"2027-02-01T00:00:00Z"},"auth_method":"consumer","unified":{},"id_token_email":"unified@example.com","writer_id":"w-test"}`
	if err := os.WriteFile(filepath.Join(tmp, ".gemini", "jetski-standalone-oauth-token-unified"), []byte(unifiedTok), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_SYNC_NATIVE_IN_TEST", "1")
	InvalidateCache()
	cs := GetCachedStore()
	foundUnified := false
	for _, a := range cs.Snapshot.Accounts {
		if a.Email == "unified@example.com" {
			foundUnified = true
			break
		}
	}
	if !foundUnified {
		t.Fatalf("expected unified@example.com from .gemini/jetski-standalone-oauth-token-unified via GetCachedStore; got %+v", cs.Snapshot.Accounts)
	}
	_ = os.Remove(filepath.Join(tmp, ".gemini", "jetski-standalone-oauth-token-unified"))
	t.Setenv("ANTIGRAVITY_SYNC_NATIVE_IN_TEST", "")

	// 4. Re-login native sync must clear stale auth_failed + unhealthy_token_fp and update access_token
	healPath := filepath.Join(tmp, ".config", "antigravity", "accounts", "revokeduser@example.com.json")
	staleDoc := `{"email":"revokeduser@example.com","auth_method":"oauth","license_status":"auth_failed","license_message":"Logged out","tier":"Auth Required","unhealthy_token_fp":"deadfp","token":{"access_token":"ya29.old","refresh_token":"1//dead"}}`
	if err := os.WriteFile(healPath, []byte(staleDoc), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agAppTokDir, "jetski-standalone-oauth-token"), []byte(`{"email":"revokeduser@example.com","auth_method":"consumer","token":{"access_token":"ya29.healed_fresh","refresh_token":"1//healed_rt","token_type":"Bearer","expiry":"2027-03-01T00:00:00Z"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := SyncNativeAccounts(); err != nil {
		t.Fatalf("SyncNativeAccounts(heal) failed: %v", err)
	}
	healedRaw, err := os.ReadFile(healPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(healedRaw), "auth_failed") || strings.Contains(string(healedRaw), "unhealthy_token_fp") || !strings.Contains(string(healedRaw), "ya29.healed_fresh") {
		t.Fatalf("expected healed account without auth_failed/unhealthy_token_fp, got: %s", string(healedRaw))
	}

	// Healing auth_failed from candidate without RefreshToken must preserve existing refresh_token.
	if err := os.WriteFile(healPath, []byte(staleDoc), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agAppTokDir, "jetski-standalone-oauth-token"), []byte(`{"email":"revokeduser@example.com","auth_method":"consumer","token":{"access_token":"ya29.only_access","token_type":"Bearer","expiry":"2027-03-01T00:00:00Z"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := SyncNativeAccounts(); err != nil {
		t.Fatalf("SyncNativeAccounts(preserve rt) failed: %v", err)
	}
	preservedRaw, _ := os.ReadFile(healPath)
	if !strings.Contains(string(preservedRaw), "1//dead") {
		t.Fatalf("expected existing refresh_token preserved on partial heal, got: %s", string(preservedRaw))
	}

	// 5. Stale native candidate (older ExpiryTimestamp) must NOT overwrite a fresher account token
	freshPath := filepath.Join(tmp, ".config", "antigravity", "accounts", "freshoauth@example.com.json")
	freshDoc := `{"email":"freshoauth@example.com","auth_method":"consumer","license_status":"ok","token":{"access_token":"ya29.fresh_latest","expiry":"2027-06-01T00:00:00Z","expiry_timestamp":1811808000}}`
	if err := os.WriteFile(freshPath, []byte(freshDoc), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agAppTokDir, "jetski-standalone-oauth-token"), []byte(`{"email":"freshoauth@example.com","auth_method":"oauth","token":{"access_token":"ya29.stale_old","refresh_token":"1//stale_revoked","token_type":"Bearer","expiry_timestamp":1700000000}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := SyncNativeAccounts(); err != nil {
		t.Fatalf("SyncNativeAccounts(stale guard) failed: %v", err)
	}
	afterStaleRaw, err := os.ReadFile(freshPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(afterStaleRaw), "1//stale_revoked") || !strings.Contains(string(afterStaleRaw), "ya29.fresh_latest") {
		t.Fatalf("stale candidate overwrote fresh token: %s", string(afterStaleRaw))
	}

	// 6. Read-only antigravity_state.pbtxt discovery: tokenless state is ignored, tokenized state syncs safely.
	pbtxtPath := filepath.Join(agAppTokDir, "antigravity_state.pbtxt")
	_ = os.Remove(filepath.Join(agAppTokDir, "jetski-standalone-oauth-token"))
	tokenlessPbtxt := "installation_uuid: \"uuid-test\"\nlast_selected_agent_model: MODEL_PLACEHOLDER_M525\n"
	if err := os.WriteFile(pbtxtPath, []byte(tokenlessPbtxt), 0o600); err != nil {
		t.Fatal(err)
	}
	if cnt, err := SyncNativeAccounts(); err != nil || cnt != 0 {
		t.Fatalf("expected tokenless antigravity_state.pbtxt to import 0, got cnt=%d err=%v", cnt, err)
	}
	pbtxtWithTok := tokenlessPbtxt + "user_email: \"pbtxtuser@example.com\"\noauth_token_info {\n  access_token: \"ya29.pbtxt-acc\"\n  refresh_token: \"1//0cpbtxt-ref\"\n  expiry_timestamp: 1800000000\n}\n"
	if err := os.WriteFile(pbtxtPath, []byte(pbtxtWithTok), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := SyncNativeAccounts(); err != nil {
		t.Fatalf("SyncNativeAccounts(pbtxt) failed: %v", err)
	}
	pbSnap := LoadSnapshot()
	foundPbtxt := false
	for _, a := range pbSnap.Accounts {
		if a.Email == "pbtxtuser@example.com" {
			foundPbtxt = true
			break
		}
	}
	if !foundPbtxt {
		t.Fatalf("expected pbtxtuser@example.com synced from antigravity_state.pbtxt, got %+v", pbSnap.Accounts)
	}
	pbAfter, _ := os.ReadFile(pbtxtPath)
	if string(pbAfter) != pbtxtWithTok {
		t.Fatalf("expected antigravity_state.pbtxt to remain untouched (read-only)")
	}
}

func TestWindowsAppStorageAndCredBlobParsing(t *testing.T) {
	tmp := t.TempDir()
	appDataDir := filepath.Join(tmp, "AppData", "Roaming")
	if err := os.MkdirAll(filepath.Join(appDataDir, "Antigravity"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDataDir, "Antigravity", "app_storage.json"), []byte(`{"agy.onboarding.lastLoginUsername":"nativewin@example.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fallback := readWindowsAppStorageEmail(appDataDir)
	if fallback != "nativewin@example.com" {
		t.Fatalf("expected nativewin@example.com from app_storage.json, got %q", fallback)
	}

	// JSON without email inside Antigravity CredMan entry falls back to app_storage email.
	blobJSON := []byte("\xef\xbb\xbf" + `{"token":{"access_token":"ya29.wincred","refresh_token":"1//0cwincred","token_type":"Bearer","expiry":"2027-02-01T00:00:00Z"}}`)
	cand, ok := parseWindowsCredBlob("LegacyGeneric:target=antigravity/oauth", blobJSON, "", fallback)
	if !ok || cand.Email != "nativewin@example.com" || cand.RefreshToken != "1//0cwincred" || cand.ExpiryTimestamp == 0 {
		t.Fatalf("unexpected CredBlob parse result: ok=%v cand=%+v", ok, cand)
	}

	// UTF-16LE encoded token JSON with explicit email also parses cleanly.
	u8 := `{"email":"u16@example.com","token":{"access_token":"ya29.u16"}}`
	var u16 []byte
	for _, r := range u8 {
		u16 = append(u16, byte(r), 0)
	}
	cand16, ok16 := parseWindowsCredBlob("Antigravity-Cred", u16, "", fallback)
	if !ok16 || cand16.Email != "u16@example.com" || cand16.AccessToken != "ya29.u16" {
		t.Fatalf("unexpected UTF-16LE CredBlob parse result: ok=%v cand=%+v", ok16, cand16)
	}

	// Non-Antigravity target JSON & protobuf blobs must be ignored (no cross-app credential import).
	if _, badJsonOk := parseWindowsCredBlob("LegacyGeneric:target=docker-credential-helpers", blobJSON, "", fallback); badJsonOk {
		t.Fatalf("expected non-Antigravity target JSON blob to be rejected")
	}
	if _, badPbOk := parseWindowsCredBlob("LegacyGeneric:target=other-app", []byte("1//0cForeignRefreshToken"), "", fallback); badPbOk {
		t.Fatalf("expected non-Antigravity target protobuf blob to be rejected")
	}
}

func TestRemovedAccountStaysSuppressedAcrossNativeSyncUntilNewLogin(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_SYNC_NATIVE_IN_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", "59999")
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	gemDir := filepath.Join(tmp, ".gemini", "antigravity")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.MkdirAll(gemDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	em := "loggedout@example.com"
	oldTok := `{"email":"loggedout@example.com","token":{"access_token":"ya29.old","refresh_token":"1//old-rt","expiry_timestamp":4102444800}}`
	tokFile := filepath.Join(gemDir, "jetski-standalone-oauth-token")
	if err := os.WriteFile(tokFile, []byte(oldTok), 0o600); err != nil {
		t.Fatal(err)
	}

	if imp, err := SyncNativeAccounts(); err != nil || imp != 1 {
		t.Fatalf("expected initial native import=1, got imp=%d err=%v", imp, err)
	}
	if err := Remove(em); err != nil {
		t.Fatalf("Remove failed: %v", err)
	}
	if imp, err := SyncNativeAccounts(); err != nil || imp != 0 {
		t.Fatalf("expected removed native account to stay suppressed on SyncNativeAccounts, got imp=%d err=%v", imp, err)
	}
	snap := LoadSnapshot()
	for _, a := range snap.Accounts {
		if a.Email == em {
			t.Fatalf("expected %s absent from LoadSnapshot after Remove, got %+v", em, snap.Accounts)
		}
	}

	// Brand-new login with new token fingerprint should clear tombstone and re-import.
	newTok := `{"email":"loggedout@example.com","token":{"access_token":"ya29.brandnew","refresh_token":"1//brandnew-rt","expiry_timestamp":4102531200}}`
	if err := os.WriteFile(tokFile, []byte(newTok), 0o600); err != nil {
		t.Fatal(err)
	}
	if imp, err := SyncNativeAccounts(); err != nil || imp != 1 {
		t.Fatalf("expected fresh login with new token fingerprint to re-import, got imp=%d err=%v", imp, err)
	}
}

func TestEnsureHeadlessNativeTokenMirror(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_HOME", tmp)
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	gemDir := filepath.Join(tmp, ".gemini")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.MkdirAll(gemDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	unifiedPath := filepath.Join(gemDir, "jetski-standalone-oauth-token-unified")
	targetPath := filepath.Join(gemDir, "jetski-standalone-oauth-token")
	tok1 := `{"token":{"access_token":"ya29.mirror1","token_type":"Bearer","refresh_token":"1//mirror1","expiry":"2027-02-01T00:00:00Z"},"auth_method":"consumer","unified":{},"id_token_email":"mirror@example.com","writer_id":"w1"}`
	if err := os.WriteFile(unifiedPath, []byte(tok1), 0o600); err != nil {
		t.Fatal(err)
	}

	if !EnsureHeadlessNativeTokenMirror() {
		t.Fatal("expected EnsureHeadlessNativeTokenMirror to create missing jetski-standalone-oauth-token")
	}
	got1, err := os.ReadFile(targetPath)
	if err != nil || string(got1) != tok1 {
		t.Fatalf("mirrored token mismatch: err=%v got=%q", err, string(got1))
	}
	// Second run without changes is a no-op.
	if EnsureHeadlessNativeTokenMirror() {
		t.Fatal("expected second mirror call with identical token to be a no-op")
	}

	// Suppressed (explicitly removed) account must NOT be resurrected into targetPath.
	if _, err := SyncNativeAccounts(); err != nil {
		t.Fatalf("SyncNativeAccounts failed: %v", err)
	}
	if err := Remove("mirror@example.com"); err != nil {
		t.Fatalf("Remove failed: %v", err)
	}
	_ = os.Remove(targetPath)
	if EnsureHeadlessNativeTokenMirror() {
		t.Fatal("expected suppressed unified token not to be mirrored after Remove")
	}
	if _, err := os.Stat(targetPath); !os.IsNotExist(err) {
		t.Fatalf("expected targetPath absent for suppressed token, got err=%v", err)
	}
}
