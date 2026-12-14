package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func TestHandleUsagePricingGetAndPostOverrides(t *testing.T) {
	t.Cleanup(func() {
		_ = usage.DeleteModelPriceOverride("gw-test-model")
		_ = usage.SavePricingFallbackSettings(nil, nil, nil, true)
	})
	d := &DaemonServer{}

	reqGet := httptest.NewRequest(http.MethodGet, "/api/usage/pricing", nil)
	rrGet := httptest.NewRecorder()
	d.handleUsagePricing(rrGet, reqGet)
	if rrGet.Code != http.StatusOK {
		t.Fatalf("expected GET 200, got %d: %s", rrGet.Code, rrGet.Body.String())
	}
	var payload map[string]any
	if err := json.Unmarshal(rrGet.Body.Bytes(), &payload); err != nil || payload["ok"] != true {
		t.Fatalf("unexpected GET payload: %v %s", err, rrGet.Body.String())
	}

	// Reject out-of-range negative rate fail-closed.
	badBody, _ := json.Marshal(map[string]any{"action": "set-model", "modelId": "gw-test-model", "input": -2, "output": 10, "cacheRead": 0.2})
	reqBad := httptest.NewRequest(http.MethodPost, "/api/usage/pricing", bytes.NewReader(badBody))
	rrBad := httptest.NewRecorder()
	d.handleUsagePricing(rrBad, reqBad)
	if rrBad.Code != http.StatusBadRequest {
		t.Fatalf("expected negative rate POST to fail with 400, got %d", rrBad.Code)
	}

	// Save custom model override + default fallback rate.
	setBody, _ := json.Marshal(map[string]any{
		"action": "set-model", "modelId": "gw-test-model", "name": "GW Test Model",
		"input": 4.2, "output": 16.5, "cacheRead": 0.42,
		"defaultRate": [3]float64{2.5, 13.0, 0.25},
	})
	reqSet := httptest.NewRequest(http.MethodPost, "/api/usage/pricing", bytes.NewReader(setBody))
	rrSet := httptest.NewRecorder()
	d.handleUsagePricing(rrSet, reqSet)
	if rrSet.Code != http.StatusOK {
		t.Fatalf("expected POST set-model 200, got %d: %s", rrSet.Code, rrSet.Body.String())
	}
	var setRes map[string]any
	if err := json.Unmarshal(rrSet.Body.Bytes(), &setRes); err != nil {
		t.Fatalf("decode POST response failed: %v", err)
	}
	ck, _ := setRes["customKeys"].(map[string]any)
	if ck["gw-test-model"] != true {
		t.Fatalf("expected gw-test-model in customKeys, got %+v", ck)
	}

	// Reset model override.
	rstBody, _ := json.Marshal(map[string]any{"action": "reset-model", "modelId": "gw-test-model"})
	reqRst := httptest.NewRequest(http.MethodPost, "/api/usage/pricing", bytes.NewReader(rstBody))
	rrRst := httptest.NewRecorder()
	d.handleUsagePricing(rrRst, reqRst)
	if rrRst.Code != http.StatusOK {
		t.Fatalf("expected POST reset-model 200, got %d: %s", rrRst.Code, rrRst.Body.String())
	}
	var rstRes map[string]any
	if err := json.Unmarshal(rrRst.Body.Bytes(), &rstRes); err != nil {
		t.Fatalf("decode reset response failed: %v", err)
	}
	ckAfter, _ := rstRes["customKeys"].(map[string]any)
	if ckAfter["gw-test-model"] == true {
		t.Fatalf("expected gw-test-model removed from customKeys after reset")
	}
}
