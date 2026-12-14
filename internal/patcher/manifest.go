package patcher

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/patchstatus"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/version"
)

// AppliedPatch records one installed patch entry inside suite_patches.json.
type AppliedPatch = patchstatus.AppliedPatch

// Manifest mirrors suite_patches.json inside ASAR dist/ or IDE out/.
type Manifest = patchstatus.Manifest

// TargetPatchStatus summarizes expected vs installed version and dependencies for one patch ID on a target.
type TargetPatchStatus = patchstatus.TargetPatchStatus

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
	return patchstatus.ReadManifestFile(mp, targetKind)
}

// WriteManifestFile atomically writes suite_patches.json.
func WriteManifestFile(mp string, m Manifest) error {
	return patchstatus.WriteManifestFile(mp, m)
}

// CompareVersions compares two dotted version strings numerically (>0 if a > b).
func CompareVersions(a, b string) int {
	return patchstatus.CompareVersions(a, b)
}

// InspectTarget compares installed patches on App or IDE against embedded patch_versions.json.
func InspectTarget(targetKind, installDir string) []TargetPatchStatus {
	return patchstatus.InspectTarget(targetKind, installDir)
}

// InspectTargetWithRemote compares installed patches against embedded + optional remote GitHub patch metadata.
func InspectTargetWithRemote(targetKind, installDir string, remoteReg map[string]version.PatchMeta) []TargetPatchStatus {
	return patchstatus.InspectTargetWithRemote(targetKind, installDir, remoteReg)
}

// SummarizeTargetPatches returns OS-supported total, installed, outdated, and missing counts plus IDs.
func SummarizeTargetPatches(statuses []TargetPatchStatus) (total, patched, outdated, missing int, missingIDs, outdatedIDs []string) {
	return patchstatus.SummarizeTargetPatches(statuses)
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
