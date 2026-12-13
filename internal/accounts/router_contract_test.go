package accounts

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func reserveLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen ephemeral port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestGoToRealNodeRouterContract(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node binary not available")
	}
	repoRoot, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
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

	cacheDir := filepath.Join(tmp, "cache")
	logsDir := filepath.Join(tmp, "logs")
	port := reserveLoopbackPort(t)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	t.Setenv("USERPROFILE", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_CACHE_DIR", cacheDir)
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", logsDir)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", fmt.Sprintf("%d", port))

	script := `const r = require('./bin/lib/patch/multi_account_router.js');
const s = r.startMultiAccountRouter(Number(process.env.ANTIGRAVITY_ROUTER_PORT));
s.once('listening', () => process.stdout.write('READY\n'));`
	cmd := exec.Command(nodeBin, "-e", script)
	cmd.Dir = repoRoot
	cmd.Env = append(os.Environ(),
		"REAL_HOME="+tmp,
		"HOME="+tmp,
		"USERPROFILE="+tmp,
		"ANTIGRAVITY_CONFIG_DIR="+cfgDir,
		"ANTIGRAVITY_ACCOUNTS_DIR="+accDir,
		"ANTIGRAVITY_CACHE_DIR="+cacheDir,
		"ANTIGRAVITY_ERROR_LOG_DIR="+logsDir,
		"ANTIGRAVITY_TEST=1",
		fmt.Sprintf("ANTIGRAVITY_ROUTER_PORT=%d", port),
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf
	if err := cmd.Start(); err != nil {
		t.Fatalf("start node router: %v", err)
	}
	defer func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()

	readyCh := make(chan bool, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			if strings.Contains(sc.Text(), "READY") {
				readyCh <- true
				return
			}
		}
		readyCh <- false
	}()
	select {
	case ok := <-readyCh:
		if !ok {
			t.Fatalf("real Node router failed before READY (stderr=%s)", strings.TrimSpace(stderrBuf.String()))
		}
	case <-time.After(25 * time.Second):
		t.Fatalf("timed out waiting for real Node router READY (stderr=%s)", strings.TrimSpace(stderrBuf.String()))
	}

	// Verify Paths proxy.json preference over legacy proxy_config.json
	pBytes, err := paths.ReadProxyConfigBytes()
	if err != nil || !strings.Contains(string(pBytes), `"direct"`) {
		t.Fatalf("expected proxy.json read via paths.ReadProxyConfigBytes, got %q (%v)", string(pBytes), err)
	}

	// Verify Go WriteRouterPolicy round-trips cleanly through real Node router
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
		t.Fatalf("WriteRouterPolicy against live router failed: %v", err)
	}

	// Save Custom Endpoint via real Node router + Go struct contract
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
		t.Fatalf("SaveCustomEndpoint through live Node router failed: %v", err)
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
		t.Fatalf("expected RouterOnline=true when live Node router running on port %d", port)
	}
	if snap.SharedAppIde {
		t.Fatalf("expected SharedAppIde=false after SetSharedAppIde(false)")
	}
	if snap.ActiveIde != ep.Email || snap.ActiveApp == ep.Email {
		t.Fatalf("expected independent IDE=%q App!=%q, got IDE=%q App=%q", ep.Email, ep.Email, snap.ActiveIde, snap.ActiveApp)
	}
	if snap.RouterPolicy.FailoverPolicy != "manual" || snap.RouterPolicy.BackgroundModelRouting.ByProvider["codex_oauth"].Mode != "active" {
		rawPol, _ := json.Marshal(snap.RouterPolicy)
		t.Fatalf("policy contract mismatch with live Node router: %s", string(rawPol))
	}

	if err := ToggleCustomEndpointModel(ep.Email, "model-beta", true); err != nil {
		t.Fatalf("ToggleCustomEndpointModel failed: %v", err)
	}
	if err := DeleteCustomEndpoint(ep.Email); err != nil {
		t.Fatalf("DeleteCustomEndpoint failed: %v", err)
	}
}
