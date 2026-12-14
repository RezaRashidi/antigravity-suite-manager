package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func TestStreamWatchdogLiveChunkFeeding(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	wd := startStreamWatchdog(ctx, cancel)
	defer wd.Stop()

	// Thinking/heartbeat keeps stream alive without setting gotToken
	wd.RecordActivity(false)
	if wd.gotToken.Load() {
		t.Fatal("expected gotToken=false after pure thinking/heartbeat activity")
	}

	// Text/tool output sets gotToken=true and advances lastActivity
	before := wd.lastActivity.Load()
	time.Sleep(5 * time.Millisecond)
	wd.RecordActivity(true)
	if !wd.gotToken.Load() {
		t.Fatal("expected gotToken=true after text/tool output activity")
	}
	if wd.lastActivity.Load() < before {
		t.Fatal("expected lastActivity updated on RecordActivity(true)")
	}
	if wd.Reason() != "" {
		t.Fatalf("expected no abort reason on active stream, got %q", wd.Reason())
	}
}

func TestDevUIRejectsBinOverrideWithoutAdminToken(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	srv := NewDaemonServer(DaemonOptions{SessionToken: "test-token-1234567890abcdef1234567890"})
	h := srv.Handler()

	// Unauthenticated LocalLS request with ?bin= must be rejected with 403
	req := httptest.NewRequest(http.MethodGet, "/devui/index.html?bin=/etc/passwd", nil)
	req.Host = "127.0.0.1:41998"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for unauthenticated ?bin= override, got %d (%s)", rec.Code, rec.Body.String())
	}

	// ScopeChatGuest must reject non-loopback Host header
	guestReq := httptest.NewRequest(http.MethodGet, "/s/demo-token", nil)
	guestReq.Host = "evil.example.org"
	guestRec := httptest.NewRecorder()
	h.ServeHTTP(guestRec, guestReq)
	if guestRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback Host on ScopeChatGuest, got %d", guestRec.Code)
	}
}

func TestCatalogProtoRejectsUserinfoSSRF(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	srv := NewDaemonServer(DaemonOptions{SessionToken: "test-token-1234567890abcdef1234567890"})
	h := srv.Handler()

	for _, badTarget := range []string{
		"http://user:pass@127.0.0.1:8080/models",
		"http://evil.example.org:8080/models",
		"ftp://127.0.0.1:21/models",
		"http://127.0.0.1/models",
	} {
		req := httptest.NewRequest(http.MethodPost, "/GetAvailableModels", bytes.NewReader([]byte{0x01}))
		req.Host = "127.0.0.1:41998"
		req.Header.Set("X-Antigravity-LS-URL", badTarget)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid LS target %q, got %d (%s)", badTarget, rec.Code, rec.Body.String())
		}
	}
}

func TestInChatCommandLastUserTurnAndGuestSwitchGuard(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", dir)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(dir, "cfg"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	_ = os.WriteFile(filepath.Join(dir, "user1@example.com.json"), []byte(`{"email":"user1@example.com","provider":"google_oauth","active":true}`), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "user2@example.com.json"), []byte(`{"email":"user2@example.com","provider":"google_oauth"}`), 0o600)
	accounts.InvalidateCache()
	store := accounts.GetCachedStore()

	srv := NewDaemonServer(DaemonOptions{SessionToken: "test-token-1234567890abcdef1234567890"})

	// 1. Old turn had /accounts, latest user turn is normal text -> MUST NOT intercept
	bodyNormal := map[string]any{
		"contents": []any{
			map[string]any{"role": "user", "parts": []any{map[string]any{"text": "/accounts"}}},
			map[string]any{"role": "model", "parts": []any{map[string]any{"text": "listing"}}},
			map[string]any{"role": "user", "parts": []any{map[string]any{"text": "explain Go maps"}}},
		},
	}
	req1 := httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent", nil)
	rec1 := httptest.NewRecorder()
	if srv.tryInterceptInChatCommand(rec1, req1, bodyNormal, "cid-1", store) {
		t.Fatal("expected normal latest user turn NOT to re-trigger historical /accounts command")
	}

	// 2. Remote guest session trying /switch 2 -> intercepted with disabled error, active account unchanged
	bodySwitch := map[string]any{
		"contents": []any{
			map[string]any{"role": "user", "parts": []any{map[string]any{"text": "hello"}}},
			map[string]any{"role": "user", "parts": []any{map[string]any{"text": "/switch 2"}}},
		},
	}
	req2 := httptest.NewRequest(http.MethodPost, "/v1internal:streamGenerateContent", nil)
	req2.Header.Set("X-Agy-Remote-Gateway", "1")
	rec2 := httptest.NewRecorder()
	if !srv.tryInterceptInChatCommand(rec2, req2, bodySwitch, "cid-guest", store) {
		t.Fatal("expected /switch on latest turn to be intercepted")
	}
	if !strings.Contains(rec2.Body.String(), "disabled") {
		t.Fatalf("expected guest /switch rejection message, got %s", rec2.Body.String())
	}
}

func TestCoerceProtobufSchemaCopyOnWriteAndNumericEnum(t *testing.T) {
	orig := map[string]any{
		"type": 0,
		"enum": []any{1, 2, 3},
		"not":  map[string]any{"type": 6},
	}
	out := CoerceProtobufSchemaTypes(orig).(map[string]any)
	if _, hasType := out["type"]; hasType {
		t.Fatalf("expected unspecified type with numeric enum not forced to string, got %v", out["type"])
	}
	if notMap, ok := out["not"].(map[string]any); !ok || notMap["type"] != "object" {
		t.Fatalf("expected nested 'not' schema coerced to object, got %#v", out["not"])
	}
	if orig["type"] != 0 {
		t.Fatalf("expected CoerceProtobufSchemaTypes not to mutate caller map, got %v", orig["type"])
	}
}

type staticFailAdapter struct {
	id   string
	code int
}

func (a *staticFailAdapter) ID() string { return a.id }
func (a *staticFailAdapter) ClassifyError(status int, body []byte) ErrorDecision {
	return classifyHTTPStatus(status, body)
}
func (a *staticFailAdapter) FetchCatalog(context.Context, AccountRef) ([]ModelSpec, error) {
	return nil, nil
}
func (a *staticFailAdapter) StreamGenerate(context.Context, AccountRef, GenerateRequest, EventSink) (UsageStats, error) {
	return UsageStats{}, &UpstreamHTTPError{Decision: classifyHTTPStatus(a.code, []byte("bad request"))}
}

func TestRouterPoolStopsOnNonRetryableError(t *testing.T) {
	called := 0
	pool := NewRouterPool(&staticFailAdapter{id: "openai", code: 400})
	a1 := AccountRef{ID: "a1@example.com", Provider: "openai"}
	a2 := AccountRef{ID: "a2@example.com", Provider: "openai"}
	_, _, err := pool.ExecuteStream(context.Background(), a1, []AccountRef{a1, a2}, GenerateRequest{Model: "gpt-5.4"}, func(StreamChunk) error {
		called++
		return nil
	})
	if err == nil || called != 0 {
		t.Fatalf("expected non-retryable 400 error returned immediately without emit, err=%v called=%d", err, called)
	}
	if !pool.IsHealthy("a2@example.com") {
		t.Fatal("expected backup account untouched when primary failed non-retryably")
	}
	raw, _ := json.Marshal(err.Error())
	if !strings.Contains(string(raw), "400") {
		t.Fatalf("expected 400 in error, got %s", raw)
	}
}
