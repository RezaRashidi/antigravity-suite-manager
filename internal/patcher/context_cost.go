package patcher

import (
	"os"
	"path/filepath"
	"regexp"
)

func patchAppContextCost(distDir, ver string) error {
	for _, f := range []string{"dev_ui_server.js", "ls_zip_bundle.js", "main_js_patcher.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/experiments/"+f, filepath.Join(distDir, "experiments", f), 0o644); err != nil {
			return err
		}
	}
	if _, err := os.Stat(filepath.Join(distDir, "experiments_catalog.js")); err != nil {
		if cErr := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(distDir, "experiments_catalog.js"), 0o644); cErr != nil {
			return cErr
		}
	}
	if err := copyEmbeddedFile("bin/lib/patch/router/pricing.js", filepath.Join(distDir, "router", "pricing.js"), 0o644); err != nil {
		return err
	}
	pkgPath := filepath.Join(distDir, "router", "package.json")
	if _, err := os.Stat(pkgPath); err != nil {
		if cErr := copyEmbeddedFile("bin/lib/patch/router/package.json", pkgPath, 0o644); cErr != nil {
			return cErr
		}
	}

	lsPath := filepath.Join(distDir, "languageServer.js")
	if lsRaw, err := os.ReadFile(lsPath); err == nil {
		lsCode := string(lsRaw)
		lsCode = reDevUIStartEnd.ReplaceAllString(lsCode, "")
		lsCode = reDevUIEnvStartEnd.ReplaceAllString(lsCode, "")
		waitRe := regexp.MustCompile(`([ \t]*const loginShellEnv = await shellEnvReads\.take\(\);)`)
		anchorRe := waitRe
		if !anchorRe.MatchString(lsCode) {
			anchorRe = reLsFnAnchor
		}
		if anchorRe.MatchString(lsCode) {
			lsCode = replaceFirstSubmatch(anchorRe, lsCode, "$1\n    /* SUITE_DEV_UI_START */\n    const __suiteDevUiUrl = (!options?.wsl && !process.env.AGY_DEV_UI_URL) ? await require('./experiments/dev_ui_server.js').ensureDevUiServer(exports.LS_BINARY) : null;\n    /* SUITE_DEV_UI_END */")
		}
		if reLsEnvAnchor.MatchString(lsCode) {
			lsCode = replaceFirstSubmatch(reLsEnvAnchor, lsCode, "$1\n        /* SUITE_DEV_UI_ENV_START */\n        if (typeof __suiteDevUiUrl === 'string' && __suiteDevUiUrl) env['AGY_DEV_UI_URL'] = __suiteDevUiUrl;\n        /* SUITE_DEV_UI_ENV_END */")
		}
		if err := os.WriteFile(lsPath, []byte(lsCode), 0o644); err != nil {
			return err
		}
	}

	_ = os.WriteFile(filepath.Join(distDir, "antigravity_context_cost_patch.marker"), []byte("ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V1|VER="+ver+"\n"), 0o644)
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
				_ = os.WriteFile(jetskiBak, baseBytes, 0o644)
			}
			src := string(baseBytes)
			src, _ = ReplaceCostDollarIcon(src)
			src, _ = PatchSidebarChatLimit(src)
			src, _ = PatchContextTarget(src)
			src, _ = PatchDefaultNoProject(src)
			src, _ = PatchNoGoogleSignIn(src)
			if err := os.WriteFile(jetskiMain, []byte(src), 0o644); err != nil {
				return err
			}
		}
	}
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_ide_selector_patch.marker")); err == nil {
		patchIdeCloudCodeEndpoints(outDir)
	}
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_fork_patch.marker")); err == nil {
		PatchIdeConversationForking(filepath.Dir(filepath.Dir(filepath.Dir(outDir))))
	}

	wbMain := filepath.Join(outDir, "vs", "workbench", "workbench.desktop.main.js")
	if raw, err := os.ReadFile(wbMain); err == nil {
		if nextSrc, cnt := ReplaceCostDollarIcon(string(raw)); cnt > 0 {
			_ = os.WriteFile(wbMain, []byte(nextSrc), 0o644)
		}
	}

	_ = os.WriteFile(filepath.Join(outDir, "antigravity_context_cost_patch.marker"), []byte("ANTIGRAVITY_SUITE_CONTEXT_COST_PATCH_V1|VER="+ver+"\n"), 0o644)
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
		patchIdeCloudCodeEndpoints(outDir)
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
	_ = os.Remove(filepath.Join(outDir, "antigravity_context_cost_patch.marker"))
	_ = RemoveManifestRecorded("ide", outDir, "context_cost")
}
