//go:build windows

package shortcut

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/RezaRashidi/antigravity-suite-manager/internal/paths"
	"github.com/go-ole/go-ole"
	"github.com/go-ole/go-ole/oleutil"
)

func createWindowsLnk(lnkPath, targetPath, args, workDir, iconPath, desc string) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	_ = ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED)
	defer ole.CoUninitialize()

	unknown, err := oleutil.CreateObject("WScript.Shell")
	if err != nil {
		return err
	}
	defer unknown.Release()

	shell, err := unknown.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return err
	}
	defer shell.Release()

	csVar, err := oleutil.CallMethod(shell, "CreateShortcut", lnkPath)
	if err != nil {
		return err
	}
	sc := csVar.ToIDispatch()
	defer sc.Release()

	if _, err := oleutil.PutProperty(sc, "TargetPath", targetPath); err != nil {
		return err
	}
	if args != "" {
		_, _ = oleutil.PutProperty(sc, "Arguments", args)
	}
	if workDir != "" {
		_, _ = oleutil.PutProperty(sc, "WorkingDirectory", workDir)
	}
	if iconPath != "" {
		_, _ = oleutil.PutProperty(sc, "IconLocation", iconPath+",0")
	}
	if desc != "" {
		_, _ = oleutil.PutProperty(sc, "Description", desc)
	}
	if err := os.MkdirAll(filepath.Dir(lnkPath), 0o755); err != nil {
		return err
	}
	if _, err := oleutil.CallMethod(sc, "Save"); err != nil {
		return err
	}
	return nil
}

func readWindowsLnkTarget(lnkPath string) string {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	_ = ole.CoInitializeEx(0, ole.COINIT_APARTMENTTHREADED)
	defer ole.CoUninitialize()

	unknown, err := oleutil.CreateObject("WScript.Shell")
	if err != nil {
		return ""
	}
	defer unknown.Release()

	shell, err := unknown.QueryInterface(ole.IID_IDispatch)
	if err != nil {
		return ""
	}
	defer shell.Release()

	csVar, err := oleutil.CallMethod(shell, "CreateShortcut", lnkPath)
	if err != nil {
		return ""
	}
	sc := csVar.ToIDispatch()
	defer sc.Release()

	tgt, err := oleutil.GetProperty(sc, "TargetPath")
	if err != nil {
		return ""
	}
	return tgt.ToString()
}

// Apply creates or removes Desktop and Start Menu .lnk shortcuts on Windows.
func Apply(opts Options) ([]string, error) {
	home := paths.HomeDir()
	desktopDir := filepath.Join(home, "Desktop")
	startMenuDir := filepath.Join(os.Getenv("APPDATA"), "Microsoft", "Windows", "Start Menu", "Programs", "Antigravity Turbo")
	if os.Getenv("APPDATA") == "" {
		startMenuDir = filepath.Join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Antigravity Turbo")
	}
	icoTurboPath := filepath.Join(paths.BinDir(), "antigravity-turbo.ico")
	icoAppPath := filepath.Join(paths.BinDir(), "antigravity-app.ico")
	icoIDEPath := filepath.Join(paths.BinDir(), "antigravity-ide.ico")
	if !opts.Remove {
		_ = EnsureTurboICO(icoTurboPath, !opts.SkipExisting)
		_ = EnsurePlainICO(icoAppPath, !opts.SkipExisting)
		_ = EnsurePlainICO(icoIDEPath, !opts.SkipExisting)
	}

	var dirs []string
	if opts.Desktop {
		dirs = append(dirs, desktopDir)
	}
	if opts.Menu {
		dirs = append(dirs, startMenuDir)
	}
	if len(dirs) == 0 {
		dirs = []string{desktopDir, startMenuDir}
	}

	var changed []string
	turboExe := opts.TurboExe
	if turboExe == "" {
		defExe := paths.DefaultTurboExecutablePath()
		if st, err := os.Stat(defExe); err == nil && !st.IsDir() {
			turboExe = defExe
		} else {
			turboExe, _ = os.Executable()
		}
	}

	entries := []struct {
		name   string
		target string
		args   string
		icon   string
		desc   string
	}{
		{
			name:   "Antigravity Turbo.lnk",
			target: turboExe,
			args:   "gui",
			icon:   icoTurboPath,
			desc:   "Antigravity Turbo Suite Manager",
		},
	}

	appInfo := paths.DetectApp(opts.AppDir)
	if appInfo.Installed && appInfo.Executable != "" {
		entries = append(entries, struct {
			name   string
			target string
			args   string
			icon   string
			desc   string
		}{
			name:   "Antigravity.lnk",
			target: appInfo.Executable,
			icon:   icoAppPath,
			desc:   "Antigravity App",
		})
	}
	ideInfo := paths.DetectIDE(opts.IDEDir)
	if ideInfo.Installed && ideInfo.Executable != "" {
		entries = append(entries, struct {
			name   string
			target string
			args   string
			icon   string
			desc   string
		}{
			name:   "Antigravity IDE.lnk",
			target: ideInfo.Executable,
			icon:   icoIDEPath,
			desc:   "Antigravity IDE",
		})
	}

	for _, dir := range dirs {
		for _, ent := range entries {
			dst := filepath.Join(dir, ent.name)
			if opts.Remove {
				if err := os.Remove(dst); err == nil {
					changed = append(changed, dst)
				}
				continue
			}
			if opts.SkipExisting {
				if st, sErr := os.Stat(dst); sErr == nil && !st.IsDir() {
					if ent.name != "Antigravity Turbo.lnk" {
						continue
					}
					if curTgt := readWindowsLnkTarget(dst); curTgt != "" && strings.EqualFold(filepath.Clean(curTgt), filepath.Clean(ent.target)) {
						continue
					}
				}
			}
			if err := createWindowsLnk(dst, ent.target, ent.args, filepath.Dir(ent.target), ent.icon, ent.desc); err != nil {
				return changed, err
			}
			changed = append(changed, dst)
		}
	}
	return changed, nil
}
