package usage

import (
	"testing"
)

func TestBuildSessionBreakdownsMultiAccountAndOrchestratorModels(t *testing.T) {
	meta := map[string]AccountMeta{
		"primary@example.com":   {Email: "primary@example.com", DisplayEmail: "primary@example.com", Provider: "google_oauth"},
		"secondary@example.com": {Email: "secondary@example.com", DisplayEmail: "secondary@example.com", Provider: "codex_oauth"},
	}
	turns := []ScannedTurn{
		{
			StepIndex:       1,
			AccountEmail:    "primary@example.com",
			Model:           "internal-orchestrator",
			Steps:           2,
			InputTokens:     1500,
			CacheReadTokens: 8500,
			OutputTokens:    400,
			ThoughtsTokens:  120,
			CostUSD:         0.015,
			SavingsUSD:      0.025,
			TokPerSec:       180.0,
			ModelBreakdown: []TurnModelBreakdown{
				{Model: "gemini-pro-orchestrator", Steps: 1, InputTokens: 500, CacheReadTokens: 4500, OutputTokens: 200, ThoughtsTokens: 50, CostUSD: 0.005, SavingsUSD: 0.01},
				{Model: "claude-sonnet-4-6", Steps: 1, InputTokens: 1000, CacheReadTokens: 4000, OutputTokens: 200, ThoughtsTokens: 70, CostUSD: 0.010, SavingsUSD: 0.015},
			},
		},
		{
			StepIndex:       2,
			AccountEmail:    "secondary@example.com",
			Model:           "gpt-5.4",
			Steps:           1,
			InputTokens:     2000,
			CacheReadTokens: 2000,
			OutputTokens:    300,
			CostUSD:         0.020,
			SavingsUSD:      0.005,
			TokPerSec:       95.0,
		},
	}
	subagents := []SubagentStat{
		{SubagentID: "sub-1", Role: "Researcher", State: "done", Turns: 3, Tokens: 6000, CostUSD: 0.012},
	}

	res := BuildSessionBreakdowns(turns, nil, "primary@example.com", "internal-orchestrator", meta, nil, subagents)
	if len(res.Accounts) != 2 {
		t.Fatalf("expected 2 accounts in breakdown, got %d: %+v", len(res.Accounts), res.Accounts)
	}
	if len(res.Models) != 3 {
		t.Fatalf("expected 3 expanded models (Carbon + Claude + GPT-5.4), got %d: %+v", len(res.Models), res.Models)
	}
	if res.TotalTokens != 14700 {
		t.Fatalf("expected main total tokens 14700, got %d", res.TotalTokens)
	}
	if res.SubagentRollup.Count != 1 || res.SubagentRollup.TotalTokens != 6000 {
		t.Fatalf("unexpected subagent rollup: %+v", res.SubagentRollup)
	}
	if res.CombinedTokens != 20700 || res.CombinedCostUSD != 0.047 {
		t.Fatalf("expected combined 20700 / $0.047, got %d / $%v", res.CombinedTokens, res.CombinedCostUSD)
	}
}

func TestBuildSessionBreakdownsMemTurnsFallback(t *testing.T) {
	meta := map[string]AccountMeta{
		"primary@example.com": {Email: "primary@example.com", DisplayEmail: "primary@example.com", Provider: "google_oauth"},
	}
	mem := []TurnRecord{
		{CascadeID: "c1", Account: "primary@example.com", Model: "claude-opus-4-6", PromptTok: 400, CachedTok: 1600, OutputTok: 100, CostUSD: 0.01, TokPerSec: 120},
		{CascadeID: "c1", Account: "secondary@example.com", Model: "gemini-2.5-flash", PromptTok: 200, CachedTok: 800, OutputTok: 50, CostUSD: 0.002, TokPerSec: 210},
	}
	res := BuildSessionBreakdowns(nil, nil, "", "", meta, mem, nil)
	if len(res.Accounts) != 2 || len(res.Models) != 2 {
		t.Fatalf("expected 2 accounts and 2 models from memTurns, got acc=%d mod=%d", len(res.Accounts), len(res.Models))
	}
	if res.TotalTokens != 3150 {
		t.Fatalf("expected total 3150, got %d", res.TotalTokens)
	}
}

func TestBuildSessionBreakdownsUsesBucketsForMidTurnAccountSwitches(t *testing.T) {
	meta := map[string]AccountMeta{
		"primary@example.com":   {Email: "primary@example.com", DisplayEmail: "primary@example.com", Provider: "google_oauth"},
		"secondary@example.com": {Email: "secondary@example.com", DisplayEmail: "secondary@example.com", Provider: "google_oauth"},
		"tertiary@example.com":  {Email: "tertiary@example.com", DisplayEmail: "tertiary@example.com", Provider: "codex_oauth"},
	}
	// Simulate a single grouped turn whose AccountEmail was overwritten to tertiary@example.com on the last step,
	// while per-step ScannedBuckets recorded all 3 accounts and 2 models cleanly.
	turns := []ScannedTurn{
		{StepIndex: 12, UserStepIndex: 1, AccountEmail: "tertiary@example.com", Model: "gpt-6.3-astra", Steps: 12, InputTokens: 3000, CacheReadTokens: 9000, OutputTokens: 600, TokPerSec: 150},
	}
	buckets := []ScannedBucket{
		{Day: "2026-12-14", HourKey: "2026-12-14T12", AccountEmail: "primary@example.com", Model: "gemini-4-hydrogen-high", Turns: 5, Inp: 1000, Cache: 4000, Out: 200, Cost: 0.01},
		{Day: "2026-12-14", HourKey: "2026-12-14T12", AccountEmail: "secondary@example.com", Model: "gemini-4-hydrogen-high", Turns: 4, Inp: 1000, Cache: 3000, Out: 200, Cost: 0.008},
		{Day: "2026-12-14", HourKey: "2026-12-14T13", AccountEmail: "tertiary@example.com", Model: "gpt-6.3-astra", Turns: 3, Inp: 1000, Cache: 2000, Out: 200, Cost: 0.012},
	}
	res := BuildSessionBreakdowns(turns, buckets, "primary@example.com", "gemini-4-hydrogen-high", meta, nil, nil)
	if len(res.Accounts) != 3 {
		t.Fatalf("expected all 3 accounts from buckets even when ScannedTurn only kept last account, got %d: %+v", len(res.Accounts), res.Accounts)
	}
	if len(res.Models) != 2 {
		t.Fatalf("expected 2 models from buckets, got %d: %+v", len(res.Models), res.Models)
	}
	if res.TotalTokens != 12600 {
		t.Fatalf("expected total 12600 from buckets, got %d", res.TotalTokens)
	}
}

func TestPricingOverridesAndFallbackRoundTrip(t *testing.T) {
	t.Cleanup(func() {
		_ = DeleteModelPriceOverride("unit-test-model-x")
		_ = SavePricingFallbackSettings(nil, nil, nil, true)
	})

	customRate := ModelRate{Name: "Unit Test Model X", Input: 4.5, Output: 18.0, CacheRead: 0.45, ContextLimit: 128000}
	if err := SaveModelPriceOverride("unit-test-model-x", customRate); err != nil {
		t.Fatalf("SaveModelPriceOverride failed: %v", err)
	}
	_, _, customKeys, _ := ExportRatesDetailed()
	if !customKeys["unit-test-model-x"] {
		t.Fatalf("expected unit-test-model-x in customKeys, got %+v", customKeys)
	}
	resolved, ok := ResolveRate("unit-test-model-x")
	if !ok || resolved.Input != 4.5 || resolved.Output != 18.0 || resolved.CacheRead != 0.45 {
		t.Fatalf("unexpected resolved rate: %+v (ok=%v)", resolved, ok)
	}

	// Reject out-of-range prices fail-closed.
	if err := SaveModelPriceOverride("unit-test-model-x", ModelRate{Input: -1, Output: 5, CacheRead: 0.5}); err == nil {
		t.Fatalf("expected negative rate to fail validation")
	}

	if err := DeleteModelPriceOverride("unit-test-model-x"); err != nil {
		t.Fatalf("DeleteModelPriceOverride failed: %v", err)
	}
	_, _, customKeysAfter, _ := ExportRatesDetailed()
	if customKeysAfter["unit-test-model-x"] {
		t.Fatalf("expected override removed after delete")
	}

	def := [3]float64{3.2, 16.0, 0.32}
	if err := SavePricingFallbackSettings(nil, &def, nil, false); err != nil {
		t.Fatalf("SavePricingFallbackSettings failed: %v", err)
	}
	if cfg := LoadPricingFallbackConfig(); cfg.DefaultRate != def {
		t.Fatalf("expected fallback default %v, got %v", def, cfg.DefaultRate)
	}
	if err := SavePricingFallbackSettings(nil, nil, nil, true); err != nil {
		t.Fatalf("reset SavePricingFallbackSettings failed: %v", err)
	}
	if cfg := LoadPricingFallbackConfig(); cfg.DefaultRate != DefaultPricingFallbackConfig().DefaultRate {
		t.Fatalf("expected factory reset default rate, got %v", cfg.DefaultRate)
	}
}

func TestResolveBoundAccountAndUnattributedLabel(t *testing.T) {
	bindings := map[string]string{
		"parent-1": "primary@example.com",
		"child-2":  "secondary@example.com",
		"parent-u": "unbound",
	}
	parentOf := map[string]string{
		"child-1":      "parent-1",
		"grandchild-1": "child-1",
		"child-2":      "parent-1",
		"child-u":      "parent-u",
		"cycle-a":      "cycle-b",
		"cycle-b":      "cycle-a",
	}
	cases := map[string]string{
		"parent-1":     "primary@example.com",
		"child-1":      "primary@example.com",
		"grandchild-1": "primary@example.com",
		"child-2":      "secondary@example.com",
		"child-u":      "unbound",
		"cycle-a":      "unbound",
		"orphan":       "unbound",
	}
	for cid, want := range cases {
		if got := resolveBoundAccount(cid, bindings, parentOf); got != want {
			t.Fatalf("resolveBoundAccount(%q) = %q, want %q", cid, got, want)
		}
	}
	if m := lookupAccountMeta(map[string]AccountMeta{}, "unbound"); m.DisplayEmail != "Unattributed (Legacy)" {
		t.Fatalf("expected Unattributed (Legacy) display email, got %+v", m)
	}
	if norm, disp, _ := resolveSessionAccountMeta(map[string]AccountMeta{}, "unbound"); norm != "unbound" || disp != "Unattributed (Legacy)" {
		t.Fatalf("unexpected resolveSessionAccountMeta(unbound): norm=%q disp=%q", norm, disp)
	}
}
