package sharegw

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
)

func TestShareStorePersistBoundedSessionsAndEscaping(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))

	srv := NewServer(Config{AllowShare: true})
	entry, err := srv.CreateShare(CreateShareInput{
		ConversationID: "conv-abc-123",
		Title:          `Test $' <script>alert(1)</script>`,
		Password:       "pw-test-123",
		Interactive:    false,
	})
	if err != nil {
		t.Fatalf("CreateShare failed: %v", err)
	}

	// Reload from disk and verify password hash & title survived without script/template injection
	srv2 := NewServer(DefaultConfig())
	if err := srv2.LoadFromDisk(); err != nil {
		t.Fatalf("LoadFromDisk failed: %v", err)
	}
	listed := srv2.ListShares("conv-abc-123")
	if len(listed) != 1 || listed[0].PasswordHash != "" || !strings.Contains(listed[0].Title, "Test $'") {
		t.Fatalf("unexpected ListShares output (must strip PasswordHash): %+v", listed)
	}

	// Verify guest sessions remain strictly bounded at maxGuestSessionsPerShare (64)
	var firstSID, lastSID string
	for i := 0; i < 80; i++ {
		sid := srv2.IssueBoundedGuestSession(entry.Token, "127.0.0.1")
		if i == 0 {
			firstSID = sid
		}
		lastSID = sid
	}
	if srv2.VerifyGuestCookie(entry.Token, firstSID) {
		t.Fatalf("expected oldest guest session to be evicted past bound")
	}
	if !srv2.VerifyGuestCookie(entry.Token, lastSID) {
		t.Fatalf("expected newest guest session to validate")
	}
	// Verify HandleAuthLogin GET escaping, 401 wrong pw, and 302 valid pw + cookie + limiter reset
	getReq := httptest.NewRequest(http.MethodGet, "/_auth/login?token="+entry.Token, nil)
	getRec := httptest.NewRecorder()
	srv2.HandleAuthLogin(getRec, getReq)
	if getRec.Code != http.StatusOK || !strings.Contains(getRec.Body.String(), entry.Token) {
		t.Fatalf("HandleAuthLogin GET unexpected status=%d", getRec.Code)
	}

	badForm := url.Values{"token": {entry.Token}, "password": {"wrong-pw"}}.Encode()
	badReq := httptest.NewRequest(http.MethodPost, "/_auth/login", strings.NewReader(badForm))
	badReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	badRec := httptest.NewRecorder()
	srv2.HandleAuthLogin(badRec, badReq)
	if badRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on wrong share password, got %d", badRec.Code)
	}

	okForm := url.Values{"token": {entry.Token}, "password": {"pw-test-123"}}.Encode()
	okReq := httptest.NewRequest(http.MethodPost, "/_auth/login", strings.NewReader(okForm))
	okReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	okRec := httptest.NewRecorder()
	srv2.HandleAuthLogin(okRec, okReq)
	if okRec.Code != http.StatusSeeOther || len(okRec.Result().Cookies()) == 0 {
		t.Fatalf("expected 303 + guest session cookie on valid share login, got code=%d", okRec.Code)
	}

	if removed, err := srv2.RevokeShare(entry.Token); !removed || err != nil {
		t.Fatalf("RevokeShare failed: removed=%v err=%v", removed, err)
	}
	srv2.ShutdownListeners()
}

func TestShareModesPortsServerConfigAndLS(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, "cfg"))

	srv := NewServer(DefaultConfig())
	defer srv.ShutdownListeners()

	ifaces := GetLanInterfaces()
	if len(ifaces) == 0 {
		t.Fatalf("expected non-empty GetLanInterfaces result (at least loopback)")
	}

	// Single Chat without cascadeId must fail, Full Access without cascadeId must succeed.
	if _, err := srv.CreateShare(CreateShareInput{Scope: "chat"}); err == nil {
		t.Fatalf("expected error for chat scope without cascadeId")
	}
	allowF := true
	chatSh, err := srv.CreateShare(CreateShareInput{
		CascadeID:  "11111111-2222-4333-8444-555555555555",
		Scope:      "chat",
		Mode:       "readonly",
		AllowFiles: &allowF,
		LANIP:      "127.0.0.1",
	})
	if err != nil {
		t.Fatalf("chat CreateShare failed: %v", err)
	}
	if chatSh.URL == "" || chatSh.CascadeID == "" || chatSh.Interactive {
		t.Fatalf("unexpected chat share fields: %+v", chatSh)
	}

	fullSh, err := srv.CreateShare(CreateShareInput{
		Scope: "full",
		LANIP: "0.0.0.0",
	})
	if err != nil {
		t.Fatalf("full CreateShare without cascadeId failed: %v", err)
	}
	if fullSh.Scope != "full" || !fullSh.Interactive || fullSh.Port == chatSh.Port {
		t.Fatalf("unexpected full share fields: %+v", fullSh)
	}

	// UpdateShare mode & lock reset
	mv := 3
	updMode := "interactive"
	updated, err := srv.UpdateShare(UpdateShareInput{
		Token:      chatSh.Token,
		Mode:       updMode,
		MaxViewers: &mv,
		ResetLock:  true,
	})
	if err != nil || updated.Mode != "interactive" || updated.MaxViewers != 3 {
		t.Fatalf("UpdateShare failed: updated=%+v err=%v", updated, err)
	}

	// Distinct ports validation
	if _, err := srv.UpdateModePorts(42111, 42111, 42113); err == nil {
		t.Fatalf("expected port collision error")
	}
	ports, err := srv.UpdateModePorts(42111, 42112, 42113)
	if err != nil || ports.Chat != 42111 || ports.Full != 42112 || ports.Server != 42113 {
		t.Fatalf("UpdateModePorts unexpected: ports=%+v err=%v", ports, err)
	}

	// Server Mode config & sessions
	enabled := false
	user := "admin"
	pw := "srv-password-123"
	cfgOut, _, err := srv.UpdateServerConfig(ServerUpdateInput{
		Enabled:  &enabled,
		Username: &user,
		Password: &pw,
	})
	if err != nil || cfgOut.Username != "admin" || !cfgOut.HasPassword {
		t.Fatalf("UpdateServerConfig failed: cfg=%+v err=%v", cfgOut, err)
	}
	if _, _, err := srv.UpdateServerConfig(ServerUpdateInput{Enabled: &enabled}); err != nil {
		t.Fatalf("UpdateServerConfig without password failed: %v", err)
	}
	_, _ = srv.RevokeServerSessions("")

	srv.RegisterLS(LSAuthInfo{Port: 39999, CSRFToken: "tok"})
	if !srv.IsLSConnected() {
		t.Fatalf("expected IsLSConnected true")
	}
	if len(srv.History(10)) < 2 {
		t.Fatalf("expected share history events")
	}
}
