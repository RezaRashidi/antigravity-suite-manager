package patcher

import (
	"os"
	"path/filepath"
	"strings"
)

func patchAppOpenIde(distDir, ver string) error {
	preloadPath := filepath.Join(distDir, "preload.js")
	if pRaw, err := os.ReadFile(preloadPath); err == nil {
		pCode := reOpenIdePreload.ReplaceAllString(string(pRaw), "")
		pCode = buildOpenIdePreloadSnippet() + pCode
		if err := os.WriteFile(preloadPath, []byte(pCode), 0o644); err != nil {
			return err
		}
	}

	constPath := filepath.Join(distDir, "ideInstall", "constants.js")
	if cRaw, err := os.ReadFile(constPath); err == nil {
		cCode := string(cRaw)
		if !strings.Contains(cCode, "OPEN_IDE_CONST_START") && strings.Contains(cCode, "case 'linux':") {
			cCode = strings.Replace(cCode, "case 'linux':", "case 'linux':\n            /* OPEN_IDE_CONST_START */ if (fs.existsSync('/opt/antigravity-ide')) return '/opt/antigravity-ide'; /* OPEN_IDE_CONST_END */", 1)
			_ = os.WriteFile(constPath, []byte(cCode), 0o644)
		}
	}

	_ = os.WriteFile(filepath.Join(distDir, "antigravity_open_ide_patch.marker"), []byte("ANTIGRAVITY_SUITE_OPEN_IDE_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "open_ide", ver)
}
