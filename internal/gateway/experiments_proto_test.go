package gateway

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func TestInjectExperimentsOverridesProtoSchema(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	invalidateExperimentsConfigCache()

	// 1. Empty :listExperiments response must materialize flags as a repeated JSON array (never an object)
	// and must NOT inject unknown top-level "config" or unknown per-flag "enabled" fields.
	outList := injectExperimentsOverrides([]byte(`{}`), "/v1internal:listExperiments")
	var listDoc map[string]any
	if err := json.Unmarshal(outList, &listDoc); err != nil {
		t.Fatalf("unmarshal listExperiments: %v", err)
	}
	if _, badCfg := listDoc["config"]; badCfg {
		t.Fatalf("must not inject unknown top-level config field into ListExperimentsResponse: %s", string(outList))
	}
	flagsArr, ok := listDoc["flags"].([]any)
	if !ok || len(flagsArr) == 0 {
		t.Fatalf("expected flags to be a non-empty JSON array, got %T: %s", listDoc["flags"], string(outList))
	}
	found := map[string]map[string]any{}
	for _, item := range flagsArr {
		m, okM := item.(map[string]any)
		if !okM {
			t.Fatalf("flag element is not object: %#v", item)
		}
		if _, hasEnabled := m["enabled"]; hasEnabled {
			t.Fatalf("must not inject unknown 'enabled' field into proto ExperimentFlag: %#v", m)
		}
		name, _ := m["name"].(string)
		found[name] = m
	}
	for _, wantBool := range []string{
		"enable-conversation-forking",
		"enable-fork-in-new-worktree",
		"enable-fork-at-historical-step",
		"enable-fork-provenance",
		"enable-fork-with-subagents",
		"enable-cost-accumulator",
		"enable-context-usage-indicator",
		"enable-orchestrator-model-selection",
		"enable-notifications-settings",
	} {
		entry, exists := found[wantBool]
		if !exists || entry["boolValue"] != true {
			t.Fatalf("expected %s boolValue=true in flags array, got %#v", wantBool, entry)
		}
	}
	roles, okRoles := found["orchestrator-model-roles"]
	if !okRoles {
		t.Fatalf("expected orchestrator-model-roles flag in flags array")
	}
	if sv, _ := roles["stringValue"].(string); !strings.Contains(sv, "gemini-4-neon") {
		t.Fatalf("expected orchestrator-model-roles stringValue with neon/hydrogen, got %#v", roles)
	}

	// 2. Existing :listExperiments response with false fork flag gets flipped in-place while preserving experimentIds.
	existing := `{"experimentIds":["exp-a"],"flags":[{"name":"enable-conversation-forking","boolValue":false},{"name":"other-flag","intValue":7}]}`
	outExisting := injectExperimentsOverrides([]byte(existing), "/v1internal:listExperiments")
	var exDoc map[string]any
	if err := json.Unmarshal(outExisting, &exDoc); err != nil {
		t.Fatalf("unmarshal existing: %v", err)
	}
	exFlags, ok := exDoc["flags"].([]any)
	if !ok {
		t.Fatalf("expected flags array, got %T", exDoc["flags"])
	}
	var forkOK, otherIntOK bool
	for _, item := range exFlags {
		m, _ := item.(map[string]any)
		if m["name"] == "enable-conversation-forking" && m["boolValue"] == true {
			forkOK = true
		}
		if m["name"] == "other-flag" && m["intValue"] == float64(7) {
			otherIntOK = true
		}
	}
	if !forkOK || !otherIntOK {
		t.Fatalf("expected fork flipped true and intValue preserved: %s", string(outExisting))
	}

	// 3. :fetchConfig and :fetchDefaultConfig must populate experimentConfig.experimentFlags as array without top-level flags object.
	for _, cfgPath := range []string{"/v1internal:fetchConfig", "/v1beta:fetchDefaultConfig"} {
		if !isExperimentConfigRPC(cfgPath) {
			t.Fatalf("expected %s classified as experiment config RPC", cfgPath)
		}
		outFetch := injectExperimentsOverrides([]byte(`{}`), cfgPath)
		var fetchDoc map[string]any
		if err := json.Unmarshal(outFetch, &fetchDoc); err != nil {
			t.Fatalf("unmarshal %s: %v", cfgPath, err)
		}
		expCfg, ok := fetchDoc["experimentConfig"].(map[string]any)
		if !ok {
			t.Fatalf("expected experimentConfig object on %s, got %s", cfgPath, string(outFetch))
		}
		if arr, okArr := expCfg["experimentFlags"].([]any); !okArr || len(arr) == 0 {
			t.Fatalf("expected experimentConfig.experimentFlags array on %s, got %s", cfgPath, string(outFetch))
		}
	}

	// 4. :listExperiments also patches filteredFlags when present as array or map.
	withFiltered := `{"flags":[],"filteredFlags":[{"name":"enable-conversation-forking","boolValue":false}]}`
	outFiltered := injectExperimentsOverrides([]byte(withFiltered), "/v1internal:listExperiments")
	var ffDoc map[string]any
	if err := json.Unmarshal(outFiltered, &ffDoc); err != nil {
		t.Fatalf("unmarshal filteredFlags: %v", err)
	}
	ffArr, _ := ffDoc["filteredFlags"].([]any)
	var ffPatched bool
	for _, item := range ffArr {
		if m, ok := item.(map[string]any); ok && m["name"] == "enable-conversation-forking" && m["boolValue"] == true {
			ffPatched = true
		}
	}
	if !ffPatched {
		t.Fatalf("expected filteredFlags patched alongside flags: %s", string(outFiltered))
	}
}

func TestDevUIGetPatchedMainJSIncludesDevModeAndCostRepricer(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("HOME", tmp)
	t.Setenv("REAL_HOME", tmp)
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", filepath.Join(tmp, ".config", "antigravity"))
	invalidateExperimentsConfigCache()

	dv := &DevUIService{
		binPath:      "/virtual/language_server",
		checkedMtime: 12345,
		rawMainJS:    []byte(`function hydrate(b,c){b.costSummary!==void 0&&(c.costSummary=b.costSummary);return c;}`),
	}
	patched := string(dv.getPatchedMainJS())
	if !strings.Contains(patched, "g.devMode=true") {
		t.Fatalf("expected getPatchedMainJS preamble to force window.__APP_CONFIG__.devMode=true")
	}
	if !strings.Contains(patched, "function costRepricerFactory") {
		t.Fatalf("expected getPatchedMainJS to inject costRepricerFactory")
	}
	if !strings.Contains(patched, "c.costSummary=((function costRepricerFactory") {
		t.Fatalf("expected costSummary assignment to be wrapped with repricer")
	}
}
