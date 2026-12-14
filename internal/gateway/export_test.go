package gateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// ExportSetupIsolatedGatewayEnv exposes test environment isolation helper for external gateway_test integration suites.
func ExportSetupIsolatedGatewayEnv(t *testing.T) {
	setupIsolatedGatewayEnv(t)
}

// ExportDoDaemonReq exposes HTTP test helper for external gateway_test integration suites.
func ExportDoDaemonReq(t *testing.T, h http.Handler, method, path, tok string, body any, headers map[string]string) *httptest.ResponseRecorder {
	return doDaemonReq(t, h, method, path, tok, body, headers)
}

type mockTestAdminOps struct{}

func (mockTestAdminOps) TurboExecutable() string { return "/tmp/mock-antigravity-turbo" }
func (mockTestAdminOps) BuildMultiAccountBundleJS() ([]byte, error) {
	return []byte("/* test bundle */ function initFlyoutModule(){} function initMountModule(){}"), nil
}
func (mockTestAdminOps) ListFonts() (any, error) {
	return map[string]any{"all": []string{}, "fa": []string{}, "en": []string{}, "code": []string{}}, nil
}
func (mockTestAdminOps) BackupCategories() (any, error) { return []any{}, nil }
func (mockTestAdminOps) BackupsList() (any, error) {
	return map[string]any{"backups": []any{}, "categories": []any{}}, nil
}
func (mockTestAdminOps) BackupCreate(string, string) (any, error) {
	return map[string]any{"name": "mock.tar.gz"}, nil
}
func (mockTestAdminOps) BackupRestore(string) (int, error)   { return 1, nil }
func (mockTestAdminOps) BackupCleanCache() (int, error)      { return 0, nil }
func (mockTestAdminOps) BackupCleanData(string) (int, error) { return 0, nil }
func (mockTestAdminOps) PatchSingle(string, string, string, bool) (map[string]any, error) {
	return map[string]any{"ok": true}, nil
}
func (mockTestAdminOps) PatchBulk(string, []string, bool) (map[string]any, error) {
	return map[string]any{"ok": true}, nil
}
func (mockTestAdminOps) UnpatchBulk(string, []string, bool) error { return nil }
func (mockTestAdminOps) FetchReleases(context.Context, string) ([]ReleaseSummary, error) {
	return nil, nil
}
func (mockTestAdminOps) CheckSelfUpdate(context.Context) (any, error) {
	return map[string]any{"updateAvailable": false, "currentVersion": "test"}, nil
}
func (mockTestAdminOps) ApplySelfUpdate(context.Context) (any, error) {
	return map[string]any{"ok": true}, nil
}
