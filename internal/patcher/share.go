package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var reShareAppUtils = regexp.MustCompile(`[ \t]*/\* ANTIGRAVITY_SUITE_SHARE_START \*/[\s\S]*?/\* ANTIGRAVITY_SUITE_SHARE_END \*/\r?\n?`)

func patchAppShare(distDir, ver string) error {
	if err := writeJoinedEmbeddedBundle("share_ui", filepath.Join(distDir, "ui", "share_ui.js"), 0o644); err != nil {
		return err
	}
	if err := copyEmbeddedFile("bin/lib/patch/share_app_hook.js", filepath.Join(distDir, "share_app_hook.js"), 0o644); err != nil {
		return err
	}
	shareRouterFiles := []string{
		"share_gateway.js",
		"share_gateway_store.js",
		"share_gateway_persist.js",
		"share_gateway_firewall.js",
		"share_gateway_security.js",
		"share_gateway_html.js",
		"share_gateway_ops.js",
		"share_gateway_http.js",
		"ws_proxy.js",
	}
	for _, rf := range shareRouterFiles {
		if err := copyEmbeddedFile("bin/lib/patch/router/"+rf, filepath.Join(distDir, "router", rf), 0o644); err != nil {
			return err
		}
	}
	for _, sf := range []string{"proxy_agent.js", "package.json", "pricing.js", "api_session.js"} {
		dst := filepath.Join(distDir, "router", sf)
		if _, err := os.Stat(dst); err != nil {
			if cErr := copyEmbeddedFile("bin/lib/patch/router/"+sf, dst, 0o644); cErr != nil {
				return cErr
			}
		}
	}
	catPath := filepath.Join(distDir, "experiments_catalog.js")
	if _, err := os.Stat(catPath); err != nil {
		if cErr := copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", catPath, 0o644); cErr != nil {
			return cErr
		}
	}

	utilsPath := filepath.Join(distDir, "utils.js")
	raw, err := os.ReadFile(utilsPath)
	if err != nil {
		return err
	}
	code := reShareAppUtils.ReplaceAllString(string(raw), "")
	if !reWinLoadURL.MatchString(code) {
		return fmt.Errorf("win.loadURL(url) anchor not found in dist/utils.js")
	}
	hook := "    /* ANTIGRAVITY_SUITE_SHARE_START */\n    try { require('./share_app_hook.js')(win); } catch (e) { console.error('[Suite Share] Hook error:', e.message); }\n    /* ANTIGRAVITY_SUITE_SHARE_END */"
	code = replaceFirstSubmatch(reWinLoadURL, code, hook+"\n$1")
	if err := os.WriteFile(utilsPath, []byte(code), 0o644); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(distDir, "antigravity_share_patch.marker"), []byte("ANTIGRAVITY_SUITE_SHARE_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("app", distDir, "share", ver)
}

func patchIdeShare(outDir, ver string) error {
	if err := copyEmbeddedFile("bin/lib/patch/share_ide_main.js", filepath.Join(outDir, "antigravity-share-main.js"), 0o644); err != nil {
		return err
	}
	if err := writeJoinedEmbeddedBundle("share_ui", filepath.Join(outDir, "share_ui.js"), 0o644); err != nil {
		return err
	}
	catDst := filepath.Join(outDir, "experiments_catalog.cjs")
	if _, err := os.Stat(catDst); err != nil {
		_ = copyEmbeddedFile("bin/lib/patch/experiments_catalog.js", catDst, 0o644)
	}
	if err := prependImportIfMissing(filepath.Join(outDir, "main.js"), "import './antigravity-share-main.js';\n"); err != nil {
		return err
	}
	_ = os.WriteFile(filepath.Join(outDir, "antigravity_share_patch.marker"), []byte("ANTIGRAVITY_SUITE_SHARE_PATCH_V1|VER="+ver+"\n"), 0o644)
	return RecordManifestApplied("ide", outDir, "share", ver)
}

func unpatchIdeShare(outDir string) {
	mainPath := filepath.Join(outDir, "main.js")
	if raw, err := os.ReadFile(mainPath); err == nil {
		code := strings.ReplaceAll(string(raw), "import './antigravity-share-main.js';\n", "")
		code = strings.ReplaceAll(code, "import './antigravity-share-main.js';", "")
		_ = os.WriteFile(mainPath, []byte(code), 0o644)
	}
	for _, f := range []string{"antigravity-share-main.js", "share_ui.js", "antigravity_share_patch.marker"} {
		_ = os.Remove(filepath.Join(outDir, f))
	}
	_ = CleanupIdeManifest(outDir, "share")
}
