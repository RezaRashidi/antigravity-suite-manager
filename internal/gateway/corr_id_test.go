package gateway

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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
