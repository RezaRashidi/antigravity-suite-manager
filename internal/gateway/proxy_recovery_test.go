package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/netprobe"
)

func TestForwardGoogleRaw_EdgeHTML403TriggersVPNDisconnectedAndDoesNotPoisonAccount(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	acct1JSON := `{"email":"user1@example.com","provider":"google_oauth","access_token":"tok1","refresh_token":"ref1","expiry_timestamp":4102444800,"tier":"Paid Pro","tier_id":"g1-pro-tier","license_status":"ok"}`
	if err := os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(acct1JSON), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"__active_account":"user1@example.com"}`), 0o600)
	accounts.InvalidateCache()

	var blockUp atomic.Bool
	blockUp.Store(true)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blockUp.Load() {
			w.Header().Set("Content-Type", "text/html; charset=UTF-8")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte("<!DOCTYPE html><html><title>403 Forbidden</title><body>Google Edge geo block</body></html>"))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"response":{"candidates":[{"content":{"parts":[{"text":"recovered"}]}}]}}`))
	}))
	defer srv.Close()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: srv.URL})
	d.upstreamClient = srv.Client()
	tok := d.SessionToken()

	reqBody := map[string]any{
		"model":   "gemini-4-hydrogen-high",
		"request": map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "hi"}}}}},
	}
	rr := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:generateContent", "", reqBody, nil)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("expected 403 passthrough on Edge HTML block, got code=%d body=%s", rr.Code, rr.Body.String())
	}

	rawAcc1, err := os.ReadFile(filepath.Join(accDir, "user1@example.com.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawAcc1), `"license_status":"ok"`) || strings.Contains(string(rawAcc1), "http_error") {
		t.Fatalf("expected Edge HTML 403 NOT to poison account on disk, got: %s", string(rawAcc1))
	}

	ps := decodeJSONMap(t, doDaemonReq(t, d.Handler(), http.MethodGet, "/api/multi-account/proxy-status", tok, nil, nil))
	if ps["vpnStatus"] != "vpn_disconnected" {
		t.Fatalf("expected proxy-status vpnStatus=vpn_disconnected after Edge HTML 403, got %v", ps)
	}

	blockUp.Store(false)
	rr2 := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:generateContent", "", reqBody, nil)
	if rr2.Code != http.StatusOK || !strings.Contains(rr2.Body.String(), `"recovered"`) {
		t.Fatalf("expected 200 OK after upstream/VPN recovery, got code=%d body=%s", rr2.Code, rr2.Body.String())
	}

	ps2 := decodeJSONMap(t, doDaemonReq(t, d.Handler(), http.MethodGet, "/api/multi-account/proxy-status", tok, nil, nil))
	if ps2["vpnStatus"] != "ok" {
		t.Fatalf("expected proxy-status vpnStatus=ok after successful response, got %v", ps2)
	}
}

func TestSyncNetworkTopology_TunTransitionAndSleepRecoveryHealsAccounts(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	poisoned := `{"email":"user1@example.com","provider":"google_oauth","access_token":"tok1","refresh_token":"ref1","expiry_timestamp":4102444800,"license_status":"http_error","unhealthy_source":"quota","unhealthy_reason":"HTTP 403","unhealthy_at":"2026-12-16T10:06:00Z"}`
	if err := os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(poisoned), 0o600); err != nil {
		t.Fatal(err)
	}
	accounts.InvalidateCache()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: srv.URL})
	d.upstreamClient = srv.Client()
	d.proxyMu.Lock()
	d.lastProxyState = &proxyProbeSnapshot{
		VPNStatus:      "vpn_disconnected",
		LastStatusCode: 403,
		LastError:      "HTTP 403",
	}
	d.lastTunSig = ""
	d.lastNetWall = time.Now().Add(-30 * time.Second)
	d.proxyMu.Unlock()

	d.syncNetworkTopology(netprobe.Report{TunActive: true, TunNames: []string{"Mihomo"}})

	deadline := time.Now().Add(2 * time.Second)
	var healed bool
	var lastStatus string
	for time.Now().Before(deadline) {
		d.proxyMu.Lock()
		snap := d.lastProxyState
		inFlight := d.probeInFlight
		d.proxyMu.Unlock()

		if raw, rErr := os.ReadFile(filepath.Join(accDir, "user1@example.com.json")); rErr == nil {
			var doc map[string]any
			if json.Unmarshal(raw, &doc) == nil {
				lastStatus, _ = doc["license_status"].(string)
			}
		}
		if !inFlight && snap != nil && snap.VPNStatus == "ok" && lastStatus == "ok" {
			healed = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !healed {
		d.proxyMu.Lock()
		snap := d.lastProxyState
		d.proxyMu.Unlock()
		t.Fatalf("expected TUN/sleep transition to recover proxy state and heal http_error account, snap=%+v lastAccountStatus=%q", snap, lastStatus)
	}
}

func TestScanProxyCandidates_TunProbedFirstEvenWithLocalCandidates(t *testing.T) {
	d := NewDaemonServer(DaemonOptions{})
	rep := netprobe.Report{
		TunActive: true,
		TunNames:  []string{"Mihomo"},
		Candidates: []netprobe.Candidate{
			{URL: "socks5://127.0.0.1:2080", Source: "mihomo", Label: "Mihomo SOCKS", Running: true},
		},
	}
	results, winning := d.scanProxyCandidates(context.Background(), rep, false, true)
	if len(results) != 2 {
		t.Fatalf("expected both TUN direct and local candidate to be probed, got %d (%+v)", len(results), results)
	}
	if results[0].Source != "tun:Mihomo" || !results[0].OK {
		t.Fatalf("expected first probed candidate to be tun:Mihomo OK, got %+v", results[0])
	}
	if winning == nil || winning.Source != "tun:Mihomo" {
		t.Fatalf("expected winning candidate to be tun:Mihomo, got %+v", winning)
	}
}
