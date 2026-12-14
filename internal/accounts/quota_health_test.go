package accounts

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func findSnapAccount(accounts []Account, id string) *Account {
	for i := range accounts {
		if accounts[i].Email == id {
			return &accounts[i]
		}
	}
	return nil
}

func setupTempAccountsDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", dir)
	SetLocalDaemonActive(true)
	t.Cleanup(func() { SetLocalDaemonActive(false) })
	InvalidateCache()
	return dir
}

func TestClassifyGoogleHTTPStatusAndHealthPersist(t *testing.T) {
	dir := setupTempAccountsDir(t)
	accPath := filepath.Join(dir, sanitizeAccountFilename("user1@example.com")+".json")
	if err := os.WriteFile(accPath, []byte(`{"email":"user1@example.com","provider":"google_oauth","license_status":"ok"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	d429 := ClassifyGoogleHTTPStatus(http.StatusTooManyRequests, []byte(`{"error":{"message":"Quota limit exceeded"}}`))
	if d429.Reason != "rate_limited" || !d429.Retryable || d429.Cooldown <= 0 {
		t.Fatalf("unexpected 429 classification: %+v", d429)
	}

	dVerify := ClassifyGoogleHTTPStatus(http.StatusForbidden, []byte(`{
		"error":{"message":"Verification needed","details":[{"reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://accounts.google.com/verify/123"}}]}
	}`))
	if dVerify.Reason != "verify_required" || !strings.Contains(dVerify.VerifyURL, "accounts.google.com/verify/123") {
		t.Fatalf("unexpected verify classification: %+v", dVerify)
	}

	MarkAccountUnhealthyDisk("user1@example.com", dVerify, "test_quota")
	cs := GetCachedStore()
	rec := findSnapAccount(cs.Snapshot.Accounts, "user1@example.com")
	if rec == nil || rec.LicenseStatus != "verify_required" || rec.VerifyURL == "" {
		t.Fatalf("expected persisted verify_required health, got %+v", rec)
	}

	ClearAccountUnhealthyDisk("user1@example.com", "")
	cs2 := GetCachedStore()
	rec2 := findSnapAccount(cs2.Snapshot.Accounts, "user1@example.com")
	if rec2 == nil || rec2.LicenseStatus != "ok" || rec2.VerifyURL != "" {
		t.Fatalf("expected cleared health, got %+v", rec2)
	}
}

func TestParseGroupsAndRefreshGoogleQuota(t *testing.T) {
	dir := setupTempAccountsDir(t)
	doc := map[string]any{
		"email":    "paid@example.com",
		"provider": "google_oauth",
		"token": map[string]any{
			"access_token":  "live-access-tok",
			"refresh_token": "live-refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	b, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename("paid@example.com")+".json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-123","currentTier":{"id":"g1-pro-tier"}}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-5-5-pro":{"displayName":"Gemini 5.5 Pro","quotaInfo":{"remainingFraction":0.8,"resetTime":"2026-12-15T00:00:00Z"}},"claude-sonnet-4-6":{"displayName":"Claude Sonnet 4.6","quotaInfo":{"remainingFraction":0.5,"resetTime":"2026-12-15T00:00:00Z"}}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{"quotaGroups":[{"displayName":"Gemini","buckets":[{"window":"5h","remainingFraction":0.75,"resetTime":"2026-12-15T01:00:00Z","displayName":"5-Hour Limit"}]},{"displayName":"Claude","buckets":[{"window":"weekly","remainingFraction":0.42,"resetTime":"2026-12-20T00:00:00Z"}]}]}`
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			}
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(payload)),
			}, nil
		}),
	}

	cs := GetCachedStore()
	rec := cs.ByID["paid@example.com"]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota error: %v", err)
	}

	csAfter := GetCachedStore()
	afterRec := csAfter.ByID["paid@example.com"]
	afterSnap := findSnapAccount(csAfter.Snapshot.Accounts, "paid@example.com")
	if afterRec == nil || afterSnap == nil || afterSnap.TierType != "Paid Pro" || afterRec.CloudAICompanionProj != "proj-123" {
		t.Fatalf("expected Paid Pro & proj-123, got rec=%+v snap=%+v", afterRec, afterSnap)
	}
	if len(afterSnap.Quotas) != 2 || afterSnap.QuotasUpdatedAt == "" {
		t.Fatalf("expected 2 quota buckets and quotas_updated_at, got %+v", afterSnap.Quotas)
	}

	// Verify Paid Pro real-world CloudCode behavior: retrieveUserQuotaSummary returns only Claude (5h/weekly)
	// while fetchAvailableModels carries non-zero Gemini quotaInfo — both families MUST be retained.
	claudeOnlyClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			var payload string
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				payload = `{"cloudaicompanionProject":"proj-123","paidTier":{"id":"g1-pro-tier"}}`
			case "/v1internal:fetchAvailableModels":
				payload = `{"models":{"gemini-4-hydrogen-high":{"displayName":"Gemini 4 Hydrogen High","quotaInfo":{"remainingFraction":0.85,"resetTime":"2026-12-15T00:00:00Z"}},"claude-sonnet-5-5-high":{"displayName":"Claude Sonnet 5.5 (High)","quotaInfo":{"remainingFraction":0.99,"resetTime":"2026-12-15T00:00:00Z"}}}}`
			case "/v1internal:retrieveUserQuotaSummary":
				payload = `{"groups":[{"displayName":"Claude and GPT models","buckets":[{"window":"weekly","remainingFraction":0.95,"resetTime":"2026-12-20T00:00:00Z","displayName":"Weekly Limit Remaining"},{"window":"5h","remainingFraction":1,"displayName":"Five Hour Limit Remaining"}]}]}`
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("{}"))}, nil
			}
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(payload)),
			}, nil
		}),
	}
	if err := RefreshGoogleQuota(context.Background(), claudeOnlyClient, afterRec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota Claude-only Paid Pro error: %v", err)
	}
	mergedSnap := findSnapAccount(GetCachedStore().Snapshot.Accounts, "paid@example.com")
	if mergedSnap == nil || len(mergedSnap.Quotas) < 3 {
		t.Fatalf("expected Claude (5h+weekly) + Gemini quota buckets merged on Paid Pro, got %+v", mergedSnap)
	}
	hasGem, hasCl := false, false
	for _, b := range mergedSnap.Quotas {
		if b.Family == "gemini" && b.Percent == 85 {
			hasGem = true
		}
		if b.Family == "claude" && b.Window == "weekly" && b.Percent == 95 {
			hasCl = true
		}
	}
	if !hasGem || !hasCl {
		t.Fatalf("expected merged gemini=85%% and claude=95%% buckets, got %+v", mergedSnap.Quotas)
	}
}

func TestUpdateCodexQuotasFromHeadersAndDiscover(t *testing.T) {
	dir := setupTempAccountsDir(t)
	id := "codex-user1-example.com"
	doc := `{"email":"` + id + `","provider":"codex_oauth","label":"user1@example.com","display_email":"user1@example.com","license_status":"ok"}`
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(id)+".json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}

	hdr := http.Header{}
	hdr.Set("x-codex-primary-used-percent", "25")
	hdr.Set("x-codex-primary-reset-after-seconds", "3600")
	hdr.Set("x-codex-secondary-used-percent", "40")
	UpdateCodexQuotasFromHeaders(id, hdr)

	cs := GetCachedStore()
	rec := findSnapAccount(cs.Snapshot.Accounts, id)
	if rec == nil || len(rec.Quotas) != 2 || rec.Quotas[0].Percent != 75 || rec.Quotas[1].Percent != 60 {
		t.Fatalf("expected codex quotas 75%% / 60%%, got %+v", rec)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "/v1beta/models") {
			_, _ = w.Write([]byte(`{"models":[{"name":"models/gemini-2.5-pro","supportedGenerationMethods":["generateContent"]},{"name":"models/gemini-2.5-pro-tts","supportedGenerationMethods":["generateContent"]}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"gpt-5.4"},{"id":"gpt-5.3-codex"}]}`))
	}))
	defer srv.Close()

	gModels, err := DiscoverProviderModels(context.Background(), srv.Client(), "gemini_api_key", srv.URL, "key-123")
	if err != nil || len(gModels) != 1 || gModels[0] != "gemini-2.5-pro" {
		t.Fatalf("unexpected gemini discover: %v %+v", err, gModels)
	}
	oModels, err := DiscoverProviderModels(context.Background(), srv.Client(), "openai_api_key", srv.URL, "sk-123")
	if err != nil || len(oModels) != 2 {
		t.Fatalf("unexpected openai discover: %v %+v", err, oModels)
	}
}

func TestSmartSwitchScoring(t *testing.T) {
	dir := setupTempAccountsDir(t)
	_ = os.WriteFile(filepath.Join(dir, "a_low_example.com.json"), []byte(`{"email":"a@example.com","provider":"google_oauth","license_status":"ok","quotas":[{"family":"claude","window":"5h","fraction":0.10,"percent":10}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "b_high_example.com.json"), []byte(`{"email":"b@example.com","provider":"google_oauth","license_status":"ok","tier_type":"Paid Pro","quotas":[{"family":"claude","window":"5h","fraction":0.95,"percent":95}]}`), 0o600)
	_ = writeBindingsFile(map[string]any{"__active_account": "a@example.com"})
	InvalidateCache()

	chosen, err := SmartSwitch()
	if err != nil || chosen != "b@example.com" {
		t.Fatalf("expected smart switch to b@example.com, got chosen=%q err=%v", chosen, err)
	}
}
