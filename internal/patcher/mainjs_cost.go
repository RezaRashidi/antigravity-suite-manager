package patcher

import "github.com/RezaRashidi/antigravity-suite-manager/internal/mainjspatch"

// CostRepricerFamilyRule defines one configurable keyword-to-rate fallback rule ([input, output, cacheRead] USD per 1M tokens).
type CostRepricerFamilyRule = mainjspatch.CostRepricerFamilyRule

// CostRepricerConfig supplies all model prices and optional fallback pricing rules dynamically (zero hardcoded JS prices).
type CostRepricerConfig = mainjspatch.CostRepricerConfig

const costRepricerFactoryJS = mainjspatch.CostRepricerFactoryJS

// PatchCostRepricer wraps costSummary assignments using an exact-match priceTable ([input, output, cacheRead] per 1M tokens).
func PatchCostRepricer(source string, priceTable map[string][3]float64) (string, int) {
	return mainjspatch.PatchCostRepricer(source, priceTable)
}

// PatchCostRepricerWithConfig wraps costSummary assignments in jetskiAgent/main.js with a data-driven,
// crash-proof repricer configured dynamically from settings (zero hardcoded JS fallback rates).
func PatchCostRepricerWithConfig(source string, cfg CostRepricerConfig) (string, int) {
	return mainjspatch.PatchCostRepricerWithConfig(source, cfg)
}
