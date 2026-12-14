package patcher

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/RezaRashidi/antigravity-suite-manager/internal/safefs"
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
	in, err := os.Open(exe)
	if err != nil {
		return "", err
	}
	defer in.Close()

	tmpFile, err := os.CreateTemp(binDir, ".antigravity-turbo-*.tmp")
	if err != nil {
		return "", err
	}
	tmp := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
		}
	}()
	if _, err := io.Copy(tmpFile, in); err != nil {
		_ = tmpFile.Close()
		return "", err
	}
	if err := tmpFile.Close(); err != nil {
		return "", err
	}
	if err := os.Chmod(tmp, 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		if runtime.GOOS == "windows" {
			old := dst + ".old"
			_ = os.Remove(old)
			if rErr := os.Rename(dst, old); rErr == nil {
				if rErr2 := os.Rename(tmp, dst); rErr2 == nil {
					cleanup = false
					return dst, nil
				}
				_ = os.Rename(old, dst)
			}
		}
		return "", err
	}
	cleanup = false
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
	cleanDst := filepath.Clean(dst)
	if err := os.MkdirAll(cleanDst, 0o755); err != nil {
		return err
	}
	return filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, rErr := filepath.Rel(src, p)
		if rErr != nil {
			return rErr
		}
		target := filepath.Join(cleanDst, rel)
		if !safefs.IsWithinDir(cleanDst, target) {
			return os.ErrPermission
		}
		if d.Type()&os.ModeSymlink != 0 {
			link, rErr := os.Readlink(p)
			if rErr != nil {
				return rErr
			}
			if vErr := safefs.ValidateSafeSymlinkTarget(cleanDst, target, link); vErr != nil {
				return vErr
			}
			_ = os.Remove(target)
			return os.Symlink(strings.TrimSpace(link), target)
		}
		if d.IsDir() {
			return safefs.EnsureSafeDir(cleanDst, target, 0o755)
		}
		if err := safefs.EnsureSafeDir(cleanDst, filepath.Dir(target), 0o755); err != nil {
			return err
		}
		in, err := os.Open(p)
		if err != nil {
			return err
		}
		defer in.Close()
		perm := os.FileMode(0o644)
		if info, iErr := d.Info(); iErr == nil && info.Mode().Perm() != 0 {
			perm = info.Mode().Perm()
		}
		out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
		if err != nil {
			return err
		}
		_, cErr := io.Copy(out, in)
		clErr := out.Close()
		if cErr != nil {
			return cErr
		}
		return clErr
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
