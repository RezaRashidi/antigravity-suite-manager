package gateway

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/errlog"
)

func TestCorrelationHeaderPropagationAcrossErrorPaths(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	logDir := t.TempDir()
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", logDir)
	errlog.ResetDedupForTest()

	d := NewDaemonServer(DaemonOptions{SessionToken: "test-tok"})
	h := d.buildGinHandler()

	// 1. Unauthorized LocalAdmin request with X-Agy-Test-Corr logs security_block with same corrId.
	reqSec := httptest.NewRequest(http.MethodGet, "/api/turbo/state", nil)
	reqSec.Host = "127.0.0.1:41999"
	reqSec.Header.Set("X-Agy-Test-Corr", "CORR-SEC-101")
	recSec := httptest.NewRecorder()
	h.ServeHTTP(recSec, reqSec)

	if recSec.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", recSec.Code)
	}
	if got := recSec.Header().Get("X-Antigravity-Corr-Id"); got != "CORR-SEC-101" {
		t.Fatalf("expected X-Antigravity-Corr-Id=CORR-SEC-101, got %q", got)
	}

	// 2. Patch error propagates corrId to patch_error record.
	reqPatch := httptest.NewRequest(http.MethodPost, "/api/turbo/patch-single", bytes.NewBufferString(`{"target":"app","patchId":"unknown","action":"apply"}`))
	reqPatch.Host = "127.0.0.1:41999"
	reqPatch.Header.Set("X-Agy-Session-Token", "test-tok")
	reqPatch.Header.Set("X-Agy-Test-Corr", "CORR-PATCH-202")
	recPatch := httptest.NewRecorder()
	h.ServeHTTP(recPatch, reqPatch)

	if recPatch.Header().Get("X-Antigravity-Corr-Id") != "CORR-PATCH-202" {
		t.Fatalf("missing response X-Antigravity-Corr-Id header on patch request: %q", recPatch.Header().Get("X-Antigravity-Corr-Id"))
	}

	secMatches := errlog.ReadRecentFiltered(errlog.QueryOptions{
		Dir:    logDir,
		CorrID: "CORR-SEC-101",
		Limit:  10,
	})
	if len(secMatches) != 1 || secMatches[0].Category != "security_block" {
		t.Fatalf("expected 1 correlated security_block record, got %+v", secMatches)
	}

	patchMatches := errlog.ReadRecentFiltered(errlog.QueryOptions{
		Dir:      logDir,
		CorrID:   "CORR-PATCH-202",
		Category: "patch_error",
		Limit:    10,
	})
	if len(patchMatches) != 1 || !strings.Contains(patchMatches[0].Reason, "unknown:apply") {
		t.Fatalf("expected 1 correlated patch_error record, got %+v", patchMatches)
	}

	// 3. Diagnostics bundle HTTP endpoint generates zip inside TempDir without PII.
	bundleOut := t.TempDir() + "/diag-api.zip"
	reqDiag := httptest.NewRequest(http.MethodPost, "/api/turbo/diagnostics-bundle", bytes.NewBufferString(`{"outPath":"`+bundleOut+`"}`))
	reqDiag.Host = "127.0.0.1:41999"
	reqDiag.Header.Set("X-Agy-Session-Token", "test-tok")
	recDiag := httptest.NewRecorder()
	h.ServeHTTP(recDiag, reqDiag)
	if recDiag.Code != http.StatusOK || !strings.Contains(recDiag.Body.String(), `"ok":true`) {
		t.Fatalf("diagnostics-bundle endpoint failed: code=%d body=%s", recDiag.Code, recDiag.Body.String())
	}
}

func TestSSEErrorScannerAndGatewayLogging(t *testing.T) {
	t.Setenv("ANTIGRAVITY_TEST", "1")
	tmp := t.TempDir()
	logDir := filepath.Join(tmp, "logs")
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	accDir := filepath.Join(cfgDir, "accounts")
	_ = os.MkdirAll(accDir, 0o700)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	t.Setenv("ANTIGRAVITY_ACCOUNTS_DIR", accDir)
	t.Setenv("ANTIGRAVITY_ERROR_LOG_DIR", logDir)
	errlog.ResetDedupForTest()

	// 1. Unit test: normal candidate text containing "error" must NOT trigger false positive.
	var okScan sseErrorScanner
	okScan.Feed([]byte("data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"{\\\"error\\\":400}\"}]}}]}}\n\n"), true)
	okScan.Flush(true)
	if okScan.Error() != nil {
		t.Fatalf("expected no error on candidate text containing error string, got %+v", okScan.Error())
	}

	// 2. Unit test: split SSE error line across Feed + Flush boundaries is parsed cleanly.
	var splitScan sseErrorScanner
	splitScan.Feed([]byte("data: {\"error\":{\"code\":400,\"message\":\"Request "), true)
	splitScan.Feed([]byte("contains an invalid argument.\",\"status\":\"INVALID_ARGUMENT\"}}"), true)
	splitScan.Flush(true)
	if got := splitScan.Error(); got == nil || got.Code != 400 || got.Status != "INVALID_ARGUMENT" {
		t.Fatalf("expected parsed split SSE error 400 INVALID_ARGUMENT, got %+v", got)
	}

	// 3. E2E DaemonServer HTTP 200 SSE stream ending with {"error":{"code":400,...}} logs sse_error and keeps unhealthy state.
	_ = os.WriteFile(filepath.Join(accDir, "sseuser@example.com.json"), []byte(`{"email":"sseuser@example.com","provider":"google_oauth","tier":"Paid Pro","unhealthy_reason":"transient","token":{"access_token":"ya29.sseuser","refresh_token":"1//r"}}`), 0o600)
	accounts.InvalidateCache()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"partial\"}]}}],\"usageMetadata\":{\"promptTokenCount\":120,\"candidatesTokenCount\":15}}}\n\n")
		_, _ = io.WriteString(w, "data: {\"error\":{\"code\":400,\"message\":\"Request contains an invalid argument.\",\"status\":\"INVALID_ARGUMENT\"}}\n\n")
	}))
	defer upstream.Close()

	d := NewDaemonServer(DaemonOptions{
		SessionToken:   "tok-sse-err-test-0123456789abcdef0123456789abcdef",
		HTTPClient:     upstream.Client(),
		UpstreamOrigin: upstream.URL,
	})
	ts := httptest.NewServer(d.Handler())
	defer ts.Close()

	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1internal:streamGenerateContent?alt=sse", strings.NewReader(`{"model":"gemini-4-hydrogen-high","cascadeId":"cas-sse-400","request":{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Agy-Test-Corr", "CORR-SSE-400")
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(res.Body)
	_ = res.Body.Close()

	matches := errlog.ReadRecentFiltered(errlog.QueryOptions{
		Dir:      logDir,
		CorrID:   "CORR-SSE-400",
		Category: "sse_error",
		Limit:    10,
	})
	if len(matches) != 1 || matches[0].StatusCode != 400 || matches[0].Reason != "INVALID_ARGUMENT" || matches[0].CascadeID != "cas-sse-400" {
		t.Fatalf("expected 1 logged sse_error record with code=400 INVALID_ARGUMENT, got %+v", matches)
	}
	rawAcc, _ := os.ReadFile(filepath.Join(accDir, "sseuser@example.com.json"))
	if !strings.Contains(string(rawAcc), `"unhealthy_reason"`) {
		t.Fatalf("expected sse_error stream not to clear unhealthy_reason, got %s", rawAcc)
	}
}
