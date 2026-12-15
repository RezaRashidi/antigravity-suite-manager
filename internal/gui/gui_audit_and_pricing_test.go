package gui

import (
	"image"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"gioui.org/layout"
	"gioui.org/op"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func TestGuiThemePersistenceAndNoFlashStartup(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_TEST", "1")

	if _, ok := readGuiThemePref(); ok {
		t.Fatalf("expected no theme pref on fresh home")
	}
	if err := writeGuiThemePref(true); err != nil {
		t.Fatalf("writeGuiThemePref(true): %v", err)
	}
	if dark, ok := readGuiThemePref(); !ok || !dark {
		t.Fatalf("expected saved dark=true, got ok=%v dark=%v", ok, dark)
	}
	stDark := newShellAppState(nil, "", "")
	if !stDark.dark || !stDark.themeBool.Value {
		t.Fatalf("expected newShellAppState to honor saved dark preference immediately")
	}

	if err := writeGuiThemePref(false); err != nil {
		t.Fatalf("writeGuiThemePref(false): %v", err)
	}
	stLight := newShellAppState(nil, "", "")
	if stLight.dark || stLight.themeBool.Value {
		t.Fatalf("expected newShellAppState to honor saved light preference immediately")
	}
}

func TestGuiDefaultPricingSaveAndExpCatalogDefaults(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	t.Setenv("ANTIGRAVITY_TEST", "1")
	usage.InvalidatePricingCache()
	t.Cleanup(usage.InvalidatePricingCache)

	if err := writeDefaultModelPricingConfig(3.25, 14.5, 0.32); err != nil {
		t.Fatalf("writeDefaultModelPricingConfig: %v", err)
	}
	cfg := usage.LoadPricingFallbackConfig()
	if cfg.DefaultRate[0] != 3.25 || cfg.DefaultRate[1] != 14.5 || cfg.DefaultRate[2] != 0.32 {
		t.Fatalf("expected persisted default rate, got %+v", cfg.DefaultRate)
	}

	if _, err := parsePositivePriceInput("-1", "Input"); err == nil {
		t.Fatalf("expected negative price rejected")
	}
	if v, err := parsePositivePriceInput("$2.5", "Input"); err != nil || v != 2.5 {
		t.Fatalf("expected $2.5 parsed as 2.5, got %v err=%v", v, err)
	}

	st := newShellAppState(nil, "", "")
	st.syncExpTogglesLocked(map[string]bool{})
	foundFallback := false
	foundCompact := false
	for _, ef := range st.expToggles {
		if ef.id == "enable-pricing-fallback" {
			foundFallback = true
			if !ef.toggle.Value {
				t.Fatalf("expected enable-pricing-fallback default true")
			}
		}
		if ef.id == "enable-compact-layout" {
			foundCompact = true
			if ef.toggle.Value {
				t.Fatalf("expected enable-compact-layout default false")
			}
		}
	}
	if !foundFallback || !foundCompact {
		t.Fatalf("expected both enable-pricing-fallback and enable-compact-layout in GUI toggles")
	}

	// Verify Flags & Usage tab renders cleanly with Default Pricing card in both Light and Dark themes.
	for _, dark := range []bool{false, true} {
		th, pal := NewAppleTheme(dark)
		var ops op.Ops
		gtx := layout.Context{
			Ops: &ops,
			Constraints: layout.Constraints{
				Max: image.Pt(960, 720),
			},
		}
		dims := st.layoutFlagsAndUsage(gtx, th, pal)
		if dims.Size.X <= 0 || dims.Size.Y <= 0 {
			t.Fatalf("layoutFlagsAndUsage(dark=%v) produced empty dims %+v", dark, dims.Size)
		}
	}
}

func TestLaunchInstanceAndDetectIDEExecutable(t *testing.T) {
	iso := t.TempDir()
	t.Setenv("HOME", iso)
	t.Setenv("REAL_HOME", iso)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(iso, ".config", "antigravity"))
	if err := launchInstanceDetached(InstanceItem{Name: "Empty", Executable: ""}); err == nil {
		t.Fatalf("expected clear error when launching instance with empty executable")
	}
	if runtime.GOOS != "windows" {
		ideDir := filepath.Join(t.TempDir(), "antigravity-ide")
		if err := os.MkdirAll(filepath.Join(ideDir, "resources", "app", "out"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(ideDir, "resources", "app", "out", "main.js"), []byte("// mock ide main\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(ideDir, "resources", "app", "package.json"), []byte(`{"version":"2.10.0"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(ideDir, "resources", "app", "product.json"), []byte(`{"version":"2.10.0"}`), 0o644); err != nil {
			t.Fatal(err)
		}
		exePath := filepath.Join(ideDir, "antigravity-ide")
		if err := os.WriteFile(exePath, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		info := paths.DetectIDE(ideDir)
		if !info.Installed || info.Executable != exePath {
			t.Fatalf("expected DetectIDE to find %q, got %+v", exePath, info)
		}
	}
	if err := openExternalURL("javascript:alert(1)"); err == nil || !strings.Contains(err.Error(), "invalid external URL") {
		t.Fatalf("expected non-http URL rejected, got %v", err)
	}
}

func TestTargetRestartBannerLifecycle(t *testing.T) {
	st := newShellAppState(nil, "", "")
	if st.hasTargetRestartPending() {
		t.Fatalf("expected no restart banner pending initially")
	}
	st.setTargetRestartPending("app", "Updated APP to v2.41.1")
	if !st.hasTargetRestartPending() {
		t.Fatalf("expected restart banner pending after setTargetRestartPending")
	}
	for _, dark := range []bool{false, true} {
		th, pal := NewAppleTheme(dark)
		var ops op.Ops
		gtx := layout.Context{Ops: &ops, Constraints: layout.Constraints{Max: image.Pt(920, 400)}}
		dims := st.layoutTargetRestartBanners(gtx, th, pal)
		if dims.Size.X <= 0 || dims.Size.Y <= 0 {
			t.Fatalf("expected non-empty restart banner dims (dark=%v), got %+v", dark, dims.Size)
		}
	}
	st.clearTargetRestartPending("app")
	if st.hasTargetRestartPending() {
		t.Fatalf("expected restart banner cleared after dismiss")
	}
}

func TestDowngradeReleaseHelpers(t *testing.T) {
	rels := []*releaseBtn{
		{rel: installer.Release{Version: "2.41.1"}},
		{rel: installer.Release{Version: "2.40.0", Cached: true}},
		{rel: installer.Release{Version: "2.39.0"}},
	}
	if prev := findPrevReleaseVersion(rels, "2.41.1"); prev != "2.40.0" {
		t.Fatalf("findPrevReleaseVersion(2.41.1)=%q, want 2.40.0", prev)
	}
	if prev := findPrevReleaseVersion(rels, "2.40.0"); prev != "2.39.0" {
		t.Fatalf("findPrevReleaseVersion(2.40.0)=%q, want 2.39.0", prev)
	}
	if lbl := classifyReleaseActionLabel("2.40.0", "2.41.1", true); lbl != "Downgrade (Cached)" {
		t.Fatalf("unexpected downgrade label: %q", lbl)
	}
	if lbl := classifyReleaseActionLabel("2.41.1", "2.41.1", false); lbl != "Reinstall (Current)" {
		t.Fatalf("unexpected current label: %q", lbl)
	}
	if lbl := classifyReleaseActionLabel("2.41.1", "2.40.0", false); lbl != "Upgrade" {
		t.Fatalf("unexpected upgrade label: %q", lbl)
	}
}
