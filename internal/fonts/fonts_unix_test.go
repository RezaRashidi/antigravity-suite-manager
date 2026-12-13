//go:build !windows

package fonts

import "testing"

func TestFcWeightToCSS(t *testing.T) {
	if fcWeightToCSS(10) != 100 || fcWeightToCSS(80) != 400 || fcWeightToCSS(200) != 700 || fcWeightToCSS(220) != 900 {
		t.Fatal("fcWeightToCSS mapping mismatch")
	}
}
