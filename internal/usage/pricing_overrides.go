package usage

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// PricingOverrideRequest represents a POST /api/usage/pricing payload for updating
// per-model overrides in model_prices.json or fallback settings in experiments.json.
type PricingOverrideRequest struct {
	Action          string              `json:"action,omitempty"`
	ModelID         string              `json:"modelId,omitempty"`
	Name            string              `json:"name,omitempty"`
	Input           *float64            `json:"input,omitempty"`
	Output          *float64            `json:"output,omitempty"`
	CacheRead       *float64            `json:"cacheRead,omitempty"`
	ContextLimit    *int                `json:"contextLimit,omitempty"`
	DefaultRate     *[3]float64         `json:"defaultRate,omitempty"`
	FamilyRules     []PricingFamilyRule `json:"familyRules,omitempty"`
	FallbackEnabled *bool               `json:"fallbackEnabled,omitempty"`
}

// ValidateRateNumber ensures a token price (USD / 1M tokens) is finite and within [0..10000].
func ValidateRateNumber(v float64) error {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 10000 {
		return fmt.Errorf("invalid price rate %.4f: must be between 0 and 10000", v)
	}
	return nil
}

// NormalizeModelPriceKey canonicalizes a model identifier for pricing storage and lookup.
func NormalizeModelPriceKey(raw string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimPrefix(raw, "models/")))
}

// ExportRatesDetailed returns merged rates, compact triples, and maps identifying
// user-overridden keys in model_prices.json versus embedded defaults.
func ExportRatesDetailed() (
	models map[string]ModelRate,
	compact map[string][3]float64,
	customKeys map[string]bool,
	defaultKeys map[string]bool,
) {
	models, compact = ExportRates()
	defaultKeys = make(map[string]bool, len(defaultRates))
	for k := range defaultRates {
		defaultKeys[k] = true
	}
	customOnly := map[string]ModelRate{}
	loadRatesFile(filepath.Join(paths.ConfigDir(), "model_prices.json"), customOnly, false)
	customKeys = make(map[string]bool, len(customOnly))
	for k := range customOnly {
		customKeys[k] = true
	}
	return models, compact, customKeys, defaultKeys
}

func readModelPricesDocMap(fp string) (map[string]any, map[string]ModelRate) {
	doc := map[string]any{}
	models := map[string]ModelRate{}
	raw, err := os.ReadFile(fp)
	if err != nil {
		return doc, models
	}
	if json.Unmarshal(raw, &doc) != nil || doc == nil {
		doc = map[string]any{}
	}
	loadRatesFile(fp, models, false)
	// Upgrade legacy flat model maps cleanly into wrapped {"models": ...} format without losing entries.
	if _, hasModels := doc["models"]; !hasModels && len(models) > 0 {
		doc = map[string]any{}
	}
	return doc, models
}

// SaveModelPriceOverride validates and persists a per-model rate override into model_prices.json.
func SaveModelPriceOverride(modelID string, rate ModelRate) error {
	key := NormalizeModelPriceKey(modelID)
	if key == "" || len(key) > 128 {
		return fmt.Errorf("invalid model ID %q", modelID)
	}
	if err := ValidateRateNumber(rate.Input); err != nil {
		return err
	}
	if err := ValidateRateNumber(rate.Output); err != nil {
		return err
	}
	if err := ValidateRateNumber(rate.CacheRead); err != nil {
		return err
	}
	if rate.ContextLimit < 0 {
		return fmt.Errorf("invalid context limit %d", rate.ContextLimit)
	}

	if base, ok := defaultRates[key]; ok {
		if strings.TrimSpace(rate.Name) == "" {
			rate.Name = base.Name
		}
		if rate.ContextLimit == 0 {
			rate.ContextLimit = base.ContextLimit
		}
	}
	if strings.TrimSpace(rate.Name) == "" {
		rate.Name = key
	}

	fp := filepath.Join(paths.ConfigDir(), "model_prices.json")
	doc, models := readModelPricesDocMap(fp)
	models[key] = rate
	doc["models"] = models
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal model_prices.json: %w", err)
	}
	if err := safefs.WriteFileAtomic(fp, append(out, '\n'), 0o600); err != nil {
		return fmt.Errorf("write model_prices.json: %w", err)
	}
	InvalidatePricingCache()
	return nil
}

// DeleteModelPriceOverride removes a user override from model_prices.json so defaults apply again.
func DeleteModelPriceOverride(modelID string) error {
	key := NormalizeModelPriceKey(modelID)
	if key == "" {
		return fmt.Errorf("model ID is required")
	}
	fp := filepath.Join(paths.ConfigDir(), "model_prices.json")
	if _, err := os.Stat(fp); os.IsNotExist(err) {
		InvalidatePricingCache()
		return nil
	}
	doc, models := readModelPricesDocMap(fp)
	delete(models, key)
	doc["models"] = models
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal model_prices.json: %w", err)
	}
	if err := safefs.WriteFileAtomic(fp, append(out, '\n'), 0o600); err != nil {
		return fmt.Errorf("write model_prices.json: %w", err)
	}
	InvalidatePricingCache()
	return nil
}

// SavePricingFallbackSettings persists fallback flag, default rates, and optional family rules
// into experiments.json as the canonical store shared between the GUI and local gateway API.
func SavePricingFallbackSettings(enabled *bool, defaultRate *[3]float64, familyRules []PricingFamilyRule, resetDefault bool) error {
	if defaultRate != nil {
		for _, v := range *defaultRate {
			if err := ValidateRateNumber(v); err != nil {
				return err
			}
		}
	}
	for _, rule := range familyRules {
		for _, v := range rule.Rate {
			if err := ValidateRateNumber(v); err != nil {
				return err
			}
		}
	}

	cfgDir := paths.ConfigDir()
	expPath := filepath.Join(cfgDir, "experiments.json")
	doc := map[string]any{}
	if raw, err := os.ReadFile(expPath); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	if doc == nil {
		doc = map[string]any{}
	}
	flags, _ := doc["flags"].(map[string]any)
	if flags == nil {
		flags = map[string]any{}
	}
	cfg, _ := doc["config"].(map[string]any)
	if cfg == nil {
		cfg = map[string]any{}
	}

	if enabled != nil {
		flags["enable-pricing-fallback"] = *enabled
	}
	if resetDefault {
		def := DefaultPricingFallbackConfig().DefaultRate
		cfg["defaultModelPricing"] = map[string]float64{
			"input":     def[0],
			"output":    def[1],
			"cacheRead": def[2],
		}
		// Clear any stale defaultRate in model_prices.json so reset consistently applies.
		mpPath := filepath.Join(cfgDir, "model_prices.json")
		if _, err := os.Stat(mpPath); err == nil {
			mpDoc, models := readModelPricesDocMap(mpPath)
			if _, hasDef := mpDoc["defaultRate"]; hasDef {
				delete(mpDoc, "defaultRate")
				if len(models) > 0 {
					mpDoc["models"] = models
				}
				if rawMP, errM := json.MarshalIndent(mpDoc, "", "  "); errM == nil {
					_ = safefs.WriteFileAtomic(mpPath, append(rawMP, '\n'), 0o600)
				}
			}
		}
	} else if defaultRate != nil {
		cfg["defaultModelPricing"] = map[string]float64{
			"input":     (*defaultRate)[0],
			"output":    (*defaultRate)[1],
			"cacheRead": (*defaultRate)[2],
		}
	}
	if familyRules != nil {
		cfg["pricingFamilyRules"] = familyRules
	}

	doc["flags"] = flags
	doc["config"] = cfg
	out, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal experiments.json: %w", err)
	}
	if err := safefs.WriteFileAtomic(expPath, append(out, '\n'), 0o600); err != nil {
		return fmt.Errorf("write experiments.json: %w", err)
	}
	InvalidatePricingCache()
	return nil
}
