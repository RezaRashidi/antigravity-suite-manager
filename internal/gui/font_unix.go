//go:build !windows

package gui

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"gioui.org/font"
	"gioui.org/font/gofont"
	"gioui.org/font/opentype"
)

var (
	sysFontsOnce sync.Once
	sysFontsList []font.FontFace
)

func fcMatchFile(pattern string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "fc-match", "-f", "%{file}", "--", pattern).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func detectGnomeFontFamily() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "gsettings", "get", "org.gnome.desktop.interface", "font-name").Output()
	if err != nil {
		return ""
	}
	raw := strings.Trim(strings.TrimSpace(string(out)), "'\"")
	parts := strings.Fields(raw)
	if len(parts) > 1 {
		// Drop trailing size token if numeric (e.g. "Ubuntu Sans 11")
		last := parts[len(parts)-1]
		isNum := true
		for _, r := range last {
			if (r < '0' || r > '9') && r != '.' {
				isNum = false
				break
			}
		}
		if isNum {
			parts = parts[:len(parts)-1]
		}
	}
	return strings.TrimSpace(strings.Join(parts, " "))
}

// LoadSystemFonts loads the OS default UI sans-serif, bold, Arabic/Persian fallback, and monospace fonts.
func LoadSystemFonts() []font.FontFace {
	sysFontsOnce.Do(func() {
		var files []string
		addUnique := func(p string) {
			p = strings.TrimSpace(p)
			if p == "" {
				return
			}
			for _, ex := range files {
				if ex == p {
					return
				}
			}
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				files = append(files, p)
			}
		}

		if fam := detectGnomeFontFamily(); fam != "" {
			addUnique(fcMatchFile(fam + ":regular"))
			addUnique(fcMatchFile(fam + ":bold"))
			addUnique(fcMatchFile(fam + ":weight=medium"))
		}
		addUnique(fcMatchFile("sans-serif"))
		addUnique(fcMatchFile("sans-serif:bold"))
		addUnique(fcMatchFile("sans-serif:lang=fa"))
		addUnique(fcMatchFile("monospace"))

		for _, fb := range []string{
			"/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf",
			"/usr/share/fonts/truetype/ubuntu/Ubuntu-B.ttf",
			"/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
			"/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
			"/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf",
			"/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
		} {
			addUnique(fb)
		}

		var loaded []font.FontFace
		for _, p := range files {
			raw, err := os.ReadFile(p)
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
		// Keep gofont at the end for rare symbol/mono fallbacks
		sysFontsList = append(loaded, gofont.Collection()...)
	})
	return sysFontsList
}
