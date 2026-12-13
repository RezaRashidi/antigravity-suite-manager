package fonts

import "testing"

func TestFontClassificationHelpersAndList(t *testing.T) {
	if !isLikelyCodeFont("jetbrains mono nl") || isLikelyCodeFont("arial") {
		t.Fatal("isLikelyCodeFont mismatch")
	}
	if !isLikelyPersianFont("vazirmatn variable") || isLikelyPersianFont("roboto") {
		t.Fatal("isLikelyPersianFont mismatch")
	}
	if fcWeightToCSS(10) != 100 || fcWeightToCSS(80) != 400 || fcWeightToCSS(200) != 700 || fcWeightToCSS(220) != 900 {
		t.Fatal("fcWeightToCSS mapping mismatch")
	}
	res := List()
	if res.All == nil || res.FA == nil || res.EN == nil || res.Code == nil || res.Weights == nil {
		t.Fatalf("expected non-nil Result slices/maps, got %+v", res)
	}
}
