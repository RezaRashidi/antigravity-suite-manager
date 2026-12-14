package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSnapshotCacheLockFreeAndBinding(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	InvalidateCache()

	doc := map[string]any{
		"email":          "user1@example.com",
		"provider":       "google_oauth",
		"is_primary":     true,
		"license_status": "ok",
		"token": map[string]any{
			"access_token":  "tok-secret-alpha",
			"refresh_token": "rt-secret-beta",
			"expiry":        time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		},
	}
	raw, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}

	cs1 := GetCachedStore()
	if len(cs1.Ordered) != 1 || cs1.Ordered[0].AccessToken.Raw() != "tok-secret-alpha" {
		t.Fatalf("expected cached account with raw token, got %+v", cs1.Ordered)
	}
	if strings.Contains(fmt.Sprintf("%#v", cs1.Ordered[0]), "tok-secret-alpha") {
		t.Fatalf("RawAccountRecord formatting leaked secret!")
	}
	cs2 := GetCachedStore()
	if cs1 != cs2 {
		t.Fatalf("expected second GetCachedStore call to return identical pointer without re-reading disk")
	}

	if err := SetChatBinding("cid-99", "user1@example.com", "gemini-4"); err != nil {
		t.Fatal(err)
	}
	cs3 := GetCachedStore()
	if cs3 == cs1 {
		t.Fatalf("expected SetChatBinding to invalidate snapshot pointer")
	}
	rec, em := cs3.ResolveAccountForCascade("cid-99", "app")
	if rec == nil || em != "user1@example.com" {
		t.Fatalf("unexpected ResolveAccountForCascade: rec=%v em=%q", rec, em)
	}
}

func TestGoogleOAuthCallbackRejectsMissingOrBadState(t *testing.T) {
	sess := &GoogleOAuthSession{
		SessionID:  "s1",
		Status:     "pending",
		expectedSt: "expected-state-123",
		expiresAt:  time.Now().Add(time.Minute),
	}
	if errMsg := finishGoogleCallback(context.Background(), sess, "auth-code", ""); errMsg == "" {
		t.Fatalf("expected empty state to be rejected")
	}
	if sess.Status != "pending" {
		t.Fatalf("expected bad-state probe NOT to poison pending status, got %q", sess.Status)
	}
	sess2 := &GoogleOAuthSession{
		SessionID:  "s2",
		Status:     "pending",
		expectedSt: "expected-state-123",
		expiresAt:  time.Now().Add(time.Minute),
	}
	if errMsg := finishGoogleCallback(context.Background(), sess2, "auth-code", "wrong-state"); errMsg == "" {
		t.Fatalf("expected mismatched state to be rejected")
	}
	if sess2.Status != "pending" {
		t.Fatalf("expected wrong-state probe NOT to poison pending status, got %q", sess2.Status)
	}

	// Ensure unused httptest import warning never occurs if extended; verify DiscoverGoogleOAuthCreds picks env pair
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "123-abc.apps.googleusercontent.com")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "GOCSPX-testonlysecretvalue1234")
	creds := DiscoverGoogleOAuthCreds("")
	if len(creds) == 0 || creds[0].ClientID != "123-abc.apps.googleusercontent.com" {
		t.Fatalf("expected discovered env client ID, got %+v", creds)
	}
}

func TestLocalDaemonActivePreventsSelfHTTPLoop(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	var hitCount atomic.Int64
	trap := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitCount.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer trap.Close()
	u, _ := url.Parse(trap.URL)
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", u.Port())

	SetLocalDaemonActive(true)
	defer SetLocalDaemonActive(false)

	snap := LoadSnapshot()
	if !snap.RouterOnline {
		t.Fatalf("expected RouterOnline=true when localDaemonActive=true")
	}
	if _, err := RefreshAccount("", true); err != nil {
		t.Fatalf("RefreshAccount with localDaemonActive=true returned error: %v", err)
	}
	if got := hitCount.Load(); got != 0 {
		t.Fatalf("expected 0 HTTP self-calls when localDaemonActive=true, got %d", got)
	}
}

func TestAccountsFixesSetChatBindingNoopRemoveValidationAndDiskMutator(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, "cfg")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	SetLocalDaemonActive(true)
	defer SetLocalDaemonActive(false)
	InvalidateCache()

	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","license_status":"ok","quotas":[{"family":"gemini","window":"5h","fraction":0.9,"percent":90}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "user2@example.com.json"), []byte(`{"email":"user2@example.com","license_status":"ok","quotas":[{"family":"gemini","window":"5h","fraction":0.2,"percent":20}]}`), 0o600)

	// P1: SetChatBinding unchanged no-op must not invalidate cache.
	if err := SetChatBinding("cid-p1", "user1@example.com", "gemini-2.5-pro"); err != nil {
		t.Fatal(err)
	}
	csBefore := GetCachedStore()
	if err := SetChatBinding("cid-p1", "user1@example.com", "gemini-2.5-pro"); err != nil {
		t.Fatal(err)
	}
	csAfter := GetCachedStore()
	if csAfter != csBefore {
		t.Fatalf("expected unchanged SetChatBinding to avoid InvalidateCache & disk write")
	}

	// S13: Remove traversal returns explicit error.
	if err := Remove("../../etc/passwd"); err == nil {
		t.Fatalf("expected Remove traversal to return explicit error")
	}

	// S13: SmartSwitchTarget("ide") updates only IDE when shared_app_ide=false.
	if err := SetSharedAppIde(false); err != nil {
		t.Fatal(err)
	}
	if err := SetActiveTarget("user2@example.com", "both"); err != nil {
		t.Fatal(err)
	}
	picked, err := SmartSwitchTarget("ide")
	if err != nil || picked != "user1@example.com" {
		t.Fatalf("expected SmartSwitchTarget(ide) to pick user1@example.com, got %q (%v)", picked, err)
	}
	snap := LoadSnapshot()
	if snap.ActiveIde != "user1@example.com" || snap.ActiveApp != "user2@example.com" {
		t.Fatalf("expected only ActiveIde updated, got app=%q ide=%q", snap.ActiveApp, snap.ActiveIde)
	}

	// P5: UpdateAccountFieldOnDisk atomically updates under lock and rejects traversal.
	if err := UpdateAccountFieldOnDisk("../../bad", func(m map[string]any) bool { return true }); err == nil {
		t.Fatalf("expected UpdateAccountFieldOnDisk traversal error")
	}
	if err := UpdateAccountFieldOnDisk("user1@example.com", func(m map[string]any) bool {
		m["context_window"] = 256000
		return true
	}); err != nil {
		t.Fatalf("UpdateAccountFieldOnDisk failed: %v", err)
	}
	if rec := GetCachedStore().ByID["user1@example.com"]; rec == nil || rec.ContextWindow != 256000 {
		t.Fatalf("expected updated context_window=256000, got %+v", rec)
	}

	// P3: ResetProxyTransportPools + auto/socks5h codexHTTPClientFromConfig.
	_ = os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"auto","enabled":true,"url":""}`), 0o600)
	t.Setenv("HTTPS_PROXY", "socks5h://127.0.0.1:10808")
	cli := codexHTTPClientFromConfig(5 * time.Second)
	if cli == nil {
		t.Fatalf("expected non-nil codex http client")
	}
	if tr, ok := cli.Transport.(*http.Transport); !ok || tr.Proxy != nil {
		t.Fatalf("expected socks5h auto transport to clear tr.Proxy and use SOCKS5 DialContext")
	}
	ResetProxyTransportPools()
	transportPoolMu.Lock()
	empty := len(codexTransportPool) == 0 && len(customTransportPool) == 0
	transportPoolMu.Unlock()
	if !empty {
		t.Fatalf("expected ResetProxyTransportPools to empty pools")
	}
}
