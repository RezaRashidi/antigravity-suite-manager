package gateway

import (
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
