package accounts

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func TestGoAccountsPolicyAndCustomEndpointContract(t *testing.T) {
	tmp := t.TempDir()
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(`{
  "email": "user1@example.com",
  "provider": "google_oauth",
  "tier_type": "Free Pro",
  "is_primary": true,
  "token": {"access_token": "tok-1", "refresh_token": "ref-1"}
}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "proxy.json"), []byte(`{"mode":"direct","url":"http://user:secret@127.0.0.1:8080"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("USERPROFILE", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", filepath.Join(tmp, "cache"))
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", filepath.Join(tmp, "logs"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	SetLocalDaemonActive(true)
	t.Cleanup(func() { SetLocalDaemonActive(false) })
	InvalidateCache()

	pBytes, err := paths.ReadProxyConfigBytes()
	if err != nil || !strings.Contains(string(pBytes), `"direct"`) {
		t.Fatalf("expected proxy.json read via paths.ReadProxyConfigBytes, got %q (%v)", string(pBytes), err)
	}

	pol := RouterPolicy{
		FailoverPolicy:       "manual",
		AllowPaidKeyFailover: false,
		BackgroundModelRouting: BackgroundModelRouting{
			Mode: "google",
			ByProvider: map[string]BackgroundProviderRule{
				"codex_oauth": {Mode: "active"},
			},
		},
	}
	if err := WriteRouterPolicy(pol); err != nil {
		t.Fatalf("WriteRouterPolicy failed: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ep, err := SaveCustomEndpoint(ctx, CustomEndpointInput{
		Label:     "Contract Gateway",
		Provider:  "openai",
		APIFormat: "openai",
		APIURL:    "http://127.0.0.1:11434/v1/",
		APIKey:    "sk-contract-secret",
		Activate:  false,
		DiscoveredModels: []DiscoveredModel{
			{ID: "model-alpha", DisplayName: "Model Alpha", Enabled: true},
			{ID: "model-beta", DisplayName: "Model Beta", Enabled: false},
		},
	})
	if err != nil {
		t.Fatalf("SaveCustomEndpoint failed: %v", err)
	}
	if ep.Email == "" || ep.Provider != "custom_endpoint" {
		t.Fatalf("unexpected contract endpoint: %+v", ep)
	}

	if err := SetSharedAppIde(false); err != nil {
		t.Fatalf("SetSharedAppIde(false) failed: %v", err)
	}
	if err := SetActiveTarget(ep.Email, "ide"); err != nil {
		t.Fatalf("SetActiveTarget(ide) failed: %v", err)
	}

	snap := LoadSnapshot()
	if !snap.RouterOnline {
		t.Fatalf("expected RouterOnline=true when local daemon active")
	}
	if snap.SharedAppIde {
		t.Fatalf("expected SharedAppIde=false after SetSharedAppIde(false)")
	}
	if snap.ActiveIde != ep.Email || snap.ActiveApp == ep.Email {
		t.Fatalf("expected independent IDE=%q App!=%q, got IDE=%q App=%q", ep.Email, ep.Email, snap.ActiveIde, snap.ActiveApp)
	}
	if snap.RouterPolicy.FailoverPolicy != "manual" || snap.RouterPolicy.BackgroundModelRouting.ByProvider["codex_oauth"].Mode != "active" {
		rawPol, _ := json.Marshal(snap.RouterPolicy)
		t.Fatalf("policy contract mismatch: %s", string(rawPol))
	}

	if err := ToggleCustomEndpointModel(ep.Email, "model-beta", true); err != nil {
		t.Fatalf("ToggleCustomEndpointModel failed: %v", err)
	}
	if err := DeleteCustomEndpoint(ep.Email); err != nil {
		t.Fatalf("DeleteCustomEndpoint failed: %v", err)
	}
}
