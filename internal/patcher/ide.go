package patcher

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/checksums"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

var (
	reFontSrcData = regexp.MustCompile(`font-src[^;]*\bdata:`)
	reFontSrcSelf = regexp.MustCompile(`(?i)(font-src[\s\S]*?'self')`)
)

// PatchIDE applies selected (or all) patches directly to an Antigravity IDE installation in Pure Go and syncs product.json checksums.
func PatchIDE(ideDir string, only []string, force bool) ([]string, error) {
	appDir := filepath.Join(ideDir, "resources", "app")
	outDir := filepath.Join(appDir, "out")
	if _, err := os.Stat(filepath.Join(outDir, "main.js")); err != nil {
		return nil, fmt.Errorf("IDE out/main.js not found under %s", ideDir)
	}

	reg, _ := version.LoadPatchRegistry()
	var installedIDs []string
	for _, st := range InspectTarget("ide", ideDir) {
		if st.Installed {
			installedIDs = append(installedIDs, st.ID)
		}
	}
	planReq := only
	if force && len(only) > 0 && len(installedIDs) > 0 {
		seenReq := map[string]bool{}
		var combined []string
		for _, id := range installedIDs {
			if !seenReq[id] {
				seenReq[id] = true
				combined = append(combined, id)
			}
		}
		for _, id := range only {
			if !seenReq[id] {
				seenReq[id] = true
				combined = append(combined, id)
			}
		}
		planReq = combined
	}
	plan, _, planErr := ResolveApplyPlan(reg, "ide", installedIDs, planReq)
	if planErr != nil {
		return nil, planErr
	}
	selected := map[string]bool{}
	for _, id := range plan {
		selected[id] = true
	}

	if err := ValidateTargetAnchors("ide", outDir, reg, plan); err != nil {
		return nil, err
	}

	_, _ = StageTurboBinary()
	var applied []string

	if selected["rtl"] {
		if err := patchIdeRTL(appDir, outDir, reg["rtl"].Version); err != nil {
			return applied, fmt.Errorf("rtl: %w", err)
		}
		applied = append(applied, "rtl")
	}
	if selected["selector"] {
		if err := patchIdeSelector(ideDir, outDir, reg["selector"].Version); err != nil {
			return applied, fmt.Errorf("selector: %w", err)
		}
		applied = append(applied, "selector")
	}
	if selected["models"] {
		if err := patchIdeModels(outDir, reg["models"].Version); err != nil {
			return applied, fmt.Errorf("models: %w", err)
		}
		applied = append(applied, "models")
	}
	if selected["codex"] {
		if err := patchIdeCodex(outDir, reg["codex"].Version); err != nil {
			return applied, fmt.Errorf("codex: %w", err)
		}
		applied = append(applied, "codex")
	}
	if selected["gemini_key"] {
		if err := patchIdeGeminiKey(outDir, reg["gemini_key"].Version); err != nil {
			return applied, fmt.Errorf("gemini_key: %w", err)
		}
		applied = append(applied, "gemini_key")
	}
	if selected["experiments"] {
		if err := patchIdeExperiments(ideDir, outDir, reg["experiments"].Version); err != nil {
			return applied, fmt.Errorf("experiments: %w", err)
		}
		applied = append(applied, "experiments")
	}
	if selected["fork"] {
		if err := patchIdeFork(ideDir, outDir, reg["fork"].Version); err != nil {
			return applied, fmt.Errorf("fork: %w", err)
		}
		applied = append(applied, "fork")
	}
	if selected["context_cost"] {
		if err := patchIdeContextCost(outDir, reg["context_cost"].Version); err != nil {
			return applied, fmt.Errorf("context_cost: %w", err)
		}
		applied = append(applied, "context_cost")
	}
	if selected["share"] {
		if err := patchIdeShare(outDir, reg["share"].Version); err != nil {
			return applied, fmt.Errorf("share: %w", err)
		}
		applied = append(applied, "share")
	}
	if selected["auto_updater"] {
		if err := patchIdeAutoUpdater(outDir, reg["auto_updater"].Version); err != nil {
			return applied, fmt.Errorf("auto_updater: %w", err)
		}
		applied = append(applied, "auto_updater")
	}

	if _, _, err := checksums.Sync(ideDir, false); err != nil && !errors.Is(err, os.ErrNotExist) {
		return applied, fmt.Errorf("checksum sync: %w", err)
	}
	return applied, nil
}

// UnpatchIDE reverts suite patches from an Antigravity IDE directory and resyncs checksums.
func UnpatchIDE(ideDir string) error {
	return UnpatchIDEOnly(ideDir, nil)
}

// UnpatchIDEOnly reverts specific (or all if empty) patches from an Antigravity IDE directory and resyncs checksums.
func UnpatchIDEOnly(ideDir string, only []string) error {
	appDir := filepath.Join(ideDir, "resources", "app")
	outDir := filepath.Join(appDir, "out")
	if _, err := os.Stat(outDir); err != nil {
		return fmt.Errorf("IDE out dir not found under %s", ideDir)
	}

	reg, _ := version.LoadPatchRegistry()
	var installedIDs []string
	for _, st := range InspectTarget("ide", ideDir) {
		if st.Installed {
			installedIDs = append(installedIDs, st.ID)
		}
	}
	selected := map[string]bool{}
	if len(only) == 0 {
		for _, id := range canonicalPatchOrder {
			selected[id] = true
		}
	} else {
		plan, _ := ResolveUnpatchPlan(reg, installedIDs, only)
		for _, id := range plan {
			selected[id] = true
		}
	}

	if len(only) == 0 {
		UnpatchIdeConversationForking(ideDir)
	}
	if selected["models"] {
		unpatchIdeModels(outDir)
	}
	if selected["codex"] {
		unpatchIdeCodex(outDir)
	}
	if selected["gemini_key"] {
		unpatchIdeGeminiKey(outDir)
	}
	if selected["rtl"] {
		unpatchIdeRTL(appDir, outDir)
	}
	if selected["selector"] {
		unpatchIdeSelector(ideDir, outDir)
	}
	if selected["experiments"] {
		unpatchIdeExperiments(outDir)
	}
	if selected["fork"] {
		unpatchIdeFork(ideDir, outDir)
	}
	if selected["context_cost"] {
		unpatchIdeContextCost(outDir)
	}
	if selected["share"] {
		unpatchIdeShare(outDir)
	}
	if selected["auto_updater"] {
		unpatchIdeAutoUpdater(outDir)
	}
	_, _, _ = checksums.Sync(ideDir, false)
	return nil
}

func patchIdeModels(outDir, ver string) error {
	if err := copyEmbeddedDir("vendor/antigravity-model-proxy/dist", filepath.Join(outDir, "modelPatch")); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/router/custom_endpoint_router.js", filepath.Join(outDir, "router", "custom_endpoint_router.js"), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(outDir, "modelPatch", "package.json"), []byte("{\"type\":\"commonjs\"}\n"), 0o644)
	sp := ideSettingsPath()
	cfg := map[string]any{}
	if raw, err := os.ReadFile(sp); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		cleanRaw := stripJSONCCommentsAndTrailingCommas(raw)
		if uErr := json.Unmarshal(cleanRaw, &cfg); uErr != nil {
			return fmt.Errorf("parse IDE settings.json (%s): %w (refusing to overwrite)", sp, uErr)
		}
	}
	cfg["jetski.cloudCodeUrl"] = "http://127.0.0.1:50999"
	if err := os.MkdirAll(filepath.Dir(sp), 0o755); err != nil {
		return err
	}
	out, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	if err := safefs.WriteFileAtomic(sp, append(out, '\n'), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_models_patch.marker"), []byte("ANTIGRAVITY_SUITE_MODELS_PATCH_V2|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "models", ver)
}

func stripJSONCCommentsAndTrailingCommas(raw []byte) []byte {
	var noComments []byte
	inStr := false
	escaped := false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if inStr {
			noComments = append(noComments, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			noComments = append(noComments, c)
			continue
		}
		if c == '/' && i+1 < len(raw) && raw[i+1] == '/' {
			for i += 2; i < len(raw) && raw[i] != '\n'; i++ {
			}
			if i < len(raw) {
				noComments = append(noComments, '\n')
			}
			continue
		}
		if c == '/' && i+1 < len(raw) && raw[i+1] == '*' {
			for i += 2; i+1 < len(raw) && !(raw[i] == '*' && raw[i+1] == '/'); i++ {
			}
			i++
			continue
		}
		noComments = append(noComments, c)
	}
	out := make([]byte, 0, len(noComments))
	inStr = false
	escaped = false
	for i := 0; i < len(noComments); i++ {
		c := noComments[i]
		if inStr {
			out = append(out, c)
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			out = append(out, c)
			continue
		}
		if c == ',' {
			j := i + 1
			for j < len(noComments) && (noComments[j] == ' ' || noComments[j] == '\t' || noComments[j] == '\n' || noComments[j] == '\r') {
				j++
			}
			if j < len(noComments) && (noComments[j] == '}' || noComments[j] == ']') {
				continue
			}
		}
		out = append(out, c)
	}
	return out
}

func unpatchIdeModels(outDir string) {
	sp := ideSettingsPath()
	if raw, err := os.ReadFile(sp); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		cfg := map[string]any{}
		if json.Unmarshal(stripJSONCCommentsAndTrailingCommas(raw), &cfg) == nil {
			delete(cfg, "jetski.cloudCodeUrl")
			if out, err := json.MarshalIndent(cfg, "", "  "); err == nil {
				_ = safefs.WriteFileAtomic(sp, append(out, '\n'), 0o644)
			}
		}
	}
	_ = os.Remove(filepath.Join(outDir, "router", "custom_endpoint_router.js"))
	_ = os.Remove(filepath.Join(outDir, "antigravity_models_patch.marker"))
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_codex_patch.marker")); err != nil {
		_ = os.RemoveAll(filepath.Join(outDir, "modelPatch"))
	}
	_ = RemoveManifestRecorded("ide", outDir, "models")
}

func patchIdeCodex(outDir, ver string) error {
	copyEmbeddedCodexRuntime(outDir)
	_ = os.WriteFile(filepath.Join(outDir, "modelPatch", "package.json"), []byte("{\"type\":\"commonjs\"}\n"), 0o644)
	if err := copyEmbeddedFile("bin/lib/patch/router/codex_router.js", filepath.Join(outDir, "router", "codex_router.js"), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_codex_patch.marker"), []byte("ANTIGRAVITY_SUITE_CODEX_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "codex", ver)
}

func unpatchIdeCodex(outDir string) {
	_ = os.Remove(filepath.Join(outDir, "router", "codex_router.js"))
	_ = os.Remove(filepath.Join(outDir, "antigravity_codex_patch.marker"))
	if _, err := os.Stat(filepath.Join(outDir, "antigravity_models_patch.marker")); err != nil {
		_ = os.RemoveAll(filepath.Join(outDir, "modelPatch"))
	}
	_ = RemoveManifestRecorded("ide", outDir, "codex")
}

func patchIdeGeminiKey(outDir, ver string) error {
	for _, f := range []string{"gemini_byok.js", "gemini_byok_catalog.js", "gemini_byok_native.js"} {
		if err := copyEmbeddedFile("bin/lib/patch/router/"+f, filepath.Join(outDir, "router", f), 0o644); err != nil {
			return err
		}
	}
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_gemini_key_patch.marker"), []byte("ANTIGRAVITY_SUITE_GEMINI_KEY_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "gemini_key", ver)
}

func unpatchIdeGeminiKey(outDir string) {
	for _, f := range []string{"gemini_byok.js", "gemini_byok_catalog.js", "gemini_byok_native.js"} {
		_ = os.Remove(filepath.Join(outDir, "router", f))
	}
	_ = os.Remove(filepath.Join(outDir, "antigravity_gemini_key_patch.marker"))
	_ = RemoveManifestRecorded("ide", outDir, "gemini_key")
}

func patchIdeRTL(appDir, outDir, ver string) error {
	mainJs := filepath.Join(outDir, "main.js")
	if raw, err := os.ReadFile(mainJs); err == nil && !strings.Contains(string(raw), "antigravity-rtl-main.js") {
		_ = os.WriteFile(mainJs+".rtl-bak", raw, 0o644)
	}

	if err := copyEmbeddedFile("bin/lib/patch/rtl/Vazirmatn-Variable.woff2", filepath.Join(outDir, "Vazirmatn-Variable.woff2"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/rtl/rtl_host_shared.cjs", filepath.Join(outDir, "rtl_host_shared.cjs"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/rtl/rtl_ide_main.js", filepath.Join(outDir, "antigravity-rtl-main.js"), 0o644); err != nil {
		return err
	}

	eng, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/rtl_engine.js")
	sty, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/rtl_styles.js")
	ui, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/rtl/rtl_ui_ide.js")
	bundle := fmt.Sprintf("%s\n;\n%s\n;\n%s\n;\n(function(){ if (window.__antigravityMountIdeRtl) window.__antigravityMountIdeRtl('__FONT_BASE64__', __RTL_CONFIG__, __SYSTEM_FONTS__); })();\n", string(eng), string(sty), string(ui))
	if err := os.WriteFile(filepath.Join(outDir, "antigravity-rtl-client.js"), []byte(bundle), 0o644); err != nil {
		return err
	}

	if err := prependImportIfMissing(mainJs, "import './antigravity-rtl-main.js';\n"); err != nil {
		return err
	}

	wbDir := filepath.Join(outDir, "vs", "code", "electron-browser", "workbench")
	for _, htmlName := range []string{"workbench.html", "workbench-jetski-agent.html"} {
		hp := filepath.Join(wbDir, htmlName)
		raw, err := os.ReadFile(hp)
		if err != nil {
			continue
		}
		text := string(raw)
		if strings.Contains(text, "font-src") && !reFontSrcData.MatchString(text) {
			if _, err := os.Stat(hp + ".rtl-bak"); err != nil {
				_ = os.WriteFile(hp+".rtl-bak", raw, 0o644)
			}
			text = replaceFirstSubmatch(reFontSrcSelf, text, "$1\n\t\t\t\t\tdata:")
			_ = os.WriteFile(hp, []byte(text), 0o644)
		}
	}

	_ = os.WriteFile(filepath.Join(outDir, "antigravity_rtl_patch.marker"), []byte("ANTIGRAVITY_SUITE_RTL_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "rtl", ver)
}

func unpatchIdeRTL(_ string, outDir string) {
	mainJs := filepath.Join(outDir, "main.js")
	_ = os.Remove(mainJs + ".rtl-bak")
	removeImportLine(mainJs, "antigravity-rtl-main.js")

	wbDir := filepath.Join(outDir, "vs", "code", "electron-browser", "workbench")
	for _, htmlName := range []string{"workbench.html", "workbench-jetski-agent.html"} {
		hp := filepath.Join(wbDir, htmlName)
		if bak, err := os.ReadFile(hp + ".rtl-bak"); err == nil {
			_ = os.WriteFile(hp, bak, 0o644)
			_ = os.Remove(hp + ".rtl-bak")
		}
	}
	for _, f := range []string{"antigravity-rtl-main.js", "rtl_host_shared.cjs", "antigravity-rtl-client.js", "Vazirmatn-Variable.woff2", "antigravity_rtl_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = RemoveManifestRecorded("ide", outDir, "rtl")
}

func patchIdeExperiments(_ string, outDir, ver string) error {
	_ = copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", filepath.Join(outDir, "experiments_catalog.cjs"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/experiments_ui_ide.js", filepath.Join(outDir, "experiments_ui_ide.js"), 0o644)
	_ = writeJoinedEmbeddedBundle("suite_features_ui", filepath.Join(outDir, "suite_features_ui.js"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/experiments_ide_main.js", filepath.Join(outDir, "antigravity-experiments-main.js"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/relaunch_helper.js", filepath.Join(outDir, "relaunch_helper.cjs"), 0o644)
	_ = copyEmbeddedFile("bin/lib/patch/experiments/response_exporter.js", filepath.Join(outDir, "response_exporter.cjs"), 0o644)

	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-experiments-main.js';\n"); err != nil {
		return err
	}

	_ = os.WriteFile(filepath.Join(outDir, "antigravity_ide_experiments_patch.marker"), []byte("ANTIGRAVITY_SUITE_IDE_EXPERIMENTS_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "experiments", ver)
}

func unpatchIdeExperiments(outDir string) {
	removeImportLine(filepath.Join(outDir, "main.js"), "antigravity-experiments-main.js")
	for _, f := range []string{"experiments_ui_ide.js", "suite_features_ui.js", "antigravity-experiments-main.js", "relaunch_helper.cjs", "response_exporter.cjs", "antigravity_ide_experiments_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = CleanupIdeManifest(outDir, "experiments")
}

func patchIdeAutoUpdater(outDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/auto_updater_ide_main.js", filepath.Join(outDir, "antigravity-auto-updater-main.js"), 0o644); err != nil {
		return err
	}
	if err := writeJoinedEmbeddedBundle("auto_updater_ui", filepath.Join(outDir, "auto_updater_ui.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/router/updater.js", filepath.Join(outDir, "router", "updater.js"), 0o644); err != nil {
		return err
	}
	for _, sf := range []string{"proxy_agent.js", "package.json", "pricing.js", "api_session.js"} {
		dst := filepath.Join(outDir, "router", sf)
		if _, err := os.Stat(dst); err != nil {
			_ = copyEmbeddedFile("bin/lib/patch/router/"+sf, dst, 0o644)
		}
	}
	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-auto-updater-main.js';\n"); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_auto_updater_patch.marker"), []byte("ANTIGRAVITY_SUITE_AUTO_UPDATER_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "auto_updater", ver)
}

func unpatchIdeAutoUpdater(outDir string) {
	removeImportLine(filepath.Join(outDir, "main.js"), "antigravity-auto-updater-main.js")
	for _, f := range []string{"antigravity-auto-updater-main.js", "auto_updater_ui.js", "antigravity_auto_updater_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = CleanupIdeManifest(outDir, "auto_updater")
}
