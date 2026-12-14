// Package patchstatus implements lightweight read-only inspection of installed Antigravity App/IDE patch manifests.
package patchstatus

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/Masterminds/semver/v3"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// CanonicalPatchOrder defines the canonical evaluation order for suite patches.
var CanonicalPatchOrder = []string{
	"selector",
	"models",
	"codex",
	"gemini_key",
	"rtl",
	"experiments",
	"telemetry",
	"response_export",
	"stall_guard",
	"chat_tools",
	"fork",
	"open_ide",
	"context_cost",
	"share",
	"window_bounds",
	"auto_updater",
}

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

// TargetPatchStatus summarizes expected vs installed version and dependencies for one patch ID on a target.
type TargetPatchStatus struct {
	ID                   string            `json:"id"`
	Label                string            `json:"label"`
	Description          string            `json:"description,omitempty"`
	DataLabel            string            `json:"dataLabel,omitempty"`
	HasData              bool              `json:"hasData,omitempty"`
	Role                 string            `json:"role,omitempty"`
	Requires             []string          `json:"requires,omitempty"`
	RequiredBy           []string          `json:"requiredBy,omitempty"`
	MissingPrereqs       []string          `json:"missingPrereqs,omitempty"`
	ActiveDependents     []string          `json:"activeDependents,omitempty"`
	Platforms            []string          `json:"platforms,omitempty"`
	SupportedOnCurrentOS bool              `json:"supportedOnCurrentOS"`
	TestedVersions       map[string]string `json:"testedVersions,omitempty"`
	LatestVersion        string            `json:"latestVersion"`
	InstalledVersion     string            `json:"installedVersion,omitempty"`
	Installed            bool              `json:"installed"`
	Outdated             bool              `json:"outdated"`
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
	return safefs.WriteFileAtomic(mp, raw, 0o644)
}

// CompareVersions compares two dotted version strings numerically (>0 if a > b).
func CompareVersions(a, b string) int {
	ca := strings.TrimPrefix(strings.TrimSpace(a), "v")
	cb := strings.TrimPrefix(strings.TrimSpace(b), "v")
	if va, ea := semver.NewVersion(ca); ea == nil {
		if vb, eb := semver.NewVersion(cb); eb == nil {
			return va.Compare(vb)
		}
	}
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

// EnrichStatusDependencies populates Requires, RequiredBy, MissingPrereqs, and ActiveDependents.
func EnrichStatusDependencies(reg map[string]version.PatchMeta, statuses []TargetPatchStatus) {
	installedMap := map[string]bool{}
	statusIdx := map[string]int{}
	for i, st := range statuses {
		statusIdx[st.ID] = i
		if st.Installed {
			installedMap[st.ID] = true
		}
	}
	requiredByMap := map[string][]string{}
	for _, st := range statuses {
		meta := reg[st.ID]
		for _, reqID := range meta.Requires {
			if _, ok := statusIdx[reqID]; ok {
				requiredByMap[reqID] = append(requiredByMap[reqID], st.ID)
			}
		}
	}
	for i := range statuses {
		id := statuses[i].ID
		meta := reg[id]
		statuses[i].Role = meta.Role
		if len(meta.Requires) > 0 {
			statuses[i].Requires = append([]string(nil), meta.Requires...)
			for _, reqID := range meta.Requires {
				if !installedMap[reqID] {
					statuses[i].MissingPrereqs = append(statuses[i].MissingPrereqs, reqID)
				}
			}
		}
		if children := requiredByMap[id]; len(children) > 0 {
			statuses[i].RequiredBy = append([]string(nil), children...)
			for _, childID := range children {
				if installedMap[childID] {
					statuses[i].ActiveDependents = append(statuses[i].ActiveDependents, childID)
				}
			}
		}
	}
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
			appDir := paths.ResolveIDEAppDir(installDir)
			mp := filepath.Join(appDir, "out", "suite_patches.json")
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

	out := make([]TargetPatchStatus, 0, len(CanonicalPatchOrder))
	for _, id := range CanonicalPatchOrder {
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
		outdated := installed && rec.Version != "" && CompareVersions(meta.Version, rec.Version) > 0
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
			DataLabel:            meta.DataLabel,
			HasData:              strings.TrimSpace(meta.DataLabel) != "",
			Platforms:            plats,
			SupportedOnCurrentOS: supportedOS,
			TestedVersions:       meta.TestedVersions,
			LatestVersion:        meta.Version,
			InstalledVersion:     rec.Version,
			Installed:            installed,
			Outdated:             outdated,
		})
	}
	EnrichStatusDependencies(reg, out)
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
