package gateway_test

import (
	"archive/tar"
	"compress/gzip"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gatewayadmin"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func TestGatewayAdminIntegrationContracts(t *testing.T) {
	gateway.ExportSetupIsolatedGatewayEnv(t)
	store := usage.NewStore()
	d := gateway.NewDaemonServer(gateway.DaemonOptions{
		UsageStore: store,
		AdminOps:   gatewayadmin.New(),
	})
	h := d.Handler()
	tok := d.SessionToken()

	bun := gateway.ExportDoDaemonReq(t, h, http.MethodGet, "/ui_bundle.js", tok, nil, nil)
	if bun.Code != http.StatusOK || !strings.Contains(bun.Body.String(), "initFlyoutModule") || !strings.Contains(bun.Body.String(), "initMountModule") {
		t.Fatalf("unexpected real /ui_bundle.js output (%d, len=%d)", bun.Code, bun.Body.Len())
	}

	for _, ep := range []string{"/api/turbo/state", "/api/turbo/rtl-fonts", "/api/turbo/backups", "/api/updater/check"} {
		rr := gateway.ExportDoDaemonReq(t, h, http.MethodGet, ep, tok, nil, nil)
		if rr.Code != http.StatusOK {
			t.Fatalf("GET %s failed: %d %s", ep, rr.Code, rr.Body.String())
		}
	}

	legDir := backups.LegacyRootDir()
	_ = os.MkdirAll(legDir, 0o700)
	legTar := filepath.Join(legDir, "legacy-test.tar.gz")
	f, _ := os.Create(legTar)
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)
	_ = tw.Close()
	_ = gw.Close()
	_ = f.Close()

	restRes := gateway.ExportDoDaemonReq(t, h, http.MethodPost, "/api/turbo/cli-action", tok, map[string]any{
		"action": "backups-restore", "args": map[string]any{"file": legTar},
	}, nil)
	if restRes.Code != http.StatusOK {
		t.Fatalf("legacy backup restore failed: %d %s", restRes.Code, restRes.Body.String())
	}
	cleanRes := gateway.ExportDoDaemonReq(t, h, http.MethodPost, "/api/turbo/cli-action", tok, map[string]any{
		"action": "clean-data", "args": map[string]any{"scope": "cache", "confirm": true},
	}, nil)
	if cleanRes.Code != http.StatusOK {
		t.Fatalf("clean-data cache failed: %d %s", cleanRes.Code, cleanRes.Body.String())
	}
}
