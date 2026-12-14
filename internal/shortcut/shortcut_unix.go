//go:build !windows

package shortcut

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
)

func installHicolorTurboIcons(home string) {
	sizes := []int{32, 48, 64, 128, 256}
	hicolorRoot := filepath.Join(home, ".local", "share", "icons", "hicolor")
	indexDst := filepath.Join(hicolorRoot, "index.theme")
	if _, err := os.Stat(indexDst); errors.Is(err, os.ErrNotExist) {
		if b, err := os.ReadFile("/usr/share/icons/hicolor/index.theme"); err == nil && len(b) > 0 {
			_ = os.MkdirAll(hicolorRoot, 0o755)
			_ = os.WriteFile(indexDst, b, 0o644)
		}
	}
	for _, sz := range sizes {
		img, err := RenderTurboIconSized(sz)
		if err != nil {
			continue
		}
		szStr := strconv.Itoa(sz) + "x" + strconv.Itoa(sz)
		dst := filepath.Join(hicolorRoot, szStr, "apps", "antigravity-turbo.png")
		_ = writePNGFromImage(dst, img, true)
	}
	pixDst := filepath.Join(home, ".local", "share", "pixmaps", "antigravity-turbo.png")
	_ = EnsureTurboPNG(pixDst, true)
	if cacheBin, err := exec.LookPath("gtk-update-icon-cache"); err == nil && cacheBin != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_ = exec.CommandContext(ctx, cacheBin, "-f", "-t", "--", hicolorRoot).Run()
		cancel()
	}
}

func resolveDesktopDir(home string) string {
	raw, err := os.ReadFile(filepath.Join(home, ".config", "user-dirs.dirs"))
	if err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			line = strings.TrimSpace(line)
			if !strings.HasPrefix(line, "XDG_DESKTOP_DIR=") {
				continue
			}
			val := strings.TrimPrefix(line, "XDG_DESKTOP_DIR=")
			val = strings.Trim(val, `"'`)
			val = strings.ReplaceAll(val, "$HOME", home)
			val = strings.ReplaceAll(val, "${HOME}", home)
			if val != "" && filepath.IsAbs(val) {
				return val
			}
		}
	}
	return filepath.Join(home, "Desktop")
}

// Apply creates or removes .desktop files on Linux/Unix Desktop and Applications directories.
func Apply(opts Options) ([]string, error) {
	home := paths.HomeDir()
	desktopDir := resolveDesktopDir(home)
	appsDir := filepath.Join(home, ".local", "share", "applications")
	iconsDir := filepath.Join(home, ".local", "share", "icons")
	turboIconPath := filepath.Join(iconsDir, "antigravity-turbo.png")
	appIconPath := filepath.Join(iconsDir, "antigravity-app.png")
	ideIconPath := filepath.Join(iconsDir, "antigravity-ide.png")
	if !opts.Remove {
		_ = EnsureTurboPNG(turboIconPath, true)
		installHicolorTurboIcons(home)
		if _, err := os.Stat(filepath.Join(iconsDir, "antigravity-1.png")); err == nil {
			appIconPath = filepath.Join(iconsDir, "antigravity-1.png")
		} else {
			_ = EnsurePlainPNG(appIconPath, false)
		}
		if _, err := os.Stat(ideIconPath); err != nil {
			_ = EnsurePlainPNG(ideIconPath, false)
		}
	}

	var dirs []string
	if opts.Desktop {
		dirs = append(dirs, desktopDir)
	}
	if opts.Menu {
		dirs = append(dirs, appsDir)
	}
	if len(dirs) == 0 {
		dirs = []string{desktopDir, appsDir}
	}

	turboExe := strings.TrimSpace(opts.TurboExe)
	if turboExe == "" {
		turboExe, _ = os.Executable()
	}
	if strings.ContainsAny(turboExe, "\r\n\x00") {
		return nil, fmt.Errorf("invalid characters in Turbo executable path")
	}

	type desktopSpec struct {
		file string
		body string
	}
	specs := []desktopSpec{
		{
			file: "antigravity-turbo.desktop",
			body: fmt.Sprintf("[Desktop Entry]\nType=Application\nName=Antigravity Turbo\nGenericName=Turbo Control Center\nComment=Antigravity Turbo Suite Manager\nExec=%q gui\nIcon=%s\nTerminal=false\nCategories=Development;Utility;\nStartupWMClass=antigravity-turbo\nStartupNotify=true\n", turboExe, turboIconPath),
		},
	}

	appInfo := paths.DetectApp(opts.AppDir)
	if appInfo.Installed && appInfo.Executable != "" && !strings.ContainsAny(appInfo.Executable, "\r\n\x00") {
		appExec := fmt.Sprintf("%q %%U", appInfo.Executable)
		if wrapper := filepath.Join(home, ".local", "bin", "antigravity-1"); wrapper != "" {
			if _, err := os.Stat(wrapper); err == nil {
				appExec = fmt.Sprintf("%q %%U", wrapper)
			}
		}
		specs = append(specs, desktopSpec{
			file: "antigravity-app.desktop",
			body: fmt.Sprintf("[Desktop Entry]\nType=Application\nName=Antigravity\nGenericName=AI Pair Programmer\nComment=Google Antigravity App\nExec=%s\nIcon=%s\nTerminal=false\nCategories=Development;\nStartupWMClass=antigravity\nMimeType=x-scheme-handler/antigravity;\nStartupNotify=true\n", appExec, appIconPath),
		})
	}
	ideInfo := paths.DetectIDE(opts.IDEDir)
	if ideInfo.Installed && ideInfo.Executable != "" && !strings.ContainsAny(ideInfo.Executable, "\r\n\x00") {
		ideExec := fmt.Sprintf("%q %%F", ideInfo.Executable)
		if wrapper := filepath.Join(home, ".local", "bin", "antigravity-ide"); wrapper != "" {
			if _, err := os.Stat(wrapper); err == nil {
				ideExec = fmt.Sprintf("%q %%U", wrapper)
			}
		}
		specs = append(specs, desktopSpec{
			file: "antigravity-ide.desktop",
			body: fmt.Sprintf("[Desktop Entry]\nType=Application\nName=Antigravity IDE\nGenericName=Code Editor\nComment=Google Antigravity IDE\nExec=%s\nIcon=%s\nTerminal=false\nCategories=TextEditor;Development;IDE;\nStartupWMClass=antigravity-ide\nMimeType=x-scheme-handler/antigravity-ide;\nStartupNotify=true\n", ideExec, ideIconPath),
		})
	}

	var changed []string
	for _, dir := range dirs {
		if !opts.Remove {
			_ = os.MkdirAll(dir, 0o755)
		}
		for _, sp := range specs {
			dst := filepath.Join(dir, sp.file)
			if opts.Remove {
				if err := os.Remove(dst); err == nil {
					changed = append(changed, dst)
				}
				continue
			}
			if opts.SkipExisting {
				if _, err := os.Stat(dst); err == nil {
					continue
				}
			}
			if err := os.WriteFile(dst, []byte(sp.body), 0o755); err != nil {
				return changed, err
			}
			if dir == desktopDir {
				if gioBin, err := exec.LookPath("gio"); err == nil && gioBin != "" {
					ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
					_ = exec.CommandContext(ctx, gioBin, "set", "--", dst, "metadata::trusted", "true").Run()
					cancel()
				}
			}
			changed = append(changed, dst)
		}
	}
	if !opts.Remove {
		if dbBin, err := exec.LookPath("update-desktop-database"); err == nil && dbBin != "" {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			_ = exec.CommandContext(ctx, dbBin, "--", appsDir).Run()
			cancel()
		}
	}
	return changed, nil
}
