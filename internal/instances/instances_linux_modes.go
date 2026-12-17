//go:build linux

package instances

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
)

func parseProfileDirName(name string) (kind, id string, ok bool) {
	switch {
	case strings.HasPrefix(name, ".antigravity-profile-app-"):
		id = strings.TrimPrefix(name, ".antigravity-profile-app-")
		return "app", id, ValidateID(id) == nil
	case strings.HasPrefix(name, ".antigravity-profile-ide-"):
		id = strings.TrimPrefix(name, ".antigravity-profile-ide-")
		return "ide", id, ValidateID(id) == nil
	case strings.HasPrefix(name, ".antigravity-ide-profile-"):
		id = strings.TrimPrefix(name, ".antigravity-ide-profile-")
		return "ide", id, ValidateID(id) == nil
	case name == ".antigravity-profile2":
		return "app", "acc2", true
	case strings.HasPrefix(name, ".antigravity-clone-"):
		id = strings.TrimPrefix(name, ".antigravity-clone-")
		if ValidateID(id) != nil {
			return "", "", false
		}
		kind = "app"
		if strings.Contains(strings.ToLower(id), "ide") {
			kind = "ide"
		}
		return kind, id, true
	default:
		return "", "", false
	}
}

func instanceArtifactPaths(localBin, localApps, kind, id, dirName string) (launcher, desktop string) {
	if dirName == ".antigravity-profile2" || id == "acc2" {
		return filepath.Join(localBin, "antigravity-acc2"), filepath.Join(localApps, "antigravity-2.desktop")
	}
	wm := fmt.Sprintf("antigravity-%s-%s", kind, id)
	return filepath.Join(localBin, wm), filepath.Join(localApps, wm+".desktop")
}

func findInstanceByID(id string) (Instance, error) {
	clean := strings.TrimSpace(id)
	if clean != "acc2" {
		if err := ValidateID(clean); err != nil {
			return Instance{}, err
		}
	}
	list, err := List()
	if err != nil {
		return Instance{}, err
	}
	var matches []Instance
	for _, it := range list {
		if strings.EqualFold(it.ID, clean) {
			matches = append(matches, it)
		}
	}
	if len(matches) == 0 {
		return Instance{}, fmt.Errorf("instance %q not found", id)
	}
	if len(matches) > 1 {
		return Instance{}, fmt.Errorf("ambiguous instance id %q matches both app and ide", id)
	}
	return matches[0], nil
}

func findInstanceByKindAndID(kind, id string) (Instance, error) {
	clean := strings.TrimSpace(id)
	if clean != "acc2" {
		if err := ValidateID(clean); err != nil {
			return Instance{}, err
		}
	}
	list, err := List()
	if err != nil {
		return Instance{}, err
	}
	for _, it := range list {
		if it.Kind == kind && strings.EqualFold(it.ID, clean) {
			return it, nil
		}
	}
	return Instance{}, fmt.Errorf("%s instance %q not found", kind, id)
}

func isSymlink(path string) bool {
	fi, err := os.Lstat(path)
	return err == nil && fi.Mode()&os.ModeSymlink != 0
}

func forceSymlink(target, linkPath string) error {
	if fi, err := os.Lstat(linkPath); err == nil {
		if fi.Mode()&os.ModeSymlink != 0 {
			_ = os.Remove(linkPath)
		} else if fi.IsDir() {
			bak := fmt.Sprintf("%s.bak_%d", linkPath, time.Now().Unix())
			if rErr := os.Rename(linkPath, bak); rErr != nil {
				return rErr
			}
		} else {
			_ = os.Remove(linkPath)
		}
	}
	if err := os.MkdirAll(filepath.Dir(linkPath), 0o755); err != nil {
		return err
	}
	return os.Symlink(target, linkPath)
}

func detectModesFromDisk(kind, id, profDir string) (hMode, sMode, aMode string, rPort int) {
	hMode, sMode, aMode, rPort = "isolated", "isolated", "isolated", 41999
	if kind == "ide" {
		if isSymlink(filepath.Join(profDir, ".gemini", "antigravity-ide", "conversations")) || isSymlink(filepath.Join(profDir, ".gemini", "antigravity-ide")) {
			hMode = "shared"
		}
	} else if isSymlink(filepath.Join(profDir, ".gemini", "antigravity")) {
		hMode = "shared"
	}
	if isSymlink(filepath.Join(profDir, ".gemini", "config")) {
		sMode = "shared"
	}
	if isSymlink(filepath.Join(profDir, ".config", "antigravity")) {
		aMode = "shared"
	} else {
		rPort = computeCloneRouterPort(kind, id)
	}
	return hMode, sMode, aMode, rPort
}

func refreshMetadataFromDisk(kind, id, profDir string) error {
	hMode, sMode, aMode, rPort := detectModesFromDisk(kind, id, profDir)
	return writeCloneMetadata(profDir, cloneMetadata{
		Type:         kind,
		ID:           id,
		HistoryMode:  hMode,
		SkillsMode:   sMode,
		AccountsMode: aMode,
		RouterPort:   rPort,
	})
}

func applyHistoryMode(home, profDir, kind, mode, skillsMode string) error {
	sharedConvDir := filepath.Join(home, ".gemini", "antigravity")
	if err := os.MkdirAll(filepath.Join(sharedConvDir, "conversations"), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(sharedConvDir, "brain"), 0o755); err != nil {
		return err
	}
	if kind == "ide" {
		profGemini := filepath.Join(profDir, ".gemini", "antigravity-ide")
		if isSymlink(profGemini) {
			_ = os.Remove(profGemini)
		}
		if err := os.MkdirAll(profGemini, 0o755); err != nil {
			return err
		}
		convPath := filepath.Join(profGemini, "conversations")
		brainPath := filepath.Join(profGemini, "brain")
		if mode == "shared" {
			if err := forceSymlink(filepath.Join(sharedConvDir, "conversations"), convPath); err != nil {
				return err
			}
			if err := forceSymlink(filepath.Join(sharedConvDir, "brain"), brainPath); err != nil {
				return err
			}
			_ = forceSymlink(filepath.Join(sharedConvDir, "conversation_summaries.db"), filepath.Join(profGemini, "conversation_summaries.db"))
			return nil
		}
		if isSymlink(convPath) {
			_ = os.Remove(convPath)
		}
		if isSymlink(brainPath) {
			_ = os.Remove(brainPath)
		}
		_ = os.Remove(filepath.Join(profGemini, "conversation_summaries.db"))
		if err := os.MkdirAll(convPath, 0o755); err != nil {
			return err
		}
		return os.MkdirAll(brainPath, 0o755)
	}

	profGemini := filepath.Join(profDir, ".gemini", "antigravity")
	if mode == "shared" {
		return forceSymlink(sharedConvDir, profGemini)
	}
	if isSymlink(profGemini) {
		_ = os.Remove(profGemini)
	}
	if err := os.MkdirAll(filepath.Join(profGemini, "conversations"), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(profGemini, "brain"), 0o755); err != nil {
		return err
	}
	if skillsMode != "isolated" {
		for _, cj := range []string{"mcp_config.json", "custom_models.json"} {
			src := filepath.Join(sharedConvDir, cj)
			if _, err := os.Stat(src); err == nil {
				_ = forceSymlink(src, filepath.Join(profGemini, cj))
			}
		}
	}
	return nil
}

func applySkillsMode(home, profDir, kind, mode string) error {
	sharedGemini := filepath.Join(home, ".gemini")
	sharedConfig := filepath.Join(sharedGemini, "config")
	profGemini := filepath.Join(profDir, ".gemini")
	if err := os.MkdirAll(profGemini, 0o755); err != nil {
		return err
	}
	if mode == "isolated" {
		cfgPath := filepath.Join(profGemini, "config")
		if isSymlink(cfgPath) {
			_ = os.Remove(cfgPath)
		}
		for _, sub := range []string{"skills", "rules", "plugins", "hooks"} {
			if err := os.MkdirAll(filepath.Join(cfgPath, sub), 0o755); err != nil {
				return err
			}
		}
		gmd := filepath.Join(profGemini, "GEMINI.md")
		if isSymlink(gmd) {
			_ = os.Remove(gmd)
		}
		if _, err := os.Stat(gmd); os.IsNotExist(err) {
			_ = os.WriteFile(gmd, nil, 0o644)
		}
	} else {
		_ = os.MkdirAll(sharedConfig, 0o755)
		if err := forceSymlink(sharedConfig, filepath.Join(profGemini, "config")); err != nil {
			return err
		}
		sharedGMD := filepath.Join(sharedGemini, "GEMINI.md")
		if _, err := os.Stat(sharedGMD); err == nil {
			_ = forceSymlink(sharedGMD, filepath.Join(profGemini, "GEMINI.md"))
		}
	}
	if kind == "ide" {
		gemide := filepath.Join(profDir, ".gemide")
		_ = os.MkdirAll(filepath.Join(gemide, "cache"), 0o755)
		_ = os.WriteFile(filepath.Join(gemide, "cache", "antigravity-keyring-unavailable"), nil, 0o644)
		_ = forceSymlink("../.gemini/config", filepath.Join(gemide, "config"))
		_ = forceSymlink("../.gemini/GEMINI.md", filepath.Join(gemide, "GEMINI.md"))
	} else {
		_ = os.MkdirAll(filepath.Join(profGemini, "cache"), 0o755)
		_ = os.WriteFile(filepath.Join(profGemini, "cache", "antigravity-keyring-unavailable"), nil, 0o644)
	}
	return nil
}

func applyAccountsMode(home, profDir, mode string) error {
	sharedCfg := filepath.Join(home, ".config", "antigravity")
	profCfg := filepath.Join(profDir, ".config", "antigravity")
	tokNames := []string{"jetski-standalone-oauth-token", "jetski-standalone-oauth-token-unified"}
	if mode == "isolated" {
		if isSymlink(profCfg) {
			_ = os.Remove(profCfg)
		}
		if err := os.MkdirAll(filepath.Join(profCfg, "accounts"), 0o700); err != nil {
			return err
		}
		_ = os.Chmod(profCfg, 0o700)
		for _, tokName := range tokNames {
			tokLink := filepath.Join(profDir, ".gemini", tokName)
			if isSymlink(tokLink) {
				_ = os.Remove(tokLink)
			}
		}
		return nil
	}
	if err := os.MkdirAll(sharedCfg, 0o700); err != nil {
		return err
	}
	if err := forceSymlink(sharedCfg, profCfg); err != nil {
		return err
	}
	for _, tokName := range tokNames {
		sharedTok := filepath.Join(home, ".gemini", tokName)
		tokLink := filepath.Join(profDir, ".gemini", tokName)
		if _, err := os.Stat(sharedTok); err == nil {
			_ = forceSymlink(sharedTok, tokLink)
		}
	}
	return nil
}

func shellSingleQuote(s string) (string, error) {
	if strings.ContainsAny(s, "\r\n\x00") {
		return "", fmt.Errorf("invalid control character in path")
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'", nil
}

func writeLauncherScript(dst, home, profDir, engDir, kind, wmClass, desktopPath, iconPath, accountsMode string, routerPort int) error {
	qHome, err := shellSingleQuote(home)
	if err != nil {
		return err
	}
	qProf, err := shellSingleQuote(profDir)
	if err != nil {
		return err
	}
	qEng, err := shellSingleQuote(engDir)
	if err != nil {
		return err
	}
	qWM, err := shellSingleQuote(wmClass)
	if err != nil {
		return err
	}
	qDesk, err := shellSingleQuote(filepath.Base(desktopPath))
	if err != nil {
		return err
	}
	qIcon, err := shellSingleQuote(iconPath)
	if err != nil {
		return err
	}

	binName := "antigravity"
	udataSub := "Antigravity"
	if kind == "ide" {
		binName = "antigravity-ide"
		udataSub = "Antigravity IDE"
	}
	var b strings.Builder
	b.WriteString("#!/usr/bin/env bash\nset -e\n")
	fmt.Fprintf(&b, "export REAL_HOME=%s\n", qHome)
	fmt.Fprintf(&b, "export PROFILE=%s\n", qProf)
	b.WriteString("export HOME=\"${PROFILE}\"\nexport XDG_CONFIG_HOME=\"${PROFILE}/.config\"\n")
	fmt.Fprintf(&b, "export ANTIGRAVITY_DESKTOP_NAME=%s\n", qDesk)
	fmt.Fprintf(&b, "export ANTIGRAVITY_APP_NAME=%s\n", qWM)
	fmt.Fprintf(&b, "export ANTIGRAVITY_ICON_PATH=%s\n", qIcon)
	if accountsMode == "isolated" {
		b.WriteString("export ANTIGRAVITY_ACCOUNTS_DIR=\"${PROFILE}/.config/antigravity/accounts\"\n")
		b.WriteString("export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS=\"1\"\n")
		fmt.Fprintf(&b, "export ANTIGRAVITY_ROUTER_PORT=%q\n", strconvItoa(routerPort))
		fmt.Fprintf(&b, "export ANTIGRAVITY_CLOUD_CODE_ENDPOINT=%q\n", fmt.Sprintf("http://127.0.0.1:%d", routerPort))
	} else {
		b.WriteString("export ANTIGRAVITY_ACCOUNTS_DIR=\"${REAL_HOME}/.config/antigravity/accounts\"\n")
		b.WriteString("export ANTIGRAVITY_PROFILE_ISOLATED_ACCOUNTS=\"0\"\n")
		b.WriteString("export ANTIGRAVITY_ROUTER_PORT=\"41999\"\n")
	}
	b.WriteString("[ ! -t 1 ] && exec >/dev/null\n[ ! -t 2 ] && exec 2>/dev/null\n")
	fmt.Fprintf(&b, "exec %s/%s --password-store=basic --user-data-dir=\"${PROFILE}/.config/%s\" --class=%s --name=%s \"$@\"\n",
		qEng, binName, udataSub, qWM, qWM)
	return safefs.WriteFileAtomic(dst, []byte(b.String()), 0o755)
}

func writeDesktopEntry(dst, kind, id, launcherPath, wmClass, iconPath string) error {
	if strings.ContainsAny(launcherPath+iconPath, "\r\n\x00") {
		return fmt.Errorf("invalid characters in desktop entry path")
	}
	name := fmt.Sprintf("Antigravity App (%s)", id)
	generic := "AI Pair Programmer"
	cats := "Development;IDE;"
	mime := "x-scheme-handler/antigravity;"
	if kind == "ide" {
		name = fmt.Sprintf("Antigravity IDE (%s)", id)
		generic = "Code Editor"
		cats = "TextEditor;Development;IDE;"
		mime = "x-scheme-handler/antigravity-ide;"
	}
	body := fmt.Sprintf("[Desktop Entry]\nName=%s\nGenericName=%s\nComment=Google Antigravity %s - Instance %s\nExec=%q %%U\nTerminal=false\nType=Application\nIcon=%s\nCategories=%s\nStartupWMClass=%s\nMimeType=%s\nStartupNotify=true\n",
		name, generic, strings.ToUpper(kind), id, launcherPath, iconPath, cats, wmClass, mime)
	return safefs.WriteFileAtomic(dst, []byte(body), 0o755)
}
