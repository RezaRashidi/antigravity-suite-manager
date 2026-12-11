package patcher

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// AppliedPatch records one installed patch entry inside suite_patches.json.
type AppliedPatch struct {
	Version   string `json:"version"`
	Label     string `json:"label"`
	AppliedAt string `json:"appliedAt"`
}

// Manifest mirrors suite_patches.json inside ASAR dist/ or IDE out/.
type Manifest struct {
	Schema  int                     `json:"schema"`
	Target  string                  `json:"target"`
	Patches map[string]AppliedPatch `json:"patches"`
}

// TargetPatchStatus summarizes expected vs installed version for one patch ID on a target.
type TargetPatchStatus struct {
	ID                   string            `json:"id"`
	Label                string            `json:"label"`
	Description          string            `json:"description,omitempty"`
	Platforms            []string          `json:"platforms,omitempty"`
	SupportedOnCurrentOS bool              `json:"supportedOnCurrentOS"`
	TestedVersions       map[string]string `json:"testedVersions,omitempty"`
	LatestVersion        string            `json:"latestVersion"`
	InstalledVersion     string            `json:"installedVersion,omitempty"`
	Installed            bool              `json:"installed"`
	Outdated             bool              `json:"outdated"`
}

// RecordManifestApplied updates suite_patches.json inside distDir or outDir.
func RecordManifestApplied(targetKind, dir, patchID string, extraVer string) error {
	reg, _ := version.LoadPatchRegistry()
	meta := reg[patchID]
	ver := strings.TrimSpace(extraVer)
	if ver == "" {
		ver = meta.Version
	}
	if ver == "" {
		ver = "1.0.0"
	}
	label := meta.Label
	if label == "" {
		label = patchID
	}

	mp := filepath.Join(dir, "suite_patches.json")
	m := ReadManifestFile(mp, targetKind)
	m.Patches[patchID] = AppliedPatch{
		Version:   ver,
		Label:     label,
		AppliedAt: time.Now().UTC().Format(time.RFC3339),
	}
	return WriteManifestFile(mp, m)
}

// RemoveManifestRecorded deletes patchID from suite_patches.json.
func RemoveManifestRecorded(targetKind, dir, patchID string) error {
	mp := filepath.Join(dir, "suite_patches.json")
	if _, err := os.Stat(mp); err != nil {
		return nil
	}
	m := ReadManifestFile(mp, targetKind)
	delete(m.Patches, patchID)
	return WriteManifestFile(mp, m)
}

// ReadManifestFile loads a Manifest from disk, returning empty defaults on error.
func ReadManifestFile(mp, targetKind string) Manifest {
	m := Manifest{
		Schema:  1,
		Target:  targetKind,
		Patches: map[string]AppliedPatch{},
	}
	raw, err := os.ReadFile(mp)
	if err != nil {
		return m
	}
	_ = json.Unmarshal(raw, &m)
	if m.Schema == 0 {
		m.Schema = 1
	}
	if m.Target == "" {
		m.Target = targetKind
	}
	if m.Patches == nil {
		m.Patches = map[string]AppliedPatch{}
	}
	return m
}

// WriteManifestFile atomically writes suite_patches.json.
func WriteManifestFile(mp string, m Manifest) error {
	if err := os.MkdirAll(filepath.Dir(mp), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	tmp := mp + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmp, mp); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// CompareVersions compares two dotted version strings numerically (>0 if a > b).
func CompareVersions(a, b string) int {
	parseParts := func(v string) []int {
		core := strings.SplitN(strings.TrimPrefix(strings.TrimSpace(v), "v"), "-", 2)[0]
		segs := strings.Split(core, ".")
		out := make([]int, 3)
		for i := 0; i < len(segs) && i < 3; i++ {
			n, _ := strconv.Atoi(segs[i])
			out[i] = n
		}
		return out
	}
	pa, pb := parseParts(a), parseParts(b)
	for i := 0; i < 3; i++ {
		if pa[i] > pb[i] {
			return 1
		}
		if pa[i] < pb[i] {
			return -1
		}
	}
	return 0
}

// InspectTarget compares installed patches on App or IDE against embedded patch_versions.json.
func InspectTarget(targetKind, installDir string) []TargetPatchStatus {
	return InspectTargetWithRemote(targetKind, installDir, nil)
}

// InspectTargetWithRemote compares installed patches against embedded + optional remote GitHub patch metadata.
func InspectTargetWithRemote(targetKind, installDir string, remoteReg map[string]version.PatchMeta) []TargetPatchStatus {
	reg, _ := version.LoadPatchRegistry()
	var m Manifest
	m.Patches = map[string]AppliedPatch{}

	if installDir != "" {
		if targetKind == "ide" {
			mp := filepath.Join(installDir, "resources", "app", "out", "suite_patches.json")
			m = ReadManifestFile(mp, "ide")
		} else {
			asarPath := filepath.Join(installDir, "resources", "app.asar")
			if raw, err := asarutil.ReadFile(asarPath, "dist/suite_patches.json"); err == nil {
				_ = json.Unmarshal(raw, &m)
			}
			extMp := filepath.Join(installDir, "resources", "suite_patches.json")
			ext := ReadManifestFile(extMp, "app")
			for k, v := range ext.Patches {
				if _, ok := m.Patches[k]; !ok {
					m.Patches[k] = v
				}
			}
		}
	}

	order := []string{"models", "rtl", "selector", "experiments", "fork", "open_ide", "context_cost", "share", "window_bounds", "auto_updater"}
	out := make([]TargetPatchStatus, 0, len(order))
	for _, id := range order {
		meta, ok := reg[id]
		if !ok {
			if rm, rok := remoteReg[id]; rok {
				meta = rm
				ok = true
			} else {
				continue
			}
		} else if rm, rok := remoteReg[id]; rok && rm.Version != "" && CompareVersions(rm.Version, meta.Version) > 0 {
			meta.Version = rm.Version
			if rm.Label != "" {
				meta.Label = rm.Label
			}
			if rm.Description != "" {
				meta.Description = rm.Description
			}
		}
		applies := false
		for _, t := range meta.Targets {
			if t == targetKind {
				applies = true
				break
			}
		}
		if !applies {
			continue
		}
		rec, installed := m.Patches[id]
		outdated := installed && rec.Version != "" && (CompareVersions(meta.Version, rec.Version) > 0 || rec.Version != meta.Version)
		plats := meta.Platforms
		if len(plats) == 0 {
			plats = []string{"linux", "windows"}
		}
		supportedOS := false
		for _, pl := range plats {
			if strings.EqualFold(pl, runtime.GOOS) {
				supportedOS = true
				break
			}
		}
		out = append(out, TargetPatchStatus{
			ID:                   id,
			Label:                meta.Label,
			Description:          meta.Description,
			Platforms:            plats,
			SupportedOnCurrentOS: supportedOS,
			TestedVersions:       meta.TestedVersions,
			LatestVersion:        meta.Version,
			InstalledVersion:     rec.Version,
			Installed:            installed,
			Outdated:             outdated,
		})
	}
	return out
}

// SummarizeTargetPatches returns OS-supported total, installed, outdated, and missing counts plus IDs.
func SummarizeTargetPatches(statuses []TargetPatchStatus) (total, patched, outdated, missing int, missingIDs, outdatedIDs []string) {
	for _, st := range statuses {
		if !st.SupportedOnCurrentOS {
			continue
		}
		total++
		if st.Installed {
			patched++
			if st.Outdated {
				outdated++
				outdatedIDs = append(outdatedIDs, st.ID)
			}
		} else {
			missing++
			missingIDs = append(missingIDs, st.ID)
		}
	}
	return
}

func copyEmbeddedFile(embedPath, dstPath string, perm fs.FileMode) error {
	raw, err := suiteassets.PatchFS.ReadFile(embedPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dstPath, raw, perm)
}

func copyEmbeddedDir(embedRoot, dstDir string) error {
	return fs.WalkDir(suiteassets.PatchFS, embedRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(p, embedRoot)
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" {
			return os.MkdirAll(dstDir, 0o755)
		}
		target := filepath.Join(dstDir, filepath.FromSlash(rel))
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		return copyEmbeddedFile(p, target, 0o644)
	})
}
