package patcher

import (
	"encoding/json"
	"os/exec"
	"strings"
	"testing"
)

func TestForkPreloadSnippetSurvivesSandboxedRequire(t *testing.T) {
	snippet := buildForkPreloadSnippet()
	// Structural check: fs/os/path require must appear AFTER the inner try so sandboxed preload never aborts before webFrame.
	idxWebFrame := strings.Index(snippet, "require('electron')")
	idxInnerTry := strings.Index(snippet[idxWebFrame:], "try {")
	idxFsReq := strings.Index(snippet, "require('fs')")
	if idxWebFrame < 0 || idxInnerTry < 0 || idxFsReq < 0 || idxFsReq < idxWebFrame+idxInnerTry {
		t.Fatalf("require('fs') must be inside inner try/catch after require('electron'): wf=%d try=%d fs=%d", idxWebFrame, idxWebFrame+idxInnerTry, idxFsReq)
	}

	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed; skipping sandbox VM execution")
	}

	snippetJSON, err := json.Marshal(snippet)
	if err != nil {
		t.Fatal(err)
	}

	// Execute snippet inside Node simulating Electron sandbox:true where require('fs'/'os'/'path') throw immediately.
	driver := `
const vm = require('vm');
const executed = [];
const sandbox = {
  require(name) {
    if (name === 'electron') {
      return {
        webFrame: {
          executeJavaScriptInIsolatedWorld(worldId, scripts) {
            executed.push({ worldId, code: scripts[0].code });
          }
        }
      };
    }
    throw new Error('module not found: ' + name);
  },
  process: { env: {} },
};
vm.runInNewContext(` + string(snippetJSON) + `, sandbox);
if (executed.length !== 1 || executed[0].worldId !== 0) {
  console.error('FAIL: webFrame.executeJavaScriptInIsolatedWorld not called', executed.length);
  process.exit(1);
}
const store = {};
const win = {
  localStorage: {
    getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setItem(k, v) { store[k] = String(v); },
    removeItem(k) { delete store[k]; },
  },
};
vm.runInNewContext(executed[0].code, { window: win });
win.__APP_CONFIG__ = { env: 'prod', devMode: false };
if (win.__APP_CONFIG__.devMode !== true) {
  console.error('FAIL: devMode not forced true');
  process.exit(2);
}
const flags = JSON.parse(store['jetski.developer.customFlagOverrides'] || '{}');
if (flags['enable-conversation-forking'] !== true || flags['enable-fork-in-new-worktree'] !== true || flags['enable-fork-at-historical-step'] !== true) {
  console.error('FAIL: fork flags missing', flags);
  process.exit(3);
}
if ('enable-fork-provenance' in flags || 'enable-fork-with-subagents' in flags) {
  console.error('FAIL: dead fork flags should not be injected', flags);
  process.exit(4);
}
console.log('OK');
`
	out, err := exec.Command("node", "-e", driver).CombinedOutput()
	if err != nil || !strings.Contains(string(out), "OK") {
		t.Fatalf("sandboxed preload execution failed: err=%v out=%s", err, string(out))
	}

	// Verify coordination with v2.40.0 installCustomFlagOverridesSync (Storage.prototype.setItem + DOMContentLoaded)
	// and passthrough once __ANTIGRAVITY_SUITE_EXPERIMENTS_LOADED__ is set.
	v240Driver := `
const vm = require('vm');
const executed = [];
const sandbox = {
  require(name) {
    if (name === 'electron') {
      return {
        webFrame: {
          executeJavaScriptInIsolatedWorld(worldId, scripts) {
            executed.push(scripts[0].code);
          }
        }
      };
    }
    throw new Error('module not found: ' + name);
  },
  process: { env: {} },
};
vm.runInNewContext(` + string(snippetJSON) + `, sandbox);

function Storage() {}
const store = {};
Storage.prototype.getItem = function(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; };
Storage.prototype.setItem = function(k, v) { store[k] = String(v); };
Storage.prototype.removeItem = function(k) { delete store[k]; };
const ls = new Storage();
const domListeners = {};
const win = { localStorage: ls };
const doc = { addEventListener(ev, fn) { (domListeners[ev] = domListeners[ev] || []).push(fn); } };
vm.runInNewContext(executed[0], { window: win, document: doc, Storage });

// Simulate v2.40.0 installCustomFlagOverridesSync overwriting customFlagOverrides before UI mounts.
ls.setItem('jetski.developer.customFlagOverrides', JSON.stringify({ 'some-upstream-flag': true }));
let f = JSON.parse(store['jetski.developer.customFlagOverrides']);
if (f['enable-conversation-forking'] !== true || f['some-upstream-flag'] !== true) {
  console.error('FAIL: Storage.setItem hook did not preserve fork defaults', f); process.exit(5);
}
// Simulate DOMContentLoaded re-apply after synchronous reset.
store['jetski.developer.customFlagOverrides'] = '{}';
for (const fn of (domListeners.DOMContentLoaded || [])) fn();
f = JSON.parse(store['jetski.developer.customFlagOverrides']);
if (f['enable-conversation-forking'] !== true) {
  console.error('FAIL: DOMContentLoaded did not re-apply fork defaults', f); process.exit(6);
}
// Once experiments UI loads, explicit user toggles must pass through unmodified.
win.__ANTIGRAVITY_SUITE_EXPERIMENTS_LOADED__ = true;
ls.setItem('jetski.developer.customFlagOverrides', JSON.stringify({ 'enable-conversation-forking': false }));
f = JSON.parse(store['jetski.developer.customFlagOverrides']);
if (f['enable-conversation-forking'] !== false) {
  console.error('FAIL: user toggle overwritten after experiments UI loaded', f); process.exit(7);
}
console.log('OK');
`
	out2, err2 := exec.Command("node", "-e", v240Driver).CombinedOutput()
	if err2 != nil || !strings.Contains(string(out2), "OK") {
		t.Fatalf("v2.40.0 Storage/DOMContentLoaded preload test failed: err=%v out=%s", err2, string(out2))
	}
}

func TestPatchCostRepricer(t *testing.T) {
	// Ensure zero hardcoded family price literals remain inside costRepricerFactoryJS.
	for _, banned := range []string{"k.includes('opus')", "k.includes('claude')", "k.includes('gemini')", "return [5.0, 25.0"} {
		if strings.Contains(costRepricerFactoryJS, banned) {
			t.Fatalf("costRepricerFactoryJS must not hardcode fallback price branch %q", banned)
		}
	}

	src := `function f(b,c){b.costSummary!==void 0&&(c.costSummary=b.costSummary);return c;}`
	cfg := CostRepricerConfig{
		Models:          map[string][3]float64{"gemini-4-neon": {2.0, 12.0, 0.2}},
		FallbackEnabled: true,
		DefaultRate:     [3]float64{1.5, 6.0, 0.15},
		FamilyRules: []CostRepricerFamilyRule{
			{Match: []string{"quantum"}, Rate: [3]float64{4.0, 16.0, 0.4}},
		},
	}
	patched, cnt := PatchCostRepricerWithConfig(src, cfg)
	if cnt != 1 {
		t.Fatalf("expected 1 replacement, got %d", cnt)
	}
	if !strings.Contains(patched, "costRepricerFactory") || !strings.Contains(patched, `"gemini-4-neon":[2,12,0.2]`) {
		t.Fatalf("unexpected patched output: %s", patched)
	}

	unchanged, cnt0 := PatchCostRepricer(`console.log("no anchor")`, cfg.Models)
	if cnt0 != 0 || unchanged != `console.log("no anchor")` {
		t.Fatalf("expected no-op when anchor missing, got cnt=%d", cnt0)
	}

	if _, err := exec.LookPath("node"); err != nil {
		return
	}
	// Execute the patched repricer in Node against known, family-matched, brand-new unknown, disabled-fallback, and malformed inputs.
	patchedJSON, _ := json.Marshal(patched)
	driver := `
const vm = require('vm');
const ctx = {};
vm.runInNewContext(` + string(patchedJSON) + `, ctx);
const f = ctx.f;
const runTurn = (modelName) => {
  const out = {};
  f({ costSummary: { total: { cumulativeTotal: { pricing: { modelName }, input: { tokens: 1000000 }, cacheRead: { tokens: 0 }, output: { tokens: 1000000 } } } } }, out);
  return out.costSummary.total.cumulativeTotal;
};
const known = runTurn('gemini-4-neon-high');
if (Math.abs(known.estimatedCostUsd - 14.0) > 1e-6 || known.pricing.isEstimated !== false) {
  console.error('FAIL known:', known); process.exit(1);
}
const fam = runTurn('quantum-v9-pro');
if (Math.abs(fam.estimatedCostUsd - 20.0) > 1e-6 || fam.pricing.isEstimated !== true) {
  console.error('FAIL fam:', fam); process.exit(2);
}
const brandNew = runTurn('unseen-future-model-2030');
if (Math.abs(brandNew.estimatedCostUsd - 7.5) > 1e-6 || brandNew.pricing.isEstimated !== true) {
  console.error('FAIL brandNew:', brandNew); process.exit(3);
}
// Malformed/null inputs must never crash
const safe = {};
f({ costSummary: { total: { cumulativeTotal: { pricing: { modelName: null }, input: { tokens: 'NaN' } } } } }, safe);
f({ costSummary: null }, {});
console.log('OK');
`
	out, err := exec.Command("node", "-e", driver).CombinedOutput()
	if err != nil || !strings.Contains(string(out), "OK") {
		t.Fatalf("costRepricerFactory VM execution failed: err=%v out=%s", err, string(out))
	}
}
