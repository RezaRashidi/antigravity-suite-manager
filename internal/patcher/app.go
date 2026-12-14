// Package patcher applies and reverts modular Antigravity App (ASAR) and IDE (out/) runtime patches.
package patcher

import (
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// PatchApp unpacks appDir/resources/app.asar (creating/reusing app.asar.orig backup), applies selected patches cleanly in Pure Go, and repacks.
func PatchApp(appDir string, only []string, force bool) ([]string, error) {
	return patchAppInternal(appDir, only, force, false)
}

func patchAppInternal(appDir string, only []string, force, strictOnly bool) ([]string, error) {
	resDir := filepath.Join(appDir, "resources")
	asarPath := filepath.Join(resDir, "app.asar")
	if _, err := os.Stat(asarPath); err != nil {
		return nil, fmt.Errorf("app.asar not found at %s", asarPath)
	}
	origPath := asarPath + ".orig"
	if _, err := os.Stat(origPath); err != nil {
		if err := copyFileAtomicStage(asarPath, origPath, 0o644); err != nil {
			return nil, fmt.Errorf("backup %s: %w", origPath, err)
		}
	}

	reg, _ := version.LoadPatchRegistry()
	var installedIDs []string
	if _, err := os.Stat(filepath.Join(appDir, "resources", "app.asar")); err == nil {
		for _, st := range InspectTarget("app", appDir) {
			if st.Installed {
				installedIDs = append(installedIDs, st.ID)
			}
		}
	}
	planReq := only
	if force && !strictOnly && len(only) > 0 && len(installedIDs) > 0 {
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
	plan, _, planErr := ResolveApplyPlan(reg, "app", installedIDs, planReq)
	if planErr != nil {
		return nil, planErr
	}
	selected := map[string]bool{}
	for _, id := range plan {
		selected[id] = true
	}

	tmpDir, err := os.MkdirTemp("", "agy-turbo-app-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	unpackedDir := filepath.Join(tmpDir, "unpacked")
	extractSrc := origPath
	if _, err := os.Stat(extractSrc); err != nil || (!force && len(only) > 0) {
		extractSrc = asarPath
	}
	// Preserve .unpacked siblings from live app.asar.unpacked when extracting from .orig
	if extractSrc == origPath {
		if st, err := os.Stat(asarPath + ".unpacked"); err == nil && st.IsDir() {
			if cErr := copyHostDir(asarPath+".unpacked", origPath+".unpacked"); cErr != nil {
				return nil, fmt.Errorf("stage unpacked backup: %w", cErr)
			}
			defer os.RemoveAll(origPath + ".unpacked")
		}
	}
	unpackedSet, err := asarutil.Extract(extractSrc, unpackedDir)
	if err != nil {
		return nil, fmt.Errorf("extract asar: %w", err)
	}

	distDir := filepath.Join(unpackedDir, "dist")
	if _, err := os.Stat(filepath.Join(distDir, "utils.js")); err != nil {
		return nil, fmt.Errorf("invalid app.asar layout: dist/utils.js missing")
	}

	if err := ValidateTargetAnchors("app", distDir, reg, plan); err != nil {
		return nil, err
	}

	if _, err := StageTurboBinary(); err != nil {
		return nil, fmt.Errorf("stage turbo binary: %w", err)
	}
	var applied []string

	if selected["rtl"] {
		if err := patchAppRTL(distDir, reg["rtl"].Version); err != nil {
			return applied, fmt.Errorf("rtl: %w", err)
		}
		applied = append(applied, "rtl")
	}
	if selected["selector"] {
		if err := patchAppSelector(distDir, reg["selector"].Version); err != nil {
			return applied, fmt.Errorf("selector: %w", err)
		}
		applied = append(applied, "selector")
	}
	if selected["models"] {
		if err := patchAppModels(distDir, reg["models"].Version); err != nil {
			return applied, fmt.Errorf("models: %w", err)
		}
		applied = append(applied, "models")
	}
	if selected["codex"] {
		if err := patchAppCodex(distDir, reg["codex"].Version); err != nil {
			return applied, fmt.Errorf("codex: %w", err)
		}
		applied = append(applied, "codex")
	}
	if selected["gemini_key"] {
		if err := patchAppGeminiKey(distDir, reg["gemini_key"].Version); err != nil {
			return applied, fmt.Errorf("gemini_key: %w", err)
		}
		applied = append(applied, "gemini_key")
	}
	if selected["experiments"] {
		if err := patchAppExperiments(distDir, reg["experiments"].Version); err != nil {
			return applied, fmt.Errorf("experiments: %w", err)
		}
		applied = append(applied, "experiments")
	}
	for _, modID := range []string{"telemetry", "response_export", "stall_guard", "chat_tools"} {
		if selected[modID] {
			if err := patchAppSuiteModule(distDir, modID, reg[modID].Version); err != nil {
				return applied, fmt.Errorf("%s: %w", modID, err)
			}
			applied = append(applied, modID)
		}
	}
	if selected["fork"] {
		if err := patchAppFork(distDir, reg["fork"].Version); err != nil {
			return applied, fmt.Errorf("fork: %w", err)
		}
		applied = append(applied, "fork")
	}
	if selected["open_ide"] {
		if err := patchAppOpenIde(distDir, reg["open_ide"].Version); err != nil {
			return applied, fmt.Errorf("open_ide: %w", err)
		}
		applied = append(applied, "open_ide")
	}
	if selected["context_cost"] {
		if err := patchAppContextCost(distDir, reg["context_cost"].Version); err != nil {
			return applied, fmt.Errorf("context_cost: %w", err)
		}
		applied = append(applied, "context_cost")
	}
	if selected["share"] {
		if err := patchAppShare(distDir, reg["share"].Version); err != nil {
			return applied, fmt.Errorf("share: %w", err)
		}
		applied = append(applied, "share")
	}
	if selected["window_bounds"] {
		if err := patchAppWindowBounds(distDir, reg["window_bounds"].Version); err != nil {
			return applied, fmt.Errorf("window_bounds: %w", err)
		}
		applied = append(applied, "window_bounds")
	}
	if selected["auto_updater"] {
		if err := patchAppAutoUpdater(distDir, reg["auto_updater"].Version); err != nil {
			return applied, fmt.Errorf("auto_updater: %w", err)
		}
		applied = append(applied, "auto_updater")
	}

	outAsar := filepath.Join(tmpDir, "app.asar.patched")
	if err := asarutil.Pack(outAsar, unpackedDir, unpackedSet); err != nil {
		return applied, fmt.Errorf("pack asar: %w", err)
	}
	var stageUnpacked, oldUnpacked string
	unpackedDst := asarPath + ".unpacked"
	if st, sErr := os.Stat(outAsar + ".unpacked"); sErr == nil && st.IsDir() {
		su, mkErr := os.MkdirTemp(resDir, ".app.asar.unpacked.stage-*")
		if mkErr != nil {
			return applied, fmt.Errorf("create unpacked stage dir: %w", mkErr)
		}
		stageUnpacked = su
		if cErr := copyHostDir(outAsar+".unpacked", stageUnpacked); cErr != nil {
			_ = os.RemoveAll(stageUnpacked)
			return applied, fmt.Errorf("copy unpacked: %w", cErr)
		}
		if _, uErr := os.Stat(unpackedDst); uErr == nil {
			ou, oErr := os.MkdirTemp(resDir, ".app.asar.unpacked.old-*")
			if oErr != nil {
				_ = os.RemoveAll(stageUnpacked)
				return applied, fmt.Errorf("create unpacked backup dir: %w", oErr)
			}
			_ = os.Remove(ou)
			if rErr := os.Rename(unpackedDst, ou); rErr != nil {
				_ = os.RemoveAll(stageUnpacked)
				return applied, fmt.Errorf("backup unpacked: %w", rErr)
			}
			oldUnpacked = ou
		}
		if rErr := os.Rename(stageUnpacked, unpackedDst); rErr != nil {
			if oldUnpacked != "" {
				_ = os.Rename(oldUnpacked, unpackedDst)
			}
			_ = os.RemoveAll(stageUnpacked)
			return applied, fmt.Errorf("swap unpacked: %w", rErr)
		}
	}
	if err := copyFileAtomicStage(outAsar, asarPath, 0o644); err != nil {
		if stageUnpacked != "" {
			_ = os.RemoveAll(unpackedDst)
			if oldUnpacked != "" {
				_ = os.Rename(oldUnpacked, unpackedDst)
			}
		}
		return applied, fmt.Errorf("write %s: %w", asarPath, err)
	}
	if oldUnpacked != "" {
		_ = os.RemoveAll(oldUnpacked)
	}
	return applied, nil
}

func copyFileAtomicStage(src, dstPath string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	dir := filepath.Dir(dstPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(dir, ".stage-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := io.Copy(tmpFile, in); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, mode); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// UnpatchApp restores appDir/resources/app.asar from app.asar.orig if present.
func UnpatchApp(appDir string) error {
	asarPath := filepath.Join(appDir, "resources", "app.asar")
	origPath := asarPath + ".orig"
	if _, err := os.Stat(origPath); err != nil {
		return fmt.Errorf("backup %s not found: %w", origPath, err)
	}
	if err := copyFileAtomicStage(origPath, asarPath, 0o644); err != nil {
		return fmt.Errorf("restore %s: %w", asarPath, err)
	}
	_ = os.Remove(filepath.Join(appDir, "resources", "suite_patches.json"))
	return nil
}

// UnpatchAppOnly removes only the specified patch IDs (plus dependent add-ons if removing a base) cleanly from app.asar.orig.
func UnpatchAppOnly(appDir string, only []string) error {
	if len(only) == 0 {
		return UnpatchApp(appDir)
	}
	reg, _ := version.LoadPatchRegistry()
	statuses := InspectTarget("app", appDir)
	var installedIDs []string
	for _, st := range statuses {
		if st.Installed {
			installedIDs = append(installedIDs, st.ID)
		}
	}
	unpatchPlan, _ := ResolveUnpatchPlan(reg, installedIDs, only)
	removeSet := map[string]bool{}
	for _, id := range unpatchPlan {
		removeSet[id] = true
	}
	var keep []string
	for _, st := range statuses {
		if st.Installed && !removeSet[st.ID] {
			keep = append(keep, st.ID)
		}
	}
	if len(keep) == 0 {
		return UnpatchApp(appDir)
	}
	_, err := patchAppInternal(appDir, keep, true, true)
	return err
}
