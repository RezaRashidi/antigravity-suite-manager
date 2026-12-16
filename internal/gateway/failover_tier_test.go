package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/sharegw"
)

func TestOrderedCandidates_PaidProBeforeFree(t *testing.T) {
	pool := NewRouterPool()
	primary := AccountRef{ID: "primary-pro@example.com", Email: "primary-pro@example.com", Provider: "google_oauth", TierRank: 2, SwitchScore: 450}
	freeEarlier := AccountRef{ID: "a-free@example.com", Email: "a-free@example.com", Provider: "google_oauth", TierRank: 0, SwitchScore: 299}
	proLater := AccountRef{ID: "z-pro@example.com", Email: "z-pro@example.com", Provider: "google_oauth", TierRank: 2, SwitchScore: 480}
	ultraLater := AccountRef{ID: "m-ultra@example.com", Email: "m-ultra@example.com", Provider: "google_oauth", TierRank: 3, SwitchScore: 490}

	ordered := pool.OrderedCandidates(primary, []AccountRef{primary, freeEarlier, proLater, ultraLater})
	if len(ordered) != 4 {
		t.Fatalf("expected 4 candidates, got %d", len(ordered))
	}
	if ordered[1].Email != "m-ultra@example.com" || ordered[2].Email != "z-pro@example.com" || ordered[3].Email != "a-free@example.com" {
		t.Fatalf("unexpected tier failover order: %+v", []string{ordered[0].Email, ordered[1].Email, ordered[2].Email, ordered[3].Email})
	}
}

func TestShouldRebindAfterFailover(t *testing.T) {
	err503 := &UpstreamHTTPError{Decision: ErrorDecision{StatusCode: http.StatusServiceUnavailable, Retryable: true}}
	if shouldRebindAfterFailover(err503) {
		t.Fatalf("expected transient 503 failover NOT to permanently rebind chat")
	}
	err429 := &UpstreamHTTPError{Decision: ErrorDecision{StatusCode: http.StatusTooManyRequests, QuotaExhausted: true, Retryable: true}}
	if !shouldRebindAfterFailover(err429) {
		t.Fatalf("expected 429 quota exhaustion to allow rebinding chat")
	}
	if !shouldRebindAfterFailover(errors.New("generic failure")) {
		t.Fatalf("expected non-5xx generic error to preserve normal rebind behavior")
	}
}

func TestForwardGoogleRaw_Transient503RetriesSameAccountFirst(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	acct1JSON := `{"email":"user1@example.com","provider":"google_oauth","access_token":"tok1","refresh_token":"ref1","expiry_timestamp":4102444800,"tier":"Paid Pro","tier_id":"g1-pro-tier","license_status":"ok"}`
	acct2JSON := `{"email":"user2@example.com","provider":"google_oauth","access_token":"tok2","refresh_token":"ref2","expiry_timestamp":4102444800,"tier":"Free","tier_id":"free-tier","license_status":"ok"}`
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(acct1JSON), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "user2@example.com.json"), []byte(acct2JSON), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"__active_account":"user1@example.com"}`), 0o600)
	accounts.InvalidateCache()

	var tries atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		n := tries.Add(1)
		if auth != "Bearer tok1" {
			t.Errorf("unexpected failover to secondary token %q on transient 503", auth)
			http.Error(w, "unexpected failover", http.StatusInternalServerError)
			return
		}
		if n == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":503,"message":"No capacity available for model on the server"}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]}}]}}`))
	}))
	defer srv.Close()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: srv.URL})
	d.upstreamClient = srv.Client()

	start := time.Now()
	rr := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:generateContent", "", map[string]any{
		"model":   "gemini-4-hydrogen-high",
		"request": map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "hi"}}}}},
	}, nil)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok"`) {
		t.Fatalf("expected 200 OK after same-account 503 retry in %v, got code=%d body=%s", time.Since(start), rr.Code, rr.Body.String())
	}
	if tries.Load() != 2 {
		t.Fatalf("expected exactly 2 upstream tries on primary account, got %d", tries.Load())
	}
	rawAcc1, _ := os.ReadFile(filepath.Join(accDir, "user1@example.com.json"))
	if strings.Contains(string(rawAcc1), "unhealthy_until") {
		t.Fatalf("expected transient 503 NOT to persist unhealthy_until on disk: %s", string(rawAcc1))
	}
}

func TestShouldRebindTierSafe_ProtectsPaidFromFreeDowngrade(t *testing.T) {
	err429 := &UpstreamHTTPError{Decision: ErrorDecision{StatusCode: http.StatusTooManyRequests, QuotaExhausted: true, Retryable: true}}
	if shouldRebindTierSafe(err429, 2, 0) {
		t.Fatalf("429 failover from Paid (2) to Free (0) must NOT rebind chat permanently")
	}
	if !shouldRebindTierSafe(err429, 2, 2) {
		t.Fatalf("429 failover from Paid (2) to Paid (2) should allow rebind")
	}
	err503 := &UpstreamHTTPError{Decision: ErrorDecision{StatusCode: http.StatusServiceUnavailable, Retryable: true}}
	if shouldRebindTierSafe(err503, 2, 2) {
		t.Fatalf("503 failover must NOT rebind chat")
	}
}

func TestOrderedCandidatesForModel_FiltersUnsupportedAndRanksQuota(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	_ = os.WriteFile(filepath.Join(accDir, "primary-pro@example.com.json"), []byte(`{"email":"primary-pro@example.com","provider":"google_oauth","tier":"Paid Pro","tier_id":"g1-pro-tier","tier_type":"Paid Pro","license_status":"ok","quotas":[{"family":"gemini","window":"weekly","percent":10,"fraction":0.1}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "zero-pro@example.com.json"), []byte(`{"email":"zero-pro@example.com","provider":"google_oauth","tier":"Paid Pro","tier_id":"g1-pro-tier","tier_type":"Paid Pro","license_status":"ok","quotas":[{"family":"claude","window":"weekly","percent":0,"fraction":0},{"family":"claude","window":"5h","percent":98,"fraction":0.98}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "rich-pro@example.com.json"), []byte(`{"email":"rich-pro@example.com","provider":"google_oauth","tier":"Paid Pro","tier_id":"g1-pro-tier","tier_type":"Paid Pro","license_status":"ok","quotas":[{"family":"claude","window":"weekly","percent":80,"fraction":0.8}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "free@example.com.json"), []byte(`{"email":"free@example.com","provider":"google_oauth","tier":"Free","tier_id":"free-tier","tier_type":"Free","license_status":"ok","available_model_ids":["gemini-3.8-flash"],"quotas":[{"family":"gemini","window":"weekly","percent":100,"fraction":1.0}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"__active_account":"primary-pro@example.com"}`), 0o600)
	accounts.InvalidateCache()

	store := accounts.GetCachedStore()
	d := NewDaemonServer(DaemonOptions{})
	cands := d.orderedAccountCandidatesForModel(store, store.ByID["primary-pro@example.com"], "claude-opus-5-5-high")
	for _, c := range cands {
		if c.Email == "free@example.com" {
			t.Fatalf("expected free@example.com without claude-opus-5-5-high to be excluded from failover")
		}
	}
	if len(cands) < 3 || cands[1].Email != "rich-pro@example.com" {
		t.Fatalf("expected rich-pro@example.com before zero-pro@example.com, got %+v", cands)
	}
}

func TestCatalogMerge_RetainsCodexCustomAndPaidGoogleAcrossSwitches(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", filepath.Join(tmp, "accounts"))
	_ = os.MkdirAll(filepath.Join(tmp, "accounts"), 0o700)

	saveCachedGoogleCatalog([]byte(`{"models":{"gemini-4-carbon-high":{"displayName":"Gemini 4 Carbon (High)","model":"MODEL_PLACEHOLDER_M427","recommended":true}}}`))

	paidRec := &accounts.RawAccountRecord{Email: "paid@example.com", Provider: "google_oauth", RawDoc: map[string]any{"tier_id": "g1-pro-tier"}}
	freeRec := &accounts.RawAccountRecord{Email: "free@example.com", Provider: "google_oauth", RawDoc: map[string]any{"tier_id": "free-tier"}}
	codexRec := &accounts.RawAccountRecord{Email: "codex@example.com", Provider: "codex_oauth", RawDoc: map[string]any{"available_models": []any{"gpt-6.3-astra", "gpt-6.2-sol"}}}
	custA := &accounts.RawAccountRecord{Email: "custom-alpha@example.com", Provider: "custom_endpoint", RawDoc: map[string]any{"available_models": []any{"alpha-1"}}}
	custB := &accounts.RawAccountRecord{Email: "custom-beta@example.com", Provider: "custom_endpoint", RawDoc: map[string]any{"available_models": []any{"beta-1"}}}
	cs := &accounts.CachedStore{Ordered: []*accounts.RawAccountRecord{paidRec, freeRec, codexRec, custA, custB}}

	// Switching to custom-beta must still keep Codex M1455, custom-alpha M1250, and Google M427.
	mergedRaw := MergeCloudCodeCatalogJSONForAccount([]byte(`{"models":{"gemini-3-flash":{"displayName":"G3","model":"MODEL_PLACEHOLDER_M18"}}}`), cs, custB)
	s := string(mergedRaw)
	for _, want := range []string{"MODEL_PLACEHOLDER_M1455", "MODEL_PLACEHOLDER_M1250", "MODEL_PLACEHOLDER_M1251", "custom-alpha-1", "custom-beta-1"} {
		if !strings.Contains(s, want) {
			t.Fatalf("merged catalog under custom-beta missing %q: %s", want, s)
		}
	}
	if modID, _ := ResolveRequestedModelForAccountWithStore("MODEL_PLACEHOLDER_M1251", custB, cs); modID != "beta-1" {
		t.Fatalf("expected M1251 -> beta-1 for custB, got %q", modID)
	}

	// Free Google fetchAvailableModels must retain Paid Carbon + Codex + Custom-A + Custom-B.
	freeMerged := string(MergeCloudCodeCatalogJSONForAccount([]byte(`{"models":{"gemini-3-flash":{"displayName":"G3","model":"MODEL_PLACEHOLDER_M18"},"gemini-4-carbon-disabled":{"disabled":true}}}`), cs, freeRec))
	for _, want := range []string{"gemini-4-carbon-high", "MODEL_PLACEHOLDER_M1455", "MODEL_PLACEHOLDER_M1250", "MODEL_PLACEHOLDER_M1251"} {
		if !strings.Contains(freeMerged, want) {
			t.Fatalf("free merged catalog lost %q: %s", want, freeMerged)
		}
	}
}

func TestStreamTailAndOutcome(t *testing.T) {
	var tail streamTail
	c1 := []byte(`data: {"candidates":[{"content":{"parts":[{"text":"hi","thou`)
	c2 := []byte(`ght":true}]}}]}`)
	prev := tail.window()
	tail.push(c1)
	if !markerStraddles(prev, c1, sseThoughtTrue) == false {
		t.Fatalf("c1 alone should not straddle")
	}
	prev = tail.window()
	tail.push(c2)
	if !markerStraddles(prev, c2, sseThoughtTrue) {
		t.Fatalf("expected straddling thought marker across c1|c2 boundary")
	}
	c3 := []byte(`data: {"candidates":[{"content":{"parts":[{"text":"answer"}]}}]}`)
	prev = tail.window()
	tail.push(c3)
	if markerStraddles(prev, c3, sseThoughtTrue) {
		t.Fatalf("stale thought marker wholly inside previous chunk must not trigger c3")
	}
	if rsn, served := streamOutcome(nil, errors.New("rst"), ""); rsn == "" || served {
		t.Fatalf("expected readErr to set reason and served=false, got %q %v", rsn, served)
	}
}

func TestBackgroundUtilityAnd429CapAndFreeLicenseGuard(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	_ = os.WriteFile(filepath.Join(accDir, "paid@example.com.json"), []byte(`{"email":"paid@example.com","provider":"google_oauth","access_token":"tokp","refresh_token":"refp","expiry_timestamp":4102444800,"tier":"Paid Pro","tier_id":"g1-pro-tier","tier_type":"Paid Pro","license_status":"ok","quotas":[{"family":"gemini","window":"weekly","percent":65,"fraction":0.65}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "free@example.com.json"), []byte(`{"email":"free@example.com","provider":"google_oauth","access_token":"tokf","refresh_token":"reff","expiry_timestamp":4102444800,"tier":"Free","tier_id":"free-tier","tier_type":"Free","license_status":"ok"}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"__active_account":"paid@example.com","cid-keep":{"cascade_id":"cid-keep","email":"paid@example.com","model":"gemini-4-hydrogen-high"}}`), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "router_policy.json"), []byte(`{"failoverPolicy":"manual","backgroundModelRouting":{"mode":"google","modelId":"gemini-3.5-flash-lite","accountId":"free@example.com"}}`), 0o600)
	accounts.InvalidateCache()

	var paidTries atomic.Int32
	var free403 atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if auth == "Bearer tokf" && strings.Contains(r.URL.Path, "generateContent") && free403.Load() {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":403,"message":"You do not have a valid license of this product."}}`))
			return
		}
		if auth == "Bearer tokp" {
			n := paidTries.Add(1)
			if n <= 2 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":503,"message":"No capacity available"}}`))
				return
			}
			w.WriteHeader(http.StatusTooManyRequests)
			reset := time.Now().Add(5 * time.Hour).UTC().Format(time.RFC3339)
			_, _ = w.Write([]byte(`{"error":{"code":429,"message":"Individual quota reached","details":[{"metadata":{"quotaResetTimeStamp":"` + reset + `"}}]}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"response":{"candidates":[{"content":{"parts":[{"text":"bg ok"}]}}]}}`))
	}))
	defer srv.Close()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: srv.URL})
	d.upstreamClient = srv.Client()

	// 1. Background flash-lite utility turn must NOT clobber cid-keep's binding.
	rrBg := doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:streamGenerateContent", "", map[string]any{
		"cascadeId": "cid-keep",
		"model":     "gemini-3.5-flash-lite",
		"request":   map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "title"}}}}},
	}, nil)
	if rrBg.Code != http.StatusOK {
		t.Fatalf("expected 200 on background turn, got %d body=%s", rrBg.Code, rrBg.Body.String())
	}
	rawBind, _ := os.ReadFile(filepath.Join(accDir, "bindings.json"))
	if !strings.Contains(string(rawBind), `"paid@example.com"`) || !strings.Contains(string(rawBind), `"gemini-4-hydrogen-high"`) {
		t.Fatalf("background turn clobbered cid-keep binding: %s", string(rawBind))
	}

	// 2. Two 503s followed by 429 on paid@example.com with 5h reset must cap cooldown <= 3m on disk.
	_ = doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:generateContent", "", map[string]any{
		"cascadeId": "cid-keep",
		"model":     "gemini-4-hydrogen-high",
		"request":   map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "go"}}}}},
	}, nil)
	if paidTries.Load() != 3 {
		t.Fatalf("expected 2 503 retries before 429 attempt (total 3), got %d", paidTries.Load())
	}
	accounts.InvalidateCache()
	snap := accounts.LoadSnapshot()
	for _, a := range snap.Accounts {
		if a.Email == "paid@example.com" && a.RateLimitError != nil {
			rem := time.Until(time.UnixMilli(a.RateLimitError.ExpiresAtMs))
			if rem > 3*time.Minute {
				t.Fatalf("expected 429 cooldown capped <= 3m for quota-bearing account, got %v", rem)
			}
		}
	}

	// 3. Free account 403 no_license on Paid model must NOT mark free@example.com unhealthy on disk.
	free403.Store(true)
	_ = accounts.SetActive("free@example.com")
	accounts.InvalidateCache()
	_ = doDaemonReq(t, d.Handler(), http.MethodPost, "/v1internal:generateContent", "", map[string]any{
		"model":   "gemini-4-hydrogen-high",
		"request": map[string]any{"contents": []any{map[string]any{"role": "user", "parts": []any{map[string]any{"text": "hi"}}}}},
	}, nil)
	rawFree, _ := os.ReadFile(filepath.Join(accDir, "free@example.com.json"))
	if strings.Contains(string(rawFree), `"no_license"`) {
		t.Fatalf("free account must NOT be blacklisted with no_license for Paid model 403: %s", string(rawFree))
	}
}

func TestShouldRebindTierSafe_RejectsCanceledAndDeadlineExceeded(t *testing.T) {
	if shouldRebindTierSafe(context.Canceled, 2, 2) {
		t.Fatalf("context.Canceled must NEVER rebind chat")
	}
	if shouldRebindTierSafe(context.DeadlineExceeded, 2, 2) {
		t.Fatalf("context.DeadlineExceeded must NOT rebind chat")
	}
}

func TestClientCancelDoesNotCooldownOrFailover(t *testing.T) {
	tmp := t.TempDir()
	accDir := filepath.Join(tmp, "accounts")
	if err := os.MkdirAll(accDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANTIGRAVITY_TEST", "1")
	t.Setenv("HOME", tmp)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)

	acct1JSON := `{"email":"user1@example.com","provider":"google_oauth","access_token":"tok1","refresh_token":"ref1","expiry_timestamp":4102444800,"tier":"Paid Pro","tier_id":"g1-pro-tier","license_status":"ok"}`
	acct2JSON := `{"email":"user2@example.com","provider":"google_oauth","access_token":"tok2","refresh_token":"ref2","expiry_timestamp":4102444800,"tier":"Paid Pro","tier_id":"g1-pro-tier","license_status":"ok"}`
	_ = os.WriteFile(filepath.Join(accDir, "user1@example.com.json"), []byte(acct1JSON), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "user2@example.com.json"), []byte(acct2JSON), 0o600)
	_ = os.WriteFile(filepath.Join(accDir, "bindings.json"), []byte(`{"__active_account":"user1@example.com","cid-user-cancel":{"account":"user1@example.com","model":"gemini-4-hydrogen-high"}}`), 0o600)
	accounts.InvalidateCache()

	var tries atomic.Int32
	started := make(chan struct{})
	stopMock := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tries.Add(1)
		if r.Header.Get("Authorization") != "Bearer tok1" {
			t.Errorf("unexpected failover attempt with %q after client cancel", r.Header.Get("Authorization"))
		}
		select {
		case <-started:
		default:
			close(started)
		}
		select {
		case <-r.Context().Done():
		case <-stopMock:
		}
	}))
	defer func() {
		close(stopMock)
		srv.CloseClientConnections()
		srv.Close()
	}()

	d := NewDaemonServer(DaemonOptions{UpstreamOrigin: srv.URL})
	d.upstreamClient = srv.Client()
	handlerDone := make(chan struct{})
	innerH := d.Handler()
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(handlerDone)
		innerH.ServeHTTP(w, r)
	}))
	defer func() {
		httpSrv.CloseClientConnections()
		httpSrv.Close()
	}()

	reqCtx, cancel := context.WithCancel(context.Background())
	body := strings.NewReader(`{"cascadeId":"cid-user-cancel","model":"gemini-4-hydrogen-high","request":{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}}`)
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, httpSrv.URL+"/v1internal:streamGenerateContent", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")

	doneCh := make(chan error, 1)
	go func() {
		resp, err := httpSrv.Client().Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		doneCh <- err
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for upstream attempt")
	}
	cancel()
	select {
	case <-doneCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for canceled HTTP request to unwind")
	}
	select {
	case <-handlerDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for daemon handler to finish recording cancel")
	}

	if tries.Load() != 1 {
		t.Fatalf("expected exactly 1 upstream try on manual client cancel (no failover), got %d", tries.Load())
	}
	rawAcc1, _ := os.ReadFile(filepath.Join(accDir, "user1@example.com.json"))
	if strings.Contains(string(rawAcc1), "unhealthy_until") || strings.Contains(string(rawAcc1), "rate_limit_error") {
		t.Fatalf("client cancel must NOT mark account unhealthy or cooled down: %s", string(rawAcc1))
	}
	rawBind, _ := os.ReadFile(filepath.Join(accDir, "bindings.json"))
	if !strings.Contains(string(rawBind), `"user1@example.com"`) {
		t.Fatalf("client cancel unexpectedly rebound conversation: %s", string(rawBind))
	}
	if !sharegw.IsCascadeUserCanceled("cid-user-cancel", 5*time.Second) {
		t.Fatalf("expected cid-user-cancel to be recorded as user-canceled")
	}
}
