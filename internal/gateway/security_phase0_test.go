package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

func TestSecurityPhase0S4VersionValidation(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	d := NewDaemonServer(DaemonOptions{})
	h := d.Handler()
	tok := d.SessionToken()

	for _, badVer := range []string{"--force", "--url=https://evil.example", "https://evil.example/a", "../v1.0.0", "v1.0/../../x", `v1\x`, "1.0.0 --evil"} {
		for _, ep := range []string{"/api/turbo/apply", "/api/updater/apply"} {
			rr := doDaemonReq(t, h, http.MethodPost, ep, tok, map[string]any{
				"target": "app", "mode": "full", "version": badVer,
			}, nil)
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("S4 %s rejected version=%q expected 400, got %d (%s)", ep, badVer, rr.Code, rr.Body.String())
			}
		}
	}

	for _, goodVer := range []string{"", "latest", "prev", "prior", "v4.1.2", "4.1.2-rc.1"} {
		for _, ep := range []string{"/api/turbo/apply", "/api/updater/apply"} {
			rr := doDaemonReq(t, h, http.MethodPost, ep, tok, map[string]any{
				"target": "app", "mode": "patches", "version": goodVer,
			}, nil)
			if rr.Code != http.StatusOK {
				t.Fatalf("S4 %s valid version=%q expected 200, got %d (%s)", ep, goodVer, rr.Code, rr.Body.String())
			}
		}
	}
}

func TestSecurityPhase0S8GuestCommandsBlocked(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","provider":"google_oauth","active":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "user2@example.com.json"), []byte(`{"email":"user2@example.com","provider":"google_oauth"}`), 0o600)
	accounts.InvalidateCache()
	store := accounts.GetCachedStore()

	shareSrv := sharegw.NewServer(sharegw.DefaultConfig())
	sh, err := shareSrv.CreateShare(sharegw.CreateShareInput{CascadeID: "cid-shared-1234", Scope: "chat", Mode: "interactive"})
	if err != nil {
		t.Fatal(err)
	}
	d := NewDaemonServer(DaemonOptions{ShareServer: shareSrv})

	// Also test disk-only share_store.json entry
	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.WriteFile(filepath.Join(cfgDir, "share_store.json"), []byte(`{"shares":{"tok2":{"cascadeId":"cid-disk-share-99"}}}`), 0o600)

	for _, cmd := range []string{"/accounts", "/whoami", "/switch 2"} {
		body := map[string]any{
			"contents": []any{
				map[string]any{"role": "user", "parts": []any{map[string]any{"text": cmd}}},
			},
		}

		// 1. Remote gateway header
		reqRem := httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent", nil)
		reqRem.Header.Set("X-Agy-Remote-Gateway", "1")
		recRem := httptest.NewRecorder()
		if !d.tryInterceptInChatCommand(recRem, reqRem, body, "cid-local", store) {
			t.Fatalf("expected %s intercepted", cmd)
		}
		if !strings.Contains(recRem.Body.String(), "disabled") || strings.Contains(recRem.Body.String(), "user2@example.com") {
			t.Fatalf("S8 remote request leaked or allowed %s: %s", cmd, recRem.Body.String())
		}

		// 2. Active ShareGW cascadeID over loopback (ShareGW -> LS -> Daemon)
		reqSh := httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent", nil)
		recSh := httptest.NewRecorder()
		if !d.tryInterceptInChatCommand(recSh, reqSh, body, sh.CascadeID, store) {
			t.Fatalf("expected shared %s intercepted", cmd)
		}
		if !strings.Contains(recSh.Body.String(), "disabled") || strings.Contains(recSh.Body.String(), "user2@example.com") {
			t.Fatalf("S8 shared cascadeId leaked or allowed %s: %s", cmd, recSh.Body.String())
		}

		// 3. Disk-only share_store.json cascadeID
		reqDisk := httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent", nil)
		recDisk := httptest.NewRecorder()
		if !d.tryInterceptInChatCommand(recDisk, reqDisk, body, "cid-disk-share-99", store) {
			t.Fatalf("expected disk-shared %s intercepted", cmd)
		}
		if !strings.Contains(recDisk.Body.String(), "disabled") {
			t.Fatalf("S8 disk share_store.json leaked or allowed %s: %s", cmd, recDisk.Body.String())
		}
	}

	// Local non-shared request still sees /accounts and /whoami
	for _, cmd := range []string{"/accounts", "/whoami"} {
		body := map[string]any{
			"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": cmd}}}},
		}
		reqLoc := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/v1internal:streamGenerateContent", nil)
		recLoc := httptest.NewRecorder()
		if !d.tryInterceptInChatCommand(recLoc, reqLoc, body, "cid-private-local", store) {
			t.Fatalf("expected local %s intercepted", cmd)
		}
		if strings.Contains(recLoc.Body.String(), "disabled") || !strings.Contains(recLoc.Body.String(), "user1@example.com") {
			t.Fatalf("expected local %s to list account, got %s", cmd, recLoc.Body.String())
		}
	}
}

func TestSecurityPhase0S9NetProbeRedaction(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	t.Setenv("HTTPS_PROXY", "http://alice:supersecret99@127.0.0.1:8888")
	d := NewDaemonServer(DaemonOptions{})
	rr := doDaemonReq(t, d.Handler(), http.MethodPost, "/api/turbo/cli-action", d.SessionToken(), map[string]any{"action": "net-probe"}, nil)
	if rr.Code != http.StatusOK {
		t.Fatalf("net-probe failed: %d %s", rr.Code, rr.Body.String())
	}
	if strings.Contains(rr.Body.String(), "supersecret99") {
		t.Fatalf("S9 net-probe leaked proxy password: %s", rr.Body.String())
	}
}

func TestSecurityPhase0S12TraversalAndS13MaxBytes413(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	d := NewDaemonServer(DaemonOptions{})
	h := d.Handler()

	// S12: RouteScope normalization & middleware path traversal blocking
	for _, p := range []string{"/devui/../api/multi-account/state", "/s/../api/multi-account/state", "/assets//../api/multi-account/state"} {
		if got := RouteScope(p); got != ScopeLocalAdmin {
			t.Fatalf("S12 RouteScope(%q) = %s, want ScopeLocalAdmin", p, got)
		}
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999"+p, nil)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("S12 request %q without token returned %d, want 403", p, rr.Code)
		}
	}
	// Encoded %2e%2e traversal
	reqEnc := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:41999/devui/%2e%2e/api/multi-account/state", nil)
	rrEnc := httptest.NewRecorder()
	h.ServeHTTP(rrEnc, reqEnc)
	if rrEnc.Code != http.StatusForbidden {
		t.Fatalf("S12 encoded traversal returned %d, want 403", rrEnc.Code)
	}

	// S13: HTTP 413 Request Entity Too Large on json.NewDecoder MaxBytesError routes
	tok := d.SessionToken()
	bigPayload := `{"data":"` + strings.Repeat("x", 2<<20+4096) + `"}`
	for _, ep := range []string{
		"/api/multi-account/failover-policy",
		"/api/share/create",
		"/api/share/update",
		"/api/share/server/update",
		"/api/share/ports",
		"/api/turbo/custom-models/discover",
		"/api/turbo/custom-models/endpoint",
		"/api/turbo/custom-models/test",
	} {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999"+ep, strings.NewReader(bigPayload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Agy-Session-Token", tok)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("S13 oversized %s returned %d, want 413 (%s)", ep, rr.Code, rr.Body.String())
		}
		var obj map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &obj)
		if obj["ok"] != false {
			t.Fatalf("S13 expected ok:false in 413 body, got %v", obj)
		}
	}
}
