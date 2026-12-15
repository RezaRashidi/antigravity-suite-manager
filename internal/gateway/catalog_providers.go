package gateway

import (
	"fmt"
	"sort"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func quotaInfoForAccount(rec *accounts.RawAccountRecord) map[string]any {
	if rec == nil || rec.RawDoc == nil {
		return map[string]any{"remainingFraction": 1.0}
	}
	if rawQ, ok := rec.RawDoc["quotas"].([]any); ok && len(rawQ) > 0 {
		best := -1.0
		var resetTime string
		for _, item := range rawQ {
			qm, _ := item.(map[string]any)
			f := 1.0
			if fv, ok := qm["fraction"].(float64); ok {
				f = fv
			} else if pv, ok := qm["percent"].(float64); ok {
				f = pv / 100.0
			}
			if f < 0 {
				f = 0
			} else if f > 1 {
				f = 1
			}
			if best < 0 || f < best {
				best = f
				resetTime, _ = qm["reset_time"].(string)
			}
		}
		if best >= 0 {
			out := map[string]any{"remainingFraction": best}
			if resetTime != "" {
				out["resetTime"] = resetTime
			}
			return out
		}
	}
	return map[string]any{"remainingFraction": 1.0}
}

func customEndpointCatalogEntries(rec *accounts.RawAccountRecord) []CatalogInjectSpec {
	if rec == nil {
		return nil
	}
	var rawSpecs []CatalogInjectSpec
	seen := map[string]bool{}
	if rawDisc, ok := rec.RawDoc["discovered_models"].([]any); ok && len(rawDisc) > 0 {
		for _, item := range rawDisc {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if en, has := m["enabled"].(bool); has && !en {
				continue
			}
			id, _ := m["id"].(string)
			id = strings.TrimSpace(strings.TrimPrefix(id, "models/"))
			if id == "" || seen[strings.ToLower(id)] {
				continue
			}
			seen[strings.ToLower(id)] = true
			dn, _ := m["displayName"].(string)
			if dn == "" {
				dn = id
			}
			cw := rec.ContextWindow
			if rec.ModelContextWindows != nil {
				if override, ok := rec.ModelContextWindows[id]; ok && override > 0 {
					cw = override
				}
			}
			if cw <= 0 {
				if mcw, ok := m["contextWindow"].(float64); ok && mcw > 0 {
					cw = int(mcw)
				}
			}
			if cw <= 0 {
				cw = 128000
			}
			rawSpecs = append(rawSpecs, CatalogInjectSpec{
				ID: id, DisplayName: dn, ContextWindow: cw, MaxOutput: 16384, SupportsImage: true, SupportsThink: true,
			})
		}
	}
	if len(rawSpecs) == 0 {
		for _, id := range cleanStringList(rec.RawDoc["available_models"]) {
			id = strings.TrimPrefix(id, "models/")
			if id == "" || seen[strings.ToLower(id)] {
				continue
			}
			seen[strings.ToLower(id)] = true
			cw := rec.ContextWindow
			if cw <= 0 {
				cw = 128000
			}
			rawSpecs = append(rawSpecs, CatalogInjectSpec{
				ID: id, DisplayName: id, ContextWindow: cw, MaxOutput: 16384, SupportsImage: true, SupportsThink: true,
			})
		}
	}
	if len(rawSpecs) > 200 {
		rawSpecs = rawSpecs[:200]
	}
	return rawSpecs
}

func makeCustomUIKey(id string) string {
	var b strings.Builder
	b.WriteString("custom-")
	prevDash := true
	for _, r := range strings.ToLower(id) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
			prevDash = r == '-'
		} else if !prevDash {
			b.WriteByte('-')
			prevDash = true
		}
	}
	return strings.TrimRight(b.String(), "-")
}

func buildProviderCatalogDoc(rec *accounts.RawAccountRecord) map[string]any {
	return buildProviderCatalogDocForStore(rec, nil)
}

func customEndpointSlotOffset(cs *accounts.CachedStore, target *accounts.RawAccountRecord) int {
	if cs == nil || target == nil {
		return 0
	}
	var customRecs []*accounts.RawAccountRecord
	for _, r := range cs.Ordered {
		if r != nil && r.Provider == "custom_endpoint" {
			customRecs = append(customRecs, r)
		}
	}
	if len(customRecs) <= 1 {
		return 0
	}
	// Canonical alphabetical email order keeps placeholders invariant when users reorder accounts.
	sort.Slice(customRecs, func(i, j int) bool {
		return strings.ToLower(customRecs[i].Email) < strings.ToLower(customRecs[j].Email)
	})
	offset := 0
	for _, r := range customRecs {
		if strings.EqualFold(r.Email, target.Email) {
			return offset
		}
		offset += len(customEndpointCatalogEntries(r))
	}
	return 0
}

func buildProviderCatalogDocForStore(rec *accounts.RawAccountRecord, cs *accounts.CachedStore) map[string]any {
	if rec == nil {
		return nil
	}
	models := map[string]any{}
	grouped := map[string]any{}
	var sortedIDs []string
	quotaInfo := quotaInfoForAccount(rec)

	switch rec.Provider {
	case "codex_oauth", "codex", "openai_api_key":
		list := codexModelsForAccount(rec)
		if len(list) > 18 {
			list = list[:18]
		}
		slotMap := codexSlotsForList(list)
		for _, m := range list {
			slot := slotMap[strings.ToLower(m.ID)]
			cw := m.ContextWindow
			if rec.ContextWindow > 0 {
				cw = rec.ContextWindow
			}
			if cw <= 0 {
				cw = 272000
			}
			mo := m.MaxOutput
			if mo <= 0 {
				mo = 128000
			}
			var levels []map[string]any
			varByKey := map[string]string{}
			for tierIdx, tr := range reasoningTiers {
				pNum := 1450 + slot*4 + tierIdx
				if pNum > 1529 {
					continue
				}
				vid := m.ID + "-" + tr.Key
				ph := fmt.Sprintf("MODEL_PLACEHOLDER_M%d", pNum)
				models[vid] = map[string]any{
					"displayName":        fmt.Sprintf("%s (%s)", m.DisplayName, tr.Label),
					"model":              ph,
					"maxTokens":          cw,
					"maxOutputTokens":    mo,
					"supportsImages":     true,
					"supportsThinking":   true,
					"thinkingLevel":      tr.Level,
					"supportsVideo":      false,
					"recommended":        true,
					"apiProvider":        "API_PROVIDER_GOOGLE_GEMINI",
					"modelProvider":      "MODEL_PROVIDER_GOOGLE",
					"tokenizerType":      "LLAMA_WITH_SPECIAL",
					"supportedMimeTypes": sharedMimeTypes,
					"quotaInfo":          quotaInfo,
				}
				levels = append(levels, map[string]any{"thinkingSuffix": tr.Key, "thinkingDisplayName": tr.Label})
				varByKey[tr.Key] = vid
			}
			if len(levels) > 0 {
				grouped[m.ID] = map[string]any{"displayName": m.DisplayName, "supportedThinkingLevels": levels}
			}
			for _, k := range tierSortOrder {
				if vid := varByKey[k]; vid != "" {
					sortedIDs = append(sortedIDs, vid)
				}
			}
		}
	case "gemini_api_key":
		var slugs []string
		seen := map[string]bool{}
		for _, id := range cleanStringList(rec.RawDoc["available_models"]) {
			slug := strings.TrimPrefix(id, "models/")
			if slug == "" || reNonChatGemini.MatchString(slug) || seen[strings.ToLower(slug)] {
				continue
			}
			seen[strings.ToLower(slug)] = true
			slugs = append(slugs, slug)
		}
		if len(slugs) == 0 {
			slugs = append(slugs, defaultGeminiBYOKSlugs...)
		}
		sort.SliceStable(slugs, func(i, j int) bool { return geminiRank(slugs[i]) < geminiRank(slugs[j]) })
		nextPh := 1530
		cw := rec.ContextWindow
		if cw <= 0 {
			cw = 1048576
		}
		for _, slug := range slugs {
			if nextPh > 1650 {
				break
			}
			baseName := formatTitleSlug(slug)
			if isThinkingGemini(slug) && nextPh+3 <= 1650 {
				var levels []map[string]any
				varByKey := map[string]string{}
				for _, tr := range reasoningTiers {
					ph := fmt.Sprintf("MODEL_PLACEHOLDER_M%d", nextPh)
					nextPh++
					vid := slug + "-" + tr.Key
					models[vid] = map[string]any{
						"displayName":        fmt.Sprintf("%s (%s)", baseName, tr.Label),
						"model":              ph,
						"maxTokens":          cw,
						"maxOutputTokens":    65536,
						"supportsImages":     true,
						"supportsVideo":      true,
						"supportsThinking":   true,
						"thinkingLevel":      tr.Level,
						"recommended":        true,
						"apiProvider":        "API_PROVIDER_GOOGLE_GEMINI",
						"modelProvider":      "MODEL_PROVIDER_GOOGLE",
						"tokenizerType":      "LLAMA_WITH_SPECIAL",
						"supportedMimeTypes": sharedMimeTypes,
						"quotaInfo":          quotaInfo,
					}
					levels = append(levels, map[string]any{"thinkingSuffix": tr.Key, "thinkingDisplayName": tr.Label})
					varByKey[tr.Key] = vid
				}
				grouped[slug] = map[string]any{"displayName": baseName, "supportedThinkingLevels": levels}
				for _, k := range tierSortOrder {
					if vid := varByKey[k]; vid != "" {
						sortedIDs = append(sortedIDs, vid)
					}
				}
			} else {
				ph := fmt.Sprintf("MODEL_PLACEHOLDER_M%d", nextPh)
				nextPh++
				models[slug] = map[string]any{
					"displayName":        baseName,
					"model":              ph,
					"maxTokens":          cw,
					"maxOutputTokens":    65536,
					"supportsImages":     true,
					"supportsThinking":   false,
					"recommended":        true,
					"apiProvider":        "API_PROVIDER_GOOGLE_GEMINI",
					"modelProvider":      "MODEL_PROVIDER_GOOGLE",
					"tokenizerType":      "LLAMA_WITH_SPECIAL",
					"supportedMimeTypes": sharedMimeTypes,
					"quotaInfo":          quotaInfo,
				}
				sortedIDs = append(sortedIDs, slug)
			}
		}
	case "custom_endpoint":
		entries := customEndpointCatalogEntries(rec)
		offset := customEndpointSlotOffset(cs, rec)
		for idx, sp := range entries {
			slot := offset + idx
			if slot >= 200 {
				break
			}
			uiKey := makeCustomUIKey(sp.ID)
			ph := fmt.Sprintf("MODEL_PLACEHOLDER_M%d", 1250+slot)
			models[uiKey] = map[string]any{
				"displayName":        sp.DisplayName,
				"model":              ph,
				"maxTokens":          sp.ContextWindow,
				"maxOutputTokens":    sp.MaxOutput,
				"supportsImages":     sp.SupportsImage,
				"supportsThinking":   sp.SupportsThink,
				"recommended":        true,
				"apiProvider":        "API_PROVIDER_GOOGLE_GEMINI",
				"modelProvider":      "MODEL_PROVIDER_GOOGLE",
				"tokenizerType":      "LLAMA_WITH_SPECIAL",
				"supportedMimeTypes": sharedMimeTypes,
				"quotaInfo":          map[string]any{"remainingFraction": 1.0},
			}
			sortedIDs = append(sortedIDs, uiKey)
		}
	default:
		return nil
	}

	var defaultID string
	if len(sortedIDs) > 0 {
		defaultID = sortedIDs[0]
	}
	sorts := []any{}
	if len(sortedIDs) > 0 {
		sorts = []any{map[string]any{"displayName": "Recommended", "groups": []any{map[string]any{"modelIds": sortedIDs}}}}
	}
	out := map[string]any{
		"models":             models,
		"groupedModels":      grouped,
		"agentModelSorts":    sorts,
		"deprecatedModelIds": map[string]any{},
	}
	if defaultID != "" {
		out["defaultAgentModelId"] = defaultID
	}
	return out
}
