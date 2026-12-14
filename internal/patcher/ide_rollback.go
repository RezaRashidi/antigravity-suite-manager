package patcher

import (
	"io/fs"
	"os"
	"path/filepath"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

type fileSnapshot struct {
	existed bool
	data    []byte
	mode    fs.FileMode
}

type ideRollbackStage struct {
	ideDir  string
	appDir  string
	outDir  string
	snaps   map[string]fileSnapshot
	newDirs []string
}

func newIDERollbackStage(ideDir, appDir, outDir string) *ideRollbackStage {
	s := &ideRollbackStage{
		ideDir: ideDir,
		appDir: appDir,
		outDir: outDir,
		snaps:  map[string]fileSnapshot{},
	}
	candidates := []string{
		filepath.Join(outDir, "main.js"),
		filepath.Join(outDir, "main.js.rtl-bak"),
		filepath.Join(outDir, "jetskiAgent", "main.js"),
		filepath.Join(outDir, "jetskiAgent", "main.js.costctx-bak"),
		filepath.Join(outDir, "vs", "workbench", "workbench.desktop.main.js"),
		filepath.Join(outDir, "vs", "code", "electron-browser", "workbench", "workbench.html"),
		filepath.Join(outDir, "vs", "code", "electron-browser", "workbench", "workbench.html.rtl-bak"),
		filepath.Join(outDir, "vs", "code", "electron-browser", "workbench", "workbench-jetski-agent.html"),
		filepath.Join(outDir, "vs", "code", "electron-browser", "workbench", "workbench-jetski-agent.html.rtl-bak"),
		filepath.Join(outDir, "suite_patches.json"),
		filepath.Join(outDir, "agy_turbo_client.js"),
		filepath.Join(outDir, "experiments_catalog.cjs"),
		filepath.Join(outDir, "multi_account_ui.js"),
		filepath.Join(outDir, "antigravity-multi-account-ide.js"),
		filepath.Join(outDir, "antigravity-rtl-main.js"),
		filepath.Join(outDir, "rtl_host_shared.cjs"),
		filepath.Join(outDir, "antigravity-rtl-client.js"),
		filepath.Join(outDir, "Vazirmatn-Variable.woff2"),
		filepath.Join(outDir, "experiments_ui_ide.js"),
		filepath.Join(outDir, "antigravity-experiments-main.js"),
		filepath.Join(outDir, "relaunch_helper.cjs"),
		filepath.Join(outDir, "antigravity-telemetry-main.js"),
		filepath.Join(outDir, "telemetry_ui.js"),
		filepath.Join(outDir, "antigravity-response-export-main.js"),
		filepath.Join(outDir, "response_export_ui.js"),
		filepath.Join(outDir, "response_exporter.cjs"),
		filepath.Join(outDir, "antigravity-stall-guard-main.js"),
		filepath.Join(outDir, "stall_guard_ui.js"),
		filepath.Join(outDir, "antigravity-chat-tools-main.js"),
		filepath.Join(outDir, "chat_tools_ui.js"),
		filepath.Join(outDir, "antigravity-context-cost-main.js"),
		filepath.Join(outDir, "response_cost_ui.js"),
		filepath.Join(outDir, "ui", "suite_ui_common.js"),
		filepath.Join(outDir, "ui", "suite_hook_shared.cjs"),
		filepath.Join(outDir, "antigravity_ide_telemetry_patch.marker"),
		filepath.Join(outDir, "antigravity_ide_response_export_patch.marker"),
		filepath.Join(outDir, "antigravity_ide_stall_guard_patch.marker"),
		filepath.Join(outDir, "antigravity_ide_chat_tools_patch.marker"),
		filepath.Join(outDir, "antigravity-share-main.js"),
		filepath.Join(outDir, "share_ui.js"),
		filepath.Join(outDir, "antigravity-auto-updater-main.js"),
		filepath.Join(outDir, "auto_updater_ui.js"),
		filepath.Join(outDir, "antigravity_models_patch.marker"),
		filepath.Join(outDir, "antigravity_codex_patch.marker"),
		filepath.Join(outDir, "antigravity_gemini_key_patch.marker"),
		filepath.Join(outDir, "antigravity_rtl_patch.marker"),
		filepath.Join(outDir, "antigravity_ide_selector_patch.marker"),
		filepath.Join(outDir, "antigravity_ide_experiments_patch.marker"),
		filepath.Join(outDir, "antigravity_fork_patch.marker"),
		filepath.Join(outDir, "antigravity_context_cost_patch.marker"),
		filepath.Join(outDir, "antigravity_share_patch.marker"),
		filepath.Join(outDir, "antigravity_auto_updater_patch.marker"),
		filepath.Join(outDir, "ui", "styles.css"),
		filepath.Join(outDir, "ui", "flyout.js"),
		filepath.Join(outDir, "ui", "mount.js"),
		filepath.Join(outDir, "ui", "vpn_banner.js"),
		filepath.Join(appDir, "product.json"),
		filepath.Join(appDir, "extensions", "agy", "vscode", "extension.js"),
		filepath.Join(appDir, "extensions", "agy", "vscode", "agy_router_env.cjs"),
		filepath.Join(appDir, "extensions", "antigravity", "dist", "extension.js"),
		ideSettingsPath(),
	}
	for _, p := range candidates {
		s.capture(p)
	}
	return s
}

func (s *ideRollbackStage) capture(p string) {
	if _, seen := s.snaps[p]; seen {
		return
	}
	st, err := os.Stat(p)
	if err != nil {
		s.snaps[p] = fileSnapshot{existed: false}
		return
	}
	if st.IsDir() || st.Size() > 64<<20 {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return
	}
	s.snaps[p] = fileSnapshot{
		existed: true,
		data:    raw,
		mode:    st.Mode().Perm(),
	}
}

func (s *ideRollbackStage) rollback() {
	for p, snap := range s.snaps {
		if !snap.existed {
			_ = os.Remove(p)
			continue
		}
		mode := snap.mode
		if mode == 0 {
			mode = 0o644
		}
		_ = safefs.WriteFileAtomic(p, snap.data, mode)
	}
	unpatchIdeLanguageServerWrapper(s.ideDir)
	pruneEmptyParents(s.outDir, filepath.Join(s.outDir, "ui"))
}
