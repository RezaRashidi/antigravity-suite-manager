package patcher

import (
	"os"
	"path/filepath"
	"strings"
)

func patchAppFork(distDir, ver string) error {
	lsPath := filepath.Join(distDir, "languageServer.js")
	if lsRaw, err := os.ReadFile(lsPath); err == nil {
		lsCode := strings.ReplaceAll(string(lsRaw), "\n            '--dev_mode',", "")
		_ = os.WriteFile(lsPath, []byte(lsCode), 0o644)
	}

	preloadPath := filepath.Join(distDir, "preload.js")
	if pRaw, err := os.ReadFile(preloadPath); err == nil {
		pCode := reForkPreload.ReplaceAllString(string(pRaw), "")
		pCode = buildForkPreloadSnippet() + pCode
		if err := os.WriteFile(preloadPath, []byte(pCode), 0o644); err != nil {
			return err
		}
	}

	_ = os.WriteFile(filepath.Join(distDir, "antigravity_fork_patch.marker"), []byte("ANTIGRAVITY_SUITE_FORK_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "fork", ver)
}

func patchIdeFork(ideDir, outDir, ver string) error {
	PatchIdeConversationForking(ideDir)
	if err := os.WriteFile(filepath.Join(outDir, "antigravity_fork_patch.marker"), []byte("ANTIGRAVITY_SUITE_FORK_PATCH_V1|VER="+ver+"\n"), 0o644); err != nil {
		return err
	}
	return RecordManifestApplied("ide", outDir, "fork", ver)
}

func unpatchIdeFork(ideDir, outDir string) {
	UnpatchIdeConversationForking(ideDir)
	_ = os.Remove(filepath.Join(outDir, "antigravity_fork_patch.marker"))
	_ = RemoveManifestRecorded("ide", outDir, "fork")
}
