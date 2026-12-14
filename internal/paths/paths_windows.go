//go:build windows

package paths

import (
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

func queryUninstallLocations(substr string) []string {
	var out []string
	roots := []struct {
		key  registry.Key
		path string
	}{
		{registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Uninstall`},
		{registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`},
		{registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`},
	}
	sub := strings.ToLower(substr)
	for _, r := range roots {
		k, err := registry.OpenKey(r.key, r.path, registry.ENUMERATE_SUB_KEYS)
		if err != nil {
			continue
		}
		names, err := k.ReadSubKeyNames(-1)
		_ = k.Close()
		if err != nil {
			continue
		}
		for _, n := range names {
			sk, err := registry.OpenKey(r.key, r.path+`\`+n, registry.QUERY_VALUE)
			if err != nil {
				continue
			}
			dn, _, _ := sk.GetStringValue("DisplayName")
			loc, _, _ := sk.GetStringValue("InstallLocation")
			icon, _, _ := sk.GetStringValue("DisplayIcon")
			_ = sk.Close()
			if strings.Contains(strings.ToLower(dn), sub) || strings.Contains(strings.ToLower(n), sub) {
				if loc != "" {
					out = append(out, strings.Trim(loc, `"`))
				}
				if icon != "" {
					ic := strings.Split(strings.Trim(icon, `"`), ",")[0]
					if dir := filepath.Dir(ic); dir != "" && dir != "." {
						out = append(out, dir)
					}
				}
			}
		}
	}
	return out
}

func candidateAppDirs(overrideDir string) []string {
	home := HomeDir()
	confApp, _ := ReadInstallOverrides()
	la := os.Getenv("LOCALAPPDATA")
	if la == "" {
		la = filepath.Join(home, "AppData", "Local")
	}
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	cands := []string{
		overrideDir,
		os.Getenv("ANTIGRAVITY_APP_DIR"),
		confApp,
	}
	cands = append(cands, queryUninstallLocations("Antigravity")...)
	cands = append(cands,
		filepath.Join(la, "Programs", "Antigravity"),
		filepath.Join(la, "Programs", "antigravity"),
		filepath.Join(pf, "Antigravity"),
		filepath.Join(home, "Antigravity"),
	)
	return uniqueNonEmpty(cands)
}

func candidateIDEDirs(overrideDir string) []string {
	home := HomeDir()
	_, confIDE := ReadInstallOverrides()
	la := os.Getenv("LOCALAPPDATA")
	if la == "" {
		la = filepath.Join(home, "AppData", "Local")
	}
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	cands := []string{
		overrideDir,
		os.Getenv("ANTIGRAVITY_IDE_DIR"),
		confIDE,
	}
	cands = append(cands, queryUninstallLocations("Antigravity IDE")...)
	cands = append(cands,
		filepath.Join(la, "Programs", "Antigravity IDE"),
		filepath.Join(pf, "Antigravity IDE"),
	)
	return uniqueNonEmpty(cands)
}

func findAppExecutable(dir string) string {
	for _, name := range []string{"Antigravity.exe", "antigravity.exe"} {
		p := filepath.Join(dir, name)
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func findIDEExecutable(dir string) string {
	for _, name := range []string{"Antigravity IDE.exe", "Antigravity-IDE.exe", "antigravity-ide.exe", "Antigravity.exe", "antigravity.exe"} {
		p := filepath.Join(dir, name)
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}
