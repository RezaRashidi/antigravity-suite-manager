package gateway

import (
	"sort"
	"strconv"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

var googlePlaceholderToSlug = map[string]string{
	"MODEL_PLACEHOLDER_M18":                  "gemini-3-flash",
	"MODEL_PLACEHOLDER_M19":                  "gemini-2.5-flash-lite",
	"MODEL_PLACEHOLDER_M21":                  "gemini-3.1-flash-image",
	"MODEL_PLACEHOLDER_M28":                  "gemini-2.5-flash-lite",
	"MODEL_PLACEHOLDER_M50":                  "gemini-3.1-flash-lite",
	"MODEL_PLACEHOLDER_M198":                 "gemini-3.5-flash-lite",
	"MODEL_PLACEHOLDER_M322":                 "gemini-3.8-flash",
	"MODEL_PLACEHOLDER_M400":                 "claude-opus-5-5-low",
	"MODEL_PLACEHOLDER_M401":                 "claude-opus-5-5-medium",
	"MODEL_PLACEHOLDER_M402":                 "claude-opus-5-5-high",
	"MODEL_PLACEHOLDER_M403":                 "claude-sonnet-5-5-low",
	"MODEL_PLACEHOLDER_M404":                 "claude-sonnet-5-5-medium",
	"MODEL_PLACEHOLDER_M405":                 "claude-sonnet-5-5-high",
	"MODEL_PLACEHOLDER_M427":                 "gemini-4-carbon",
	"MODEL_PLACEHOLDER_M437":                 "gemini-4-carbon",
	"MODEL_PLACEHOLDER_M438":                 "gemini-4-carbon",
	"MODEL_PLACEHOLDER_M470":                 "gemini-nano-banana-3",
	"MODEL_PLACEHOLDER_M525":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M526":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M527":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M528":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M530":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M531":                 "gemini-4-hydrogen",
	"MODEL_PLACEHOLDER_M532":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M533":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M534":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M535":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M537":                 "gemini-4-neon",
	"MODEL_PLACEHOLDER_M578":                 "gemini-4-hydrogen-sonar",
	"MODEL_PLACEHOLDER_M667":                 "gemini-pro-orchestrator",
	"MODEL_PLACEHOLDER_M669":                 "gemini-flash-worker-agy",
	"MODEL_PLACEHOLDER_M681":                 "gemini-pro-orchestrator-argon",
	"MODEL_GOOGLE_GEMINI_2_5_FLASH":          "gemini-2.5-flash",
	"MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE":     "gemini-2.5-flash-lite",
	"MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING": "gemini-2.5-flash",
}

func splitReasoningEffortSuffix(raw string) (base, effort string) {
	s := strings.TrimSpace(strings.TrimPrefix(raw, "models/"))
	low := strings.ToLower(s)
	for _, suf := range []struct{ pat, eff string }{
		{"-xhigh", "xhigh"},
		{"-max", "xhigh"},
		{"-high", "high"},
		{"-medium", "medium"},
		{"-low", "low"},
		{" (extra high)", "xhigh"},
		{" (xhigh)", "xhigh"},
		{" (high)", "high"},
		{" (medium)", "medium"},
		{" (low)", "low"},
	} {
		if strings.HasSuffix(low, suf.pat) {
			return strings.TrimSpace(s[:len(s)-len(suf.pat)]), suf.eff
		}
	}
	return s, ""
}

func parsePlaceholderNum(raw string) (int, bool) {
	up := strings.ToUpper(strings.TrimSpace(strings.TrimPrefix(raw, "models/")))
	if !strings.HasPrefix(up, "MODEL_PLACEHOLDER_M") {
		return 0, false
	}
	rest := up[len("MODEL_PLACEHOLDER_M"):]
	n, err := strconv.Atoi(rest)
	return n, err == nil
}

// ResolveRequestedModelForAccount converts Antigravity placeholder/UI model names into concrete
// upstream model IDs plus reasoning effort tailored to the active account's provider catalog.
func ResolveRequestedModelForAccount(rawModel string, rec *accounts.RawAccountRecord) (string, string) {
	return ResolveRequestedModelForAccountWithStore(rawModel, rec, nil)
}

// ResolveRequestedModelForAccountWithStore resolves placeholder model IDs using the same
// cross-account custom_endpoint slot offset assigned during catalog merge.
func ResolveRequestedModelForAccountWithStore(rawModel string, rec *accounts.RawAccountRecord, cs *accounts.CachedStore) (string, string) {
	clean := strings.TrimSpace(strings.TrimPrefix(rawModel, "models/"))
	if rec == nil {
		return clean, ""
	}
	base, eff := splitReasoningEffortSuffix(clean)

	switch rec.Provider {
	case "custom_endpoint":
		entries := customEndpointCatalogEntries(rec)
		if len(entries) == 0 {
			return base, eff
		}
		if pNum, ok := parsePlaceholderNum(clean); ok && pNum >= 1250 && pNum <= 1449 {
			offset := customEndpointSlotOffset(cs, rec)
			idx := pNum - (1250 + offset)
			if idx >= 0 && idx < len(entries) {
				return entries[idx].ID, eff
			}
			// Fallback when single-account offset=0 was used before store lookup
			if rawIdx := pNum - 1250; rawIdx >= 0 && rawIdx < len(entries) {
				return entries[rawIdx].ID, eff
			}
			return entries[0].ID, eff
		}
		if clean == "" {
			return entries[0].ID, eff
		}
		low := strings.ToLower(clean)
		for _, sp := range entries {
			if strings.EqualFold(sp.ID, clean) || makeCustomUIKey(sp.ID) == low || strings.EqualFold(sp.DisplayName, clean) {
				return sp.ID, eff
			}
		}
		// Foreign/Google placeholder -> safe fallback to first enabled custom model
		return entries[0].ID, eff

	case "codex_oauth", "codex", "openai_api_key":
		list := codexModelsForAccount(rec)
		if len(list) == 0 {
			return base, eff
		}
		if pNum, ok := parsePlaceholderNum(clean); ok && pNum >= 1450 && pNum <= 1529 {
			off := pNum - 1450
			slot := off / 4
			tierIdx := off % 4
			tierEff := reasoningTiers[tierIdx].Key
			slotMap := codexSlotsForList(list)
			for _, cm := range list {
				if slotMap[strings.ToLower(cm.ID)] == slot {
					return cm.ID, tierEff
				}
			}
			return list[0].ID, tierEff
		}
		bLow := strings.ToLower(base)
		for _, cm := range list {
			if strings.EqualFold(cm.ID, base) || strings.EqualFold(cm.DisplayName, base) || strings.TrimPrefix(bLow, "codex-") == strings.ToLower(cm.ID) {
				return cm.ID, eff
			}
		}
		if strings.HasPrefix(bLow, "gemini-") || strings.HasPrefix(bLow, "claude-") || strings.HasPrefix(bLow, "model_placeholder_") || strings.HasPrefix(bLow, "model_google_") || base == "" {
			return list[0].ID, eff
		}
		return base, eff

	case "gemini_api_key":
		var slugs []string
		seen := map[string]bool{}
		for _, id := range cleanStringList(rec.RawDoc["available_models"]) {
			s := strings.TrimPrefix(id, "models/")
			if s != "" && !reNonChatGemini.MatchString(s) && !seen[strings.ToLower(s)] {
				seen[strings.ToLower(s)] = true
				slugs = append(slugs, s)
			}
		}
		if len(slugs) == 0 {
			slugs = append(slugs, defaultGeminiBYOKSlugs...)
		}
		sort.SliceStable(slugs, func(i, j int) bool { return geminiRank(slugs[i]) < geminiRank(slugs[j]) })

		if staticSlug, exists := googlePlaceholderToSlug[strings.ToUpper(clean)]; exists {
			if seen[strings.ToLower(staticSlug)] || len(seen) == 0 {
				return staticSlug, eff
			}
			return slugs[0], eff
		}

		// Check dynamic placeholder range M1530..M1650 using identical allocation order as buildProviderCatalogDoc
		if pNum, ok := parsePlaceholderNum(clean); ok {
			curPh := 1530
			for _, slug := range slugs {
				if curPh > 1650 {
					break
				}
				if isThinkingGemini(slug) && curPh+3 <= 1650 {
					for _, tr := range reasoningTiers {
						if curPh == pNum {
							return slug, tr.Key
						}
						curPh++
					}
				} else {
					if curPh == pNum {
						return slug, ""
					}
					curPh++
				}
			}
			return slugs[0], eff
		}
		for _, slug := range slugs {
			if strings.EqualFold(slug, base) {
				return slug, eff
			}
		}
		low := strings.ToLower(base)
		if strings.HasPrefix(low, "claude-") || strings.HasPrefix(low, "gpt-") || strings.HasPrefix(low, "codex-") || strings.HasPrefix(low, "model_google_") || strings.HasPrefix(low, "model_placeholder_") || reNonChatGemini.MatchString(low) || base == "" {
			return slugs[0], eff
		}
		return base, eff
	}

	return clean, eff
}
