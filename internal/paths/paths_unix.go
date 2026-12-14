//go:build !windows

package paths

import (
	"os"
	"path/filepath"
)

func candidateAppDirs(overrideDir string) []string {
	home := HomeDir()
	confApp, _ := ReadInstallOverrides()
	return uniqueNonEmpty([]string{
		overrideDir,
		os.Getenv("ANTIGRAVITY_APP_DIR"),
		confApp,
		"/opt/antigravity2",
		"/opt/Antigravity-x64",
		"/opt/Antigravity",
		"/opt/antigravity",
		filepath.Join(home, ".local", "share", "antigravity"),
	})
}

func candidateIDEDirs(overrideDir string) []string {
	home := HomeDir()
	_, confIDE := ReadInstallOverrides()
	return uniqueNonEmpty([]string{
		overrideDir,
		os.Getenv("ANTIGRAVITY_IDE_DIR"),
		confIDE,
		"/opt/antigravity-ide",
		"/opt/antigravity",
		"/usr/share/antigravity",
		filepath.Join(home, ".local", "share", "antigravity-ide"),
	})
}

func findAppExecutable(dir string) string {
	for _, name := range []string{"antigravity", "Antigravity", "antigravity-hub"} {
		p := filepath.Join(dir, name)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func findIDEExecutable(dir string) string {
	for _, name := range []string{"antigravity-ide", "bin/antigravity-ide", "antigravity", "Antigravity IDE", "bin/antigravity", "Contents/MacOS/Electron", "Contents/MacOS/Antigravity"} {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}
