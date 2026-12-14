package gateway

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
)

func geminiRank(slug string) int {
	s := strings.ToLower(slug)
	switch {
	case s == "gemini-4-hydrogen":
		return 1
	case strings.HasPrefix(s, "gemini-3.8"):
		return 2
	case strings.HasPrefix(s, "gemini-3.5-flash"):
		return 3
	case strings.HasPrefix(s, "gemini-3.1-pro"):
		return 5
	case strings.HasPrefix(s, "gemini-3-flash"):
		return 6
	case strings.HasPrefix(s, "gemini-2.5-pro"):
		return 10
	case strings.HasPrefix(s, "gemini-2.5-flash"):
		return 11
	case strings.HasPrefix(s, "gemini-"):
		return 20
	default:
		return 50
	}
}

func isThinkingGemini(slug string) bool {
	s := strings.ToLower(slug)
	if strings.HasPrefix(s, "gemma-") {
		return false
	}
	return strings.Contains(s, "2.5") || strings.Contains(s, "gemini-3") || strings.Contains(s, "gemini-4") || strings.Contains(s, "-latest")
}

func formatTitleSlug(slug string) string {
	parts := strings.Split(slug, "-")
	for i, w := range parts {
		if w == "" {
			continue
		}
		if w[0] >= 'a' && w[0] <= 'z' && !(len(w) > 1 && w[0] >= '0' && w[0] <= '9') {
			parts[i] = strings.ToUpper(w[:1]) + w[1:]
		}
	}
	return strings.Join(parts, " ")
}

// MergeCloudCodeCatalogJSONForAccount synthesizes isolated catalogs for non-Google providers while keeping inactive models hidden.
func MergeCloudCodeCatalogJSONForAccount(raw []byte, cs *accounts.CachedStore, activeRec *accounts.RawAccountRecord) []byte {
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		doc = map[string]any{"models": map[string]any{}}
	}
	origModels, _ := doc["models"].(map[string]any)
	if origModels == nil {
		origModels = map[string]any{}
	}
	// Strip stale -disabled shadows when healthy paid models exist
	hasHealthyPaid := false
	for k, v := range origModels {
		m, _ := v.(map[string]any)
		if !strings.HasSuffix(strings.ToLower(k), "-disabled") && (m == nil || m["disabled"] != true) {
			low := strings.ToLower(k)
			if strings.Contains(low, "gemini-4-") || strings.Contains(low, "5-5") {
				hasHealthyPaid = true
				break
			}
		}
	}
	if hasHealthyPaid {
		for k, v := range origModels {
			m, _ := v.(map[string]any)
			if strings.HasSuffix(strings.ToLower(k), "-disabled") || (m != nil && m["disabled"] == true) {
				delete(origModels, k)
			}
		}
	}

	if activeRec == nil && cs != nil {
		actEmail := cs.Snapshot.ActiveDefault
		if actEmail != "" {
			activeRec = cs.ByID[strings.ToLower(actEmail)]
		}
		if activeRec == nil && len(cs.Ordered) > 0 {
			activeRec = cs.Ordered[0]
		}
	}

	activeProv := "google_oauth"
	if activeRec != nil && activeRec.Provider != "" {
		activeProv = activeRec.Provider
	}
	if activeProv != "google_oauth" {
		if synth := buildProviderCatalogDoc(activeRec); synth != nil {
			synthModels, _ := synth["models"].(map[string]any)
			usedPh := map[string]bool{}
			for _, v := range synthModels {
				if vm, ok := v.(map[string]any); ok {
					if ph, _ := vm["model"].(string); ph != "" {
						usedPh[ph] = true
					}
				}
			}
			// Preserve existing upstream Google models as non-recommended so concurrent Google chats keep working.
			for k, v := range origModels {
				if _, exists := synthModels[k]; exists {
					continue
				}
				if vm, ok := v.(map[string]any); ok {
					if ph, _ := vm["model"].(string); ph != "" && usedPh[ph] {
						continue
					}
					cp := make(map[string]any, len(vm)+1)
					for mk, mv := range vm {
						cp[mk] = mv
					}
					cp["recommended"] = false
					synthModels[k] = cp
				}
			}
			doc["models"] = synthModels
			doc["groupedModels"] = synth["groupedModels"]
			doc["agentModelSorts"] = synth["agentModelSorts"]
			doc["deprecatedModelIds"] = synth["deprecatedModelIds"]
			if defID, ok := synth["defaultAgentModelId"]; ok {
				doc["defaultAgentModelId"] = defID
			}
			for _, staleKey := range []string{
				"tieredModelIds",
				"tabModelIds",
				"commandModelIds",
				"commitMessageModelIds",
				"mqueryModelIds",
				"webSearchModelIds",
				"audioTranscriptionModelIds",
				"imageGenerationModelIds",
			} {
				delete(doc, staleKey)
			}
			if b, err := json.Marshal(doc); err == nil {
				return b
			}
		}
	}

	// Google OAuth active: keep Google recommended, add non-Google provider entries as recommended:false so concurrent sessions work.
	usedPh := map[string]bool{}
	for _, v := range origModels {
		if vm, ok := v.(map[string]any); ok {
			if ph, _ := vm["model"].(string); ph != "" {
				usedPh[ph] = true
			}
		}
	}
	if cs != nil {
		for _, rec := range cs.Ordered {
			if rec == nil || rec.Provider == "google_oauth" || rec.Provider == "" {
				continue
			}
			if synth := buildProviderCatalogDoc(rec); synth != nil {
				if sMods, ok := synth["models"].(map[string]any); ok {
					for k, v := range sMods {
						if _, exists := origModels[k]; exists {
							continue
						}
						if vm, ok := v.(map[string]any); ok {
							if ph, _ := vm["model"].(string); ph != "" && usedPh[ph] {
								continue
							} else if ph != "" {
								usedPh[ph] = true
							}
							vm["recommended"] = false
							origModels[k] = vm
						}
					}
				}
			}
		}
	}
	doc["models"] = origModels
	if out, err := json.Marshal(doc); err == nil {
		return out
	}
	return raw
}

func (d *DaemonServer) refreshNonGoogleAccounts(ctx context.Context, email string) {
	store := accounts.GetCachedStore()
	if store == nil {
		return
	}
	for _, rec := range store.Ordered {
		if rec == nil || rec.Provider == "" || rec.Provider == "google_oauth" {
			continue
		}
		if email != "" && !strings.EqualFold(rec.Email, email) {
			continue
		}
		if rec.Provider == "codex_oauth" || rec.Provider == "codex" {
			_ = accounts.FetchCodexQuotasAndModels(ctx, nil, rec)
		} else if (rec.Provider == "gemini_api_key" || rec.Provider == "openai_api_key") && rec.APIKey.Raw() != "" {
			if rec.BaseURL != "" || email != "" {
				if mods, err := accounts.DiscoverProviderModels(ctx, nil, rec.Provider, rec.BaseURL, rec.APIKey.Raw()); err == nil && len(mods) > 0 {
					_ = accounts.UpdateAccountFieldOnDisk(rec.Email, func(doc map[string]any) bool {
						doc["available_models"] = mods
						doc["model_count"] = len(mods)
						return true
					})
					accounts.InvalidateCache()
				}
			}
		}
	}
}
