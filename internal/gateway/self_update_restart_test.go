package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"sync/atomic"
	"testing"
	"time"
)

type countingSelfCheckAdmin struct {
	mockTestAdminOps
	calls atomic.Int32
}

func (a *countingSelfCheckAdmin) CheckSelfUpdate(context.Context) (any, error) {
	a.calls.Add(1)
	return map[string]any{
		"currentVersion":  "3.0.0",
		"latestVersion":   "99.0.0",
		"repoVersion":     "99.0.0",
		"updateAvailable": true,
		"releaseUrl":      "https://github.com/example/repo/releases/tag/v99.0.0",
	}, nil
}

func TestTurboSelfUpdateAndRestartContracts(t *testing.T) {
	setupIsolatedGatewayEnv(t)
	adm := &countingSelfCheckAdmin{}
	d := NewDaemonServer(DaemonOptions{SessionToken: "test-tok-1234567890", AdminOps: adm})
	h := d.Handler()

	// 1. GET /api/turbo/self-update caches check result (5m TTL) and ?force=1 bypasses cache.
	r1 := doDaemonReq(t, h, http.MethodGet, "/api/turbo/self-update", "test-tok-1234567890", nil, nil)
	if r1.Code != http.StatusOK {
		t.Fatalf("GET /api/turbo/self-update status = %d: %s", r1.Code, r1.Body.String())
	}
	var out1 map[string]any
	if err := json.Unmarshal(r1.Body.Bytes(), &out1); err != nil {
		t.Fatalf("decode self-update response: %v", err)
	}
	if ua, _ := out1["updateAvailable"].(bool); !ua {
		t.Fatalf("expected updateAvailable=true, got %#v", out1)
	}
	if adm.calls.Load() != 1 {
		t.Fatalf("expected 1 CheckSelfUpdate call, got %d", adm.calls.Load())
	}

	r2 := doDaemonReq(t, h, http.MethodGet, "/api/turbo/self-update", "test-tok-1234567890", nil, nil)
	if r2.Code != http.StatusOK {
		t.Fatalf("cached GET /api/turbo/self-update status = %d", r2.Code)
	}
	if adm.calls.Load() != 1 {
		t.Fatalf("expected cached CheckSelfUpdate count=1, got %d", adm.calls.Load())
	}

	r3 := doDaemonReq(t, h, http.MethodGet, "/api/turbo/self-update?force=1", "test-tok-1234567890", nil, nil)
	if r3.Code != http.StatusOK || adm.calls.Load() != 2 {
		t.Fatalf("expected force=1 to refresh cache (status=%d calls=%d)", r3.Code, adm.calls.Load())
	}

	// 2. GET /api/turbo/self-update?status=1 returns persisted status without bumping check count.
	writeSelfUpdateStatus(map[string]any{
		"updating":       true,
		"stage":          "downloading",
		"message":        "Downloading release...",
		"progress":       45,
		"currentVersion": "3.0.0",
		"updatedAt":      time.Now().UTC().Format(time.RFC3339),
	})
	rSt := doDaemonReq(t, h, http.MethodGet, "/api/turbo/self-update?status=1", "test-tok-1234567890", nil, nil)
	if rSt.Code != http.StatusOK {
		t.Fatalf("GET ?status=1 failed: %d", rSt.Code)
	}
	var stOut map[string]any
	_ = json.Unmarshal(rSt.Body.Bytes(), &stOut)
	stMap, _ := stOut["status"].(map[string]any)
	if stMap["stage"] != "downloading" || stMap["updating"] != true {
		t.Fatalf("unexpected status payload: %#v", stOut)
	}
	if adm.calls.Load() != 2 {
		t.Fatalf("?status=1 must not invoke CheckSelfUpdate")
	}

	// 3. markBootedAfterRestart clears restarting state cleanly on fresh process startup.
	writeSelfUpdateStatus(map[string]any{
		"updating":         false,
		"stage":            "restarting",
		"restarting":       true,
		"restartScheduled": true,
		"progress":         98,
		"updatedAt":        time.Now().UTC().Format(time.RFC3339),
	})
	d.markBootedAfterRestart()
	afterBoot := d.readSelfUpdateStatus()
	if afterBoot["stage"] != "done" || afterBoot["restarting"] != false {
		t.Fatalf("expected markBootedAfterRestart to transition restarting->done, got %#v", afterBoot)
	}

	// 4. POST /api/turbo/self-update & /api/turbo/daemon-restart obey ANTIGRAVITY_TEST=1 dryTest safety.
	rPost := doDaemonReq(t, h, http.MethodPost, "/api/turbo/self-update", "test-tok-1234567890", map[string]any{"restart": true, "patchInstalled": true}, nil)
	if rPost.Code != http.StatusOK {
		t.Fatalf("POST /api/turbo/self-update status = %d: %s", rPost.Code, rPost.Body.String())
	}
	var postOut map[string]any
	_ = json.Unmarshal(rPost.Body.Bytes(), &postOut)
	if postOut["dryTest"] != true || postOut["restartRequested"] != true || postOut["patchInstalled"] != true {
		t.Fatalf("unexpected POST self-update dryTest payload: %#v", postOut)
	}

	rRstGet := doDaemonReq(t, h, http.MethodGet, "/api/turbo/daemon-restart", "test-tok-1234567890", nil, nil)
	if rRstGet.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected GET /api/turbo/daemon-restart 405, got %d", rRstGet.Code)
	}
	rRstPost := doDaemonReq(t, h, http.MethodPost, "/api/turbo/daemon-restart", "test-tok-1234567890", map[string]any{}, nil)
	if rRstPost.Code != http.StatusOK {
		t.Fatalf("POST /api/turbo/daemon-restart status = %d: %s", rRstPost.Code, rRstPost.Body.String())
	}
	var rstOut map[string]any
	_ = json.Unmarshal(rRstPost.Body.Bytes(), &rstOut)
	if rstOut["dryTest"] != true || rstOut["restarting"] != true {
		t.Fatalf("unexpected daemon-restart payload: %#v", rstOut)
	}

	// 5. /api/turbo/state exposes turbo.service & turbo.status cleanly.
	rState := doDaemonReq(t, h, http.MethodGet, "/api/turbo/state", "test-tok-1234567890", nil, nil)
	if rState.Code != http.StatusOK {
		t.Fatalf("GET /api/turbo/state failed: %d", rState.Code)
	}
	var stateOut map[string]any
	_ = json.Unmarshal(rState.Body.Bytes(), &stateOut)
	turboObj, _ := stateOut["turbo"].(map[string]any)
	if turboObj == nil || turboObj["service"] == nil || turboObj["status"] == nil {
		t.Fatalf("expected turbo.service and turbo.status in /api/turbo/state, got %#v", turboObj)
	}
}
