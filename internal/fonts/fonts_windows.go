//go:build windows

package fonts

import (
	"regexp"
	"sort"
	"strings"

	"golang.org/x/sys/windows/registry"
)

var weightSuffixRe = regexp.MustCompile(`(?i)\s+(?:Thin|ExtraLight|UltraLight|Light|Regular|Medium|SemiBold|DemiBold|Bold|ExtraBold|UltraBold|Black|Heavy|Italic|Oblique|TrueType|OpenType|\([^)]+\))+$`)

// List returns installed Windows fonts from HKLM and HKCU Fonts registry keys.
func List() Result {
	res := Result{
		All:     []string{},
		FA:      []string{},
		EN:      []string{},
		Code:    []string{},
		Weights: map[string][]int{},
	}
	allSet := map[string]string{}
	faSet := map[string]bool{}
	enSet := map[string]bool{}
	codeSet := map[string]bool{}

	keys := []struct {
		root registry.Key
		path string
	}{
		{registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts`},
		{registry.CURRENT_USER, `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts`},
	}

	for _, kp := range keys {
		k, err := registry.OpenKey(kp.root, kp.path, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		names, err := k.ReadValueNames(-1)
		_ = k.Close()
		if err != nil {
			continue
		}
		for _, rawName := range names {
			clean := strings.TrimSpace(weightSuffixRe.ReplaceAllString(rawName, ""))
			clean = strings.TrimSpace(strings.TrimSuffix(clean, "(TrueType)"))
			clean = strings.TrimSpace(strings.TrimSuffix(clean, "(OpenType)"))
			if clean == "" || strings.HasPrefix(clean, "@") {
				continue
			}
			key := strings.ToLower(clean)
			if _, exists := allSet[key]; !exists {
				allSet[key] = clean
			}
			canonical := allSet[key]
			enSet[canonical] = true
			if isLikelyCodeFont(key) {
				codeSet[canonical] = true
			}
			if isLikelyPersianFont(key) {
				faSet[canonical] = true
			}
			if _, ok := res.Weights[key]; !ok {
				res.Weights[key] = []int{400, 500, 600, 700}
			}
		}
	}

	for _, v := range allSet {
		res.All = append(res.All, v)
	}
	for v := range faSet {
		res.FA = append(res.FA, v)
	}
	for v := range enSet {
		res.EN = append(res.EN, v)
	}
	for v := range codeSet {
		res.Code = append(res.Code, v)
	}
	sort.Strings(res.All)
	sort.Strings(res.FA)
	sort.Strings(res.EN)
	sort.Strings(res.Code)
	return res
}
