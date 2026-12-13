package gui

import "testing"

func TestSystemShaperIsCachedAcrossThemeBuilds(t *testing.T) {
	th1, _ := NewAppleTheme(false)
	th2, _ := NewAppleTheme(true)
	if th1.Shaper == nil || th2.Shaper == nil {
		t.Fatalf("expected non-nil text.Shaper")
	}
	if th1.Shaper != th2.Shaper {
		t.Fatalf("expected cached text.Shaper pointer to be reused across frames")
	}
}
