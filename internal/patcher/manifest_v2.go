package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// BuildKeepFileSet returns all relative paths owned or shared by remaining installed patches.
func BuildKeepFileSet(reg map[string]version.PatchMeta, remainingIDs []string) map[string]bool {
	keep := map[string]bool{}
	for _, rawID := range remainingIDs {
		id := strings.TrimSpace(rawID)
		meta, ok := reg[id]
		if !ok {
			continue
		}
		for _, f := range meta.OwnedFiles {
			if c := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(f)), "/"); c != "" {
				keep[c] = true
			}
		}
		for _, f := range meta.SharedFiles {
			if c := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(f)), "/"); c != "" {
				keep[c] = true
			}
		}
	}
	return keep
}

func isProtectedByKeepSet(rel string, keep map[string]bool) bool {
	if keep[rel] {
		return true
	}
	for k := range keep {
		if strings.HasPrefix(k, rel+"/") || strings.HasPrefix(rel, k+"/") {
			return true
		}
	}
	return false
}

// CleanupManifestFiles removes ownedFiles and unreferenced sharedFiles for removedIDs,
// preserving every path still referenced by any ID in remainingIDs.
func CleanupManifestFiles(rootDir string, reg map[string]version.PatchMeta, remainingIDs, removedIDs []string) error {
	cleanRoot := filepath.Clean(rootDir)
	if cleanRoot == "" {
		return nil
	}
	keep := BuildKeepFileSet(reg, remainingIDs)
	for _, rawID := range removedIDs {
		meta, ok := reg[strings.TrimSpace(rawID)]
		if !ok {
			continue
		}
		candidates := make([]string, 0, len(meta.OwnedFiles)+len(meta.SharedFiles))
		candidates = append(candidates, meta.OwnedFiles...)
		candidates = append(candidates, meta.SharedFiles...)
		for _, rawRel := range candidates {
			rel := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(rawRel)), "/")
			if rel == "" || rel == "." || strings.Contains(rel, "..") {
				continue
			}
			if isProtectedByKeepSet(rel, keep) {
				continue
			}
			target := filepath.Join(cleanRoot, filepath.FromSlash(rel))
			if !safefs.IsWithinDir(cleanRoot, target) || target == cleanRoot {
				continue
			}
			_ = os.RemoveAll(target)
			pruneEmptyParents(cleanRoot, filepath.Dir(target))
		}
	}
	return nil
}

// CleanupIdeManifest removes declared ownedFiles and unreferenced sharedFiles for removedID inside an IDE outDir.
func CleanupIdeManifest(outDir, removedID string) error {
	reg, err := version.LoadPatchRegistry()
	if err != nil {
		return err
	}
	if meta, ok := reg[removedID]; ok && meta.IdeMarkerFile != "" {
		_ = os.Remove(filepath.Join(outDir, meta.IdeMarkerFile))
	}
	_ = RemoveManifestRecorded("ide", outDir, removedID)
	m := ReadManifestFile(filepath.Join(outDir, "suite_patches.json"), "ide")
	seen := map[string]bool{}
	var remaining []string
	for id := range m.Patches {
		if id != removedID && !seen[id] {
			seen[id] = true
			remaining = append(remaining, id)
		}
	}
	for id, meta := range reg {
		if id == removedID || seen[id] {
			continue
		}
		if meta.IdeMarkerFile != "" {
			if _, sErr := os.Stat(filepath.Join(outDir, meta.IdeMarkerFile)); sErr == nil {
				seen[id] = true
				remaining = append(remaining, id)
			}
		}
	}
	return CleanupManifestFiles(outDir, reg, remaining, []string{removedID})
}

func pruneEmptyParents(rootDir, dir string) {
	cleanRoot := filepath.Clean(rootDir)
	for cur := filepath.Clean(dir); cur != cleanRoot && safefs.IsWithinDir(cleanRoot, cur); cur = filepath.Dir(cur) {
		ents, err := os.ReadDir(cur)
		if err != nil || len(ents) > 0 {
			return
		}
		if os.Remove(cur) != nil {
			return
		}
	}
}

// ValidateTargetAnchors performs a declarative dry-run check of required file/code anchors
// for the requested patches before any target files are mutated.
func ValidateTargetAnchors(targetKind, rootDir string, reg map[string]version.PatchMeta, patchIDs []string) error {
	cleanRoot := filepath.Clean(rootDir)
	for _, rawID := range patchIDs {
		id := strings.TrimSpace(rawID)
		meta, ok := reg[id]
		if !ok || len(meta.Anchors) == 0 {
			continue
		}
		specs := meta.Anchors[targetKind]
		for _, spec := range specs {
			fileRel, needle, hasNeedle := strings.Cut(spec, ":")
			fileRel = strings.TrimPrefix(strings.TrimSpace(fileRel), "/")
			if fileRel == "" || strings.HasPrefix(fileRel, "router/") {
				// router/ is deployed by selector in the same apply pass.
				continue
			}
			nativeRel := filepath.FromSlash(fileRel)
			if filepath.IsAbs(nativeRel) || filepath.VolumeName(nativeRel) != "" {
				return fmt.Errorf("patch %s anchor preflight failed: absolute path %q disallowed", id, fileRel)
			}
			full := filepath.Join(cleanRoot, nativeRel)
			if !safefs.IsWithinDir(cleanRoot, full) {
				return fmt.Errorf("patch %s anchor preflight failed: %q escapes %s", id, fileRel, cleanRoot)
			}
			raw, err := os.ReadFile(full)
			if err != nil {
				return fmt.Errorf("patch %s anchor preflight failed: missing %s (%w)", id, fileRel, err)
			}
			if hasNeedle && needle != "" && !strings.Contains(string(raw), needle) {
				return fmt.Errorf("patch %s anchor preflight failed: %q missing anchor %q", id, fileRel, needle)
			}
		}
	}
	return nil
}
