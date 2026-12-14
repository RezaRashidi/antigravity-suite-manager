// Package version exposes embedded suite version metadata and the local patch registry.
package version

import (
	"encoding/json"
	"runtime"
	"strings"

	suiteassets "github.com/RezaRashidi/antigravity-suite-manager"
)

const (
	// RepoSlug identifies the upstream GitHub repository for releases and manifests.
	RepoSlug = "RezaRashidi/antigravity-suite-manager"
	// RepoURL is the canonical HTTPS URL for starring or viewing the repository.
	RepoURL = "https://github.com/" + RepoSlug
)

// PatchMeta describes one managed patch entry in patch_versions.json (schema v2).
type PatchMeta struct {
	Label          string              `json:"label"`
	Description    string              `json:"description,omitempty"`
	DataLabel      string              `json:"dataLabel,omitempty"`
	Role           string              `json:"role,omitempty"`
	Requires       []string            `json:"requires,omitempty"`
	Version        string              `json:"version"`
	Platforms      []string            `json:"platforms,omitempty"`
	TestedVersions map[string]string   `json:"testedVersions,omitempty"`
	Targets        []string            `json:"targets"`
	AppMarker      string              `json:"appMarker,omitempty"`
	LegacyAppMark  string              `json:"legacyAppMarker,omitempty"`
	IdeMarkerFile  string              `json:"ideMarkerFile,omitempty"`
	LegacyIdeFile  string              `json:"legacyIdeFile,omitempty"`
	OwnedFiles     []string            `json:"ownedFiles,omitempty"`
	SharedFiles    []string            `json:"sharedFiles,omitempty"`
	DataPaths      []string            `json:"dataPaths,omitempty"`
	Anchors        map[string][]string `json:"anchors,omitempty"`
}

// PatchRegistryFile mirrors bin/lib/patch/patch_versions.json.
type PatchRegistryFile struct {
	Schema  int                  `json:"schema,omitempty"`
	Patches map[string]PatchMeta `json:"patches"`
}

// Info holds build, runtime, and embedded patch registry metadata.
type Info struct {
	Version   string               `json:"version"`
	GoVersion string               `json:"goVersion"`
	OS        string               `json:"os"`
	Arch      string               `json:"arch"`
	Patches   map[string]PatchMeta `json:"patches"`
}

// Current returns normalized suite version string from embedded VERSION.
func Current() string {
	v := strings.TrimSpace(suiteassets.SuiteVersion)
	if v == "" {
		return "0.0.0"
	}
	return strings.TrimPrefix(v, "v")
}

// LoadPatchRegistry parses the embedded bin/lib/patch/patch_versions.json file.
func LoadPatchRegistry() (map[string]PatchMeta, error) {
	raw := suiteassets.PatchRegistryJSON
	if len(raw) == 0 {
		return map[string]PatchMeta{}, nil
	}
	var parsed PatchRegistryFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	if parsed.Patches == nil {
		parsed.Patches = map[string]PatchMeta{}
	}
	return parsed.Patches, nil
}

// Snapshot returns full version + embedded patch metadata.
func Snapshot() Info {
	patches, _ := LoadPatchRegistry()
	return Info{
		Version:   Current(),
		GoVersion: runtime.Version(),
		OS:        runtime.GOOS,
		Arch:      runtime.GOARCH,
		Patches:   patches,
	}
}
