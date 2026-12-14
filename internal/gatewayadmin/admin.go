// Package gatewayadmin implements in-process AdminOps for gateway.DaemonServer
// when hosted inside the full antigravity-turbo binary or integration tests.
package gatewayadmin

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/backups"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/fonts"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/gateway"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/installer"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patcher"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/updater"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// Provider implements gateway.AdminOps directly using internal/patcher, updater, installer, backups, and fonts.
type Provider struct{}

// New returns an in-process gateway.AdminOps implementation.
func New() gateway.AdminOps {
	return Provider{}
}

// TurboExecutable resolves the on-disk antigravity-turbo executable path.
func (Provider) TurboExecutable() string {
	return paths.ResolveTurboExecutablePath()
}

// BuildMultiAccountBundleJS returns the full v4 multi-account selector bundle script.
func (Provider) BuildMultiAccountBundleJS() ([]byte, error) {
	return patcher.BuildMultiAccountBundleJS()
}

// ListFonts returns enumerated OS typefaces for RTL and code editors.
func (Provider) ListFonts() (any, error) {
	return fonts.List(), nil
}

// BackupCategories returns supported backup category descriptors.
func (Provider) BackupCategories() (any, error) {
	return backups.CategoryManifest(), nil
}

// BackupsList returns all backups plus categories metadata.
func (Provider) BackupsList() (any, error) {
	bks, err := backups.List()
	return map[string]any{"backups": bks, "categories": backups.CategoryManifest()}, err
}

// BackupCreate builds a compressed backup archive for the requested category.
func (Provider) BackupCreate(category, label string) (any, error) {
	if strings.TrimSpace(category) == "" {
		category = "all"
	}
	return backups.Create(category, label)
}

// ResolveSafeBackupPath validates rawFile against canonical and legacy backup roots without path traversal.
func ResolveSafeBackupPath(rawFile string) (string, error) {
	trimmed := strings.TrimSpace(rawFile)
	base := filepath.Base(trimmed)
	if base == "" || base == "." || base == ".." {
		return "", fmt.Errorf("backup filename required")
	}
	roots := []string{filepath.Clean(backups.RootDir()), filepath.Clean(backups.LegacyRootDir())}
	isUnderRoot := func(p string) bool {
		abs, err := filepath.Abs(p)
		if err != nil {
			return false
		}
		for _, r := range roots {
			rAbs, _ := filepath.Abs(r)
			if rAbs != "" && strings.HasPrefix(abs, rAbs+string(os.PathSeparator)) {
				return true
			}
		}
		return false
	}
	checkReg := func(p string) bool {
		if !isUnderRoot(p) {
			return false
		}
		fi, err := os.Lstat(p)
		return err == nil && fi.Mode().IsRegular()
	}
	if bks, err := backups.List(); err == nil {
		for _, bk := range bks {
			if (bk.Path == trimmed || bk.Name == base) && checkReg(bk.Path) {
				return bk.Path, nil
			}
		}
	}
	for _, r := range roots {
		cand := filepath.Join(r, base)
		if checkReg(cand) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("backup file not found: %s", base)
}

// BackupRestore restores a validated backup archive under managed backup roots.
func (Provider) BackupRestore(rawFile string) (int, error) {
	resolved, err := ResolveSafeBackupPath(rawFile)
	if err != nil {
		return 0, err
	}
	return backups.Restore(resolved)
}

// BackupCleanCache removes cached installer downloads.
func (Provider) BackupCleanCache() (int, error) {
	return backups.CleanCache()
}

// BackupCleanData removes user/runtime data for the given scope.
func (Provider) BackupCleanData(scope string) (int, error) {
	return backups.CleanData(scope)
}

// PatchSingle patches, updates, or unpatches a single patch ID on app or ide.
func (Provider) PatchSingle(target, patchID, action string, purgeData bool) (map[string]any, error) {
	tgt := "app"
	if target == "ide" {
		tgt = "ide"
	}
	act := strings.ToLower(strings.TrimSpace(action))
	reg, _ := version.LoadPatchRegistry()
	dir := paths.DetectApp("").Dir
	if tgt == "ide" {
		dir = paths.DetectIDE("").Dir
	}
	before := patcher.InspectTarget(tgt, dir)
	var installed []string
	for _, st := range before {
		if st.Installed {
			installed = append(installed, st.ID)
		}
	}
	if act == "unpatch" {
		ordered, cascaded := patcher.ResolveUnpatchPlan(reg, installed, []string{patchID})
		var err error
		if tgt == "ide" {
			err = patcher.UnpatchIDEOnly(dir, []string{patchID})
		} else {
			err = patcher.UnpatchAppOnly(dir, []string{patchID})
		}
		if err != nil {
			return nil, err
		}
		if purgeData {
			cands := patcher.ResolveUnpatchPurgeIDs(tgt, dir, []string{patchID})
			cands = patcher.FilterPurgeIDsForRemainingTargets(cands, paths.DetectApp("").Dir, paths.DetectIDE("").Dir)
			_, _ = patcher.PurgePatchData(cands)
		}
		return map[string]any{
			"ok": true, "target": tgt, "patchId": patchID, "action": act,
			"purgedData": purgeData, "appliedIds": ordered, "cascadeRemoved": cascaded,
			"patches": map[string]any{
				"app": patcher.InspectTarget("app", paths.DetectApp("").Dir),
				"ide": patcher.InspectTarget("ide", paths.DetectIDE("").Dir),
			},
		}, nil
	}
	ordered, autoAdded, err := patcher.ResolveApplyPlan(reg, tgt, installed, []string{patchID})
	if err != nil {
		return nil, err
	}
	force := act == "update" || act == "patch"
	if tgt == "ide" {
		_, err = patcher.PatchIDE(dir, []string{patchID}, force)
	} else {
		_, err = patcher.PatchApp(dir, []string{patchID}, force)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"ok": true, "target": tgt, "patchId": patchID, "action": act,
		"appliedIds": ordered, "autoAddedPrereqs": autoAdded,
		"patches": map[string]any{
			"app": patcher.InspectTarget("app", paths.DetectApp("").Dir),
			"ide": patcher.InspectTarget("ide", paths.DetectIDE("").Dir),
		},
	}, nil
}

// PatchBulk applies patches across app, ide, or both.
func (Provider) PatchBulk(target string, only []string, force bool) (map[string]any, error) {
	t := strings.ToLower(strings.TrimSpace(target))
	if t == "" {
		t = "all"
	}
	res := map[string]any{"ok": true}
	if t == "app" || t == "all" {
		applied, err := patcher.PatchApp(paths.DetectApp("").Dir, only, force)
		if err != nil {
			return nil, err
		}
		res["app"] = applied
	}
	if t == "ide" || t == "all" {
		applied, err := patcher.PatchIDE(paths.DetectIDE("").Dir, only, force)
		if err != nil {
			return nil, err
		}
		res["ide"] = applied
	}
	return res, nil
}

// UnpatchBulk removes patches (and optionally user data) across app, ide, or both.
func (Provider) UnpatchBulk(target string, only []string, purgeData bool) error {
	t := strings.ToLower(strings.TrimSpace(target))
	if t == "" {
		t = "all"
	}
	if t == "app" || t == "all" {
		var err error
		if len(only) > 0 {
			err = patcher.UnpatchAppOnly(paths.DetectApp("").Dir, only)
		} else {
			err = patcher.UnpatchApp(paths.DetectApp("").Dir)
		}
		if err != nil {
			return err
		}
	}
	if t == "ide" || t == "all" {
		var err error
		if len(only) > 0 {
			err = patcher.UnpatchIDEOnly(paths.DetectIDE("").Dir, only)
		} else {
			err = patcher.UnpatchIDE(paths.DetectIDE("").Dir)
		}
		if err != nil {
			return err
		}
	}
	if purgeData {
		var purgeIDs []string
		if t == "app" || t == "all" {
			purgeIDs = append(purgeIDs, patcher.ResolveUnpatchPurgeIDs("app", paths.DetectApp("").Dir, only)...)
		}
		if t == "ide" || t == "all" {
			purgeIDs = append(purgeIDs, patcher.ResolveUnpatchPurgeIDs("ide", paths.DetectIDE("").Dir, only)...)
		}
		_, _ = patcher.PurgePatchData(purgeIDs)
	}
	return nil
}

// FetchReleases retrieves upstream Antigravity App or IDE releases.
func (Provider) FetchReleases(ctx context.Context, target string) ([]gateway.ReleaseSummary, error) {
	rels, err := installer.FetchReleases(ctx, target)
	if err != nil {
		return nil, err
	}
	out := make([]gateway.ReleaseSummary, 0, len(rels))
	for _, r := range rels {
		out = append(out, gateway.ReleaseSummary{
			Target: r.Target, Version: r.Version, ExecutionID: r.ExecutionID,
			URL: r.URL, Filename: r.Filename, Cached: r.Cached, CachePath: r.CachePath,
		})
	}
	return out, nil
}

// CheckSelfUpdate checks GitHub Releases for newer Antigravity Turbo binaries.
func (Provider) CheckSelfUpdate(ctx context.Context) (any, error) {
	return updater.CheckSelf(ctx), nil
}

// ApplySelfUpdate downloads and atomically replaces the Antigravity Turbo binary.
func (Provider) ApplySelfUpdate(ctx context.Context) (any, error) {
	return updater.ApplySelf(ctx)
}
