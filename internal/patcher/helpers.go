package patcher

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

// StageTurboBinary copies the running antigravity-turbo binary into ~/.config/antigravity/bin/ so Electron ASAR can execute it cleanly.
func StageTurboBinary() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	binDir := paths.BinDir()
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		return "", err
	}
	name := "antigravity-turbo"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	dst := filepath.Join(binDir, name)
	cleanExe, cleanDst := filepath.Clean(exe), filepath.Clean(dst)
	if cleanExe == cleanDst || (runtime.GOOS == "windows" && strings.EqualFold(cleanExe, cleanDst)) {
		return dst, nil
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		return "", err
	}
	tmp := fmt.Sprintf("%s.tmp.%d.%d", dst, os.Getpid(), time.Now().UnixNano())
	mode := os.FileMode(0o755)
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		if runtime.GOOS == "windows" {
			old := dst + ".old"
			_ = os.Remove(old)
			if rErr := os.Rename(dst, old); rErr == nil {
				if rErr2 := os.Rename(tmp, dst); rErr2 == nil {
					return dst, nil
				}
				_ = os.Rename(old, dst)
			}
		}
		_ = os.Remove(tmp)
		return "", err
	}
	return dst, nil
}

func replaceFirstSubmatch(re *regexp.Regexp, src, repl string) string {
	loc := re.FindStringSubmatchIndex(src)
	if loc == nil {
		return src
	}
	expanded := re.ExpandString(nil, repl, src, loc)
	return src[:loc[0]] + string(expanded) + src[loc[1]:]
}

func copyHostDir(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		target := filepath.Join(dst, rel)
		if d.Type()&os.ModeSymlink != 0 {
			link, rErr := os.Readlink(p)
			if rErr != nil {
				return rErr
			}
			_ = os.Remove(target)
			return os.Symlink(link, target)
		}
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		perm := os.FileMode(0o644)
		if info, iErr := d.Info(); iErr == nil && info.Mode().Perm() != 0 {
			perm = info.Mode().Perm()
		}
		return os.WriteFile(target, data, perm)
	})
}

func prependImportIfMissing(mainJsPath, importLine string) error {
	raw, err := os.ReadFile(mainJsPath)
	if err != nil {
		return err
	}
	code := string(raw)
	if !strings.Contains(code, strings.TrimSpace(importLine)) {
		return os.WriteFile(mainJsPath, []byte(importLine+code), 0o644)
	}
	return nil
}

func removeImportLine(mainJsPath, importSubstr string) {
	raw, err := os.ReadFile(mainJsPath)
	if err != nil {
		return
	}
	code := string(raw)
	code = strings.ReplaceAll(code, "import './"+importSubstr+"';\n\n", "")
	code = strings.ReplaceAll(code, "import './"+importSubstr+"';\n", "")
	code = strings.ReplaceAll(code, "import './"+importSubstr+"';", "")
	_ = os.WriteFile(mainJsPath, []byte(code), 0o644)
}

func isElfBinaryFile(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	buf := make([]byte, 4)
	if n, err := f.Read(buf); err != nil || n < 4 {
		return false
	}
	return buf[0] == 0x7f && buf[1] == 'E' && buf[2] == 'L' && buf[3] == 'F'
}

func ideSettingsPath() string {
	if custom := strings.TrimSpace(os.Getenv("ANTIGRAVITY_IDE_SETTINGS_PATH")); custom != "" {
		return custom
	}
	if runtime.GOOS == "windows" {
		if ad := os.Getenv("APPDATA"); ad != "" {
			return filepath.Join(ad, "Antigravity IDE", "User", "settings.json")
		}
		return filepath.Join(paths.HomeDir(), "AppData", "Roaming", "Antigravity IDE", "User", "settings.json")
	}
	return filepath.Join(paths.HomeDir(), ".config", "Antigravity IDE", "User", "settings.json")
}
