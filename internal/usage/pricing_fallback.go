package usage

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// PricingFamilyRule maps keyword substrings (e.g. "opus", "flash") to [input, output, cacheRead] USD/1M token rates.
type PricingFamilyRule struct {
	Match []string   `json:"match"`
	Rate  [3]float64 `json:"rate"`
}

// PricingFallbackConfig controls flexible, non-hardcoded fallback pricing for unknown or future models.
type PricingFallbackConfig struct {
	Enabled     bool                `json:"enabled"`
	DefaultRate [3]float64          `json:"defaultRate"` // [input, output, cacheRead] USD per 1M tokens
	FamilyRules []PricingFamilyRule `json:"familyRules,omitempty"`
}

var (
	fallbackCfgMu    sync.RWMutex
	fallbackCfgCache PricingFallbackConfig
	fallbackCfgPath  string
	fallbackCfgAt    time.Time
)

// DefaultPricingFallbackConfig returns the built-in default fallback pricing configuration (overridable via experiments.json / model_prices.json).
func DefaultPricingFallbackConfig() PricingFallbackConfig {
	return PricingFallbackConfig{
		Enabled:     true,
		DefaultRate: [3]float64{2.0, 12.0, 0.2},
		FamilyRules: []PricingFamilyRule{
			{Match: []string{"opus"}, Rate: [3]float64{5.0, 25.0, 0.5}},
			{Match: []string{"claude", "sonnet"}, Rate: [3]float64{3.0, 15.0, 0.3}},
			{Match: []string{"haiku"}, Rate: [3]float64{1.0, 5.0, 0.1}},
			{Match: []string{"flash", "mini", "lite", "carbon", "argon"}, Rate: [3]float64{0.5, 3.0, 0.05}},
			{Match: []string{"gemini", "hydrogen", "neon", "orchestrator"}, Rate: [3]float64{2.0, 12.0, 0.2}},
			{Match: []string{"gpt", "codex", "o3", "o4"}, Rate: [3]float64{2.0, 12.0, 0.2}},
			{Match: []string{"deepseek"}, Rate: [3]float64{0.55, 2.19, 0.14}},
			{Match: []string{"grok"}, Rate: [3]float64{3.0, 15.0, 0.75}},
		},
	}
}

// InvalidatePricingCache flushes cached custom model rates, resolved rate lookups, and fallback pricing settings.
func InvalidatePricingCache() {
	customRatesMu.Lock()
	customRates = nil
	customRatesPath = ""
	customRatesAt = time.Time{}
	resolvedRateCache = nil
	resolvedRateMiss = nil
	customRatesMu.Unlock()

	fallbackCfgMu.Lock()
	fallbackCfgPath = ""
	fallbackCfgAt = time.Time{}
	fallbackCfgMu.Unlock()
}

func sanitizeRateTriple(in [3]float64) ([3]float64, bool) {
	var out [3]float64
	for i, v := range in {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 10000 {
			return [3]float64{}, false
		}
		out[i] = v
	}
	return out, true
}

func parseRateTripleAny(v any) ([3]float64, bool) {
	switch x := v.(type) {
	case []any:
		if len(x) != 3 {
			return [3]float64{}, false
		}
		return sanitizeRateTriple([3]float64{asFloat(x[0]), asFloat(x[1]), asFloat(x[2])})
	case map[string]any:
		_, hasIn := x["input"]
		_, hasOut := x["output"]
		_, hasCr := x["cacheRead"]
		_, hasCrSnake := x["cache_read"]
		if !hasIn && !hasOut && !hasCr && !hasCrSnake {
			return [3]float64{}, false
		}
		cr := asFloat(x["cacheRead"])
		if !hasCr && hasCrSnake {
			cr = asFloat(x["cache_read"])
		}
		return sanitizeRateTriple([3]float64{asFloat(x["input"]), asFloat(x["output"]), cr})
	default:
		return [3]float64{}, false
	}
}

func parseFamilyRulesAny(v any) []PricingFamilyRule {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	var rules []PricingFamilyRule
	for _, item := range arr {
		m, okM := item.(map[string]any)
		if !okM {
			continue
		}
		rawMatches, okMatches := m["match"].([]any)
		if !okMatches || len(rawMatches) == 0 {
			continue
		}
		var keywords []string
		for _, kw := range rawMatches {
			if s, okS := kw.(string); okS {
				if trimmed := strings.ToLower(strings.TrimSpace(s)); trimmed != "" {
					keywords = append(keywords, trimmed)
				}
			}
		}
		if len(keywords) == 0 {
			continue
		}
		rate, okRate := parseRateTripleAny(m["rate"])
		if !okRate {
			continue
		}
		rules = append(rules, PricingFamilyRule{Match: keywords, Rate: rate})
	}
	return rules
}

// LoadPricingFallbackConfig reads user-configured fallback pricing flag, default rate, and family rules
// from ~/.config/antigravity/model_prices.json and ~/.config/antigravity/experiments.json.
func LoadPricingFallbackConfig() PricingFallbackConfig {
	cfgDir := paths.ConfigDir()
	fallbackCfgMu.RLock()
	if fallbackCfgPath == cfgDir && !fallbackCfgAt.IsZero() && time.Since(fallbackCfgAt) < 15*time.Second {
		cp := cloneFallbackConfig(fallbackCfgCache)
		fallbackCfgMu.RUnlock()
		return cp
	}
	fallbackCfgMu.RUnlock()

	cfg := DefaultPricingFallbackConfig()

	// 1. Optional overrides in model_prices.json (defaultRate / familyRules)
	if raw, err := os.ReadFile(filepath.Join(cfgDir, "model_prices.json")); err == nil {
		var doc map[string]any
		if json.Unmarshal(raw, &doc) == nil && doc != nil {
			if r, ok := parseRateTripleAny(doc["defaultRate"]); ok {
				cfg.DefaultRate = r
			}
			if rules := parseFamilyRulesAny(doc["familyRules"]); len(rules) > 0 {
				cfg.FamilyRules = rules
			}
		}
	}

	// 2. Settings & feature flag overrides in experiments.json (highest precedence)
	if raw, err := os.ReadFile(filepath.Join(cfgDir, "experiments.json")); err == nil {
		var doc map[string]any
		if json.Unmarshal(raw, &doc) == nil && doc != nil {
			if flags, ok := doc["flags"].(map[string]any); ok {
				if b, okB := flags["enable-pricing-fallback"].(bool); okB {
					cfg.Enabled = b
				}
			}
			if cMap, ok := doc["config"].(map[string]any); ok {
				if r, okR := parseRateTripleAny(cMap["defaultModelPricing"]); okR {
					cfg.DefaultRate = r
				}
				if rules := parseFamilyRulesAny(cMap["pricingFamilyRules"]); len(rules) > 0 {
					cfg.FamilyRules = rules
				}
			}
		}
	}

	fallbackCfgMu.Lock()
	fallbackCfgCache = cloneFallbackConfig(cfg)
	fallbackCfgPath = cfgDir
	fallbackCfgAt = time.Now()
	fallbackCfgMu.Unlock()
	return cfg
}

func cloneFallbackConfig(in PricingFallbackConfig) PricingFallbackConfig {
	out := in
	if len(in.FamilyRules) > 0 {
		out.FamilyRules = make([]PricingFamilyRule, len(in.FamilyRules))
		for i, r := range in.FamilyRules {
			out.FamilyRules[i] = PricingFamilyRule{
				Match: append([]string(nil), r.Match...),
				Rate:  r.Rate,
			}
		}
	}
	return out
}

// ResolveFallbackRate computes a flexible, crash-proof fallback ModelRate for unlisted/future models
// when enable-pricing-fallback is enabled in settings. Returns ContextLimit=0 so session limits are never clobbered.
func ResolveFallbackRate(normModel string) (ModelRate, bool) {
	norm := strings.ToLower(strings.TrimSpace(normModel))
	if norm == "" || norm == "unknown" {
		return ModelRate{}, false
	}
	cfg := LoadPricingFallbackConfig()
	if !cfg.Enabled {
		return ModelRate{}, false
	}
	for _, rule := range cfg.FamilyRules {
		for _, kw := range rule.Match {
			if kw != "" && strings.Contains(norm, kw) {
				return ModelRate{
					Input:     rule.Rate[0],
					Output:    rule.Rate[1],
					CacheRead: rule.Rate[2],
				}, true
			}
		}
	}
	return ModelRate{
		Input:     cfg.DefaultRate[0],
		Output:    cfg.DefaultRate[1],
		CacheRead: cfg.DefaultRate[2],
	}, true
}
