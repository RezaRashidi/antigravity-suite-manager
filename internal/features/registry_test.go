package features

import (
	"runtime"
	"testing"
)

func TestFeatureRegistryOSClassification(t *testing.T) {
	byID := ByID()
	if f, ok := byID["keyring"]; !ok || len(f.Platforms) != 1 || f.Platforms[0] != "linux" {
		t.Fatalf("expected keyring feature to be Linux-only, got %+v", f)
	}
	if f, ok := byID["accounts_quotas"]; !ok || len(f.Platforms) < 2 {
		t.Fatalf("expected accounts_quotas to support linux & windows, got %+v", f)
	}
	if got := FormatPlatforms([]string{"linux"}); got != "Linux only" {
		t.Fatalf("unexpected FormatPlatforms: %q", got)
	}
	if !IsSupportedOS([]string{runtime.GOOS}) {
		t.Fatalf("expected current GOOS %q to be supported", runtime.GOOS)
	}
}
