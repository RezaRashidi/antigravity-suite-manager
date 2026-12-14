package gateway

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
)

func TestExtractCascadeIDVariantsAndProjectRewrite(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(accDir, 0o700)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"bound-uuid-9999-aaaa":"u1@example.com"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "u1@example.com.json"), []byte(`{"email":"u1@example.com","provider":"google_oauth","cloudaicompanion_project":"proj-u1"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "u2@example.com.json"), []byte(`{"email":"u2@example.com","provider":"google_oauth","cloudaicompanion_project":"proj-u2"}`), 0o600)
	accounts.InvalidateCache()
	store := accounts.GetCachedStore()

	// 1. Body field variants
	for _, k := range []string{"conversationId", "cascade_id", "conversation_id", "trajectoryId"} {
		got := ExtractCascadeID(nil, map[string]any{k: "id-" + k})
		if got != "id-"+k {
			t.Fatalf("ExtractCascadeID(%s) = %q", k, got)
		}
	}
	// 2. Artifact Directory Path regex
	brainBody := map[string]any{
		"request": map[string]any{
			"systemInstruction": map[string]any{
				"parts": []any{map[string]any{"text": "Artifact Directory Path: /home/user/.gemini/antigravity/brain/abcdef12-3456-7890-abcd-ef1234567890\n"}},
			},
		},
	}
	if got := ExtractCascadeID(nil, brainBody); got != "abcdef12-3456-7890-abcd-ef1234567890" {
		t.Fatalf("ExtractCascadeID brain path = %q", got)
	}
	// 3. Fallback scan against known bindings
	bindBody := map[string]any{
		"request": map[string]any{
			"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "continue bound-uuid-9999-aaaa"}}}},
		},
	}
	if got := extractCascadeIDWithStore(nil, bindBody, store); got != "bound-uuid-9999-aaaa" {
		t.Fatalf("ExtractCascadeID binding scan = %q", got)
	}

	// 4. cloudaicompanionProject rewrite on failover (another account's project & default & empty)
	raw := []byte(`{"project":"proj-u1","cloudaicompanionProject":"aicode-consumers","model":"gemini-3-flash"}`)
	var bodyObj map[string]any
	_ = json.Unmarshal(raw, &bodyObj)
	rewritten := rewriteCloudCodeRequestBody(raw, bodyObj, store.ByID["u2@example.com"], store, "gemini-2.5-flash-lite", true)
	var out map[string]any
	_ = json.Unmarshal(rewritten, &out)
	if out["project"] != "proj-u2" || out["cloudaicompanionProject"] != "proj-u2" || out["model"] != "gemini-2.5-flash-lite" {
		t.Fatalf("unexpected rewriteCloudCodeRequestBody: %+v", out)
	}
}

func TestManualFailoverEligibilityDemotionAnd429ResetTS(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	accDir := os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")
	_ = os.MkdirAll(accDir, 0o700)
	exp := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	futureReset := time.Now().Add(15 * time.Minute).UTC().Format(time.RFC3339)

	_ = os.WriteFile(filepath.Join(accDir, "u1@example.com.json"), []byte(`{"email":"u1@example.com","provider":"google_oauth","is_primary":true,"license_status":"ok","token":{"access_token":"tok-1","expiry":"`+exp+`"}}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "u2@example.com.json"), []byte(`{"email":"u2@example.com","provider":"google_oauth","license_status":"verify_required","unhealthy_until":"`+exp+`","token":{"access_token":"tok-2","expiry":"`+exp+`"}}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "u3@example.com.json"), []byte(`{"email":"u3@example.com","provider":"google_oauth","license_status":"ok","token":{"access_token":"tok-3","expiry":"`+exp+`"}}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "router_policy.json"), []byte(`{"failoverPolicy":"manual"}`), 0o600)
	accounts.InvalidateCache()

	var u1Hits, u3Hits int
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if strings.Contains(auth, "tok-1") {
			u1Hits++
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"code":429,"message":"quota exceeded","details":[{"metadata":{"quotaResetTimeStamp":"` + futureReset + `"}}]}}`))
			return
		}
		if strings.Contains(auth, "tok-2") {
			t.Fatalf("ineligible u2 must never be called")
		}
		u3Hits++
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok-u3\"}]}}]}}\n\n"))
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})
	rrManual := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:streamGenerateContent?alt=sse", "", map[string]any{"model": "gemini-3-flash"}, nil)
	if rrManual.Code == http.StatusOK || u1Hits != 1 || u3Hits != 0 {
		t.Fatalf("manual policy must NOT failover to u3: status=%d u1Hits=%d u3Hits=%d", rrManual.Code, u1Hits, u3Hits)
	}
	if !strings.Contains(rrManual.Body.String(), "u1@example.com") || !strings.Contains(rrManual.Body.String(), "Error ID:") {
		t.Fatalf("expected error attribution in manual failure response, got %s", rrManual.Body.String())
	}

	// Verify 429 resetTS persisted on u1
	accounts.InvalidateCache()
	cs := accounts.GetCachedStore()
	var u1Acc accounts.Account
	for _, a := range cs.Snapshot.Accounts {
		if a.Email == "u1@example.com" {
			u1Acc = a
		}
	}
	if u1Acc.RateLimitError == nil || u1Acc.RateLimitError.ResetTime != futureReset {
		t.Fatalf("expected real 429 resetTS %q persisted, got %+v", futureReset, u1Acc.RateLimitError)
	}

	// RouterPool.OrderedCandidates demotes cooled-down primary behind healthy u3
	pool := NewRouterPool()
	p := AccountRef{ID: "u1@example.com", Provider: "google_oauth"}
	alt := AccountRef{ID: "u3@example.com", Provider: "google_oauth"}
	pool.MarkCooldown(p.ID, time.Minute)
	ord := pool.OrderedCandidates(p, []AccountRef{p, alt})
	if len(ord) != 2 || ord[0].ID != alt.ID || ord[1].ID != p.ID {
		t.Fatalf("expected cooled-down primary demoted behind healthy alt, got %+v", ord)
	}
}

func TestGeminiNativeRouteAndUIContracts(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "test-client-id.apps.example.com")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "test-client-secret-placeholder")
	cfgDir := os.Getenv("ANTIGRAVITY_CONFIG_DIR")
	_ = os.MkdirAll(cfgDir, 0o700)

	// Mock upstream Gemini BYOK + custom endpoint + proxy target
	var gotKey, gotPath, gotTestKey string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.Contains(r.URL.Path, "/v1/models"):
			gotTestKey = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"m1"}]}`))
		case r.Method == http.MethodHead && r.URL.Path == "/v1internal":
			w.WriteHeader(http.StatusForbidden)
		case strings.Contains(r.URL.Path, "streamGenerateContent"):
			gotKey = r.Header.Get("x-goog-api-key")
			gotPath = r.URL.Path
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"native-hi\"}]},\"finishReason\":\"STOP\"}]}\n\n"))
		}
	}))
	defer up.Close()

	d := NewDaemonServer(DaemonOptions{HTTPClient: up.Client(), UpstreamOrigin: up.URL})
	h := d.Handler()
	tok := d.SessionToken()

	// 1. /gemini-native/* interception
	reqNat := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:41999/gemini-native/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse", strings.NewReader(`{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}`))
	reqNat.Header.Set("Content-Type", "application/json")
	reqNat.Header.Set("x-goog-api-key", "AIzaNativeKey123")
	rrNat := httptest.NewRecorder()
	h.ServeHTTP(rrNat, reqNat)
	if rrNat.Code != http.StatusOK || !strings.Contains(rrNat.Body.String(), "native-hi") || strings.Contains(rrNat.Body.String(), `"response":`) {
		t.Fatalf("/gemini-native failed: %d %s", rrNat.Code, rrNat.Body.String())
	}
	if gotKey != "AIzaNativeKey123" || !strings.Contains(gotPath, "/models/gemini-2.5-flash:streamGenerateContent") {
		t.Fatalf("unexpected upstream call to GeminiBYOK: key=%q path=%q", gotKey, gotPath)
	}

	// 2. Partial merge on /api/multi-account/failover-policy
	_ = doDaemonReq(t, h, http.MethodPost, "/api/multi-account/failover-policy", tok, map[string]any{
		"failoverPolicy":       "manual",
		"allowPaidKeyFailover": true,
	}, nil)
	polRes := doDaemonReq(t, h, http.MethodPost, "/api/multi-account/failover-policy", tok, map[string]any{
		"allowPaidKeyFailover": false,
	}, nil)
	polMap := decodeJSONMap(t, polRes)
	if polMap["failoverPolicy"] != "manual" || polMap["allowPaidKeyFailover"] != false {
		t.Fatalf("failover-policy partial merge wiped sibling field: %+v", polMap)
	}

	// 3. Partial merge on /api/turbo/rtl & turbo.os on /api/turbo/state
	_ = doDaemonReq(t, h, http.MethodPost, "/api/turbo/rtl", tok, map[string]any{"enabled": true, "fontFamily": "Vazirmatn"}, nil)
	rtlRes := doDaemonReq(t, h, http.MethodPost, "/api/turbo/rtl", tok, map[string]any{"fontSize": 15}, nil)
	rtlCfg, _ := decodeJSONMap(t, rtlRes)["config"].(map[string]any)
	if rtlCfg["enabled"] != true || rtlCfg["fontFamily"] != "Vazirmatn" || rtlCfg["fontSize"] != float64(15) {
		t.Fatalf("turbo/rtl partial merge failed: %+v", rtlCfg)
	}
	stRes := doDaemonReq(t, h, http.MethodGet, "/api/turbo/state", tok, nil, nil)
	turboObj, _ := decodeJSONMap(t, stRes)["turbo"].(map[string]any)
	if turboObj["os"] != runtime.GOOS {
		t.Fatalf("expected turbo.os=%q, got %+v", runtime.GOOS, turboObj)
	}

	// 4. modelContextId & handleCustomModelTest stored key URL match
	epRes := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/endpoint", tok, map[string]any{
		"label": "EP", "apiFormat": "openai", "apiUrl": up.URL + "/v1", "apiKey": "sk-stored-secret",
		"discoveredModels": []map[string]any{{"id": "m1", "enabled": true}},
	}, nil)
	epID, _ := decodeJSONMap(t, epRes)["endpoint"].(map[string]any)["email"].(string)
	ctxRes := doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/endpoint/models", tok, map[string]any{
		"id": epID, "modelContextId": "m1", "contextWindow": 256000,
	}, nil)
	if ctxRes.Code != http.StatusOK {
		t.Fatalf("modelContextId update failed: %d %s", ctxRes.Code, ctxRes.Body.String())
	}
	accounts.InvalidateCache()
	if rec := accounts.GetCachedStore().ByID[strings.ToLower(epID)]; rec == nil || rec.ModelContextWindows["m1"] != 256000 {
		t.Fatalf("expected ModelContextWindows[m1]=256000, got %+v", rec)
	}
	// Matching URL resolves stored apiKey; mismatched URL must NOT receive stored key
	_ = doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/test", tok, map[string]any{
		"id": epID, "apiFormat": "openai", "apiUrl": up.URL + "/v1/", "apiKey": "",
	}, nil)
	if gotTestKey != "Bearer sk-stored-secret" {
		t.Fatalf("expected stored apiKey resolved on matching URL, got %q", gotTestKey)
	}
	gotTestKey = ""
	otherSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotTestKey = r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer otherSrv.Close()
	_ = doDaemonReq(t, h, http.MethodPost, "/api/turbo/custom-models/test", tok, map[string]any{
		"id": epID, "apiFormat": "openai", "apiUrl": otherSrv.URL + "/v1", "apiKey": "",
	}, nil)
	if gotTestKey != "" {
		t.Fatalf("stored apiKey MUST NOT leak to mismatched URL, got %q", gotTestKey)
	}

	// 5. proxy-test blocked403 & proxy-status & proxy-scan & proxy-config fields
	ptMap := decodeJSONMap(t, doDaemonReq(t, h, http.MethodPost, "/api/multi-account/proxy-test", tok, map[string]any{"mode": "direct"}, nil))
	if ptMap["blocked403"] != true || ptMap["ok"] != false || ptMap["redactedProxy"] == nil {
		t.Fatalf("unexpected proxy-test 403 payload: %+v", ptMap)
	}
	psMap := decodeJSONMap(t, doDaemonReq(t, h, http.MethodGet, "/api/multi-account/proxy-status", tok, nil, nil))
	for _, k := range []string{"vpnStatus", "activeProxy", "viaTun", "tun", "checkedCandidates", "config"} {
		if _, ok := psMap[k]; !ok {
			t.Fatalf("proxy-status missing %q: %+v", k, psMap)
		}
	}

	// 6. remote: true on login & codex-login
	for _, ep := range []string{"/api/multi-account/login", "/api/multi-account/codex-login"} {
		lr := decodeJSONMap(t, doDaemonReq(t, h, http.MethodPost, ep, tok, map[string]any{"remote": true}, nil))
		if lr["remote"] != true {
			t.Fatalf("expected remote:true on %s, got %+v", ep, lr)
		}
	}

	// 7. Legacy backup restore + clean-data + benchmark
	legDir := backups.LegacyRootDir()
	_ = os.MkdirAll(legDir, 0o700)
	legTar := filepath.Join(legDir, "legacy-test.tar.gz")
	f, _ := os.Create(legTar)
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)
	_ = tw.Close()
	_ = gw.Close()
	_ = f.Close()
	restRes := doDaemonReq(t, h, http.MethodPost, "/api/turbo/cli-action", tok, map[string]any{
		"action": "backups-restore", "args": map[string]any{"file": legTar},
	}, nil)
	if restRes.Code != http.StatusOK {
		t.Fatalf("legacy backup restore failed: %d %s", restRes.Code, restRes.Body.String())
	}
	for _, act := range []map[string]any{
		{"action": "clean-data", "args": map[string]any{"scope": "cache", "confirm": true}},
		{"action": "benchmark"},
	} {
		rr := doDaemonReq(t, h, http.MethodPost, "/api/turbo/cli-action", tok, act, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("cli-action %v failed: %d %s", act["action"], rr.Code, rr.Body.String())
		}
	}
}
