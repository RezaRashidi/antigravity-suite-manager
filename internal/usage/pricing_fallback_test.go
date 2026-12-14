package usage

import (
	"os"
	"path/filepath"
	"testing"
)

func TestConfigurableFallbackPricingAndFlagToggle(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(tmp, ".config"))
	cfgDir := filepath.Join(tmp, ".config", "antigravity")
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", cfgDir)
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	InvalidatePricingCache()
	t.Cleanup(InvalidatePricingCache)

	// 1. Default enabled: unknown future model uses defaultRate cleanly without clobbering context limit.
	rUnknown, ok := ResolveRate("quantum-nova-9-ultra")
	if !ok {
		t.Fatalf("expected fallback rate for unlisted future model when flag is enabled")
	}
	if rUnknown.Input != 2.0 || rUnknown.Output != 12.0 || rUnknown.CacheRead != 0.2 || rUnknown.ContextLimit != 0 {
		t.Fatalf("unexpected default fallback rate: %+v", rUnknown)
	}
	if dn := DisplayModelName("quantum-nova-9-ultra"); dn == "" {
		t.Fatalf("expected non-empty display name for unknown future model without recursion")
	}

	// 2. Family keyword rule matches future opus/flash models dynamically.
	rOpus, ok := ResolveRate("future-opus-9")
	if !ok || rOpus.Input != 5.0 || rOpus.Output != 25.0 || rOpus.CacheRead != 0.5 {
		t.Fatalf("expected opus family rule rate, got ok=%v %+v", ok, rOpus)
	}

	// 3. Custom defaultModelPricing + custom pricingFamilyRules in experiments.json override defaults cleanly.
	expJSON := `{
		"flags": {"enable-pricing-fallback": true},
		"config": {
			"defaultModelPricing": {"input": 1.5, "output": 7.5, "cacheRead": 0.15},
			"pricingFamilyRules": [{"match": ["quantum"], "rate": [4.0, 16.0, 0.4]}]
		}
	}`
	if err := os.WriteFile(filepath.Join(cfgDir, "experiments.json"), []byte(expJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	InvalidatePricingCache()

	rQuantum, ok := ResolveRate("quantum-nova-9-ultra")
	if !ok || rQuantum.Input != 4.0 || rQuantum.Output != 16.0 || rQuantum.CacheRead != 0.4 {
		t.Fatalf("expected custom family rule rate, got ok=%v %+v", ok, rQuantum)
	}
	rBrandNew, ok := ResolveRate("mystery-brand-new-v1")
	if !ok || rBrandNew.Input != 1.5 || rBrandNew.Output != 7.5 || rBrandNew.CacheRead != 0.15 {
		t.Fatalf("expected custom defaultModelPricing rate, got ok=%v %+v", ok, rBrandNew)
	}

	// 4. Disabling enable-pricing-fallback returns ok=false (cost $0) with zero crash.
	if err := os.WriteFile(filepath.Join(cfgDir, "experiments.json"), []byte(`{"flags":{"enable-pricing-fallback":false}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	InvalidatePricingCache()

	if rOff, okOff := ResolveRate("mystery-brand-new-v1"); okOff {
		t.Fatalf("expected no fallback rate when enable-pricing-fallback=false, got %+v", rOff)
	}
	if costOff := ComputeCostUSD("mystery-brand-new-v1", 100000, 0, 5000); costOff != 0 {
		t.Fatalf("expected $0 cost when fallback disabled, got %f", costOff)
	}
}
