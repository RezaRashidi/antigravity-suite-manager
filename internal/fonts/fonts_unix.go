//go:build !windows

package fonts

import (
	"context"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var langFaRe = regexp.MustCompile(`(?:^|\|)(?:fa|ar)(?:\||$)`)
var langEnRe = regexp.MustCompile(`(?:^|\|)en(?:\||$)`)

func fcWeightToCSS(w int) int {
	switch {
	case w <= 20:
		return 100
	case w <= 45:
		return 200
	case w <= 65:
		return 300
	case w <= 90:
		return 400
	case w <= 140:
		return 500
	case w <= 190:
		return 600
	case w <= 202:
		return 700
	case w <= 207:
		return 800
	default:
		return 900
	}
}

// List returns installed fonts using fc-list on Unix/Linux systems.
func List() Result {
	res := Result{
		All:     []string{},
		FA:      []string{},
		EN:      []string{},
		Code:    []string{},
		Weights: map[string][]int{},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "fc-list", "--format=%{family}\t%{lang}\t%{spacing}\t%{weight}\n").Output()
	if err != nil {
		return res
	}
	allMap := map[string]string{}
	faSet := map[string]bool{}
	enSet := map[string]bool{}
	codeSet := map[string]bool{}
	weightSets := map[string]map[int]bool{}

	for _, line := range strings.Split(string(out), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 1 {
			continue
		}
		families := parts[0]
		lang := ""
		spacing := 0
		rawWeight := ""
		if len(parts) > 1 {
			lang = parts[1]
		}
		if len(parts) > 2 {
			spacing, _ = strconv.Atoi(strings.TrimSpace(parts[2]))
		}
		if len(parts) > 3 {
			rawWeight = strings.TrimSpace(parts[3])
		}
		primary := strings.TrimSpace(strings.ReplaceAll(strings.Split(families, ",")[0], `\-`, "-"))
		if primary == "" {
			continue
		}
		key := strings.ToLower(primary)
		if _, ok := allMap[key]; !ok {
			allMap[key] = primary
		}
		canonical := allMap[key]
		if langFaRe.MatchString(lang) || isLikelyPersianFont(key) {
			faSet[canonical] = true
		}
		if langEnRe.MatchString(lang) {
			enSet[canonical] = true
		}
		if spacing == 100 || spacing == 110 || isLikelyCodeFont(key) {
			codeSet[canonical] = true
		}
		if rawWeight != "" {
			if _, ok := weightSets[key]; !ok {
				weightSets[key] = map[int]bool{}
			}
			for _, tok := range strings.Fields(rawWeight) {
				if strings.HasPrefix(tok, "[") && strings.HasSuffix(tok, "]") {
					inner := strings.TrimSuffix(strings.TrimPrefix(tok, "["), "]")
					bounds := strings.Fields(inner)
					if len(bounds) >= 2 {
						wMin, e1 := strconv.Atoi(bounds[0])
						wMax, e2 := strconv.Atoi(bounds[1])
						if e1 == nil && e2 == nil {
							minCSS := fcWeightToCSS(wMin)
							maxCSS := fcWeightToCSS(wMax)
							for css := 100; css <= 900; css += 100 {
								if css >= minCSS && css <= maxCSS {
									weightSets[key][css] = true
								}
							}
						}
					}
				} else if w, e := strconv.Atoi(tok); e == nil {
					weightSets[key][fcWeightToCSS(w)] = true
				}
			}
		}
	}

	for _, v := range allMap {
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
	for k, ws := range weightSets {
		arr := make([]int, 0, len(ws))
		for w := range ws {
			arr = append(arr, w)
		}
		sort.Ints(arr)
		res.Weights[k] = arr
	}
	sort.Strings(res.All)
	sort.Strings(res.FA)
	sort.Strings(res.EN)
	sort.Strings(res.Code)
	return res
}
