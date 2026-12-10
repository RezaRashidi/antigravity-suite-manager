package fonts

// Result matches the JSON structure expected by rtl_app_hook.js and rtl_ide_main.js.
type Result struct {
	All     []string        `json:"all"`
	FA      []string        `json:"fa"`
	EN      []string        `json:"en"`
	Code    []string        `json:"code"`
	Weights map[string][]int `json:"weights"`
}

func isLikelyCodeFont(nameLower string) bool {
	for _, kw := range []string{"mono", "code", "console", "courier", "nerd", "cascadia", "jetbrains", "fira", "hack", "inconsolata", "menlo", "consolas", "source code", "victor", "iosevka"} {
		if containsFold(nameLower, kw) {
			return true
		}
	}
	return false
}

func isLikelyPersianFont(nameLower string) bool {
	for _, kw := range []string{"vazir", "iran", "yekan", "shabnam", "sahel", "samim", "nahid", "parastoo", "tanha", "estdad", "estedad", "peyda", "dana", "kalameh", "tahoma", "arabic", "naskh", "nastaliq", "noto sans arabic", "noto naskh", "amiri", "scheherazade", "lalezar", "gandom", "mitra", "nazanin", "zar", "lotus"} {
		if containsFold(nameLower, kw) {
			return true
		}
	}
	return false
}

func containsFold(s, sub string) bool {
	if len(sub) > len(s) {
		return false
	}
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
