//go:build windows

package gui

import (
	"os"
	"path/filepath"
	"sync"

	"gioui.org/font"
	"gioui.org/font/gofont"
	"gioui.org/font/opentype"
	"golang.org/x/sys/windows/registry"
)

var (
	sysFontsOnce sync.Once
	sysFontsList []font.FontFace
)

func windowsDefaultUIFontName() string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion\FontSubstitutes`, registry.QUERY_VALUE)
	if err == nil {
		defer k.Close()
		if v, _, err := k.GetStringValue("MS Shell Dlg 2"); err == nil && v != "" {
			if v == "Tahoma" {
				return "segoeui.ttf"
			}
		}
	}
	return "segoeui.ttf"
}

// LoadSystemFonts loads the Windows default UI font family (Segoe UI + Tahoma/Consolas) for Gio.
func LoadSystemFonts() []font.FontFace {
	sysFontsOnce.Do(func() {
		winDir := os.Getenv("WINDIR")
		if winDir == "" {
			winDir = `C:\Windows`
		}
		fontsDir := filepath.Join(winDir, "Fonts")
		cands := []string{
			windowsDefaultUIFontName(),
			"segoeui.ttf",
			"segoeuib.ttf",
			"seguisb.ttf",
			"segoeuii.ttf",
			"tahoma.ttf",
			"tahomabd.ttf",
			"consola.ttf",
		}
		seen := map[string]bool{}
		var loaded []font.FontFace
		for _, name := range cands {
			if seen[name] {
				continue
			}
			seen[name] = true
			raw, err := os.ReadFile(filepath.Join(fontsDir, name))
			if err != nil {
				continue
			}
			if faces, err := opentype.ParseCollection(raw); err == nil && len(faces) > 0 {
				loaded = append(loaded, faces...)
			}
		}
		if len(loaded) == 0 {
			sysFontsList = gofont.Collection()
			return
		}
		sysFontsList = append(loaded, gofont.Collection()...)
	})
	return sysFontsList
}
