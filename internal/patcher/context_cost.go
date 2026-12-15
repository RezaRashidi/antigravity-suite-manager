package patcher

import (
	"os"
	"path/filepath"
	"regexp"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/usage"
)

func patchAppContextCost(distDir, ver string) error {
	if _, err := os.Stat(filepath.Join(distDir, "experiments_catalog.js")); err != nil {
		if cErr := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(distDir, "experiments_catalog.js"), 0o644); cErr != nil {
			return cErr
		}
	}

	lsPath := filepath.Join(distDir, "languageServer.js")
	if lsRaw, err := os.ReadFile(lsPath); err == nil {
		lsCode := string(lsRaw)
		lsCode = reDevUIStartEnd.ReplaceAllString(lsCode, "")
		lsCode = reDevUIEnvStartEnd.ReplaceAllString(lsCode, "")
		waitRe := regexp.MustCompile(`([ \t]*(?:const loginShellEnv = await shellEnvReads\.take\(\);|const \[loginShellEnv[^\]]*\]\s*=\s*await Promise\.all\(\[[\s\S]{0,400}?shellEnvReads\.take\(\)[\s\S]{0,400}?\]\);))`)
		anchorRe := waitRe
		if !anchorRe.MatchString(lsCode) {
			anchorRe = reLsFnAnchor
		}
		if anchorRe.MatchString(lsCode) {
			lsCode = replaceFirstSubmatch(anchorRe, lsCode, "$1\n    /* SUITE_DEV_UI_START */\n    const __suiteDevUiUrl = (!options?.wsl && !process.env.AGY_DEV_UI_URL) ? ('http://127.0.0.1:' + (Number(process.env.ANTIGRAVITY_ROUTER_PORT || 41999) || 41999)) : null;\n    /* SUITE_DEV_UI_END */")
		}
		if reLsEnvAnchor.MatchString(lsCode) {
			lsCode = replaceFirstSubmatch(reLsEnvAnchor, lsCode, "$1\n        /* SUITE_DEV_UI_ENV_START */\n        if (typeof __suiteDevUiUrl === 'string' && __suiteDevUiUrl) env['AGY_DEV_UI_URL'] = __suiteDevUiUrl;\n        if (exports.LS_BINARY && !env['ANTIGRAVITY_LS_BINARY']) env['ANTIGRAVITY_LS_BINARY'] = exports.LS_BINARY;\n        /* SUITE_DEV_UI_ENV_END */")
		}
		if err := os.WriteFile(lsPath, []byte(lsCode), 0o644); err != nil {
			return err
		}
	}
	if err := patchAppSuiteModuleHook(distDir, "context_cost"); err != nil {
		return err
	}

	if err := os.WriteFile(filepath.Join(distDir, "antigravity_context_cost_patch.marker"), []byte("ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V2|VER="+ver+"\n"), 0o644); err != nil {
		return err
	}
	return RecordManifestApplied("app", distDir, "context_cost", ver)
}

func patchIdeContextCost(outDir, ver string) error {
	jetskiMain := filepath.Join(outDir, "jetskiAgent", "main.js")
	jetskiBak := jetskiMain + ".costctx-bak"
	legacyBak := jetskiMain + ".exp-bak"
	if _, err := os.Stat(jetskiMain); err == nil {
		var baseBytes []byte
		if b, err := os.ReadFile(jetskiBak); err == nil {
			baseBytes = b
		} else if b, err := os.ReadFile(legacyBak); err == nil {
			baseBytes = b
		} else if cur, err := os.ReadFile(jetskiMain); err == nil {
			baseBytes = cur
		}
		if len(baseBytes) > 0 {
			if _, err := os.Stat(jetskiBak); err != nil {
				if wErr := os.WriteFile(jetskiBak, baseBytes, 0o644); wErr != nil {
					return wErr
				}
			}
			src := string(baseBytes)
			models, _ := usage.ExportRates()
			priceTable := make(map[string][3]float64, len(models))
			for k, r := range models {
				priceTable[k] = [3]float64{r.Input, r.Output, r.CacheRead}
			}
			fbCfg := usage.LoadPricingFallbackConfig()
			famRules := make([]CostRepricerFamilyRule, 0, len(fbCfg.FamilyRules))
			for _, ru := range fbCfg.FamilyRules {
				famRules = append(famRules, CostRepricerFamilyRule{Match: ru.Match, Rate: ru.Rate})
			}
			src, _ = PatchCostRepricerWithConfig(src, CostRepricerConfig{
				Models:          priceTable,
				FallbackEnabled: fbCfg.Enabled,
				DefaultRate:     fbCfg.DefaultRate,
				FamilyRules:     famRules,
			})
			src, _ = ReplaceCostDollarIcon(src)
			src, _ = PatchSidebarChatLimit(src)
			src, _ = PatchContextTarget(src)
			src, _ = PatchDefaultNoProject(src)
			src, _ = PatchNoGoogleSignIn(src)
			src, _ = PatchUserStatusDraftSafe(src)
			if err := os.WriteFile(jetskiMain, []byte(src), 0o644); err != nil {
				return err
			}
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_ide_selector_patch.marker")); err == nil {
		if err := patchIdeCloudCodeEndpoints(outDir); err != nil {
			return err
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_fork_patch.marker")); err == nil {
		PatchIdeConversationForking(filepath.Dir(filepath.Dir(filepath.Dir(outDir))))
	}

	wbMain := filepath.Join(outDir, "vs", "workbench", "workbench.desktop.main.js")
	if raw, err := os.ReadFile(wbMain); err == nil {
		if nextSrc, cnt := ReplaceCostDollarIcon(string(raw)); cnt > 0 {
			if wErr := os.WriteFile(wbMain, []byte(nextSrc), 0o644); wErr != nil {
				return wErr
			}
		}
	}
	if err := patchIdeSuiteModuleHook(outDir, "context_cost"); err != nil {
		return err
	}

	if err := os.WriteFile(filepath.Join(outDir, "antigravity_context_cost_patch.marker"), []byte("ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V2|VER="+ver+"\n"), 0o644); err != nil {
		return err
	}
	return RecordManifestApplied("ide", outDir, "context_cost", ver)
}

func unpatchIdeContextCost(outDir string) {
	jetskiMain := filepath.Join(outDir, "jetskiAgent", "main.js")
	for _, bakPath := range []string{jetskiMain + ".costctx-bak", jetskiMain + ".exp-bak"} {
		if bak, err := os.ReadFile(bakPath); err == nil {
			_ = os.WriteFile(jetskiMain, bak, 0o644)
			_ = os.Remove(bakPath)
			break
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_ide_selector_patch.marker")); err == nil {
		_ = patchIdeCloudCodeEndpoints(outDir)
	}
	wbMain := filepath.Join(outDir, "vs", "workbench", "workbench.desktop.main.js")
	if raw, err := os.ReadFile(wbMain); err == nil {
		if restored, cnt := RestoreCostDollarIcon(string(raw)); cnt > 0 {
			_ = os.WriteFile(wbMain, []byte(restored), 0o644)
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_fork_patch.marker")); err == nil {
		PatchIdeConversationForking(filepath.Dir(filepath.Dir(filepath.Dir(outDir))))
	}
	unpatchIdeSuiteModuleHook(outDir, "context_cost")
	_ = os.Remove(filepath.Join(outDir, "antigravity_context_cost_patch.marker"))
	_ = CleanupIdeManifest(outDir, "context_cost")
}
