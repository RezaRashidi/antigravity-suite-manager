package accounts

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/redact"
)

func TestCodexRefreshSingleflightAndRotatingToken(t *testing.T) {
	dir := setupTempAccountsDir(t)
	id := "codex-user1-example.com"
	fp := filepath.Join(dir, sanitizeAccountFilename(id)+".json")
	initial := map[string]any{
		"email":          id,
		"provider":       "codex_oauth",
		"license_status": "auth_failed",
		"refresh_error":  "stale error",
		"unhealthy_at":   time.Now().Add(-time.Minute).UTC().Format(time.RFC3339),
		"token": map[string]any{
			"access_token":  "at-old",
			"refresh_token": "rt-1",
			"expires_at":    time.Now().Add(-10 * time.Minute).UnixMilli(),
		},
	}
	b, _ := json.Marshal(initial)
	if err := os.WriteFile(fp, b, 0o600); err != nil {
		t.Fatal(err)
	}

	claims := base64.RawURLEncoding.EncodeToString([]byte(`{"https://api.openai.com/auth":{"chatgpt_account_id":"acct_from_id_token"}}`))
	idTok := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`)) + "." + claims + ".sig"

	var hits atomic.Int32
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			hits.Add(1)
			time.Sleep(30 * time.Millisecond)
			bodyBytes, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(bodyBytes), "refresh_token=rt-1") {
				return &http.Response{StatusCode: 400, Body: io.NopCloser(strings.NewReader(`{"error":"invalid_grant"}`))}, nil
			}
			payload, _ := json.Marshal(map[string]any{
				"access_token":  "at-new",
				"refresh_token": "rt-2",
				"id_token":      idTok,
				"expires_in":    3600,
			})
			return &http.Response{
				StatusCode: 200,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(string(payload))),
			}, nil
		}),
	}

	rec := GetCachedStore().ByID[id]
	const workers = 10
	var wg sync.WaitGroup
	errs := make([]error, workers)
	toks := make([]string, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			toks[idx], errs[idx] = RefreshCodexToken(context.Background(), client, rec)
		}(i)
	}
	wg.Wait()

	if gotHits := hits.Load(); gotHits != 1 {
		t.Fatalf("expected singleflight to issue 1 token refresh call, got %d", gotHits)
	}
	for i := 0; i < workers; i++ {
		if errs[i] != nil || toks[i] != "at-new" {
			t.Fatalf("worker %d failed: tok=%q err=%v", i, toks[i], errs[i])
		}
	}

	// Sequential call with the stale rec must see the already-refreshed disk token without spending rt-1 again.
	tok2, err2 := RefreshCodexToken(context.Background(), client, rec)
	if err2 != nil || tok2 != "at-new" {
		t.Fatalf("sequential stale rec refresh failed: tok=%q err=%v", tok2, err2)
	}
	if gotHits := hits.Load(); gotHits != 1 {
		t.Fatalf("expected disk short-circuit to avoid second refresh call, got %d", gotHits)
	}

	rawAfter, err := os.ReadFile(fp)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(rawAfter, &doc); err != nil {
		t.Fatal(err)
	}
	if doc["access_token"] != "at-new" || doc["refresh_token"] != "rt-2" || doc["chatgpt_account_id"] != "acct_from_id_token" || doc["license_status"] != "ok" {
		t.Fatalf("unexpected persisted codex doc: %+v", doc)
	}
	if _, hasErr := doc["refresh_error"]; hasErr {
		t.Fatalf("expected refresh_error cleared")
	}
}

func TestGoogleQuotaGroupsRuntimeProxyClearAndUnhealthyUntilExpiry(t *testing.T) {
	dir := setupTempAccountsDir(t)
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "12345678-test."+"apps.googleusercontent.com")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "GOCSPX-"+"testsecretvalue123456")

	em := "ultra@example.com"
	doc := map[string]any{
		"email":            em,
		"provider":         "google_oauth",
		"license_status":   "verify_required",
		"unhealthy_source": "runtime_proxy",
		"unhealthy_at":     time.Now().Add(-5 * time.Minute).UTC().Format(time.RFC3339),
		"unhealthy_until":  time.Now().Add(20 * time.Minute).UTC().Format(time.RFC3339),
		"token": map[string]any{
			"access_token":  "expired-tok",
			"refresh_token": "refresh-tok",
			"expires_at":    time.Now().Add(time.Hour).UnixMilli(),
		},
	}
	b, _ := json.Marshal(doc)
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(em)+".json"), b, 0o600); err != nil {
		t.Fatal(err)
	}

	var lcaCalls atomic.Int32
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "oauth2.googleapis.com" {
				return &http.Response{
					StatusCode: 200,
					Body:       io.NopCloser(strings.NewReader(`{"access_token":"fresh-tok","expires_in":3600}`)),
				}, nil
			}
			switch r.URL.Path {
			case "/v1internal:loadCodeAssist":
				if lcaCalls.Add(1) == 1 {
					return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader(`{"error":{"code":401}}`))}, nil
				}
				return &http.Response{
					StatusCode: 200,
					Body:       io.NopCloser(strings.NewReader(`{"cloudaicompanionProject":"proj-ultra","paidTier":{"id":"g1-ultra-tier"}}`)),
				}, nil
			case "/v1internal:fetchAvailableModels":
				return &http.Response{
					StatusCode: 200,
					Body:       io.NopCloser(strings.NewReader(`{"models":{"gemini-3-pro-disabled":{"tagTitle":"Paid Pro"}}}`)),
				}, nil
			case "/v1internal:retrieveUserQuotaSummary":
				return &http.Response{
					StatusCode: 200,
					Body:       io.NopCloser(strings.NewReader(`{"quotaGroups":[{"displayName":"Gemini","buckets":[{"displayName":"5-Hour Limit","remainingFraction":0.6,"resetTime":"2026-12-20T00:00:00Z"}]}]}`)),
				}, nil
			default:
				return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader(`{}`))}, nil
			}
		}),
	}

	rec := GetCachedStore().ByID[em]
	if err := RefreshGoogleQuota(context.Background(), client, rec, true); err != nil {
		t.Fatalf("RefreshGoogleQuota failed: %v", err)
	}
	if lcaCalls.Load() != 2 {
		t.Fatalf("expected 401 token refresh retry on loadCodeAssist, got %d calls", lcaCalls.Load())
	}
	after := findSnapAccount(GetCachedStore().Snapshot.Accounts, em)
	if after == nil || after.TierType != "Ultra" || after.LicenseStatus != "ok" || after.UnhealthySource != "" {
		t.Fatalf("expected Ultra & cleared runtime_proxy health, got %+v", after)
	}
	if len(after.Quotas) != 1 || after.Quotas[0].Window != "5h" || after.Quotas[0].Percent != 60 {
		t.Fatalf("expected quotaGroups 5h bucket at 60%%, got %+v", after.Quotas)
	}

	// Verify expired UnhealthyUntil restores eligibility in IsAccountEligible & ReadDiskSnapshot.
	expiredAcc := Account{
		Email:          "expired@example.com",
		LicenseStatus:  "verify_required",
		UnhealthyUntil: time.Now().Add(-2 * time.Minute).UTC().Format(time.RFC3339),
		Quotas:         []QuotaBucket{{Family: "gemini", Window: "5h", Fraction: 0.5, Percent: 50}},
	}
	if !IsAccountEligible(expiredAcc) {
		t.Fatalf("expected IsAccountEligible=true when UnhealthyUntil has expired")
	}
	expJSON, _ := json.Marshal(expiredAcc)
	if err := os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(expiredAcc.Email)+".json"), expJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	diskSnap := ReadDiskSnapshot()
	diskAcc := findSnapAccount(diskSnap.Accounts, expiredAcc.Email)
	if diskAcc == nil || diskAcc.LicenseStatus != "ok" || diskAcc.UnhealthyUntil != "" {
		t.Fatalf("expected ReadDiskSnapshot to clear expired UnhealthyUntil, got %+v", diskAcc)
	}
}

func TestRefreshAccountTokenAuthAndCustomEndpointValidation(t *testing.T) {
	dir := setupTempAccountsDir(t)
	SetLocalDaemonActive(false)
	t.Setenv("AGY_SESSION_TOKEN", "secret-session-tok")
	_ = os.WriteFile(filepath.Join(dir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","license_status":"ok"}`), 0o600)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Agy-Session-Token") != "secret-session-tok" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"accounts":[{"email":"user1@example.com","license_status":"ok"}],"bindings":{"__shared_app_ide":true,"__active_app_account":"user1@example.com"},"active_default":"user1@example.com"}`))
	}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	t.Setenv("ANTIGRAVITY_ROUTER_PORT", u.Port())

	snap, err := RefreshAccount("user1@example.com", true)
	if err != nil || !snap.RouterOnline || snap.ActiveApp != "user1@example.com" || snap.ActiveIde != "user1@example.com" {
		t.Fatalf("unexpected RefreshAccount result: snap=%+v err=%v", snap, err)
	}

	// Missing/wrong session token -> must NOT report RouterOnline=true.
	t.Setenv("AGY_SESSION_TOKEN", "wrong-tok")
	snapBad, errBad := RefreshAccount("user1@example.com", true)
	if errBad == nil || snapBad.RouterOnline {
		t.Fatalf("expected unauthorized RefreshAccount failure with RouterOnline=false, got snap=%+v err=%v", snapBad, errBad)
	}

	// SSRF & traversal & short key_suffix masking in offline custom endpoints / providers.
	SetLocalDaemonActive(true)
	if _, err := SaveCustomEndpoint(context.Background(), CustomEndpointInput{
		Label:            "Metadata",
		APIURL:           "http://169.254.169.254/latest/meta-data",
		DiscoveredModels: []DiscoveredModel{{ID: "m1", Enabled: true}},
	}); err == nil {
		t.Fatalf("expected SSRF metadata URL rejected on offline SaveCustomEndpoint")
	}
	if err := DeleteCustomEndpoint("../../escape"); err == nil {
		t.Fatalf("expected path traversal ID rejected in DeleteCustomEndpoint")
	}
	shortAcc, err := SaveProviderAccount("openai_api_key", "Short Key", "1234", "https://api.example.org/v1", true)
	if err != nil || shortAcc.KeySuffix != "****" {
		t.Fatalf("expected masked **** key_suffix for <=4 char key, got %+v err=%v", shortAcc, err)
	}

	// Verify 24h window detection, exhausted/ok transition, and unchanged-header debounce.
	cid := "codex-hdr-user1-example.com"
	_ = os.WriteFile(filepath.Join(dir, sanitizeAccountFilename(cid)+".json"), []byte(`{"email":"`+cid+`","provider":"codex_oauth","license_status":"ok"}`), 0o600)
	hdr24 := http.Header{}
	hdr24.Set("x-codex-primary-used-percent", "100")
	hdr24.Set("x-codex-primary-window-minutes", "1440")
	UpdateCodexQuotasFromHeaders(cid, hdr24)
	cs1 := GetCachedStore()
	acc1 := findSnapAccount(cs1.Snapshot.Accounts, cid)
	if acc1 == nil || acc1.LicenseStatus != "exhausted" || len(acc1.Quotas) != 1 || acc1.Quotas[0].Label != "24-Hour Window" {
		t.Fatalf("expected exhausted 24-Hour Window bucket, got %+v", acc1)
	}
	// Identical repeat headers must NOT invalidate cache.
	UpdateCodexQuotasFromHeaders(cid, hdr24)
	cs2 := GetCachedStore()
	if cs2 != cs1 {
		t.Fatalf("expected identical repeat headers to skip disk write & InvalidateCache")
	}
	// Recovering quota restores license_status=ok.
	hdrOk := http.Header{}
	hdrOk.Set("x-codex-primary-used-percent", "20")
	hdrOk.Set("x-codex-primary-window-minutes", "1440")
	UpdateCodexQuotasFromHeaders(cid, hdrOk)
	acc2 := findSnapAccount(GetCachedStore().Snapshot.Accounts, cid)
	if acc2 == nil || acc2.LicenseStatus != "ok" || acc2.Quotas[0].Percent != 80 {
		t.Fatalf("expected recovered license_status=ok and 80%%, got %+v", acc2)
	}
}

func TestPassiveBinaryCLAndMultiPairOAuthDiscovery(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	// Mock binary that fails if executed, containing CL stamp and two undelimited .rodata OAuth pairs.
	binPath := filepath.Join(tmp, "mock_language_server")
	cid1 := "111111111111-alpha00001." + "apps.googleusercontent.com"
	cid2 := "222222222222-beta000002." + "apps.googleusercontent.com"
	sec1 := "GOCSPX-" + "AlphaSecret1234567890123456"  // 34 chars + delimiter
	sec2 := "GOCSPX-" + "BetaSecret123456789012345678" // 35 chars concatenated directly with next string in .rodata
	mockBytes := "#!/bin/sh\nexit 99\n" +
		"some_rodata\x00changelist 1099887766\x00" +
		cid1 + "\x00" + cid2 + "\x00" +
		sec1 + "\x00" + sec2 + "NEXT_RODATA_SYMBOL\x00"
	if err := os.WriteFile(binPath, []byte(mockBytes), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_LS_BINARY", binPath)

	if cl := detectLSChangelist(); cl != "1099887766" {
		t.Fatalf("expected passive CL 1099887766 without executing binary, got %q", cl)
	}
	ua := buildAuthenticUserAgent()
	if !strings.HasPrefix(ua, "antigravity/") || strings.Contains(ua, "/hub/") || !strings.Contains(ua, "cl=1099887766") {
		t.Fatalf("unexpected UA format: %q", ua)
	}

	// Reset env overrides so DiscoverGoogleOAuthCreds scans mock_language_server.
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "")
	creds := DiscoverGoogleOAuthCreds(cid2)
	if len(creds) < 4 {
		t.Fatalf("expected diagonal + cross-pairs for multi-pair binary, got %+v", creds)
	}
	if creds[0].ClientID != cid2 || creds[1].ClientID != cid2 {
		t.Fatalf("expected preferredClientID %q pairs prioritized first, got %+v", cid2, creds)
	}
	hasCanonical35 := false
	for _, c := range creds {
		if c.ClientID == cid2 && c.ClientSecret == sec2 {
			hasCanonical35 = true
		}
	}
	if !hasCanonical35 {
		t.Fatalf("expected canonical 35-char GOCSPX secret %q extracted cleanly from concatenated rodata, got %+v", sec2, creds)
	}
	if _, err := os.Stat(filepath.Join(accDir, "oauth_credentials.json")); err == nil {
		t.Fatalf("multi-pair binary scan must not persist unverified pair to oauth_credentials.json")
	}
}

func TestFiveClientIDPriorityAndVerifiedCredPersistence(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "")

	binPath := filepath.Join(tmp, "mock_ls_five_cids")
	cid0 := "30060185654-other0." + "apps.googleusercontent.com"
	cid1 := "884354919052-other1." + "apps.googleusercontent.com"
	cid2 := "914179992604-other2." + "apps.googleusercontent.com"
	cid3 := "1071006060591-consumer03." + "apps.googleusercontent.com"
	cid4 := "1098991175725-other4." + "apps.googleusercontent.com"
	sec0 := "GOCSPX-" + "WrongSecret000000000000000000"
	sec1 := "GOCSPX-" + "RightSecret111111111111111111"
	sec2 := "GOCSPX-" + "OtherSecret222222222222222222"
	sec3 := "GOCSPX-" + "OtherSecret333333333333333333"
	rawBin := cid0 + "\x00" + cid1 + "\x00" + cid2 + "\x00" + cid3 + "\x00" + cid4 + "\x00" +
		sec0 + "\x00" + sec1 + "\x00" + sec2 + "\x00" + sec3 + "\x00"
	if err := os.WriteFile(binPath, []byte(rawBin), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_LS_BINARY", binPath)

	creds := DiscoverGoogleOAuthCreds("")
	if len(creds) < 16 {
		t.Fatalf("expected all 5x4 combinations discovered, got %d", len(creds))
	}
	if !strings.HasPrefix(creds[0].ClientID, consumerGoogleClientIDPrefix) {
		t.Fatalf("expected consumer client_id prioritized first when preferredClientID empty, got %+v", creds[0])
	}

	// Verify RefreshGoogleTokenSingleflight persists verified pair (cid3 + sec1) after retry.
	rec := &RawAccountRecord{
		Email:        "persist@example.com",
		Provider:     "google_oauth",
		RefreshToken: redact.Secret("1//rt-valid"),
	}
	_ = os.WriteFile(filepath.Join(accDir, "persist@example.com.json"), []byte(`{"email":"persist@example.com","provider":"google_oauth"}`), 0o600)
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		b, _ := io.ReadAll(r.Body)
		q, _ := url.ParseQuery(string(b))
		if q.Get("client_id") == cid3 && q.Get("client_secret") == sec1 {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"access_token":"ya29.ok","expires_in":3600}`))}, nil
		}
		return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader(`{"error":"invalid_client"}`))}, nil
	})}
	tok, err := RefreshGoogleTokenSingleflight(context.Background(), client, rec, true)
	if err != nil || tok != "ya29.ok" {
		t.Fatalf("expected successful refresh with verified pair, got tok=%q err=%v", tok, err)
	}
	credRaw, err := os.ReadFile(filepath.Join(accDir, "oauth_credentials.json"))
	if err != nil {
		t.Fatalf("expected oauth_credentials.json persisted after verified refresh: %v", err)
	}
	if !strings.Contains(string(credRaw), cid3) || !strings.Contains(string(credRaw), sec1) {
		t.Fatalf("unexpected persisted oauth_credentials.json: %s", string(credRaw))
	}

	// Verify finishGoogleCallbackWithClient tries alternate secrets on invalid_client and persists winner.
	_ = os.Remove(filepath.Join(accDir, "oauth_credentials.json"))
	sess := &GoogleOAuthSession{
		expectedSt:     "st-ok",
		RedirectURI:    "http://127.0.0.1:12345/callback",
		cred:           GoogleOAuthCred{ClientID: cid3, ClientSecret: sec0},
		candidateCreds: []GoogleOAuthCred{{ClientID: cid3, ClientSecret: sec0}, {ClientID: cid3, ClientSecret: sec1}},
	}
	cbClient := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if strings.Contains(r.URL.String(), "userinfo") {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"email":"relogin@example.com"}`))}, nil
		}
		b, _ := io.ReadAll(r.Body)
		q, _ := url.ParseQuery(string(b))
		if q.Get("client_secret") == sec1 {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"access_token":"ya29.cb","refresh_token":"1//rt-cb","expires_in":3600}`))}, nil
		}
		return &http.Response{StatusCode: 401, Body: io.NopCloser(strings.NewReader(`{"error":"invalid_client"}`))}, nil
	})}
	if msg := finishGoogleCallbackWithClient(context.Background(), cbClient, sess, "auth-code-1", "st-ok"); msg != "" {
		t.Fatalf("expected callback secret fallback to succeed, got error %q", msg)
	}
	credRaw2, _ := os.ReadFile(filepath.Join(accDir, "oauth_credentials.json"))
	if !strings.Contains(string(credRaw2), sec1) {
		t.Fatalf("expected callback winner secret persisted, got %s", string(credRaw2))
	}
}

func TestRodataConcatenatedClientIDExtractionAndOAuthScope(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("HOME", tmp)
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_ID", "")
	t.Setenv("ANTIGRAVITY_GOOGLE_CLIENT_SECRET", "")

	cid0 := "30060185654-alpha001." + "apps.googleusercontent.com"
	cid1 := "884354919052-beta0002." + "apps.googleusercontent.com"
	cid2 := "1071006060591-cons0003." + "apps.googleusercontent.com"
	sec0 := "GOCSPX-" + "CleanSecretA0000000000000000"
	sec1 := "GOCSPX-" + "CleanSecretB1111111111111111"

	// Mimic v2.41.1 Go .rodata concatenation with lowercase words immediately preceding the digits.
	rawBin := "ontent at a time" + cid0 + "Skipping" +
		"the Go runtime" + cid1 + "Keyring" +
		"sn't divide it" + cid2 + "go panic" +
		sec0 + "NEXT" + sec1 + "\x00"
	binPath := filepath.Join(tmp, "mock_ls_concat")
	if err := os.WriteFile(binPath, []byte(rawBin), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_LS_BINARY", binPath)

	creds := DiscoverGoogleOAuthCreds("")
	if len(creds) < 6 {
		t.Fatalf("expected all 3 clean CIDs x 2 secrets extracted despite .rodata concatenation, got %+v", creds)
	}
	if creds[0].ClientID != cid2 {
		t.Fatalf("expected clean consumer CID %q prioritized first, got %q", cid2, creds[0].ClientID)
	}
	for _, c := range creds {
		if !reGoogleClientID.MatchString(c.ClientID) {
			t.Fatalf("unexpected dirty ClientID extracted: %q", c.ClientID)
		}
	}

	sess, err := StartGoogleOAuthSession(context.Background(), false)
	if err != nil {
		t.Fatalf("StartGoogleOAuthSession failed: %v", err)
	}
	t.Cleanup(func() {
		if sess != nil && sess.srv != nil {
			_ = sess.srv.Close()
		}
	})
	if !strings.Contains(sess.AuthURL, "https%3A%2F%2Fwww.googleapis.com%2Fauth%2Faicode") {
		t.Fatalf("expected https://www.googleapis.com/auth/aicode scope in AuthURL, got %s", sess.AuthURL)
	}
}
