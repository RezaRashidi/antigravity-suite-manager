package gui

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func detectAllInstances(appInfo, ideInfo paths.InstallInfo) []InstanceItem {
	home := paths.HomeDir()
	out := []InstanceItem{
		{
			ID:           "app1",
			Name:         "Antigravity App (Primary)",
			Kind:         "app",
			EngineDir:    appInfo.Dir,
			Executable:   appInfo.Executable,
			ProfileDir:   home,
			Version:      appInfo.Version,
			Installed:    appInfo.Installed,
			HistoryMode:  "Primary Master",
			SkillsMode:   "Shared",
			AccountsMode: "Shared (:41999)",
			KeyringMode:  detectKeyringState(filepath.Join(home, ".gemini", "cache", "antigravity-keyring-unavailable")),
			IsPrimary:    true,
		},
		{
			ID:           "ide1",
			Name:         "Antigravity IDE (Primary)",
			Kind:         "ide",
			EngineDir:    ideInfo.Dir,
			Executable:   ideInfo.Executable,
			ProfileDir:   home,
			Version:      ideInfo.Version,
			Installed:    ideInfo.Installed,
			HistoryMode:  detectSharedLink(filepath.Join(home, ".gemini", "antigravity")),
			SkillsMode:   "Shared",
			AccountsMode: "Shared (:41999)",
			KeyringMode:  detectKeyringState(filepath.Join(home, ".gemide", "cache", "antigravity-keyring-unavailable")),
			IsPrimary:    true,
		},
	}

	if runtime.GOOS != "windows" {
		p2 := filepath.Join(home, ".antigravity-profile2")
		if _, err := os.Stat(p2); err == nil {
			out = append(out, InstanceItem{
				ID:           "app2",
				Name:         "Antigravity App (Profile 2)",
				Kind:         "app",
				EngineDir:    appInfo.Dir,
				Executable:   appInfo.Executable,
				ProfileDir:   p2,
				Version:      appInfo.Version,
				Installed:    appInfo.Installed,
				HistoryMode:  detectSharedLink(filepath.Join(p2, ".gemini", "antigravity")),
				SkillsMode:   detectSharedLink(filepath.Join(p2, ".gemini", "antigravity", "skills")),
				AccountsMode: "Shared / Custom",
				KeyringMode:  detectKeyringState(filepath.Join(p2, ".gemini", "cache", "antigravity-keyring-unavailable")),
			})
		}
		if ents, err := os.ReadDir(home); err == nil {
			for _, e := range ents {
				if e.IsDir() && strings.HasPrefix(e.Name(), ".antigravity-clone-") {
					cid := strings.TrimPrefix(e.Name(), ".antigravity-clone-")
					cp := filepath.Join(home, e.Name())
					kind := "app"
					eng := appInfo
					if strings.Contains(strings.ToLower(cid), "ide") {
						kind = "ide"
						eng = ideInfo
					}
					out = append(out, InstanceItem{
						ID:           cid,
						Name:         "Clone: " + cid,
						Kind:         kind,
						EngineDir:    eng.Dir,
						Executable:   eng.Executable,
						ProfileDir:   cp,
						Version:      eng.Version,
						Installed:    eng.Installed,
						HistoryMode:  detectSharedLink(filepath.Join(cp, ".gemini", "antigravity")),
						SkillsMode:   detectSharedLink(filepath.Join(cp, ".gemini", "antigravity", "skills")),
						AccountsMode: "Clone",
						KeyringMode:  detectKeyringState(filepath.Join(cp, ".gemini", "cache", "antigravity-keyring-unavailable")),
					})
				}
			}
		}
	}
	return out
}

func detectSharedLink(target string) string {
	fi, err := os.Lstat(target)
	if err != nil {
		return "Default"
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return "Shared Sync"
	}
	return "Isolated"
}

func detectKeyringState(marker string) string {
	if _, err := os.Stat(marker); err == nil {
		return "File Storage"
	}
	return "GNOME Keyring"
}
