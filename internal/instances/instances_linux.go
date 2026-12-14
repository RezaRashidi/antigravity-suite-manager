//go:build linux

package instances

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

// List enumerates custom Antigravity App and IDE profile instances under HomeDir.
func List() ([]Instance, error) {
	home := paths.HomeDir()
	entries, err := os.ReadDir(home)
	if err != nil {
		return nil, err
	}
	localBin := filepath.Join(home, ".local", "bin")
	localApps := filepath.Join(home, ".local", "share", "applications")
	appDir := paths.DefaultInstallDir("app")
	ideDir := paths.DefaultInstallDir("ide")

	var out []Instance
	seen := map[string]bool{}
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		name := ent.Name()
		kind, id, ok := parseProfileDirName(name)
		if !ok {
			continue
		}
		profDir := filepath.Join(home, name)
		meta := readCloneMetadata(profDir)
		if meta.Type == "app" || meta.Type == "ide" {
			kind = meta.Type
		}
		if meta.ID != "" && ValidateID(meta.ID) == nil {
			id = meta.ID
		}
		key := kind + ":" + id
		if seen[key] {
			continue
		}
		seen[key] = true

		hMode, sMode, aMode, rPort := detectModesFromDisk(kind, id, profDir)
		eng := appDir
		if kind == "ide" {
			eng = ideDir
		}
		launcher, desktop := instanceArtifactPaths(localBin, localApps, kind, id, name)
		out = append(out, Instance{
			ID:           id,
			Name:         fmt.Sprintf("Antigravity %s (%s)", strings.ToUpper(kind), id),
			Kind:         kind,
			ProfileDir:   profDir,
			LauncherPath: launcher,
			DesktopPath:  desktop,
			EngineDir:    eng,
			HistoryMode:  hMode,
			SkillsMode:   sMode,
			AccountsMode: aMode,
			RouterPort:   rPort,
		})
	}
	slices.SortFunc(out, func(a, b Instance) int {
		if a.Kind != b.Kind {
			return strings.Compare(a.Kind, b.Kind)
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out, nil
}

// Create creates a new Linux Antigravity App or IDE profile instance with shared skills/accounts and requested historyMode.
func Create(kind, name, historyMode string) (Instance, error) {
	return CreateWithOptions(CreateOptions{
		Kind:         kind,
		Name:         name,
		HistoryMode:  historyMode,
		SkillsMode:   "shared",
		AccountsMode: "shared",
	})
}

// CreateWithOptions creates a new Linux Antigravity App or IDE profile instance with full mode control.
func CreateWithOptions(opts CreateOptions) (Instance, error) {
	kind, err := normalizeKind(opts.Kind)
	if err != nil {
		return Instance{}, err
	}
	id := strings.TrimSpace(opts.Name)
	if err := ValidateID(id); err != nil {
		return Instance{}, err
	}
	hMode, err := normalizeMode(opts.HistoryMode)
	if err != nil {
		return Instance{}, err
	}
	sMode, err := normalizeMode(opts.SkillsMode)
	if err != nil {
		return Instance{}, err
	}
	aMode, err := normalizeMode(opts.AccountsMode)
	if err != nil {
		return Instance{}, err
	}

	home := paths.HomeDir()
	if strings.ContainsAny(home, "\r\n\x00") {
		return Instance{}, fmt.Errorf("invalid characters in home path")
	}
	profDir := filepath.Join(home, fmt.Sprintf(".antigravity-profile-%s-%s", kind, id))
	localBin := filepath.Join(home, ".local", "bin")
	localApps := filepath.Join(home, ".local", "share", "applications")
	localIcons := filepath.Join(home, ".local", "share", "icons")

	for _, d := range []string{profDir, localBin, localApps, localIcons, filepath.Join(profDir, ".local", "share"), filepath.Join(profDir, ".config")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return Instance{}, err
		}
	}
	_ = forceSymlink(localApps, filepath.Join(profDir, ".local", "share", "applications"))
	_ = forceSymlink(localIcons, filepath.Join(profDir, ".local", "share", "icons"))

	if err := applySkillsMode(home, profDir, kind, sMode); err != nil {
		return Instance{}, err
	}
	if err := applyAccountsMode(home, profDir, aMode); err != nil {
		return Instance{}, err
	}
	if err := applyHistoryMode(home, profDir, kind, hMode, sMode); err != nil {
		return Instance{}, err
	}

	rPort := 41999
	if aMode == "isolated" {
		rPort = computeCloneRouterPort(kind, id)
	}
	if err := writeCloneMetadata(profDir, cloneMetadata{
		Type:         kind,
		ID:           id,
		HistoryMode:  hMode,
		SkillsMode:   sMode,
		AccountsMode: aMode,
		RouterPort:   rPort,
	}); err != nil {
		return Instance{}, err
	}

	wmClass := fmt.Sprintf("antigravity-%s-%s", kind, id)
	launcherPath := filepath.Join(localBin, wmClass)
	desktopPath := filepath.Join(localApps, wmClass+".desktop")
	iconPath := filepath.Join(localIcons, wmClass+".png")

	appDir := strings.TrimSpace(opts.AppDir)
	if appDir == "" {
		appDir = paths.DetectApp("").Dir
	}
	ideDir := strings.TrimSpace(opts.IDEDir)
	if ideDir == "" {
		ideDir = paths.DetectIDE("").Dir
	}
	engDir := appDir
	if kind == "ide" {
		engDir = ideDir
	}
	if err := writeLauncherScript(launcherPath, home, profDir, engDir, kind, wmClass, desktopPath, iconPath, aMode, rPort); err != nil {
		return Instance{}, err
	}
	if err := writeDesktopEntry(desktopPath, kind, id, launcherPath, wmClass, iconPath); err != nil {
		return Instance{}, err
	}
	refreshDesktopDatabase(localApps)

	return Instance{
		ID:           id,
		Name:         fmt.Sprintf("Antigravity %s (%s)", strings.ToUpper(kind), id),
		Kind:         kind,
		ProfileDir:   profDir,
		LauncherPath: launcherPath,
		DesktopPath:  desktopPath,
		EngineDir:    engDir,
		HistoryMode:  hMode,
		SkillsMode:   sMode,
		AccountsMode: aMode,
		RouterPort:   rPort,
	}, nil
}

// Remove deletes an instance's launcher, desktop file, and icons, backing up its profile directory.
func Remove(id string) error {
	inst, err := findInstanceByID(id)
	if err != nil {
		return err
	}
	return removeInstanceObj(inst)
}

// RemoveKind deletes a specific kind ("app" or "ide") instance cleanly.
func RemoveKind(kind, id string) error {
	k, err := normalizeKind(kind)
	if err != nil {
		return err
	}
	inst, err := findInstanceByKindAndID(k, id)
	if err != nil {
		return err
	}
	return removeInstanceObj(inst)
}

func removeInstanceObj(inst Instance) error {
	home := paths.HomeDir()
	localApps := filepath.Join(home, ".local", "share", "applications")
	localIcons := filepath.Join(home, ".local", "share", "icons")
	wmClass := fmt.Sprintf("antigravity-%s-%s", inst.Kind, inst.ID)
	if inst.ID == "acc2" {
		wmClass = "antigravity-2"
	}
	for _, p := range []string{inst.LauncherPath, inst.DesktopPath, filepath.Join(localIcons, wmClass+".png")} {
		if p != "" {
			_ = os.Remove(p)
		}
	}
	refreshDesktopDatabase(localApps)
	if inst.ProfileDir != "" {
		if _, err := os.Stat(inst.ProfileDir); err == nil {
			bak := fmt.Sprintf("%s.removed_bak_%d", inst.ProfileDir, time.Now().Unix())
			if err := os.Rename(inst.ProfileDir, bak); err != nil {
				return err
			}
		}
	}
	return nil
}

// SetHistoryMode switches an instance between "shared" and "isolated" conversation history.
func SetHistoryMode(id, mode string) error {
	inst, err := findInstanceByID(id)
	if err != nil {
		return err
	}
	m, err := normalizeMode(mode)
	if err != nil {
		return err
	}
	home := paths.HomeDir()
	if err := applyHistoryMode(home, inst.ProfileDir, inst.Kind, m, inst.SkillsMode); err != nil {
		return err
	}
	return refreshMetadataFromDisk(inst.Kind, inst.ID, inst.ProfileDir)
}

// SetSkillsMode switches an instance between "shared" and "isolated" skills, rules, and plugins.
func SetSkillsMode(id, mode string) error {
	inst, err := findInstanceByID(id)
	if err != nil {
		return err
	}
	m, err := normalizeMode(mode)
	if err != nil {
		return err
	}
	home := paths.HomeDir()
	if err := applySkillsMode(home, inst.ProfileDir, inst.Kind, m); err != nil {
		return err
	}
	return refreshMetadataFromDisk(inst.Kind, inst.ID, inst.ProfileDir)
}

// SetAccountsMode switches an instance between "shared" and "isolated" accounts and updates its launcher env.
func SetAccountsMode(id, mode string) error {
	inst, err := findInstanceByID(id)
	if err != nil {
		return err
	}
	m, err := normalizeMode(mode)
	if err != nil {
		return err
	}
	home := paths.HomeDir()
	if err := applyAccountsMode(home, inst.ProfileDir, m); err != nil {
		return err
	}
	rPort := 41999
	if m == "isolated" {
		rPort = computeCloneRouterPort(inst.Kind, inst.ID)
	}
	if inst.LauncherPath != "" {
		if _, err := os.Stat(inst.LauncherPath); err == nil {
			wmClass := fmt.Sprintf("antigravity-%s-%s", inst.Kind, inst.ID)
			iconPath := filepath.Join(home, ".local", "share", "icons", wmClass+".png")
			if err := writeLauncherScript(inst.LauncherPath, home, inst.ProfileDir, inst.EngineDir, inst.Kind, wmClass, inst.DesktopPath, iconPath, m, rPort); err != nil {
				return err
			}
		}
	}
	return refreshMetadataFromDisk(inst.Kind, inst.ID, inst.ProfileDir)
}

func refreshDesktopDatabase(appsDir string) {
	if os.Getenv("ANTIGRAVITY_TEST") == "1" {
		return
	}
	if dbBin, err := exec.LookPath("update-desktop-database"); err == nil && dbBin != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = exec.CommandContext(ctx, dbBin, "--", appsDir).Run()
		cancel()
	}
}

func writeCloneMetadata(profDir string, meta cloneMetadata) error {
	raw, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return err
	}
	return safefs.WriteFileAtomic(filepath.Join(profDir, ".antigravity-clone.json"), append(raw, '\n'), 0o600)
}

func readCloneMetadata(profDir string) cloneMetadata {
	var meta cloneMetadata
	if raw, err := os.ReadFile(filepath.Join(profDir, ".antigravity-clone.json")); err == nil {
		_ = json.Unmarshal(raw, &meta)
	}
	return meta
}

func strconvItoa(n int) string {
	return strconv.Itoa(n)
}
