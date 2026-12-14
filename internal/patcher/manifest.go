package patcher

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Masterminds/semver/v3"
	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/asarutil"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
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

	order := canonicalPatchOrder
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

type uiBundleSpec struct {
	embedDir   string
	wrapHeader string
	wrapFooter string
}

var uiBundleSpecs = map[string]uiBundleSpec{
	"share_ui": {
		embedDir:   "bin/lib/patch/ui/share_parts",
		wrapHeader: "(function (root) {\n    'use strict';\n",
		wrapFooter: "\n})(typeof window !== 'undefined' ? window : globalThis);\n",
	},
	"multi_account_ui": {
		embedDir:   "bin/lib/patch/ui/multi_account_parts",
		wrapHeader: "(function initUI() {\nif (window.__antigravityRenderSelector) { window.__antigravityRenderSelector(); return; }\n",
		wrapFooter: "\n})();\n",
	},
	"telemetry_ui": {
		embedDir:   "bin/lib/patch/telemetry/parts",
		wrapHeader: "(function (root) {\n    'use strict';\n",
		wrapFooter: "\n})(typeof window !== 'undefined' ? window : globalThis);\n",
	},
	"auto_updater_ui": {
		embedDir:   "bin/lib/patch/ui/auto_updater_parts",
		wrapHeader: "(function initTurboAndUpdaterUi() {\n",
		wrapFooter: "\n})();\n",
	},
}

func readJoinedEmbeddedBundle(name string) ([]byte, error) {
	spec, ok := uiBundleSpecs[name]
	if !ok {
		return nil, fmt.Errorf("unknown UI bundle spec: %s", name)
	}
	entries, err := suiteassets.PatchFS.ReadDir(spec.embedDir)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".js") || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	if len(names) == 0 {
		return nil, fmt.Errorf("no JS parts found in %s", spec.embedDir)
	}
	var b strings.Builder
	if name != "" {
		if coreRaw, cErr := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/runtime_core.bundle.js"); cErr == nil && len(coreRaw) > 0 {
			b.Write(coreRaw)
			b.WriteString("\n")
		}
	}
	b.WriteString(spec.wrapHeader)
	for i, part := range names {
		raw, err := suiteassets.PatchFS.ReadFile(spec.embedDir + "/" + part)
		if err != nil {
			return nil, err
		}
		if i > 0 {
			b.WriteString("\n\n")
		}
		b.Write(raw)
	}
	b.WriteString(spec.wrapFooter)
	return []byte(b.String()), nil
}

func writeJoinedEmbeddedBundle(name, dstPath string, perm fs.FileMode) error {
	joined, err := readJoinedEmbeddedBundle(name)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dstPath, joined, perm)
}

var (
	multiAccBundleOnce sync.Once
	multiAccBundleData []byte
	multiAccBundleErr  error
)

// BuildMultiAccountBundleJS assembles the complete v4 multi-account selector UI script from embedded assets.
func BuildMultiAccountBundleJS() ([]byte, error) {
	multiAccBundleOnce.Do(func() {
		css, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/styles.css")
		if err != nil {
			multiAccBundleErr = err
			return
		}
		fly, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/flyout.js")
		if err != nil {
			multiAccBundleErr = err
			return
		}
		mnt, err := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/mount.js")
		if err != nil {
			multiAccBundleErr = err
			return
		}
		vpn, _ := suiteassets.PatchFS.ReadFile("bin/lib/patch/ui/vpn_banner.js")
		ui, err := readJoinedEmbeddedBundle("multi_account_ui")
		if err != nil {
			multiAccBundleErr = err
			return
		}
		cssJSON, _ := json.Marshal(string(css))
		var b strings.Builder
		b.WriteString("(()=>{const s=document.createElement('style');s.textContent=")
		b.Write(cssJSON)
		b.WriteString(";document.head.appendChild(s);})();\n")
		b.Write(fly)
		b.WriteByte('\n')
		b.Write(mnt)
		b.WriteByte('\n')
		if len(vpn) > 0 {
			b.Write(vpn)
			b.WriteByte('\n')
		}
		b.Write(ui)
		multiAccBundleData = []byte(b.String())
	})
	return multiAccBundleData, multiAccBundleErr
}
