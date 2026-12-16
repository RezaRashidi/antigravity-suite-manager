package gateway

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func seedWorkloadTestAccounts(t *testing.T, accDir string, u2ImageFrac float64) {
	t.Helper()
	_ = os.MkdirAll(accDir, 0o700)
	makeDoc := func(email string, imgFrac float64) []byte {
		b, _ := json.Marshal(map[string]any{
			"email":          email,
			"provider":       "google_oauth",
			"license_status": "ok",
			"tier_type":      "Paid Pro",
			"token": map[string]any{
				"access_token":     "tok-" + email,
				"refresh_token":    "ref-" + email,
				"expiry_timestamp": time.Now().Add(time.Hour).Unix(),
			},
			"quotas": []map[string]any{
				{"family": "gemini", "fraction": 0.9, "percent": 90},
				{"family": "claude", "fraction": 0.85, "percent": 85},
				{"family": "image", "fraction": imgFrac, "percent": int(imgFrac * 100)},
			},
		})
		return b
	}
	for em, frac := range map[string]float64{
		"user1@example.com": 0.95,
		"user2@example.com": u2ImageFrac,
	} {
		if err := os.WriteFile(filepath.Join(accDir, strings.NewReplacer("@", "_", ".", "_").Replace(em)+".json"), makeDoc(em, frac), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestStateRouterOnlineAndWorkloadDistributionPolicy(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	seedWorkloadTestAccounts(t, accDir, 0.8)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{
		"__active_app_account":"user1@example.com",
		"chat-bound":"user1@example.com"
	}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "account_order.json"), []byte(`["user1@example.com","user2@example.com"]`), 0o600)
	accounts.InvalidateCache()

	d := NewDaemonServer(DaemonOptions{})
	h := d.Handler()
	tok := d.SessionToken()

	// 1. /api/multi-account/state returns router_online: true and default workloadDistribution = off/off
	stRes := doDaemonReq(t, h, http.MethodGet, "/api/multi-account/state", tok, nil, nil)
	if stRes.Code != http.StatusOK {
		t.Fatalf("GET state status=%d body=%s", stRes.Code, stRes.Body.String())
	}
	stMap := decodeJSONMap(t, stRes)
	if stMap["router_online"] != true {
		t.Fatalf("expected router_online=true in state, got %+v", stMap["router_online"])
	}
	polObj, _ := stMap["policy"].(map[string]any)
	wlObj, _ := polObj["workloadDistribution"].(map[string]any)
	if wlObj["imageMode"] != "off" || wlObj["claudeMode"] != "off" {
		t.Fatalf("expected default workloadDistribution off/off, got %+v", wlObj)
	}

	// 2. Partial POST /api/multi-account/failover-policy preserves sibling fields across updates
	_ = doDaemonReq(t, h, http.MethodPost, "/api/multi-account/failover-policy", tok, map[string]any{
		"failoverPolicy":       "manual",
		"allowPaidKeyFailover": true,
	}, nil)
	updRes := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/failover-policy", tok, map[string]any{
		"workloadDistribution": map[string]any{
			"imageMode":  "round_robin",
			"claudeMode": "per_chat",
		},
	}, nil)
	if updRes.Code != http.StatusOK {
		t.Fatalf("POST failover-policy status=%d body=%s", updRes.Code, updRes.Body.String())
	}
	updMap := decodeJSONMap(t, updRes)
	if updMap["failoverPolicy"] != "manual" || updMap["allowPaidKeyFailover"] != true {
		t.Fatalf("partial workloadDistribution update clobbered sibling fields: %+v", updMap)
	}
	getPol := decodeJSONMap(t, doDaemonReq(t, h, http.MethodGet, "/api/multi-account/failover-policy", tok, nil, nil))
	wlGet, _ := getPol["workloadDistribution"].(map[string]any)
	if wlGet["imageMode"] != "round_robin" || wlGet["claudeMode"] != "per_chat" {
		t.Fatalf("GET failover-policy returned unexpected workloadDistribution: %+v", wlGet)
	}
}

func TestWorkloadDistributionRoutingModes(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	seedWorkloadTestAccounts(t, accDir, 0.85)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{
		"__active_app_account":"user1@example.com",
		"chat-bound":"user1@example.com"
	}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "account_order.json"), []byte(`["user1@example.com","user2@example.com"]`), 0o600)
	accounts.InvalidateCache()

	d := NewDaemonServer(DaemonOptions{})

	// 1. Image round-robin alternates user1 <-> user2 without persisting chat binding
	_ = accounts.WriteRouterPolicy(accounts.RouterPolicy{
		FailoverPolicy:       "smart",
		WorkloadDistribution: accounts.WorkloadDistribution{ImageMode: "round_robin", ClaudeMode: "off"},
	})
	accounts.InvalidateCache()
	store := accounts.GetCachedStore()
	fallback := store.ByID["user1@example.com"]

	p1, dist1, persist1 := d.resolveDistributedPrimary(store, "gemini-nano-banana-3", "chat-bound", fallback)
	p2, dist2, persist2 := d.resolveDistributedPrimary(store, "gemini-3.1-flash-image", "chat-bound", fallback)
	if !dist1 || !dist2 || persist1 || persist2 || p1.Email == p2.Email {
		t.Fatalf("expected image round-robin to alternate without persisting binding: (%v,%v,%v) (%v,%v,%v)",
			p1.Email, dist1, persist1, p2.Email, dist2, persist2)
	}

	// Non-image, non-Sonnet/Opus models remain untouched
	pGem, distGem, _ := d.resolveDistributedPrimary(store, "gemini-2.5-pro", "chat-new", fallback)
	if distGem || pGem.Email != fallback.Email {
		t.Fatalf("expected gemini-2.5-pro not distributed, got %q dist=%v", pGem.Email, distGem)
	}

	// 2. Claude per_chat keeps bound chat sticky while rotating unbound chats with persistBinding=true
	_ = accounts.WriteRouterPolicy(accounts.RouterPolicy{
		FailoverPolicy:       "smart",
		WorkloadDistribution: accounts.WorkloadDistribution{ImageMode: "off", ClaudeMode: "per_chat"},
	})
	accounts.InvalidateCache()
	store = accounts.GetCachedStore()

	pBound, distBound, _ := d.resolveDistributedPrimary(store, "claude-sonnet-4-6", "chat-bound", fallback)
	if distBound || pBound.Email != fallback.Email {
		t.Fatalf("expected per_chat to keep bound chat sticky, got %q dist=%v", pBound.Email, distBound)
	}
	c1, dc1, pc1 := d.resolveDistributedPrimary(store, "claude-sonnet-4-6", "chat-unbound-1", fallback)
	c2, dc2, pc2 := d.resolveDistributedPrimary(store, "claude-opus-4-6", "chat-unbound-2", fallback)
	if !dc1 || !dc2 || !pc1 || !pc2 || c1.Email == c2.Email {
		t.Fatalf("expected per_chat unbound rotation with persist=true: (%s,%v,%v) (%s,%v,%v)",
			c1.Email, dc1, pc1, c2.Email, dc2, pc2)
	}
	// Haiku is excluded from Sonnet/Opus distribution
	_, distHaiku, _ := d.resolveDistributedPrimary(store, "claude-haiku-4-5", "chat-unbound-3", fallback)
	if distHaiku {
		t.Fatalf("expected claude-haiku not distributed")
	}

	// 3. Claude per_request rotates even when bound, without overwriting binding
	_ = accounts.WriteRouterPolicy(accounts.RouterPolicy{
		FailoverPolicy:       "smart",
		WorkloadDistribution: accounts.WorkloadDistribution{ImageMode: "off", ClaudeMode: "per_request"},
	})
	accounts.InvalidateCache()
	store = accounts.GetCachedStore()
	r1, dr1, pr1 := d.resolveDistributedPrimary(store, "claude-sonnet-4-6", "chat-bound", fallback)
	r2, dr2, pr2 := d.resolveDistributedPrimary(store, "claude-opus-4-6", "chat-bound", fallback)
	if !dr1 || !dr2 || pr1 || pr2 || r1.Email == r2.Email {
		t.Fatalf("expected per_request to alternate bound chat without rebinding: (%s,%v,%v) (%s,%v,%v)",
			r1.Email, dr1, pr1, r2.Email, dr2, pr2)
	}

	// 4. Account with 0% image quota is skipped during image distribution
	seedWorkloadTestAccounts(t, accDir, 0.0)
	_ = accounts.WriteRouterPolicy(accounts.RouterPolicy{
		FailoverPolicy:       "smart",
		WorkloadDistribution: accounts.WorkloadDistribution{ImageMode: "round_robin", ClaudeMode: "off"},
	})
	accounts.InvalidateCache()
	store = accounts.GetCachedStore()
	imgPick1, _, _ := d.resolveDistributedPrimary(store, "gemini-nano-banana-3", "chat-x", fallback)
	imgPick2, _, _ := d.resolveDistributedPrimary(store, "gemini-nano-banana-3", "chat-x", fallback)
	if imgPick1.Email != "user1@example.com" || imgPick2.Email != "user1@example.com" {
		t.Fatalf("expected 0%% image quota user2 skipped consistently, got %s, %s", imgPick1.Email, imgPick2.Email)
	}
}
