package accounts

import (
	"strings"
	"time"

	"github.com/tidwall/gjson"
)

// ParseGroupsToBuckets parses CloudCode RetrieveUserQuotaSummary groups into canonical QuotaBuckets.
func ParseGroupsToBuckets(groups []gjson.Result) []QuotaBucket {
	var out []QuotaBucket
	seen := map[string]bool{}
	for _, grp := range groups {
		dn := grp.Get("displayName").String()
		fam := "other"
		switch {
		case strings.Contains(dn, "Argon"):
			fam = "argon"
		case strings.Contains(dn, "Gemini"):
			fam = "gemini"
		case strings.Contains(dn, "Claude") || strings.Contains(dn, "GPT"):
			fam = "claude"
		}
		grp.Get("buckets").ForEach(func(_, b gjson.Result) bool {
			win := "weekly"
			winLow := strings.ToLower(b.Get("window").String())
			lblRaw := strings.TrimSpace(b.Get("displayName").String())
			lblLow := strings.ToLower(lblRaw)
			resetTime := strings.TrimSpace(b.Get("resetTime").String())
			isExplicitWeekly := strings.Contains(winLow, "week") || strings.Contains(winLow, "7d") ||
				strings.Contains(lblLow, "week") || strings.Contains(lblLow, "7d")
			if strings.Contains(winLow, "5h") || strings.Contains(winLow, "5-hour") || strings.Contains(winLow, "5 hour") ||
				strings.Contains(lblLow, "5h") || strings.Contains(lblLow, "5-hour") || strings.Contains(lblLow, "5 hour") {
				win = "5h"
			} else if !isExplicitWeekly && resetTime != "" {
				if t, err := time.Parse(time.RFC3339, resetTime); err == nil {
					rem := time.Until(t)
					if rem > 0 && rem <= 24*time.Hour {
						win = "5h"
					}
				}
			}
			fracRes := b.Get("remainingFraction")
			desc := b.Get("description").String()
			descLow := strings.ToLower(desc)
			isExhaustedDesc := strings.Contains(descLow, "limit reached") || strings.Contains(descLow, "exhausted") || strings.Contains(descLow, "refresh in")
			rawFrac := 1.0
			if fracRes.Exists() {
				rawFrac = fracRes.Float()
			} else if resetTime != "" || isExhaustedDesc {
				rawFrac = 0
			}
			if rawFrac < 0 {
				rawFrac = 0
			} else if rawFrac > 1 {
				rawFrac = 1
			}
			k := fam + ":" + win
			if seen[k] {
				return true
			}
			seen[k] = true
			lbl := lblRaw
			if lbl == "" {
				if win == "5h" {
					lbl = "Five Hour Limit"
				} else {
					lbl = "Weekly Limit"
				}
			}
			out = append(out, QuotaBucket{
				Family:      fam,
				Window:      win,
				Fraction:    rawFrac,
				Percent:     int(rawFrac*100 + 0.5),
				Label:       lbl,
				ResetTime:   resetTime,
				Description: desc,
			})
			return true
		})
	}
	return out
}

// ParseModelsToQuotaBuckets builds fallback quota buckets from /v1internal:fetchAvailableModels metadata.
func ParseModelsToQuotaBuckets(models gjson.Result) []QuotaBucket {
	type entry struct {
		frac      float64
		resetTime string
	}
	prim := map[string][]entry{}
	fb := map[string][]entry{}
	models.ForEach(func(k, m gjson.Result) bool {
		id := k.String()
		if id == "" || strings.HasSuffix(id, "-disabled") || m.Get("disabled").Bool() {
			return true
		}
		qi := m.Get("quotaInfo")
		if !qi.Exists() {
			return true
		}
		fracRes := qi.Get("remainingFraction")
		resetTS := strings.TrimSpace(qi.Get("resetTime").String())
		if !fracRes.Exists() && resetTS == "" {
			return true
		}
		frac := 0.0
		if fracRes.Exists() {
			frac = fracRes.Float()
		}
		if frac < 0 {
			frac = 0
		} else if frac > 1 {
			frac = 1
		}
		idLow := strings.ToLower(id)
		fam := "gemini"
		switch {
		case strings.Contains(idLow, "argon"):
			fam = "argon"
		case strings.Contains(idLow, "claude") || strings.Contains(idLow, "gpt") || strings.Contains(idLow, "oss"):
			fam = "claude"
		}
		ent := entry{frac: frac, resetTime: resetTS}
		if strings.HasPrefix(idLow, "tab_") || strings.HasPrefix(idLow, "chat_") {
			fb[fam] = append(fb[fam], ent)
		} else {
			prim[fam] = append(prim[fam], ent)
		}
		return true
	})

	var out []QuotaBucket
	for _, fam := range []string{"gemini", "argon", "claude"} {
		list := prim[fam]
		if len(list) == 0 {
			list = fb[fam]
		}
		if len(list) == 0 {
			continue
		}
		minFrac := list[0].frac
		rt := list[0].resetTime
		for _, it := range list[1:] {
			if it.frac < minFrac {
				minFrac = it.frac
			}
			if rt == "" && it.resetTime != "" {
				rt = it.resetTime
			}
		}
		win := "weekly"
		if rt != "" {
			if t, err := time.Parse(time.RFC3339, rt); err == nil {
				rem := time.Until(t)
				if rem > 0 && rem <= 24*time.Hour {
					win = "5h"
				}
			}
		}
		lbl := "Weekly Limit"
		if win == "5h" {
			lbl = "Five Hour Limit"
		}
		out = append(out, QuotaBucket{
			Family:    fam,
			Window:    win,
			Fraction:  minFrac,
			Percent:   int(minFrac*100 + 0.5),
			Label:     lbl,
			ResetTime: rt,
		})
	}
	return out
}

func classifyCloudCodeModels(raw []byte) (tierType string, modelNames, modelIDs []string, buckets []QuotaBucket) {
	models := gjson.GetBytes(raw, "models")
	if !models.Exists() {
		return "", nil, nil, nil
	}
	hasFreeNotice := false
	hasPaidModel := false
	models.ForEach(func(k, m gjson.Result) bool {
		id := k.String()
		tt := strings.ToLower(m.Get("tagTitle").String())
		td := strings.ToLower(m.Get("tagDescription").String())
		if strings.HasSuffix(id, "-disabled") || tt == "paid pro" ||
			strings.Contains(td, "not included with your current plan") ||
			strings.Contains(td, "available on paid") {
			hasFreeNotice = true
			return true
		}
		if m.Get("disabled").Bool() {
			return true
		}
		modelIDs = append(modelIDs, id)
		dn := strings.TrimSpace(m.Get("displayName").String())
		if dn == "" {
			dn = id
		}
		modelNames = append(modelNames, dn)
		if strings.Contains(id, "5-5") || strings.Contains(id, "gemini-4-neon") || strings.Contains(id, "gemini-4-carbon") {
			hasPaidModel = true
		}
		return true
	})
	if hasPaidModel && !hasFreeNotice {
		tierType = "Paid Pro"
	} else if len(modelIDs) > 0 {
		tierType = "Free"
	}
	buckets = ParseModelsToQuotaBuckets(models)
	return
}

func classifyLoadCodeAssistTier(lcaRaw []byte) string {
	for _, path := range []string{"paidTier.id", "currentTier.id", "paidTier.name", "currentTier.name"} {
		v := strings.ToLower(strings.TrimSpace(gjson.GetBytes(lcaRaw, path).String()))
		if v == "" {
			continue
		}
		if strings.Contains(v, "ultra") {
			return "Ultra"
		}
		if strings.Contains(v, "pro") || strings.Contains(v, "paid") {
			return "Paid Pro"
		}
	}
	return ""
}
