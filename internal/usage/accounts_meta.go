package usage

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/accounts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func accountsDirPath() string {
	if custom := strings.TrimSpace(os.Getenv("ANTIGRAVITY_ACCOUNTS_DIR")); custom != "" {
		return custom
	}
	return filepath.Join(paths.ConfigDir(), "accounts")
}

func brainDirPath() string {
	return filepath.Join(paths.HomeDir(), ".gemini", "antigravity", "brain")
}

func inferProvider(doc map[string]any, email string) string {
	if p, _ := doc["provider"].(string); p != "" {
		switch strings.ToLower(strings.TrimSpace(p)) {
		case "codex":
			return "codex_oauth"
		case "codex_oauth", "openai_api_key", "gemini_api_key", "custom_endpoint", "google_oauth":
			return strings.ToLower(strings.TrimSpace(p))
		}
	}
	low := strings.ToLower(strings.TrimSpace(email))
	switch {
	case strings.HasPrefix(low, "codex-"):
		return "codex_oauth"
	case strings.HasPrefix(low, "openai-key-"):
		return "openai_api_key"
	case strings.HasPrefix(low, "gemini-key-"):
		return "gemini_api_key"
	case strings.HasPrefix(low, "custom-"):
		return "custom_endpoint"
	default:
		return "google_oauth"
	}
}

func loadAccountsMetaAndBindings() (map[string]AccountMeta, map[string]string) {
	dir := accountsDirPath()
	if filepath.Clean(dir) == filepath.Clean(accounts.AccountsDir()) {
		if cs := accounts.GetCachedStore(); cs != nil {
			metaMap := make(map[string]AccountMeta, len(cs.Ordered))
			bindings := make(map[string]string, len(cs.Bindings))
			for k, v := range cs.Bindings {
				if strings.HasPrefix(k, "__") {
					continue
				}
				switch vt := v.(type) {
				case string:
					if em := strings.TrimSpace(vt); em != "" {
						bindings[k] = em
					}
				case map[string]any:
					if em, _ := vt["email"].(string); strings.TrimSpace(em) != "" {
						bindings[k] = strings.TrimSpace(em)
					}
				}
			}
			for _, rec := range cs.Ordered {
				if rec == nil || strings.TrimSpace(rec.Email) == "" {
					continue
				}
				prov := rec.Provider
				if prov == "codex" {
					prov = "codex_oauth"
				}
				disp := strings.TrimSpace(rec.DisplayEmail)
				if disp == "" {
					disp = rec.Email
					if prov == "codex_oauth" && strings.HasPrefix(strings.ToLower(rec.Email), "codex-") && strings.Contains(rec.Email[6:], "@") {
						disp = rec.Email[6:]
					} else if (prov == "gemini_api_key" || prov == "openai_api_key" || prov == "custom_endpoint") && strings.TrimSpace(rec.Label) != "" {
						disp = strings.TrimSpace(rec.Label)
					}
				}
				var activeModel string
				if rec.RawDoc != nil {
					activeModel, _ = rec.RawDoc["active_model"].(string)
					if activeModel == "" {
						activeModel, _ = rec.RawDoc["default_model"].(string)
					}
				}
				metaMap[strings.ToLower(rec.Email)] = AccountMeta{
					Email:               rec.Email,
					DisplayEmail:        disp,
					Provider:            prov,
					ActiveModel:         strings.TrimSpace(activeModel),
					AvailableModels:     rec.AvailableModels,
					ContextWindow:       rec.ContextWindow,
					ModelContextWindows: rec.ModelContextWindows,
				}
			}
			return metaMap, bindings
		}
	}
	metaMap := map[string]AccountMeta{}
	bindings := map[string]string{}

	if rawB, err := os.ReadFile(filepath.Join(dir, "bindings.json")); err == nil {
		var bDoc map[string]any
		if json.Unmarshal(rawB, &bDoc) == nil {
			for k, v := range bDoc {
				if strings.HasPrefix(k, "__") {
					continue
				}
				switch vt := v.(type) {
				case string:
					if strings.TrimSpace(vt) != "" {
						bindings[k] = strings.TrimSpace(vt)
					}
				case map[string]any:
					if em, _ := vt["email"].(string); strings.TrimSpace(em) != "" {
						bindings[k] = strings.TrimSpace(em)
					}
				}
			}
		}
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		return metaMap, bindings
	}
	for _, ent := range entries {
		name := ent.Name()
		if ent.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		if name == "bindings.json" || name == "account_order.json" || name == "router_policy.json" || name == "subagent_policy.json" || name == "oauth_credentials.json" {
			continue
		}
		raw, rErr := os.ReadFile(filepath.Join(dir, name))
		if rErr != nil {
			continue
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			continue
		}
		em, _ := doc["email"].(string)
		em = strings.TrimSpace(em)
		if em == "" {
			em = strings.TrimSuffix(name, ".json")
		}
		prov := inferProvider(doc, em)
		label, _ := doc["label"].(string)
		if label == "" {
			label, _ = doc["name"].(string)
		}
		label = strings.TrimSpace(label)
		disp, _ := doc["display_email"].(string)
		disp = strings.TrimSpace(disp)
		if disp == "" {
			disp = em
			if prov == "codex_oauth" && strings.HasPrefix(strings.ToLower(em), "codex-") && strings.Contains(em[6:], "@") {
				disp = em[6:]
			} else if (prov == "gemini_api_key" || prov == "openai_api_key" || prov == "custom_endpoint") && label != "" {
				disp = label
			}
		}
		activeModel, _ := doc["active_model"].(string)
		if activeModel == "" {
			activeModel, _ = doc["default_model"].(string)
		}
		var avail []string
		if rawAv, ok := doc["available_models"].([]any); ok {
			for _, it := range rawAv {
				if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
					avail = append(avail, strings.TrimSpace(s))
				}
			}
		}
		cw := int(asFloat(doc["context_window"]))
		mcw := map[string]int{}
		if rawMcw, ok := doc["model_context_windows"].(map[string]any); ok {
			for mk, mv := range rawMcw {
				if iv := int(asFloat(mv)); iv > 0 {
					mcw[strings.ToLower(mk)] = iv
				}
			}
		}
		metaMap[strings.ToLower(em)] = AccountMeta{
			Email:               em,
			DisplayEmail:        disp,
			Provider:            prov,
			ActiveModel:         strings.TrimSpace(activeModel),
			AvailableModels:     avail,
			ContextWindow:       cw,
			ModelContextWindows: mcw,
		}
	}
	return metaMap, bindings
}

func lookupAccountMeta(metaMap map[string]AccountMeta, email string) AccountMeta {
	em := strings.TrimSpace(email)
	if em != "" {
		if m, ok := metaMap[strings.ToLower(em)]; ok {
			return m
		}
	}
	prov := inferProvider(nil, em)
	if strings.EqualFold(em, "unbound") {
		return AccountMeta{Email: "unbound", DisplayEmail: "Unattributed (Legacy)", Provider: prov}
	}
	if em == "" {
		em = "Primary (Native)"
	}
	return AccountMeta{Email: em, DisplayEmail: em, Provider: prov}
}

func readContextTargetSetting() int {
	raw, err := os.ReadFile(filepath.Join(paths.ConfigDir(), "experiments.json"))
	if err != nil {
		return 0
	}
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return 0
	}
	if cfg, ok := doc["config"].(map[string]any); ok {
		return int(asFloat(cfg["contextTarget"]))
	}
	return 0
}
