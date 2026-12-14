package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
)

type suiteHookModuleSpec struct {
	id            string
	appHookEmbed  string
	appHookDst    string
	ideMainEmbed  string
	ideMainDst    string
	uiBundleName  string
	uiEmbed       string
	appUIDst      string
	ideUIDst      string
	extraCopies   [][2]string // embed -> appDst relative to dist/
	ideCopies     [][2]string // embed -> ideDst relative to out/
	needsClient   bool
	appTag        string
	appLabel      string
	appMarkerFile string
	appMarkerHdr  string
	ideMarkerFile string
	ideMarkerHdr  string
}

var suiteHookModules = map[string]suiteHookModuleSpec{
	"telemetry": {
		id:            "telemetry",
		appHookEmbed:  "bin/lib/patch/telemetry/telemetry_app_hook.js",
		appHookDst:    "telemetry/telemetry_app_hook.js",
		ideMainEmbed:  "bin/lib/patch/telemetry/telemetry_ide_main.js",
		ideMainDst:    "antigravity-telemetry-main.js",
		uiBundleName:  "telemetry_ui",
		appUIDst:      "telemetry/telemetry_ui.js",
		ideUIDst:      "telemetry_ui.js",
		needsClient:   true,
		appTag:        "TELEMETRY",
		appLabel:      "Telemetry",
		appMarkerFile: "antigravity_telemetry_patch.marker",
		appMarkerHdr:  "ANTIGRAVITY_SUITE_TELEMETRY_PATCH_V1",
		ideMarkerFile: "antigravity_ide_telemetry_patch.marker",
		ideMarkerHdr:  "ANTIGRAVITY_SUITE_IDE_TELEMETRY_PATCH_V1",
	},
	"response_export": {
		id:            "response_export",
		appHookEmbed:  "bin/lib/patch/response_export/response_export_app_hook.js",
		appHookDst:    "response_export/response_export_app_hook.js",
		ideMainEmbed:  "bin/lib/patch/response_export/response_export_ide_main.js",
		ideMainDst:    "antigravity-response-export-main.js",
		uiEmbed:       "bin/lib/patch/response_export/response_export_ui.js",
		appUIDst:      "response_export/response_export_ui.js",
		ideUIDst:      "response_export_ui.js",
		extraCopies:   [][2]string{{"bin/lib/patch/response_export/response_exporter.js", "response_export/response_exporter.js"}},
		ideCopies:     [][2]string{{"bin/lib/patch/response_export/response_exporter.js", "response_exporter.cjs"}},
		appTag:        "RESPONSE_EXPORT",
		appLabel:      "Response Export",
		appMarkerFile: "antigravity_response_export_patch.marker",
		appMarkerHdr:  "ANTIGRAVITY_SUITE_RESPONSE_EXPORT_PATCH_V1",
		ideMarkerFile: "antigravity_ide_response_export_patch.marker",
		ideMarkerHdr:  "ANTIGRAVITY_SUITE_IDE_RESPONSE_EXPORT_PATCH_V1",
	},
	"stall_guard": {
		id:            "stall_guard",
		appHookEmbed:  "bin/lib/patch/stall_guard/stall_guard_app_hook.js",
		appHookDst:    "stall_guard/stall_guard_app_hook.js",
		ideMainEmbed:  "bin/lib/patch/stall_guard/stall_guard_ide_main.js",
		ideMainDst:    "antigravity-stall-guard-main.js",
		uiEmbed:       "bin/lib/patch/stall_guard/stall_guard_ui.js",
		appUIDst:      "stall_guard/stall_guard_ui.js",
		ideUIDst:      "stall_guard_ui.js",
		needsClient:   true,
		appTag:        "STALL_GUARD",
		appLabel:      "Stall Guard",
		appMarkerFile: "antigravity_stall_guard_patch.marker",
		appMarkerHdr:  "ANTIGRAVITY_SUITE_STALL_GUARD_PATCH_V1",
		ideMarkerFile: "antigravity_ide_stall_guard_patch.marker",
		ideMarkerHdr:  "ANTIGRAVITY_SUITE_IDE_STALL_GUARD_PATCH_V1",
	},
	"chat_tools": {
		id:            "chat_tools",
		appHookEmbed:  "bin/lib/patch/chat_tools/chat_tools_app_hook.js",
		appHookDst:    "chat_tools/chat_tools_app_hook.js",
		ideMainEmbed:  "bin/lib/patch/chat_tools/chat_tools_ide_main.js",
		ideMainDst:    "antigravity-chat-tools-main.js",
		uiEmbed:       "bin/lib/patch/chat_tools/chat_tools_ui.js",
		appUIDst:      "chat_tools/chat_tools_ui.js",
		ideUIDst:      "chat_tools_ui.js",
		needsClient:   true,
		appTag:        "CHAT_TOOLS",
		appLabel:      "Chat Tools",
		appMarkerFile: "antigravity_chat_tools_patch.marker",
		appMarkerHdr:  "ANTIGRAVITY_SUITE_CHAT_TOOLS_PATCH_V1",
		ideMarkerFile: "antigravity_ide_chat_tools_patch.marker",
		ideMarkerHdr:  "ANTIGRAVITY_SUITE_IDE_CHAT_TOOLS_PATCH_V1",
	},
	"context_cost": {
		id:           "context_cost",
		appHookEmbed: "bin/lib/patch/context_cost/context_cost_app_hook.js",
		appHookDst:   "context_cost/context_cost_app_hook.js",
		ideMainEmbed: "bin/lib/patch/context_cost/context_cost_ide_main.js",
		ideMainDst:   "antigravity-context-cost-main.js",
		uiEmbed:      "bin/lib/patch/context_cost/response_cost_ui.js",
		appUIDst:     "context_cost/response_cost_ui.js",
		ideUIDst:     "response_cost_ui.js",
		needsClient:  true,
		appTag:       "CONTEXT_COST",
		appLabel:     "Context Cost",
	},
}

func ensureSharedSuiteHookAssets(targetKind, rootDir string, needsClient bool) error {
	for _, rel := range []string{"ui/suite_ui_common.js", "ui/suite_hook_shared.cjs"} {
		if err := copyEmbeddedFile("bin/lib/patch/"+rel, filepath.Join(rootDir, filepath.FromSlash(rel)), 0o644); err != nil {
			return err
		}
	}
	catName := "experiments_catalog.js"
	if targetKind == "ide" {
		catName = "experiments_catalog.cjs"
	}
	catPath := filepath.Join(rootDir, catName)
	if _, err := os.Stat(catPath); err != nil {
		if cErr := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", catPath, 0o644); cErr != nil {
			return cErr
		}
	}
	if needsClient {
		cliPath := filepath.Join(rootDir, "agy_turbo_client.js")
		if _, err := os.Stat(cliPath); err != nil {
			if cErr := copyEmbeddedFile("bin/lib/patch/agy_turbo_client.js", cliPath, 0o644); cErr != nil {
				return cErr
			}
		}
	}
	return nil
}

func suiteAppHookBlockRegex(tag string) *regexp.Regexp {
	return regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_` + regexp.QuoteMeta(tag) + `_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_` + regexp.QuoteMeta(tag) + `_END \*/\r?\n?`)
}

func patchAppSuiteModuleHook(distDir, id string) error {
	spec, ok := suiteHookModules[id]
	if !ok {
		return fmt.Errorf("unknown suite module %q", id)
	}
	if err := ensureSharedSuiteHookAssets("app", distDir, spec.needsClient); err != nil {
		return err
	}
	if err := copyEmbeddedFile(spec.appHookEmbed, filepath.Join(distDir, filepath.FromSlash(spec.appHookDst)), 0o644); err != nil {
		return err
	}
	if spec.uiBundleName != "" {
		if err := writeJoinedEmbeddedBundle(spec.uiBundleName, filepath.Join(distDir, filepath.FromSlash(spec.appUIDst)), 0o644); err != nil {
			return err
		}
	} else if spec.uiEmbed != "" {
		if err := copyEmbeddedFile(spec.uiEmbed, filepath.Join(distDir, filepath.FromSlash(spec.appUIDst)), 0o644); err != nil {
			return err
		}
	}
	for _, pair := range spec.extraCopies {
		if err := copyEmbeddedFile(pair[0], filepath.Join(distDir, filepath.FromSlash(pair[1])), 0o644); err != nil {
			return err
		}
	}

	utilsPath := filepath.Join(distDir, "utils.js")
	raw, err := os.ReadFile(utilsPath)
	if err != nil {
		return err
	}
	code := suiteAppHookBlockRegex(spec.appTag).ReplaceAllString(string(raw), "")
	if !reWinLoadURL.MatchString(code) {
		return fmt.Errorf("win.loadURL(url) anchor not found in dist/utils.js")
	}
	hook := fmt.Sprintf("    /* ANTIGRAVITY_SUITE_%s_START */\n    try { require('./%s')(win); } catch (e) { console.error('[Suite %s] Hook error:', e.message); }\n    /* ANTIGRAVITY_SUITE_%s_END */", spec.appTag, spec.appHookDst, spec.appLabel, spec.appTag)
	code = replaceFirstSubmatch(reWinLoadURL, code, hook+"\n$1")
	return os.WriteFile(utilsPath, []byte(code), 0o644)
}

func patchAppSuiteModule(distDir, id, ver string) error {
	spec, ok := suiteHookModules[id]
	if !ok {
		return fmt.Errorf("unknown suite module %q", id)
	}
	if err := patchAppSuiteModuleHook(distDir, id); err != nil {
		return err
	}
	if spec.appMarkerFile != "" {
		_ = os.WriteFile(filepath.Join(distDir, spec.appMarkerFile), []byte(spec.appMarkerHdr+"|VER="+ver+"\n"), 0o644)
	}
	return RecordManifestApplied("app", distDir, id, ver)
}

func patchIdeSuiteModuleHook(outDir, id string) error {
	spec, ok := suiteHookModules[id]
	if !ok {
		return fmt.Errorf("unknown suite module %q", id)
	}
	if err := ensureSharedSuiteHookAssets("ide", outDir, spec.needsClient); err != nil {
		return err
	}
	if err := copyEmbeddedFile(spec.ideMainEmbed, filepath.Join(outDir, filepath.FromSlash(spec.ideMainDst)), 0o644); err != nil {
		return err
	}
	if spec.uiBundleName != "" {
		if err := writeJoinedEmbeddedBundle(spec.uiBundleName, filepath.Join(outDir, filepath.FromSlash(spec.ideUIDst)), 0o644); err != nil {
			return err
		}
	} else if spec.uiEmbed != "" {
		if err := copyEmbeddedFile(spec.uiEmbed, filepath.Join(outDir, filepath.FromSlash(spec.ideUIDst)), 0o644); err != nil {
			return err
		}
	}
	for _, pair := range spec.ideCopies {
		if err := copyEmbeddedFile(pair[0], filepath.Join(outDir, filepath.FromSlash(pair[1])), 0o644); err != nil {
			return err
		}
	}
	return prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './"+spec.ideMainDst+"';\n")
}

func patchIdeSuiteModule(outDir, id, ver string) error {
	spec, ok := suiteHookModules[id]
	if !ok {
		return fmt.Errorf("unknown suite module %q", id)
	}
	if err := patchIdeSuiteModuleHook(outDir, id); err != nil {
		return err
	}
	if spec.ideMarkerFile != "" {
		if err := os.WriteFile(filepath.Join(outDir, spec.ideMarkerFile), []byte(spec.ideMarkerHdr+"|VER="+ver+"\n"), 0o644); err != nil {
			return err
		}
	}
	return RecordManifestApplied("ide", outDir, id, ver)
}

func unpatchIdeSuiteModuleHook(outDir, id string) {
	spec, ok := suiteHookModules[id]
	if !ok {
		return
	}
	removeImportLine(filepath.Join(outDir, "main.js"), spec.ideMainDst)
	for _, rel := range []string{spec.ideMainDst, spec.ideUIDst} {
		if rel != "" {
			_ = os.Remove(filepath.Join(outDir, filepath.FromSlash(rel)))
		}
	}
	for _, pair := range spec.ideCopies {
		_ = os.Remove(filepath.Join(outDir, filepath.FromSlash(pair[1])))
	}
}

func unpatchIdeSuiteModule(outDir, id string) {
	spec, ok := suiteHookModules[id]
	if !ok {
		return
	}
	unpatchIdeSuiteModuleHook(outDir, id)
	if spec.ideMarkerFile != "" {
		_ = os.Remove(filepath.Join(outDir, spec.ideMarkerFile))
	}
	_ = CleanupIdeManifest(outDir, id)
}
